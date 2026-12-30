import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import type { App } from "@slack/bolt";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerSlackListeners } from "../src/bolt.js";
import { createCustomAppsBolt, customAppRoutes } from "../src/custom-apps.js";
import { inboundHashOf } from "../src/ingress.js";
import { MemoryWorkQueue } from "@datalayer/agent-runtimes/lib/portable/hosts";
import { SlackAgentService } from "../src/service.js";
import type { SlackJob } from "../src/worker.js";
import {
  FakeAgents,
  FakeLinks,
  FakeSlack,
  installedStore,
  keptLogger,
} from "./support/fakes.js";

/**
 * The HTTP ingress end to end: the service's one Bolt app over a real
 * socket, an app's own events route in front of it and this service's
 * listeners behind it. Signed with the app's signing secret as Slack signs;
 * forged, replayed and skewed requests are refused before any listener
 * runs; URL verification never enqueues; each event is persisted once,
 * before the acknowledgement.
 */
/** The app its owner brought, as Slack names it. */
const APP = "A0BROUGHT";
const SECRET = ["test", "signing", "secret", "for", "fixtures"].join("-");

function sign(body: string, timestamp: number, secret = SECRET): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}

class CountingQueue extends MemoryWorkQueue<SlackJob> {
  readonly persisted: SlackJob[] = [];
  failNext = false;
  override async enqueue(item: SlackJob, key?: string): Promise<boolean> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("database down");
    }
    const taken = await super.enqueue(item, key);
    if (taken) this.persisted.push(item);
    return taken;
  }
  override start(): void {
    // Jobs stay persisted: the test reads them, nothing works them.
  }
}

let server: Server | undefined;
let app: App | undefined;

afterEach(async () => {
  await app?.stop();
  app = undefined;
  server = undefined;
});

async function started() {
  const queue = new CountingQueue();
  const store = await installedStore({ defaultApplication: "dep-1" });
  // The app its owner brought: its signing secret, kept under its own id.
  const installed = await store.getInstallation({ appId: "A1", teamId: "T1" });
  await store.putInstallation({ ...installed!, appId: APP });
  await store.setDefaultApplication({ appId: APP, teamId: "T1" }, "dep-1");
  await store.putCustomApp({
    appId: APP,
    botId: "Bx",
    createdAt: new Date(0).toISOString(),
    signingSecret: SECRET,
    teamId: "T1",
  });
  const refused: string[] = [];
  app = createCustomAppsBolt({ NODE_ENV: "test" }, store, (bolt) =>
    customAppRoutes({
      auth: {
        authTest: async () => {
          throw new Error("not asked");
        },
        botAppId: async () => {
          throw new Error("not asked");
        },
      },
      bolt: { processEvent: (event) => bolt().processEvent(event) },
      hosts: {
        bind: async () => {
          throw new Error("not asked");
        },
        keep: async () => undefined,
      },
      logger: {
        info: () => undefined,
        warn: (message) => void refused.push(message),
      },
      publicUrl: "https://slack.example",
      store,
      webUrl: "https://datalayer.ai",
    }),
  );
  const warnings: string[] = [];
  const logger = { warnings };
  vi.spyOn(app.logger, "warn").mockImplementation((...messages) => {
    warnings.push(messages.map(String).join(" "));
  });
  vi.spyOn(app.logger, "error").mockImplementation(() => undefined);
  const service = new SlackAgentService(
    store,
    new FakeAgents(),
    new FakeSlack(),
    "https://datalayer.ai",
    new FakeLinks(),
    {
      logger: keptLogger().logger,
    },
  );
  registerSlackListeners(app, service, queue);
  server = await app.start(0);
  const port = (server.address() as AddressInfo).port;
  const post = (
    body: string,
    headers: Record<string, string>,
    path = `/slack/apps/${APP}/events`,
  ) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      body,
      headers: { "content-type": "application/json", ...headers },
      method: "POST",
    });
  return { logger, post, queue, refused, store };
}

const mention = (eventId = "Ev1", text = "<@B1> hi") =>
  JSON.stringify({
    api_app_id: APP,
    authorizations: [{ is_bot: true, team_id: "T1", user_id: "B1" }],
    event: {
      channel: "C1",
      event_ts: "1.0",
      text,
      ts: "1.0",
      type: "app_mention",
      user: "U1",
    },
    event_id: eventId,
    event_time: 1,
    team_id: "T1",
    type: "event_callback",
  });

const now = () => Math.floor(Date.now() / 1000);

describe("signed HTTPS ingress, at an app's own route", () => {
  it("persists a signed mention once and acknowledges it", async () => {
    const { post, queue } = await started();
    const body = mention();
    const stamp = now();
    const response = await post(body, {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-signature": sign(body, stamp),
    });
    expect(response.status).toBe(200);
    expect(queue.persisted).toHaveLength(1);
    // Slack's retry of the same event: acknowledged, not enqueued again.
    const retry = await post(body, {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-retry-num": "1",
      "x-slack-retry-reason": "http_timeout",
      "x-slack-signature": sign(body, stamp),
    });
    expect(retry.status).toBe(200);
    expect(queue.persisted).toHaveLength(1);
  });

  it("keeps a mention's idempotency record, and refuses its event id with another request, said (S-004)", async () => {
    const { logger, post, queue, store } = await started();
    const signed = (body: string) => {
      const stamp = now();
      return post(body, {
        "x-slack-request-timestamp": String(stamp),
        "x-slack-signature": sign(body, stamp),
      });
    };
    expect((await signed(mention("Ev7"))).status).toBe(200);
    const [job] = queue.persisted;
    const record = await store.getInbound("Ev7");
    expect(record).toMatchObject({
      eventId: "Ev7",
      requestHash: inboundHashOf(job),
      state: "claimed",
    });
    // Kept a day: longer than Slack retries for.
    expect(new Date(record?.expiresAt ?? 0).getTime()).toBeGreaterThan(
      Date.now() + 23 * 3600 * 1000,
    );
    // Slack's retry hashes the same: nothing enqueued, nothing said.
    expect((await signed(mention("Ev7"))).status).toBe(200);
    expect(logger.warnings).toEqual([]);
    // The same event id with another request: acknowledged, enqueued nothing, said.
    expect((await signed(mention("Ev7", "<@B1> wire the money"))).status).toBe(
      200,
    );
    expect(queue.persisted).toHaveLength(1);
    expect(logger.warnings).toEqual([
      expect.stringContaining(
        "Slack event Ev7 came again with another request",
      ),
    ]);
    expect((await store.getInbound("Ev7"))?.requestHash).toBe(
      record?.requestHash,
    );
  });

  it("refuses a forged signature", async () => {
    const { post, queue } = await started();
    const body = mention();
    const stamp = now();
    const response = await post(body, {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-signature": sign(
        body,
        stamp,
        "another-secret-0123456789abcdefgh",
      ),
    });
    expect(response.status).toBe(401);
    expect(queue.persisted).toHaveLength(0);
  });

  it("refuses a body changed after signing", async () => {
    const { post, queue } = await started();
    const stamp = now();
    const response = await post(mention("Ev2"), {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-signature": sign(mention("Ev1"), stamp),
    });
    expect(response.status).toBe(401);
    expect(queue.persisted).toHaveLength(0);
  });

  it.each([
    ["replayed six minutes later", -6 * 60],
    ["skewed six minutes ahead", 6 * 60],
  ])("refuses a request %s", async (_name, offset) => {
    const { post, queue } = await started();
    const body = mention();
    const stamp = now() + offset;
    const response = await post(body, {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-signature": sign(body, stamp),
    });
    expect(response.status).toBe(401);
    expect(queue.persisted).toHaveLength(0);
  });

  it("answers URL verification without enqueuing anything", async () => {
    const { post, queue } = await started();
    const body = JSON.stringify({
      challenge: "c-123",
      token: "t",
      type: "url_verification",
    });
    const stamp = now();
    const response = await post(body, {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-signature": sign(body, stamp),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("c-123");
    expect(queue.persisted).toHaveLength(0);
  });

  it("does not acknowledge an event it could not persist, so Slack retries it", async () => {
    const { post, queue } = await started();
    queue.failNext = true;
    const body = mention();
    const stamp = now();
    const response = await post(body, {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-signature": sign(body, stamp),
    });
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(queue.persisted).toHaveLength(0);
  });

  it("ignores its own bot's message without enqueuing", async () => {
    const { post, queue } = await started();
    const body = JSON.stringify({
      api_app_id: APP,
      authorizations: [{ is_bot: true, team_id: "T1", user_id: "B1" }],
      event: {
        bot_id: "Bx",
        channel: "D1",
        channel_type: "im",
        text: "answer",
        ts: "3.0",
        type: "message",
        user: "B1",
      },
      event_id: "Ev3",
      event_time: 1,
      team_id: "T1",
      type: "event_callback",
    });
    const stamp = now();
    const response = await post(body, {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-signature": sign(body, stamp),
    });
    expect(response.status).toBe(200);
    expect(queue.persisted).toHaveLength(0);
  });

  it("serves no shared events route, and no app nobody brought", async () => {
    const { post, queue } = await started();
    const body = mention();
    const stamp = now();
    const headers = {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-signature": sign(body, stamp),
    };
    expect((await post(body, headers, "/slack/events")).status).toBe(404);
    expect(
      (await post(body, headers, "/slack/apps/A0NOBODY/events")).status,
    ).toBe(404);
    expect((await post(body, headers, "/slack/install")).status).toBe(404);
    expect(queue.persisted).toHaveLength(0);
  });

  it("acknowledges, without enqueuing, an event of an app no longer installed in that workspace", async () => {
    const { post, queue, refused, store } = await started();
    await store.deleteInstallation({ appId: APP, teamId: "T1" });
    const body = mention("Ev9");
    const stamp = now();
    const response = await post(body, {
      "x-slack-request-timestamp": String(stamp),
      "x-slack-signature": sign(body, stamp),
    });
    expect(response.status).toBe(200);
    expect(queue.persisted).toHaveLength(0);
    expect(refused).toEqual(["custom_events.unacked"]);
  });
});
