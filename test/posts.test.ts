import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  DELIVERY_HEADER,
  DELIVERY_KEY_HEADER,
  deliverySignature,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import type { WebClient } from "@slack/web-api";
import { describe, expect, it, vi } from "vitest";

import { BoltSlackPort } from "../src/bolt.js";
import type { SlackInstallation } from "../src/domain.js";
import { ingressOf, type EventEnvelope } from "../src/ingress.js";
import {
  agentPost,
  ChannelPosts,
  notifiesMany,
  PLACE_ROUTE,
  POST_BODY_LIMIT,
  POST_ROUTE,
  POST_WORDS,
  postRoute,
} from "../src/posts.js";
import { retryingSlackPort, SlackRateLimiter } from "../src/rate-limit.js";
import { MemorySlackStore } from "../src/store.js";
import {
  FakeClock,
  FakeSlack,
  keptLogger,
  platformError,
  rateLimited,
} from "./support/fakes.js";

const SECRET = "the-installation-delivery-secret";
const KEY = "ai-agents-host-deliveries-v3";
const NOW = 1_800_000_000;
const HOST = "inst-1";

const installation: SlackInstallation = {
  appId: "A1",
  botToken: "xoxb",
  botUserId: "B1",
  datalayerHostKey: "dlhk_the-installation-key",
  datalayerHostUid: HOST,
  deliveryKey: KEY,
  deliverySecret: SECRET,
  deliveryVersion: 3,
  installedBy: "U0",
  scopes: ["app_mentions:read", "chat:write", "im:history"],
  status: "active",
  teamId: "T1",
  updatedAt: new Date(0).toISOString(),
};

const post = (overrides: Record<string, unknown> = {}) => ({
  post: "01JPOST0000000000000000001",
  key: "call_0123456789",
  deployment_uid: "dep-1",
  agent: "Desk",
  place: { kind: "channel", id: "C0OPS" },
  text: "The nightly report is ready.",
  mass_mentions: false,
  ...overrides,
});

const signed = (
  body: string,
  overrides: Record<string, string | undefined> = {},
  at = NOW,
): Record<string, string> => {
  const headers: Record<string, string | undefined> = {
    [DELIVERY_KEY_HEADER]: KEY,
    [SIGNATURE_HEADER]: deliverySignature(SECRET, at, body),
    [TIMESTAMP_HEADER]: String(at),
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(headers).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
};

async function setup(
  options: { scopes?: readonly string[]; installation?: boolean } = {},
) {
  const store = new MemorySlackStore();
  const kept = {
    ...installation,
    scopes: options.scopes ?? installation.scopes,
  };
  if (options.installation !== false) await store.putInstallation(kept);
  const slack = new FakeSlack();
  const clock = new FakeClock();
  const limiter = new SlackRateLimiter(clock);
  const log = keptLogger();
  const posts = new ChannelPosts(store, retryingSlackPort(slack, limiter), {
    logger: log.logger,
    now: () => clock.now(),
    nowSeconds: () => NOW,
  });
  const call = async (
    what: "post" | "place",
    body: unknown,
    headers?: Record<string, string>,
    hostUid = HOST,
  ) => {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const given = headers ?? signed(raw);
    const lower = Object.fromEntries(
      Object.entries(given).map(([k, v]) => [k.toLowerCase(), v]),
    );
    return posts[what](
      hostUid,
      (name) => lower[name.toLowerCase()],
      Buffer.from(raw),
    );
  };
  return { call, clock, limiter, log, posts, slack, store };
}

describe("the signature of an agent's post", () => {
  it("serves the two routes beside the delivery route", () => {
    expect(POST_ROUTE).toBe("/datalayer/deliveries/:hostUid/post");
    expect(PLACE_ROUTE).toBe("/datalayer/deliveries/:hostUid/place");
  });

  it("refuses a body signed with another secret or changed after it was signed", async () => {
    const { call, slack } = await setup();
    const raw = JSON.stringify(post());
    const other = await call(
      "post",
      raw,
      signed(raw, {
        [SIGNATURE_HEADER]: deliverySignature("another-secret", NOW, raw),
      }),
    );
    expect(other.status).toBe(401);
    expect(other.body).toEqual({
      ok: false,
      error: "not_verified",
      detail: POST_WORDS.notVerified,
    });
    const tampered = await call(
      "post",
      JSON.stringify(post({ text: "Other words." })),
      signed(raw),
    );
    expect(tampered.status).toBe(401);
    const unsigned = await call(
      "post",
      raw,
      signed(raw, { [SIGNATURE_HEADER]: undefined }),
    );
    expect(unsigned.status).toBe(401);
    expect(slack.calls).toHaveLength(0);
  });

  it("refuses a timestamp older or newer than five minutes, or none", async () => {
    const { call, slack } = await setup();
    const raw = JSON.stringify(post());
    for (const at of [NOW - 301, NOW + 301])
      expect((await call("post", raw, signed(raw, {}, at))).status).toBe(401);
    expect(
      (await call("post", raw, signed(raw, { [TIMESTAMP_HEADER]: undefined })))
        .status,
    ).toBe(401);
    expect((await call("post", raw, signed(raw, {}, NOW - 299))).status).toBe(
      200,
    );
    expect(slack.of("channel")).toHaveLength(1);
  });

  it("requires the key header, equal to the key kept: no shared-secret window", async () => {
    const { call, slack, store } = await setup();
    const raw = JSON.stringify(post());
    const missing = await call(
      "post",
      raw,
      signed(raw, { [DELIVERY_KEY_HEADER]: undefined }),
    );
    expect(missing.status).toBe(401);
    const another = await call(
      "post",
      raw,
      signed(raw, { [DELIVERY_KEY_HEADER]: "ai-agents-host-deliveries-v2" }),
    );
    expect(another.status).toBe(401);
    // A secret kept without a key: refused, with or without the header.
    await store.putInstallation({ ...installation, deliveryKey: undefined });
    expect((await call("post", raw)).status).toBe(401);
    expect(
      (
        await call(
          "post",
          raw,
          signed(raw, { [DELIVERY_KEY_HEADER]: undefined }),
        )
      ).status,
    ).toBe(401);
    expect(slack.calls).toHaveLength(0);
  });

  it("answers 404 for an installation it does not know, or one removed", async () => {
    const { call, slack, store } = await setup();
    const raw = JSON.stringify(post());
    const unknown = await call("post", raw, undefined, "inst-unknown");
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({
      ok: false,
      error: "unknown_installation",
      detail: POST_WORDS.unknownInstallation,
    });
    await store.putInstallation({ ...installation, status: "disconnected" });
    expect((await call("post", raw)).status).toBe(404);
    expect((await call("place", { place: post().place })).status).toBe(404);
    expect(slack.calls).toHaveLength(0);
  });
});

describe("what an agent's post is refused for", () => {
  it.each([
    ["a body that is not JSON", "not json"],
    ["a field it does not know", post({ thread_ts: "1.0" })],
    ["a key of another shape", post({ key: "short" })],
    ["no agent name", post({ agent: " " })],
    ["an agent name over 80 characters", post({ agent: "a".repeat(81) })],
    ["words that are only spaces", post({ text: "  \n " })],
    ["a place of another kind", post({ place: { kind: "group", id: "C1" } })],
    [
      "a place that is no channel id",
      post({ place: { kind: "channel", id: "general" } }),
    ],
  ])("invalid: %s", async (_name, body) => {
    const { call, slack } = await setup();
    const answer = await call("post", body);
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({
      ok: false,
      error: "invalid",
      detail: POST_WORDS.invalid,
    });
    expect(slack.calls).toHaveLength(0);
  });

  it("invalid: the delivery header names another post than the body", async () => {
    const { call, slack } = await setup();
    const raw = JSON.stringify(post());
    const answer = await call(
      "post",
      raw,
      signed(raw, { [DELIVERY_HEADER]: "01JANOTHERPOST" }),
    );
    expect(answer.status).toBe(422);
    const same = await call(
      "post",
      raw,
      signed(raw, { [DELIVERY_HEADER]: post().post }),
    );
    expect(same.status).toBe(200);
    expect(slack.of("channel")).toHaveLength(1);
  });

  it("too_long: more than 2000 characters, counted as characters", async () => {
    const { call, slack } = await setup();
    const answer = await call("post", post({ text: "a".repeat(2001) }));
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({
      ok: false,
      error: "too_long",
      detail: "A post is at most 2000 characters.",
    });
    expect(slack.calls).toHaveLength(0);
    // 2000 characters outside the basic plane are 4000 code units: still one post.
    const wide = await call(
      "post",
      post({ key: "call_wide_0001", text: "😀".repeat(2000) }),
    );
    expect(wide.status).toBe(200);
  });

  it.each([
    "Heads up <!channel>",
    "<!here|here> look",
    "<!everyone>",
    "Ping <!subteam^S0123|@oncall>",
    "@channel the build is red",
    "hello @here",
    "(@everyone)",
    "<@U1> <@U2> <@U3> <@U4> <@U5> <@W6>",
  ])("mass_mentions: %s", async (text) => {
    const { call, slack } = await setup();
    const answer = await call("post", post({ text }));
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({
      ok: false,
      error: "mass_mentions",
      detail: POST_WORDS.massMentions,
    });
    expect(slack.calls).toHaveLength(0);
    // Allowed only when the call was decided as one that notifies everyone.
    const allowed = await call("post", post({ mass_mentions: true, text }));
    expect(allowed.status).toBe(200);
    expect(slack.of("channel")[0]?.message?.text).toBe(text);
  });

  it("does not take five people, the same person twice or an address for a mass mention", () => {
    expect(notifiesMany("<@U1> <@U2> <@U3> <@U4> <@U5> <@U1> <@U2>")).toBe(
      false,
    );
    expect(notifiesMany("write to ops@here.example or me@channel.io")).toBe(
      false,
    );
    expect(notifiesMany("the channel is here for everyone")).toBe(false);
  });

  it("direct_refused: a direct message, by kind or by id", async () => {
    const { call, slack } = await setup();
    for (const place of [
      { kind: "direct", id: "U0ALICE" },
      { kind: "channel", id: "D0ALICE" },
      { kind: "channel", id: "U0ALICE" },
    ]) {
      const answer = await call("post", post({ place }));
      expect(answer.status).toBe(403);
      expect(answer.body).toEqual({
        ok: false,
        error: "direct_refused",
        detail:
          "An agent does not post in a direct message in Slack: it posts in a channel.",
      });
    }
    expect(slack.calls).toHaveLength(0);
  });

  it.each(["not_in_channel", "channel_not_found", "is_archived"])(
    "not_in_place: Slack says %s, and the key may be sent again",
    async (code) => {
      const { call, slack } = await setup();
      slack.fail("chat.postMessage", platformError(code));
      const answer = await call("post", post());
      expect(answer.status).toBe(409);
      expect(answer.body).toEqual({
        ok: false,
        error: "not_in_place",
        detail:
          "The agent's Slack app is not in that channel, or it does not exist: invite the app there first.",
      });
      // Invited since: the same key posts.
      const again = await call("post", post());
      expect(again.status).toBe(200);
      expect(again.body.duplicate).toBe(false);
      expect(slack.of("channel")).toHaveLength(1);
    },
  );

  it("rate_limited: one Retry-After is waited, the next is answered with the seconds to wait", async () => {
    const { call, clock, slack } = await setup();
    slack.fail("chat.postMessage", rateLimited(2), rateLimited(3));
    const before = clock.now();
    const answer = await call("post", post());
    expect(clock.now() - before).toBe(2_000);
    expect(answer.status).toBe(429);
    expect(answer.retryAfter).toBe(3);
    expect(answer.body).toEqual({
      ok: false,
      error: "rate_limited",
      detail:
        "Slack is limiting posts to this channel: try again in 3 seconds.",
      retry_after: 3,
    });
    expect(slack.of("channel")).toHaveLength(0);
    // The claim was released: the same key posts later.
    clock.advance(3_000);
    expect((await call("post", post())).status).toBe(200);
  });

  it("rate_limited: a long Retry-After is not waited, the request is never held", async () => {
    const { call, clock, slack } = await setup();
    slack.fail("chat.postMessage", rateLimited(30));
    const before = clock.now();
    const answer = await call("post", post());
    expect(clock.now()).toBe(before);
    expect(answer.status).toBe(429);
    expect(answer.retryAfter).toBe(30);
    // Another post to that channel is refused at once too, without calling Slack.
    const next = await call("post", post({ key: "call_another_01" }));
    expect(next.status).toBe(429);
    expect(slack.of("channel")).toHaveLength(0);
  });

  it("provider: Slack failed, the claim is released and the same key posts once", async () => {
    const { call, log, slack, store } = await setup();
    slack.fail("chat.postMessage", platformError("fatal_error"));
    const answer = await call("post", post());
    expect(answer.status).toBe(502);
    expect(answer.body).toEqual({
      ok: false,
      error: "provider",
      detail: "Slack did not take the post (fatal_error): nothing was posted.",
    });
    expect(await store.claimEvent(`post:${HOST}:${post().key}`)).toBe(true);
    await store.releaseEvent(`post:${HOST}:${post().key}`);
    const again = await call("post", post());
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(false);
    expect(slack.of("channel")).toHaveLength(1);
    expect(log.lines.join("\n")).not.toContain("nightly report");
  });

  it("provider: an error that is not Slack's says no more than that", async () => {
    const { call, slack } = await setup();
    slack.fail("chat.postMessage", new Error("socket hang up at 10.0.0.1"));
    const answer = await call("post", post());
    expect(answer.status).toBe(502);
    expect(answer.body.detail).toBe(
      "Slack did not take the post: nothing was posted.",
    );
  });
});

describe("an agent's post", () => {
  it("is a new top-level message in the channel, the agent's name under its words", async () => {
    const { call, log, slack } = await setup();
    const text = "Build *42* is <https://ci.example/42|green> & <@U1> merged.";
    const answer = await call("post", post({ text }));
    expect(answer.status).toBe(200);
    const sent = slack.of("channel");
    expect(sent).toHaveLength(1);
    expect(answer.body).toEqual({
      ok: true,
      id: sent[0]?.ts,
      place: { id: "C0OPS", name: "" },
      duplicate: false,
    });
    expect(sent[0]?.channelId).toBe("C0OPS");
    // The installation read for the signature is the one posted with.
    expect(sent[0]?.key).toMatchObject({ appId: "A1", teamId: "T1" });
    expect("threadTs" in (sent[0]?.key ?? {})).toBe(false);
    // The model's words as written: nothing escaped, no link added.
    expect(sent[0]?.message).toEqual({
      blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        {
          type: "context",
          elements: [
            { type: "plain_text", text: "Desk · an agent on Datalayer" },
          ],
        },
      ],
      text,
    });
    // The words are never logged.
    expect(log.lines).toHaveLength(1);
    expect(log.lines[0]).toContain("channel_post.posted");
    expect(log.lines.join("\n")).not.toContain("Build");
  });

  it("shows the agent's name as plain text, on one line", () => {
    const message = agentPost("Desk\n<!channel>", "Hello.");
    expect(message.blocks?.at(-1)).toEqual({
      type: "context",
      elements: [
        {
          type: "plain_text",
          text: "Desk <!channel> · an agent on Datalayer",
        },
      ],
    });
  });

  it("posts through Bolt with no thread_ts, with the token of the installation already read", async () => {
    const store = new MemorySlackStore();
    const getInstallation = vi.spyOn(store, "getInstallation");
    const postMessage = vi.fn(async () => ({ ts: "9.0" }));
    const info = vi.fn(async () => ({
      channel: { is_member: true, name: "ops" },
    }));
    const client = {
      chat: { postMessage },
      conversations: { info },
    } as unknown as WebClient;
    const port = new BoltSlackPort(client, store);
    const message = agentPost("Desk", "Hello.");
    expect(await port.postChannel(installation, "C0OPS", message)).toBe("9.0");
    expect(postMessage).toHaveBeenCalledWith({
      channel: "C0OPS",
      token: "xoxb",
      ...message,
    });
    expect(await port.channelOf(installation, "C0OPS")).toEqual({
      member: true,
      name: "ops",
    });
    info.mockRejectedValueOnce(platformError("channel_not_found"));
    expect(await port.channelOf(installation, "C0GONE")).toBeUndefined();
    expect(getInstallation).not.toHaveBeenCalled();
  });

  it("posts a key once: a duplicate is answered the first id and nothing is posted again", async () => {
    const { call, slack } = await setup();
    const first = await call("post", post());
    const second = await call("post", post({ text: "Other words." }));
    expect(second.status).toBe(200);
    expect(second.body).toEqual({
      ok: true,
      duplicate: true,
      id: first.body.id,
      place: { id: "C0OPS", name: "" },
    });
    expect(slack.of("channel")).toHaveLength(1);
    // Another key is another post.
    expect((await call("post", post({ key: "call_another_01" }))).status).toBe(
      200,
    );
    expect(slack.of("channel")).toHaveLength(2);
  });

  it("answers a duplicate it holds no id of with an empty id", async () => {
    const { call, slack, store } = await setup();
    await store.claimEvent(`post:${HOST}:${post().key}`);
    const answer = await call("post", post());
    expect(answer.body).toEqual({
      ok: true,
      duplicate: true,
      id: "",
      place: { id: "C0OPS", name: "" },
    });
    expect(slack.calls).toHaveLength(0);
  });

  it("is paced by the service's limiter: a second post to a channel waits a second, another channel does not", async () => {
    const { call, limiter, slack } = await setup();
    await call("post", post());
    await call("post", post({ key: "call_second_001" }));
    expect(limiter.waits).toEqual([1_000]);
    await call(
      "post",
      post({ key: "call_third_0001", place: { kind: "channel", id: "C0DEV" } }),
    );
    expect(limiter.waits).toEqual([1_000]);
    expect(slack.of("channel")).toHaveLength(3);
  });

  it("answers the channel's name when the workspace granted a scope to read it, read once for many posts", async () => {
    const { call, slack } = await setup({
      scopes: [...installation.scopes, "channels:read"],
    });
    slack.channels.set("C0OPS", { member: true, name: "ops" });
    const first = await call("post", post());
    expect(first.body.place).toEqual({ id: "C0OPS", name: "ops" });
    const second = await call("post", post({ key: "call_second_001" }));
    expect(second.body.place).toEqual({ id: "C0OPS", name: "ops" });
    expect(slack.of("conversations.info")).toHaveLength(1);
    // A name Slack would not give never fails a post.
    slack.fail("conversations.info", platformError("missing_scope"));
    const other = await call(
      "post",
      post({ key: "call_third_0001", place: { kind: "channel", id: "C0DEV" } }),
    );
    expect(other.status).toBe(200);
    expect(other.body.place).toEqual({ id: "C0DEV", name: "" });
  });
});

describe("a place's name", () => {
  const place = { place: { kind: "channel", id: "C0OPS" } };

  it("is verified like a post", async () => {
    const { call } = await setup();
    const raw = JSON.stringify(place);
    expect(
      (
        await call(
          "place",
          raw,
          signed(raw, { [DELIVERY_KEY_HEADER]: undefined }),
        )
      ).status,
    ).toBe(401);
    expect((await call("place", raw, signed(raw, {}, NOW - 400))).status).toBe(
      401,
    );
    expect((await call("place", { ...place, text: "x" })).status).toBe(422);
  });

  it("is empty, with no call to Slack, in a workspace that granted no scope to read channels", async () => {
    const { call, slack } = await setup();
    const answer = await call("place", place);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      ok: true,
      place: { id: "C0OPS", name: "" },
      member: true,
    });
    expect(slack.calls).toHaveLength(0);
  });

  it("is the channel's, with whether @Datalayer is in it, read each time", async () => {
    const { call, slack } = await setup({
      scopes: [...installation.scopes, "groups:read"],
    });
    slack.channels.set("C0OPS", { member: false, name: "ops" });
    expect((await call("place", place)).body).toEqual({
      ok: true,
      place: { id: "C0OPS", name: "ops" },
      member: false,
    });
    slack.channels.set("C0OPS", { member: true, name: "ops" });
    expect((await call("place", place)).body.member).toBe(true);
    expect(slack.of("conversations.info")).toHaveLength(2);
    expect(slack.of("channel")).toHaveLength(0);
  });

  it("refuses a channel Slack does not know, and a direct message", async () => {
    const { call } = await setup({
      scopes: [...installation.scopes, "channels:read"],
    });
    const unknown = await call("place", {
      place: { kind: "channel", id: "C0GONE" },
    });
    expect(unknown.status).toBe(409);
    expect(unknown.body.error).toBe("not_in_place");
    const direct = await call("place", {
      place: { kind: "direct", id: "U0ALICE" },
    });
    expect(direct.status).toBe(403);
    expect(direct.body.error).toBe("direct_refused");
  });
});

describe("the routes over HTTP", () => {
  function request(body: Buffer, headers: Record<string, string>) {
    return Object.assign(Readable.from([body]), {
      headers: Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      params: { hostUid: HOST },
    }) as unknown as IncomingMessage & { params: Record<string, string> };
  }
  function response() {
    const sent = { body: "", headers: {} as Record<string, string>, status: 0 };
    const res = {
      end: (body: string) => {
        sent.body = body;
      },
      writeHead: (status: number, headers: Record<string, string>) => {
        sent.status = status;
        sent.headers = headers;
      },
    } as unknown as ServerResponse;
    return { res, sent };
  }

  it("answers the post's id as JSON, and Retry-After when limited", async () => {
    const { posts, slack } = await setup();
    const handle = postRoute((...input) => posts.post(...input));
    const raw = JSON.stringify(post());
    const ok = response();
    await handle(request(Buffer.from(raw), signed(raw)), ok.res);
    expect(ok.sent.status).toBe(200);
    expect(JSON.parse(ok.sent.body)).toMatchObject({
      ok: true,
      duplicate: false,
      place: { id: "C0OPS" },
    });
    slack.fail("chat.postMessage", rateLimited(40));
    const other = JSON.stringify(post({ key: "call_another_01" }));
    const limited = response();
    await handle(request(Buffer.from(other), signed(other)), limited.res);
    expect(limited.sent.status).toBe(429);
    expect(limited.sent.headers["retry-after"]).toBe("40");
  });

  it("reads no more than 16 KB", async () => {
    const { posts, slack } = await setup();
    const handle = postRoute((...input) => posts.post(...input));
    const raw = JSON.stringify(post({ text: "a".repeat(POST_BODY_LIMIT) }));
    const answered = response();
    await handle(request(Buffer.from(raw), signed(raw)), answered.res);
    expect(answered.sent.status).toBe(422);
    expect(JSON.parse(answered.sent.body)).toEqual({
      ok: false,
      error: "invalid",
      detail: "The request is larger than 16 KB.",
    });
    expect(slack.calls).toHaveLength(0);
  });
});

describe("the bot's own posts never start a turn", () => {
  const envelope = (event: Record<string, unknown>): EventEnvelope => ({
    api_app_id: "A1",
    authorizations: [{ is_bot: true, user_id: "B1" }],
    event,
    event_id: "Ev-echo",
    team_id: "T1",
    type: "event_callback",
  });

  it("ignores the post echoed back by Slack, even one that mentions @Datalayer itself", async () => {
    const { call, slack } = await setup();
    const text = "<@B1> remind everyone of the review.";
    const answer = await call("post", post({ text }));
    expect(answer.status).toBe(200);
    const sent = slack.of("channel")[0];
    // What Slack sends back for a message the app posted: its bot id on it.
    const echoed = {
      blocks: sent?.message?.blocks,
      bot_id: "B0BOT",
      bot_profile: { app_id: "A1", id: "B0BOT" },
      channel: sent?.channelId,
      text,
      ts: sent?.ts,
      user: "B1",
    };
    expect(ingressOf(envelope({ ...echoed, type: "app_mention" }))).toEqual({
      kind: "ignore",
      reason: "bot",
    });
    expect(
      ingressOf(
        envelope({ ...echoed, channel_type: "channel", type: "message" }),
      ),
    ).toEqual({ kind: "ignore", reason: "bot" });
    expect(
      ingressOf(
        envelope({ ...echoed, subtype: "bot_message", type: "message" }),
      ),
    ).toEqual({ kind: "ignore", reason: "bot" });
    // Even with no bot id on the event: its author is the bot user itself.
    expect(
      ingressOf(
        envelope({
          channel: sent?.channelId,
          text,
          ts: sent?.ts,
          type: "app_mention",
          user: "B1",
        }),
      ),
    ).toEqual({ kind: "ignore", reason: "self" });
  });
});
