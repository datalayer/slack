import { readdirSync, readFileSync } from "node:fs";

import {
  presentationSchema,
  quotaWords,
  renderApproval,
} from "@datalayer/agent-runtimes/lib/portable/hosts";

import type { WebClient } from "@slack/web-api";
import { describe, expect, it, vi } from "vitest";

import { approvalCard } from "../src/approval-card.js";
import { BoltSlackPort } from "../src/bolt.js";
import { homeView } from "../src/home.js";
import { TurnRouting } from "../src/routing.js";
import { asSelf, SELF } from "../src/slack-port.js";
import { MemorySlackStore } from "../src/store.js";
import { CONTRACTS_PATH } from "./support/contracts.js";
import { FakeLinks, FakeSlack, promptOf } from "./support/fakes.js";

/** An approval no renderer of the kit knows: the kit says so in its own sentence. */
const unknownTool = () => ({
  ...presentationSchema.parse(
    (
      JSON.parse(readFileSync(CONTRACTS_PATH, "utf8")) as {
        presentation: { example: unknown };
      }
    ).presentation.example,
  ),
  tool_name: "a_tool_nobody_renders",
});

/**
 * Every app is one a person brought, under its own name: what the service
 * says names the app it is said by — its own bot mention, which Slack shows
 * as the app's name — and never a shared "@Datalayer" app.
 */
const installation = {
  appId: "A1",
  botToken: "xoxb-exercise",
  botUserId: "U0EXERCISE",
  installedBy: "U0EXERCISE",
  scopes: ["chat:write"],
  status: "active" as const,
  teamId: "T1",
  updatedAt: new Date(0).toISOString(),
};

describe("a sentence names the app it is said by", () => {
  it("says no @Datalayer in any sentence of the sources", () => {
    const sources = new URL("../src/", import.meta.url);
    const said: string[] = [];
    for (const name of readdirSync(sources).filter((one) =>
      one.endsWith(".ts"),
    )) {
      const code = readFileSync(new URL(name, sources), "utf8")
        // Comments say what they like.
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const [index, line] of code.split("\n").entries())
        if (line.includes("@Datalayer")) said.push(`${name}:${index + 1}`);
    }
    expect(said).toEqual([]);
  });

  it("asks an unlinked person to connect before asking the app itself", async () => {
    const store = new MemorySlackStore();
    await store.putInstallation(installation);
    const routing = new TurnRouting(
      store,
      new FakeLinks(new Map(), "https://datalayer.ai/hosts/link?code=dlhc_x"),
      "https://datalayer.ai",
      new FakeSlack(),
    );
    const refused = await routing.resolve(promptOf({ userId: "U-nobody" }));
    expect(refused).toMatchObject({ ok: false, refusal: "not-linked" });
    const message = refused.ok ? undefined : refused.message;
    if (!message) throw new Error("nothing was said");
    const prompt = JSON.stringify(message);
    expect(prompt).toContain(`before asking ${SELF}`);
    expect(prompt).not.toContain("@Datalayer");

    // At the port, the app's own bot mention: Slack shows the app's name.
    const postEphemeral = vi.fn(async () => ({ ok: true }));
    const port = new BoltSlackPort(
      { chat: { postEphemeral } } as unknown as WebClient,
      store,
    );
    await port.postPrivate(promptOf(), "U-nobody", message);
    const sent = JSON.stringify(postEphemeral.mock.calls);
    expect(sent).toContain("before asking <@U0EXERCISE>");
    expect(sent).toContain("then mention <@U0EXERCISE> again");
    expect(sent).not.toContain(SELF);
    expect(sent).toContain("xoxb-exercise");
  });

  it("names the app in a thread, a direct message, an update and its Home", async () => {
    const store = new MemorySlackStore();
    await store.putInstallation(installation);
    const postMessage = vi.fn(async () => ({ channel: "D1", ts: "2.0" }));
    const update = vi.fn(async () => ({ ok: true }));
    const port = new BoltSlackPort(
      { chat: { postMessage, update } } as unknown as WebClient,
      store,
    );
    const said = {
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `Ask ${SELF}.` } },
      ],
      text: `Mention ${SELF} again.`,
    };
    await port.postThread(promptOf(), said);
    await port.postDirect(promptOf(), "U1", said);
    await port.updateMessage(promptOf(), "1.0", said);
    for (const call of [...postMessage.mock.calls, ...update.mock.calls]) {
      const sent = JSON.stringify(call);
      expect(sent).toContain("Mention <@U0EXERCISE> again.");
      expect(sent).toContain("Ask <@U0EXERCISE>.");
      expect(sent).not.toContain(SELF);
    }

    const home = JSON.stringify(
      asSelf(
        await homeView(
          store,
          promptOf(),
          "U1",
          "https://datalayer.ai",
          new FakeLinks(),
        ),
        installation.botUserId,
      ),
    );
    expect(home).not.toContain("@Datalayer");
    expect(home).not.toContain(SELF);
  });

  it("has the shared host kit name the app in its own sentences, and leaves an agent's own words", () => {
    const quota = quotaWords(
      { limit: 60, ok: false, resetsAt: new Date(0), scope: "user" },
      "this workspace",
      SELF,
    );
    expect(quota.startsWith(`${SELF} has answered 60 questions`)).toBe(true);
    const unknown = renderApproval(unknownTool(), SELF);
    expect(unknown.reasons.join(" ")).toContain(SELF);
    expect(unknown.reasons.join(" ")).not.toContain("@Datalayer");
    const card = JSON.stringify(
      asSelf(
        approvalCard(unknownTool(), {
          appName: "Desk",
          deploymentUid: "dep-1",
          reviewUrl: "https://datalayer.ai/hosts/open?code=dlho_x",
        }),
        "U0EXERCISE",
      ),
    );
    expect(card).toContain("<@U0EXERCISE> has no way yet to show");
    expect(card).not.toContain("@Datalayer");
    expect(card).not.toContain(SELF);
    expect(card).not.toContain("&lt;@");
    const answer = { text: "Our handle is @Datalayer." };
    expect(asSelf(answer, "U0EXERCISE")).toBe(answer);
  });
});
