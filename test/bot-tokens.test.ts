import type { WebClient } from "@slack/web-api";
import { describe, expect, it, vi } from "vitest";

import { BoltSlackPort } from "../src/bolt.js";
import { BotTokens } from "../src/bot-tokens.js";
import type { SlackInstallation } from "../src/domain.js";
import { MemorySlackStore } from "../src/store.js";

const KEY = { appId: "A1", teamId: "T1" } as const;

const installation: SlackInstallation = {
  ...KEY,
  botToken: "xoxb-handed-over",
  botUserId: "UB1",
  installedBy: "UB1",
  scopes: ["app_mentions:read", "chat:write", "im:history"],
  status: "active",
  updatedAt: new Date(0).toISOString(),
};

describe("An installation's bot token", () => {
  it("answers the token its owner handed over, of an active installation only", async () => {
    const store = new MemorySlackStore();
    const tokens = new BotTokens(store);
    await expect(tokens.token(KEY)).rejects.toThrow(/No active Slack/);

    await store.putInstallation(installation);
    await expect(tokens.token(KEY)).resolves.toBe("xoxb-handed-over");
    expect(tokens.tokenOf(installation)).toBe("xoxb-handed-over");

    await store.putInstallation({ ...installation, status: "disconnected" });
    await expect(tokens.token(KEY)).rejects.toThrow(/No active Slack/);
    expect(() =>
      tokens.tokenOf({ ...installation, status: "disconnected" }),
    ).toThrow(/No active Slack/);
  });

  it("answers each app's own token in one workspace", async () => {
    const store = new MemorySlackStore();
    await store.putInstallation(installation);
    await store.putInstallation({
      ...installation,
      appId: "A2",
      botToken: "xoxb-another-app",
    });
    const tokens = new BotTokens(store);
    await expect(tokens.token(KEY)).resolves.toBe("xoxb-handed-over");
    await expect(tokens.token({ appId: "A2", teamId: "T1" })).resolves.toBe(
      "xoxb-another-app",
    );
  });

  it("posts with it through the Bolt port", async () => {
    const store = new MemorySlackStore();
    await store.putInstallation(installation);
    const postMessage = vi.fn(async () => ({ ts: "2.0" }));
    const client = { chat: { postMessage } } as unknown as WebClient;
    const port = new BoltSlackPort(client, store);
    await port.postThread(
      { ...KEY, channelId: "C1", threadTs: "1.0" },
      { text: "Answer" },
    );
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ token: "xoxb-handed-over" }),
    );
  });
});
