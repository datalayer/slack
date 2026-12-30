import { describe, expect, it } from "vitest";

import type { ChannelBinding } from "../src/domain.js";
import { TurnRouting } from "../src/routing.js";
import type { MemorySlackStore } from "../src/store.js";
import {
  FakeLinks,
  FakeSlack,
  installedStore,
  promptOf,
} from "./support/fakes.js";

/**
 * Where an agent answers in a workspace: in a direct message, any of the
 * agents the installation answers as; in a channel, only the agent shipped
 * there — the one the channel is bound to, else the any-channel agent.
 */

const WEB = "https://datalayer.ai";

const allow = [
  { id: "dep-1", name: "Launch Review" },
  { id: "dep-2", name: "Desk" },
  { id: "dep-3", name: "Triage" },
];

async function bound(
  store: MemorySlackStore,
  rules: Array<Pick<ChannelBinding, "channelId" | "state" | "applicationId">>,
): Promise<void> {
  await store.putChannelBindings(
    promptOf(),
    rules.map((rule) => ({
      appId: "A1",
      teamId: "T1",
      updatedAt: new Date(0).toISOString(),
      updatedBy: "owner",
      ...rule,
    })),
  );
}

const routingOf = (store: MemorySlackStore) =>
  new TurnRouting(store, new FakeLinks(), WEB, new FakeSlack());

describe("an agent shipped to one channel, or to any channel", () => {
  it("answers in a channel bound to it, and nowhere else when no agent answers in any channel", async () => {
    const store = await installedStore({
      allow,
      anywhere: null,
      defaultApplication: "dep-1",
    });
    await bound(store, [
      { applicationId: "dep-2", channelId: "C1", state: "allow" },
    ]);
    const routing = routingOf(store);
    await expect(routing.resolve(promptOf())).resolves.toMatchObject({
      ok: true,
      resolved: { applicationId: "dep-2", visibility: "channel" },
    });
    await expect(
      routing.resolve(promptOf({ channelId: "C2" })),
    ).resolves.toMatchObject({ ok: false, refusal: "not-shipped-here" });
    // The direct-message default never answers in a channel on its own.
    await expect(
      routing.resolve(promptOf({ channelId: "D1" })),
    ).resolves.toMatchObject({
      ok: true,
      resolved: { applicationId: "dep-1", visibility: "direct" },
    });
  });

  it("lets the channel's own agent win over the any-channel one, and a channel turned off answer nobody", async () => {
    const store = await installedStore({
      allow,
      anywhere: "dep-3",
      defaultApplication: "dep-1",
    });
    await bound(store, [
      { applicationId: "dep-2", channelId: "C1", state: "allow" },
      { channelId: "C9", state: "deny" },
    ]);
    const routing = routingOf(store);
    const applicationIn = async (channelId: string) => {
      const resolution = await routing.resolve(promptOf({ channelId }));
      return resolution.ok
        ? resolution.resolved.applicationId
        : resolution.refusal;
    };
    expect(await applicationIn("C1")).toBe("dep-2");
    expect(await applicationIn("C2")).toBe("dep-3");
    expect(await applicationIn("C9")).toBe("channel-denied");
  });

  it("never runs another agent in a channel: not by choice, not by a thread opened before a rebinding", async () => {
    const store = await installedStore({ allow, defaultApplication: "dep-1" });
    await bound(store, [
      { applicationId: "dep-2", channelId: "C1", state: "allow" },
    ]);
    const routing = routingOf(store);
    await expect(
      routing.resolve(promptOf({ applicationId: "dep-3" })),
    ).resolves.toMatchObject({ ok: false, refusal: "not-shipped-here" });
    // The thread answered as dep-1 when it was the any-channel agent here.
    await store.putThread({
      ...promptOf(),
      applicationId: "dep-1",
      openedByPrincipalId: "alice",
      sessionId: "S-0",
      updatedAt: new Date(0).toISOString(),
    });
    const refused = await routing.resolve(promptOf());
    expect(refused).toMatchObject({ ok: false, refusal: "not-shipped-here" });
    expect(!refused.ok && refused.message?.text).toContain(
      "Launch Review does not answer in this channel any more",
    );
  });

  it("names the channel's id when no agent was shipped there, so its owner can ship one", async () => {
    const store = await installedStore({
      allow,
      anywhere: null,
      defaultApplication: "dep-1",
    });
    const refused = await routingOf(store).resolve(
      promptOf({ channelId: "C0LAUNCH" }),
    );
    expect(!refused.ok && refused.message?.text).toContain("C0LAUNCH");
    expect(!refused.ok && refused.message?.text).toContain(
      "/docs/agents/channels/slack#ship-an-agent",
    );
  });
});
