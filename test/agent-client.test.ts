import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  assertTrustedStreamUrl,
  HostKeyCredentials,
  HostStarters,
  HttpAgentClient,
  InstallationCredentials,
  type SemanticEvent,
} from "@datalayer/agent-runtimes/lib/portable/hosts";

import { NOT_BOUND, slackShape } from "../src/agent-client.js";
import type { TurnRequest } from "../src/domain.js";
import { CONTRACTS_PATH } from "./support/contracts.js";

const contracts = JSON.parse(readFileSync(CONTRACTS_PATH, "utf8")) as {
  bind_session: {
    request: { target: Record<string, string> };
    response_keys: string[];
    binding_keys: string[];
  };
  exchange: {
    optional_request: Record<string, unknown>;
    request: Record<string, string>;
    response_keys: string[];
  };
  external_turn: {
    start_request: Record<string, string>;
    optional_request: Record<string, unknown>;
    provenance_limit_bytes: number;
  };
  headers: Record<string, string>;
};

const API = "https://core1.datalayer.run";

const request: TurnRequest = {
  applicationId: "dep-1",
  externalEventId: "Ev0123",
  externalUserId: "U0ALICE",
  principalId: "alice",
  prompt: "Summarize the launch risks",
  provenance: {
    appId: "A0",
    channelId: "C0",
    teamId: "T0",
    threadTs: "1700000000.000001",
  },
};

const exchanged = {
  success: true,
  access_token: "host-token",
  token_type: "Bearer",
  expires_in: 900,
  exp: 4102444800,
  principal_uid: "alice",
  host_uid: "inst-1",
  deployment: {
    uid: "dep-1",
    agentspec_uid: "app-1",
    agentspec_name: "Desk",
    version: 5,
  },
  session_api: {
    url: `${API}/rt-1/api/v1/agents/01JAGENTDESK0000000000000A/sessions`,
    agent: "agent-desk",
  },
};

function sse(...events: unknown[]): Response {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function collect(updates: AsyncIterable<SemanticEvent>) {
  const seen: SemanticEvent[] = [];
  for await (const update of updates) seen.push(update);
  return seen;
}

type Call = {
  body?: unknown;
  headers: Record<string, string>;
  method: string;
  url: string;
};

function wire(answers: Record<string, () => Response>) {
  const calls: Call[] = [];
  const fetchImplementation = (async (
    input: string | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    calls.push({
      body: init?.body
        ? (JSON.parse(init.body as string) as unknown)
        : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
      method: init?.method ?? "GET",
      url,
    });
    const key = `${init?.method ?? "GET"} ${url}`;
    const answer = answers[key];
    if (!answer) throw new Error(`unexpected ${key}`);
    return answer();
  }) as typeof fetch;
  return { calls, fetchImplementation };
}

describe("Datalayer agent client", () => {
  it("accepts an HTTPS stream on the configured Datalayer origin", () => {
    expect(() =>
      assertTrustedStreamUrl(API, `${API}/api/v1/stream/one`),
    ).not.toThrow();
  });

  it("refuses a stream URL that could exfiltrate the host token", () => {
    expect(() =>
      assertTrustedStreamUrl(API, "https://attacker.example/collect"),
    ).toThrow(/untrusted stream URL/);
  });

  it("exchanges the host key, runs the turn once by its event id and maps the thread", async () => {
    // The session the runtime mints: a ULID, named in its agent.turn.
    const session = "01KA1B2C3D4E5F6G7H8J9K0M1N";
    const { calls, fetchImplementation } = wire({
      [`POST ${API}/api/ai-agents/v1/agents/hosts/self/token`]: () =>
        Response.json(exchanged),
      [`POST ${exchanged.session_api.url}`]: () =>
        sse(
          { type: "CUSTOM", name: "agent.session", value: { uid: session } },
          {
            type: "CUSTOM",
            name: "agent.turn",
            value: { session, turn: "t1", replayed: false, state: "running" },
          },
          { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "search" },
          { type: "TOOL_CALL_END", toolCallId: "c1" },
          {
            type: "TOOL_CALL_RESULT",
            toolCallId: "c1",
            content: JSON.stringify({ success: true }),
          },
          { type: "TEXT_MESSAGE_CONTENT", delta: "Option B " },
          { type: "TEXT_MESSAGE_CONTENT", delta: "is safer." },
          { type: "RUN_FINISHED" },
        ),
      [`PUT ${API}/api/ai-agents/v1/agents/hosts/sessions/${session}`]: () =>
        Response.json({ success: true }),
    });
    const hostKey = async () => "dlhk_key";
    const client = new HttpAgentClient(
      API,
      new HostKeyCredentials(API, hostKey, slackShape, fetchImplementation),
      slackShape,
      fetchImplementation,
      hostKey,
    );

    const turn = await client.startTurn(request);
    const seen = await collect(turn.updates);

    expect(turn.sessionId).toBe(session);
    const [exchange, start, bind] = calls;
    // A new session is named by none but the runtime.
    expect(start?.body).not.toHaveProperty("session");
    expect(exchange?.headers[contracts.headers.host_key!]).toBe("dlhk_key");
    // Where the turn is asked from: Datalayer refuses a denied channel at once.
    expect(exchange?.body).toEqual({
      deployment_uid: "dep-1",
      external_user_id: "U0ALICE",
      place: { id: "C0", kind: "channel" },
    });
    expect(
      Object.keys({
        ...contracts.exchange.request,
        ...contracts.exchange.optional_request,
      }).sort(),
    ).toEqual(Object.keys(exchange?.body as object).sort());
    expect(start?.headers.authorization).toBe("Bearer host-token");
    expect(start?.headers[contracts.headers.idempotency_key!]).toBe("Ev0123");
    expect(Object.keys(start?.body as object).sort()).toEqual(
      [
        ...Object.keys(contracts.external_turn.start_request),
        ...Object.keys(contracts.external_turn.optional_request),
      ]
        .filter((key) => key !== "user_token")
        .sort(),
    );
    // Where the turn comes from, on the turn itself (DC-006).
    const provenance = (start?.body as { provenance: object }).provenance;
    expect(provenance).toEqual({
      host_kind: "slack",
      message_id: "Ev0123",
      place: { id: "C0", kind: "channel" },
      thread: "1700000000.000001",
    });
    expect(Object.keys(provenance).sort()).toEqual(
      Object.keys(
        contracts.external_turn.optional_request.provenance as object,
      ).sort(),
    );
    expect(JSON.stringify(provenance).length).toBeLessThanOrEqual(
      contracts.external_turn.provenance_limit_bytes,
    );
    expect(bind?.method).toBe("PUT");
    expect(bind?.headers[contracts.headers.host_key!]).toBe("dlhk_key");
    // The target every delivery hands back: the thread and the person,
    // exactly the contract's `bind_session` request.
    expect(bind?.body).toEqual({
      target: {
        appId: "A0",
        channelId: "C0",
        teamId: "T0",
        threadTs: "1700000000.000001",
        userId: "U0ALICE",
      },
    });
    expect(bind?.body).toEqual(contracts.bind_session.request);
    expect(seen).toEqual([
      { kind: "tool", id: "c1", name: "search", status: "running" },
      { kind: "tool", id: "c1", name: "search", status: "complete" },
      { kind: "text", text: "Option B " },
      { kind: "text", text: "is safer." },
      { kind: "completion" },
    ]);
    // The run the stream named: what the Stop button stops.
    expect(turn.run.id).toBe("t1");
  });

  it("answers a replayed turn from the session, running nothing again", async () => {
    const thread = `${exchanged.session_api.url}/S1`;
    const { calls, fetchImplementation } = wire({
      [`POST ${API}/api/ai-agents/v1/agents/hosts/self/token`]: () =>
        Response.json(exchanged),
      [`POST ${thread}/messages`]: () =>
        sse({
          type: "CUSTOM",
          name: "agent.turn",
          value: {
            session: "S1",
            turn: "t1",
            replayed: true,
            state: "finished",
          },
        }),
      [`GET ${thread}/messages`]: () =>
        Response.json({
          messages: [
            { role: "user", content: "Summarize" },
            { role: "assistant", content: "Option B is safer." },
          ],
        }),
    });
    const client = new HttpAgentClient(
      API,
      new HostKeyCredentials(
        API,
        async () => "dlhk_key",
        slackShape,
        fetchImplementation,
      ),
      slackShape,
      fetchImplementation,
    );

    const turn = await client.startTurn({ ...request, sessionId: "S1" });

    expect(await collect(turn.updates)).toEqual([
      { kind: "completion", text: "Option B is safer." },
    ]);
    expect(calls.map((call) => call.method)).toEqual(["POST", "POST", "GET"]);
    // A message carries the turn's provenance too (DISCORD DC-006).
    expect(calls[1]?.body).toEqual({
      external_event_id: "Ev0123",
      provenance: {
        host_kind: "slack",
        message_id: "Ev0123",
        place: { id: "C0", kind: "channel" },
        thread: "1700000000.000001",
      },
      text: "Summarize the launch risks",
    });
  });

  it("says the exchange's refusal and starts nothing", async () => {
    const { calls, fetchImplementation } = wire({
      [`POST ${API}/api/ai-agents/v1/agents/hosts/self/token`]: () =>
        Response.json({ detail: "not linked" }, { status: 403 }),
    });
    const client = new HttpAgentClient(
      API,
      new HostKeyCredentials(
        API,
        async () => "dlhk_key",
        slackShape,
        fetchImplementation,
      ),
      slackShape,
      fetchImplementation,
    );
    await expect(client.startTurn(request)).rejects.toThrow(/403/);
    expect(calls).toHaveLength(1);
  });

  it("refuses a workspace without a host key, unless development's own credentials stand in", async () => {
    const { calls, fetchImplementation } = wire({});
    const unbound = new HostKeyCredentials(
      API,
      async () => undefined,
      slackShape,
      fetchImplementation,
    );
    await expect(
      new InstallationCredentials(unbound).forTurn(request),
    ).rejects.toThrow(NOT_BOUND);
    const development = {
      forTurn: async () => ({
        accessToken: "dev",
        agent: "agent-desk",
        bindable: false,
        deploymentUid: "dep-1",
        sessionApiUrl: exchanged.session_api.url,
      }),
    };
    await expect(
      new InstallationCredentials(unbound, development).forTurn(request),
    ).resolves.toMatchObject({ accessToken: "dev", bindable: false });
    expect(calls).toHaveLength(0);
  });
});

describe("an application's starters (S-104)", () => {
  const installation = { appId: "A0", teamId: "T0" };
  const current = `${API}/rt-1/api/v1/agents/current`;

  function startersOf(answers: Record<string, () => Response>) {
    const { calls, fetchImplementation } = wire({
      [`POST ${API}/api/ai-agents/v1/agents/hosts/self/token`]: () =>
        Response.json(exchanged),
      ...answers,
    });
    const keyed = new HostKeyCredentials(
      API,
      async () => "dlhk_key",
      slackShape,
      fetchImplementation,
    );
    const source = new HostStarters(
      API,
      keyed,
      async () => "dlhk_key",
      fetchImplementation,
    );
    return { calls, source };
  }

  it("reads them from the runtime beside its session API, as the linked person, with no place", async () => {
    const { calls, source } = startersOf({
      [`GET ${current}`]: () =>
        Response.json({
          id: "desk",
          suggestions: [
            { summary: "Compare", text: "Compare the options." },
            { text: "What changed this week?" },
          ],
        }),
    });
    await expect(
      source.startersOf(installation, "U0ALICE", "dep-1"),
    ).resolves.toEqual([
      { label: "Compare", message: "Compare the options." },
      { label: "What changed this week?", message: "What changed this week?" },
    ]);
    expect(calls[0]?.body).toEqual({
      deployment_uid: "dep-1",
      external_user_id: "U0ALICE",
    });
    expect(calls[1]?.headers.authorization).toBe("Bearer host-token");
  });

  it("refuses a runtime that answers no suggestions, or refuses", async () => {
    const old = startersOf({
      [`GET ${current}`]: () =>
        Response.json({
          id: "desk",
          starters: [{ label: "Compare", message: "Compare the options." }],
        }),
    });
    await expect(
      old.source.startersOf(installation, "U0ALICE", "dep-1"),
    ).rejects.toThrow();
    const refusing = startersOf({
      [`GET ${current}`]: () => new Response("", { status: 403 }),
    });
    await expect(
      refusing.source.startersOf(installation, "U0ALICE", "dep-1"),
    ).rejects.toThrow(/did not say what it suggests asking \(403\)/);
  });

  it("refuses a workspace never bound", async () => {
    const keyed = new HostKeyCredentials(
      API,
      async () => undefined,
      slackShape,
    );
    const source = new HostStarters(API, keyed, async () => undefined);
    await expect(
      source.startersOf(installation, "U0ALICE", "dep-1"),
    ).rejects.toThrow(NOT_BOUND);
  });
});
