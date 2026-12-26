import { describe, expect, it } from "vitest";

import {
  HostRefusedError,
  type TurnStream,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import type { TurnRequest } from "../src/domain.js";
import { SlackAgentService } from "../src/service.js";
import {
  CHANNEL_TOKEN_PATH,
  SessionChannels,
  type LinkedChannel,
  type SessionChannelSource,
} from "../src/session-channels.js";
import type { MemorySlackStore } from "../src/store.js";
import {
  FakeAgents,
  FakeClock,
  FakeLinks,
  FakeSlack,
  installedStore,
  keptLogger,
  promptOf,
} from "./support/fakes.js";

const ADDRESS = "01M8P53TTBQCWPW690WYN6S5HM:01M8P53TTBQCWPW690WYN6S5HN";
const SESSION = "01M8P53TTBQCWPW690WYN6S5HN";

/** Datalayer's record of the channels sessions declared, as a stub. */
class FakeChannels implements SessionChannelSource {
  readonly asked: Array<{ channelId: string; id: string; name?: string }> = [];
  readonly agents = new FakeAgents();
  refusal?: HostRefusedError;
  /** Said by Datalayer for the first message served through a new link. */
  first?: { agent: string; by: string };
  constructor(readonly linked = new Set(["C1"])) {}
  async of(
    _key: unknown,
    channelId: string,
    author: { id: string; name?: string },
  ): Promise<LinkedChannel | undefined> {
    this.asked.push({ channelId, ...author });
    if (this.refusal) throw this.refusal;
    if (!this.linked.has(channelId)) return undefined;
    const linked = this.first;
    this.first = undefined;
    return {
      address: ADDRESS,
      agents: this.agents,
      saidBy: `${author.name} in Slack channel C1`,
      sessionId: SESSION,
      ...(linked ? { linked } : {}),
    };
  }
}

function serviceOf(
  store: MemorySlackStore,
  channels: SessionChannelSource | undefined = new FakeChannels(),
  slack = new FakeSlack(),
  links = new FakeLinks(new Map()),
) {
  const agents = new FakeAgents();
  const { lines, logger } = keptLogger();
  const service = new SlackAgentService(
    store,
    agents,
    slack,
    "https://datalayer.ai",
    links,
    { channels, clock: new FakeClock(), logger },
  );
  return { agents, lines, service, slack };
}

const privately = (slack: FakeSlack) =>
  slack.of("private").map((call) => call.message?.text ?? "");

describe("a mention in a channel a session declared", () => {
  it("is a turn of that session, said by its Slack author, who has no Datalayer account", async () => {
    const store = await installedStore({ defaultApplication: "dep-1" });
    const channels = new FakeChannels();
    const slack = new FakeSlack();
    slack.members.set("U1", {
      deactivated: false,
      external: false,
      guest: false,
      name: "Ann",
    });
    const run = serviceOf(store, channels, slack);
    await run.service.handlePrompt(promptOf(), "B1");
    expect(channels.asked).toEqual([
      { channelId: "C1", id: "U1", name: "Ann" },
    ]);
    // The session's own credential posted it: no application was asked.
    expect(run.agents.requests).toHaveLength(0);
    expect(channels.agents.requests).toHaveLength(1);
    expect(channels.agents.requests[0]).toMatchObject({
      externalEventId: "Ev1",
      externalUserId: "U1",
      principalId: "",
      prompt: "compare the launch options",
      sessionId: SESSION,
    });
    // The agent's answer is posted back in the channel's thread.
    expect(JSON.stringify(run.slack.calls)).toContain("Hello from Datalayer.");
    // Nobody was asked to connect an account.
    expect(privately(run.slack)).toEqual([]);
    // The thread is bound to no application: the channel is asked each time.
    await expect(store.getThread(promptOf())).resolves.toBeUndefined();
  });

  it("answers an event once: a redelivery posts nothing again", async () => {
    const store = await installedStore();
    const channels = new FakeChannels();
    const run = serviceOf(store, channels);
    await run.service.handlePrompt(promptOf(), "B1");
    await run.service.handlePrompt(promptOf(), "B1");
    expect(channels.agents.requests).toHaveLength(1);
  });

  it("leaves a channel no session declared to the application flow", async () => {
    const store = await installedStore({ defaultApplication: "dep-1" });
    const channels = new FakeChannels(new Set(["C9"]));
    const run = serviceOf(
      store,
      channels,
      new FakeSlack(),
      new FakeLinks(new Map([["U1", "alice"]])),
    );
    await run.service.handlePrompt(promptOf(), "B1");
    expect(channels.asked).toHaveLength(1);
    expect(channels.agents.requests).toHaveLength(0);
    expect(run.agents.requests).toHaveLength(1);
    expect(run.agents.requests[0]?.applicationId).toBe("dep-1");
  });

  it("stops at once when the link is removed: the next mention reaches no session", async () => {
    const store = await installedStore();
    const channels = new FakeChannels();
    const run = serviceOf(store, channels);
    await run.service.handlePrompt(promptOf(), "B1");
    channels.linked.clear();
    await run.service.handlePrompt(
      promptOf({ eventId: "Ev2", threadTs: "2.0" }),
      "B1",
    );
    expect(channels.asked).toHaveLength(2);
    expect(channels.agents.requests).toHaveLength(1);
    // Unlinked and with no account: asked to connect, as anywhere else.
    expect(run.agents.requests).toHaveLength(0);
  });

  it("says a refusal privately and asks no other agent in the session's place", async () => {
    const store = await installedStore({ defaultApplication: "dep-1" });
    const channels = new FakeChannels();
    channels.refusal = new HostRefusedError(
      409,
      "This session is paused: resume it in Datalayer first.",
      "refused",
    );
    const run = serviceOf(
      store,
      channels,
      new FakeSlack(),
      new FakeLinks(new Map([["U1", "alice"]])),
    );
    await run.service.handlePrompt(promptOf(), "B1");
    expect(privately(run.slack)[0]).toContain("This session is paused");
    expect(channels.agents.requests).toHaveLength(0);
    expect(run.agents.requests).toHaveLength(0);
    expect(run.slack.of("chat.postMessage")).toHaveLength(0);
  });

  it("says the runtime's refusal privately when the post itself is refused", async () => {
    const store = await installedStore();
    const channels = new FakeChannels();
    channels.agents.script = (): TurnStream => {
      throw new HostRefusedError(
        403,
        "A channel posts in its own session only.",
        "refused",
      );
    };
    const run = serviceOf(store, channels);
    await run.service.handlePrompt(promptOf(), "B1");
    expect(privately(run.slack)[0]).toContain("its own session only");
    expect(run.slack.of("chat.postMessage")).toHaveLength(0);
  });

  it.each([
    ["a guest", { deactivated: false, external: false, guest: true }],
    [
      "a person of another organization",
      { deactivated: false, external: true, guest: false },
    ],
    [
      "a deactivated member",
      { deactivated: true, external: false, guest: false },
    ],
  ])("never lets %s into the session", async (_who, member) => {
    const store = await installedStore();
    const channels = new FakeChannels();
    const slack = new FakeSlack();
    slack.members.set("U1", member);
    const run = serviceOf(store, channels, slack);
    await run.service.handlePrompt(promptOf(), "B1");
    expect(channels.asked).toHaveLength(0);
    expect(channels.agents.requests).toHaveLength(0);
    expect(run.agents.requests).toHaveLength(0);
  });

  it.each([
    ["a Slack Connect channel", { isExtShared: true }],
    ["a speaker of another workspace", { userTeamId: "T9" }],
  ])("never asks for %s: the usual refusal applies", async (_what, more) => {
    const store = await installedStore({ defaultApplication: "dep-1" });
    const channels = new FakeChannels();
    const run = serviceOf(store, channels);
    await run.service.handlePrompt(promptOf(more), "B1");
    expect(channels.asked).toHaveLength(0);
    expect(channels.agents.requests).toHaveLength(0);
    expect(run.agents.requests).toHaveLength(0);
    expect(privately(run.slack)[0]).toContain(
      "does not answer in Slack Connect or shared channels",
    );
  });

  it("says once, in the thread, that the channel is linked, at the first mention a new link serves", async () => {
    const store = await installedStore();
    const channels = new FakeChannels();
    channels.first = { agent: "Desk", by: "Alice" };
    const run = serviceOf(store, channels);
    await run.service.handlePrompt(promptOf(), "B1");
    const notice =
      "This channel is linked to a Datalayer session of Desk: mentions of @Datalayer here are part of it. Linked by Alice.";
    const said = () =>
      run.slack.calls.filter((call) => call.message?.text === notice);
    expect(said()).toHaveLength(1);
    expect(said()[0]?.key).toMatchObject({ channelId: "C1", threadTs: "1.0" });
    await run.service.handlePrompt(
      promptOf({ eventId: "Ev2", threadTs: "2.0" }),
      "B1",
    );
    expect(said()).toHaveLength(1);
    expect(channels.agents.requests).toHaveLength(2);
  });

  it("never asks for a direct message, nor for a workspace that was uninstalled", async () => {
    const store = await installedStore();
    const channels = new FakeChannels(new Set(["C1", "D1"]));
    const run = serviceOf(store, channels);
    await run.service.handlePrompt(promptOf({ channelId: "D1" }), "B1");
    expect(channels.asked).toHaveLength(0);
    const installation = await store.getInstallation(promptOf());
    await store.putInstallation({ ...installation!, status: "revoked" });
    await run.service.handlePrompt(promptOf({ eventId: "Ev3" }), "B1");
    expect(channels.asked).toHaveLength(0);
    expect(channels.agents.requests).toHaveLength(0);
  });
});

describe("the channel credential exchange", () => {
  const exchanged = {
    access_token: "channel-token",
    deployment: { uid: "dep-1" },
    link: { agent: "Desk <@U9>\nX", declared_by_name: "Alice", first: true },
    said_by: "Ann in Slack channel C1",
    session: {
      address: ADDRESS,
      agent_uid: ADDRESS.split(":")[0],
      uid: SESSION,
    },
    session_api: {
      agent: "desk",
      url: `https://datalayer.ai/rt-1/api/v1/agents/${ADDRESS.split(":")[0]}/sessions`,
    },
  };

  function fetchOf(status: number, body: unknown) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetched = (async (url: unknown, init?: RequestInit) => {
      calls.push({ init: init ?? {}, url: String(url) });
      if (String(url).endsWith(CHANNEL_TOKEN_PATH))
        return new Response(JSON.stringify(body), { status });
      return new Response(
        'data: {"type":"RUN_FINISHED","threadId":"t","runId":"r"}\n\n',
        { headers: { "content-type": "text/event-stream" }, status: 200 },
      );
    }) as typeof fetch;
    return { calls, fetched };
  }

  it("asks with the installation's key, the channel and the author, and posts to the one session", async () => {
    const { calls, fetched } = fetchOf(200, exchanged);
    const channels = new SessionChannels(
      "https://datalayer.ai",
      async () => "dlhk_test",
      fetched,
    );
    const linked = await channels.of({ appId: "A1", teamId: "T1" }, "C1", {
      id: "U1",
      name: "Ann",
    });
    expect(calls[0]?.url).toBe(`https://datalayer.ai${CHANNEL_TOKEN_PATH}`);
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      external_user_id: "U1",
      external_user_name: "Ann",
      place_id: "C1",
    });
    expect(
      (calls[0]?.init.headers as Record<string, string>)[
        "X-Datalayer-Host-Key"
      ],
    ).toBe("dlhk_test");
    expect(linked).toMatchObject({
      address: ADDRESS,
      // What Datalayer said is one plain line: nothing in it mentions or links.
      linked: { agent: "Desk U9 X", by: "Alice" },
      saidBy: "Ann in Slack channel C1",
      sessionId: SESSION,
    });
    // The channel's name is not the service's to say: it knows the id only.
    expect(calls[0]?.init.body as string).not.toContain("place_name");
    const request: TurnRequest = {
      applicationId: ADDRESS,
      externalEventId: "Ev1",
      externalUserId: "U1",
      principalId: "",
      prompt: "hello",
      provenance: {
        appId: "A1",
        channelId: "C1",
        teamId: "T1",
        threadTs: "1.0",
      },
      sessionId: SESSION,
    };
    await linked!.agents.startTurn(request).catch(() => undefined);
    expect(calls[1]?.url).toBe(
      `${exchanged.session_api.url}/${SESSION}/messages`,
    );
    const headers = calls[1]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer channel-token");
    // The installation's key never leaves for the runtime.
    expect(JSON.stringify(calls[1])).not.toContain("dlhk_test");
    expect(JSON.parse(calls[1]?.init.body as string)).toMatchObject({
      external_event_id: "Ev1",
      text: "hello",
    });
  });

  it("answers nothing for a channel no session declared (404), and for a workspace never bound", async () => {
    const { calls, fetched } = fetchOf(404, {
      detail: "No session declared this channel.",
    });
    const channels = new SessionChannels(
      "https://datalayer.ai",
      async () => "dlhk_test",
      fetched,
    );
    await expect(
      channels.of({ appId: "A1", teamId: "T1" }, "C1", { id: "U1" }),
    ).resolves.toBeUndefined();
    const unbound = new SessionChannels(
      "https://datalayer.ai",
      async () => undefined,
      fetched,
    );
    await expect(
      unbound.of({ appId: "A1", teamId: "T1" }, "C1", { id: "U1" }),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("raises Datalayer's refusal with its sentence, and refuses an answer naming no session", async () => {
    const paused = fetchOf(409, { detail: "This session is paused." });
    await expect(
      new SessionChannels(
        "https://datalayer.ai",
        async () => "dlhk_test",
        paused.fetched,
      ).of({ appId: "A1", teamId: "T1" }, "C1", { id: "U1" }),
    ).rejects.toMatchObject({ detail: "This session is paused.", status: 409 });
    const empty = fetchOf(200, { access_token: "t" });
    await expect(
      new SessionChannels(
        "https://datalayer.ai",
        async () => "dlhk_test",
        empty.fetched,
      ).of({ appId: "A1", teamId: "T1" }, "C1", { id: "U1" }),
    ).rejects.toThrow("named no session");
  });

  it("never sends the credential to a session API outside Datalayer", async () => {
    const { calls, fetched } = fetchOf(200, {
      ...exchanged,
      session_api: { agent: "desk", url: "https://elsewhere.example/sessions" },
    });
    const linked = await new SessionChannels(
      "https://datalayer.ai",
      async () => "dlhk_test",
      fetched,
    ).of({ appId: "A1", teamId: "T1" }, "C1", { id: "U1" });
    await expect(
      linked!.agents.startTurn({
        applicationId: ADDRESS,
        externalEventId: "Ev1",
        externalUserId: "U1",
        principalId: "",
        prompt: "hello",
        provenance: {
          appId: "A1",
          channelId: "C1",
          teamId: "T1",
          threadTs: "1.0",
        },
        sessionId: SESSION,
      }),
    ).rejects.toThrow("untrusted");
    expect(calls).toHaveLength(1);
  });
});
