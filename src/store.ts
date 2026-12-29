import {
  MemoryQuotaStore,
  type QuotaEntry,
  type QuotaStore,
  type QuotaTake,
} from "@datalayer/agent-runtimes/lib/portable/hosts";

import {
  type AppAllowance,
  type IncomingPrompt,
  type ChannelBinding,
  type EventPolicy,
  type InboundOutcome,
  type InboundRecord,
  type InboundResult,
  type InboundState,
  type SlackDelivery,
  type ThreadTurn,
  type TurnClaim,
  approvalCardKey,
  installationKey,
  threadKey,
  userLinkKey,
  type ApprovalCard,
  type SlackCustomApp,
  type SlackInstallation,
  type SlackInstallationKey,
  type SlackUserLink,
  type ThreadBinding,
  type ThreadKey,
} from "./domain.js";

/** A bot token Slack answered for a refresh token (token rotation, S-102). */
export type RotatedBotToken = Readonly<{
  botToken: string;
  botRefreshToken: string;
  /** UTC seconds. */
  botTokenExpiresAt: number;
  updatedAt: string;
}>;

export interface SlackStore extends QuotaStore {
  /** Claim an event, action or delivery once: `false` when already claimed. */
  claimEvent(eventId: string): Promise<boolean>;
  /** Give a claim back when its work failed, so a retry can claim it again. */
  releaseEvent(eventId: string): Promise<void>;
  /**
   * Record the normalized request hash of an inbound event claimed at
   * ingress (S-004), once: `first` when this records it, `replay` for the
   * same hash again, `conflict` for another hash under the same event id.
   */
  recordInbound(
    eventId: string,
    requestHash: string,
    expiresAt: Date,
  ): Promise<InboundOutcome>;
  /** Say where an inbound event's turn ended, and what answered it; no record, no change. */
  settleInbound(
    eventId: string,
    state: Exclude<InboundState, "claimed">,
    result?: InboundResult,
  ): Promise<void>;
  getInbound(eventId: string): Promise<InboundRecord | undefined>;
  /** Forget the inbound records expired by `now`: how many. */
  purgeInbound(now: Date): Promise<number>;
  deleteInstallation(key: SlackInstallationKey): Promise<void>;
  getApprovalCards(
    key: SlackInstallationKey,
    approvalId: string,
  ): Promise<ApprovalCard[]>;
  getDefaultApplication(key: SlackInstallationKey): Promise<string | undefined>;
  /** The one application answering in any channel the app is invited to, if any. */
  getAnywhereApplication(
    key: SlackInstallationKey,
  ): Promise<string | undefined>;
  getInstallation(
    key: SlackInstallationKey,
  ): Promise<SlackInstallation | undefined>;
  /** A custom app the person brought, by its app id: its signing secret and bot id. */
  getCustomApp(appId: string): Promise<SlackCustomApp | undefined>;
  putCustomApp(app: SlackCustomApp): Promise<void>;
  listCustomApps(): Promise<SlackCustomApp[]>;
  deleteCustomApp(appId: string): Promise<void>;
  /** The active installation bound to a Datalayer host installation. */
  getInstallationByHostUid(
    hostUid: string,
  ): Promise<SlackInstallation | undefined>;
  getThread(key: ThreadKey): Promise<ThreadBinding | undefined>;
  getUserLink(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<SlackUserLink | undefined>;
  /** Every active installation that holds a host key: what the outbox poller reads. */
  listBoundInstallations(): Promise<SlackInstallation[]>;
  putApprovalCard(card: ApprovalCard): Promise<void>;
  /**
   * Keep an installation. Its Datalayer host fields are kept as they were
   * when the value leaves them out: a Slack reinstall without a bind code
   * never forgets the workspace's host key.
   */
  putInstallation(installation: SlackInstallation): Promise<void>;
  /**
   * Keep a refreshed bot token on an active installation only: `false` when
   * the workspace is gone or disconnected, which a refresh never revives.
   */
  rotateBotToken(
    key: SlackInstallationKey,
    rotated: RotatedBotToken,
  ): Promise<boolean>;
  putThread(binding: ThreadBinding): Promise<void>;
  putUserLink(link: SlackUserLink): Promise<void>;
  /** Keep the default application Datalayer answered; none: forgotten (a direct message then has no agent). */
  setDefaultApplication(
    key: SlackInstallationKey,
    applicationId: string | undefined,
  ): Promise<void>;
  /** Keep the any-channel application Datalayer answered; none: forgotten. */
  setAnywhereApplication(
    key: SlackInstallationKey,
    applicationId: string | undefined,
  ): Promise<void>;

  /** The applications the installation allows, as last read from Datalayer. */
  getAllowances(key: SlackInstallationKey): Promise<AppAllowance[]>;
  /** Replace them all: what Datalayer answered now (an application no longer allowed is gone). */
  putAllowances(
    key: SlackInstallationKey,
    allowances: readonly AppAllowance[],
  ): Promise<void>;
  getChannelBinding(
    key: SlackInstallationKey,
    channelId: string,
  ): Promise<ChannelBinding | undefined>;
  /** A person's own quiet or noisy choice (S-308), when they made one. */
  getEventPolicy(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<EventPolicy | undefined>;
  putEventPolicy(
    key: SlackInstallationKey,
    slackUserId: string,
    events: EventPolicy,
  ): Promise<void>;
  /**
   * Replace the installation's channel rules with Datalayer's set (S-403):
   * a rule Datalayer dropped is gone here too.
   */
  putChannelBindings(
    key: SlackInstallationKey,
    bindings: readonly ChannelBinding[],
  ): Promise<void>;
  getDelivery(
    key: SlackInstallationKey,
    deliveryId: string,
  ): Promise<SlackDelivery | undefined>;
  putDelivery(delivery: SlackDelivery): Promise<void>;
  /** A binding the thread had before an explicit switch or start over: kept, never reused. */
  archiveThread(binding: ThreadBinding, reason: string): Promise<void>;
  getArchivedThreads(key: ThreadKey): Promise<ThreadBinding[]>;
  /**
   * Begin the thread's turn for one Slack event, atomically: `busy` while
   * another event's turn runs (and is younger than `staleAfterMs`),
   * `resumed` for the same event again (a redelivery after a crash).
   */
  beginTurn(
    key: ThreadKey,
    eventId: string,
    now: Date,
    staleAfterMs: number,
  ): Promise<TurnClaim>;
  updateTurn(
    key: ThreadKey,
    eventId: string,
    patch: Partial<
      Pick<ThreadTurn, "heartbeatAt" | "messageTs" | "runId" | "sessionId">
    >,
  ): Promise<void>;
  /**
   * Mark (or, with no member, unmark) who stopped the thread's running turn
   * for this event (S-205); a later event's turn starts unmarked.
   */
  markStopped(
    key: ThreadKey,
    eventId: string,
    slackUserId: string | undefined,
  ): Promise<void>;
  endTurn(key: ThreadKey, eventId: string): Promise<void>;
  getTurn(key: ThreadKey): Promise<ThreadTurn | undefined>;
  /** Forget a thread's binding: after it was archived (start over, another application). */
  deleteThread(key: ThreadKey): Promise<void>;
  /** The application the thread's next session opens with, chosen explicitly (S-208). */
  setNextApplication(key: ThreadKey, applicationId: string): Promise<void>;
  getNextApplication(key: ThreadKey): Promise<string | undefined>;
  clearNextApplication(key: ThreadKey): Promise<void>;
  /** Keep a prompt that waits for its person to choose an application. */
  holdPrompt(prompt: IncomingPrompt): Promise<void>;
  /** Take it back, once, for the same person only. */
  takeHeldPrompt(
    key: SlackInstallationKey,
    eventId: string,
    slackUserId: string,
  ): Promise<IncomingPrompt | undefined>;
}

/** Whether a running turn has gone quiet long enough to be taken over. */
/** When a turn was last seen alive: its worker's last heartbeat, else its start (S-207). */
export function turnAliveAt(turn: ThreadTurn): number {
  return new Date(turn.heartbeatAt ?? turn.startedAt).getTime();
}

export function turnIsStale(
  turn: ThreadTurn,
  now: Date,
  staleAfterMs: number,
): boolean {
  return now.getTime() - turnAliveAt(turn) > staleAfterMs;
}

/** Development and test store. Production configuration rejects it. */
export class MemorySlackStore implements SlackStore {
  readonly #applications = new Map<string, string>();
  readonly #anywhere = new Map<string, string>();
  readonly #cards = new Map<string, ApprovalCard[]>();
  readonly #events = new Set<string>();
  readonly #installations = new Map<string, SlackInstallation>();
  readonly #customApps = new Map<string, SlackCustomApp>();
  readonly #links = new Map<string, SlackUserLink>();
  readonly #threads = new Map<string, ThreadBinding>();
  readonly #allowances = new Map<string, AppAllowance[]>();
  readonly #channels = new Map<string, ChannelBinding>();
  readonly #policies = new Map<string, EventPolicy>();
  readonly #deliveries = new Map<string, SlackDelivery>();
  readonly #archived = new Map<string, ThreadBinding[]>();
  readonly #turns = new Map<string, ThreadTurn>();
  readonly #finished = new Set<string>();
  readonly #inbound = new Map<string, InboundRecord>();
  readonly #held = new Map<string, IncomingPrompt>();
  readonly #next = new Map<string, string>();
  readonly #quotas = new MemoryQuotaStore();

  async claimEvent(eventId: string): Promise<boolean> {
    if (this.#events.has(eventId)) return false;
    this.#events.add(eventId);
    return true;
  }

  async releaseEvent(eventId: string): Promise<void> {
    this.#events.delete(eventId);
  }

  async recordInbound(
    eventId: string,
    requestHash: string,
    expiresAt: Date,
  ): Promise<InboundOutcome> {
    const known = this.#inbound.get(eventId);
    if (!known) {
      this.#inbound.set(eventId, {
        eventId,
        expiresAt: expiresAt.toISOString(),
        requestHash,
        state: "claimed",
      });
      return "first";
    }
    return known.requestHash === requestHash ? "replay" : "conflict";
  }

  async settleInbound(
    eventId: string,
    state: Exclude<InboundState, "claimed">,
    result?: InboundResult,
  ): Promise<void> {
    const known = this.#inbound.get(eventId);
    if (known) this.#inbound.set(eventId, { ...known, result, state });
  }

  async getInbound(eventId: string): Promise<InboundRecord | undefined> {
    return this.#inbound.get(eventId);
  }

  async purgeInbound(now: Date): Promise<number> {
    let purged = 0;
    for (const [eventId, record] of this.#inbound)
      if (new Date(record.expiresAt).getTime() <= now.getTime()) {
        this.#inbound.delete(eventId);
        purged += 1;
      }
    return purged;
  }

  async deleteInstallation(key: SlackInstallationKey): Promise<void> {
    const prefix = `${installationKey(key)}:`;
    this.#installations.delete(installationKey(key));
    this.#applications.delete(installationKey(key));
    this.#anywhere.delete(installationKey(key));
    this.#allowances.delete(installationKey(key));
    for (const map of [
      this.#links,
      this.#threads,
      this.#cards,
      this.#channels,
      this.#policies,
      this.#deliveries,
      this.#archived,
      this.#turns,
      this.#held,
      this.#next,
    ])
      for (const entry of map.keys())
        if (entry.startsWith(prefix)) map.delete(entry);
  }

  async getApprovalCards(
    key: SlackInstallationKey,
    approvalId: string,
  ): Promise<ApprovalCard[]> {
    return [...(this.#cards.get(approvalCardKey(key, approvalId)) ?? [])];
  }

  async getDefaultApplication(
    key: SlackInstallationKey,
  ): Promise<string | undefined> {
    return this.#applications.get(installationKey(key));
  }

  async getAnywhereApplication(
    key: SlackInstallationKey,
  ): Promise<string | undefined> {
    return this.#anywhere.get(installationKey(key));
  }

  async getInstallation(
    key: SlackInstallationKey,
  ): Promise<SlackInstallation | undefined> {
    return this.#installations.get(installationKey(key));
  }

  async getCustomApp(appId: string): Promise<SlackCustomApp | undefined> {
    return this.#customApps.get(appId);
  }

  async putCustomApp(app: SlackCustomApp): Promise<void> {
    this.#customApps.set(app.appId, app);
  }

  async listCustomApps(): Promise<SlackCustomApp[]> {
    return [...this.#customApps.values()];
  }

  async deleteCustomApp(appId: string): Promise<void> {
    this.#customApps.delete(appId);
  }

  async getInstallationByHostUid(
    hostUid: string,
  ): Promise<SlackInstallation | undefined> {
    return [...this.#installations.values()].find(
      (installation) =>
        installation.datalayerHostUid === hostUid &&
        installation.status === "active",
    );
  }

  async getThread(key: ThreadKey): Promise<ThreadBinding | undefined> {
    return this.#threads.get(threadKey(key));
  }

  async getUserLink(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<SlackUserLink | undefined> {
    return this.#links.get(userLinkKey(key, slackUserId));
  }

  async listBoundInstallations(): Promise<SlackInstallation[]> {
    return [...this.#installations.values()].filter(
      (installation) =>
        installation.status === "active" && installation.datalayerHostKey,
    );
  }

  async putApprovalCard(card: ApprovalCard): Promise<void> {
    const key = approvalCardKey(card, card.approvalId);
    const cards = (this.#cards.get(key) ?? []).filter(
      (one) =>
        one.channelId !== card.channelId || one.messageTs !== card.messageTs,
    );
    this.#cards.set(key, [...cards, card]);
  }

  async putInstallation(installation: SlackInstallation): Promise<void> {
    const before = this.#installations.get(installationKey(installation));
    this.#installations.set(installationKey(installation), {
      ...installation,
      datalayerHostUid:
        installation.datalayerHostUid ?? before?.datalayerHostUid,
      datalayerHostKey:
        installation.datalayerHostKey ?? before?.datalayerHostKey,
      deliverySecret: installation.deliverySecret ?? before?.deliverySecret,
      // The key and version go with the secret they describe.
      deliveryKey: installation.deliverySecret
        ? installation.deliveryKey
        : before?.deliveryKey,
      deliveryVersion: installation.deliverySecret
        ? installation.deliveryVersion
        : before?.deliveryVersion,
    });
  }

  async rotateBotToken(
    key: SlackInstallationKey,
    rotated: RotatedBotToken,
  ): Promise<boolean> {
    const before = this.#installations.get(installationKey(key));
    if (!before || before.status !== "active") return false;
    this.#installations.set(installationKey(key), { ...before, ...rotated });
    return true;
  }

  async putThread(binding: ThreadBinding): Promise<void> {
    this.#threads.set(threadKey(binding), binding);
  }

  async putUserLink(link: SlackUserLink): Promise<void> {
    this.#links.set(userLinkKey(link, link.slackUserId), link);
  }

  async setDefaultApplication(
    key: SlackInstallationKey,
    applicationId: string | undefined,
  ): Promise<void> {
    if (applicationId) this.#applications.set(installationKey(key), applicationId);
    else this.#applications.delete(installationKey(key));
  }

  async setAnywhereApplication(
    key: SlackInstallationKey,
    applicationId: string | undefined,
  ): Promise<void> {
    if (applicationId) this.#anywhere.set(installationKey(key), applicationId);
    else this.#anywhere.delete(installationKey(key));
  }

  async getAllowances(key: SlackInstallationKey): Promise<AppAllowance[]> {
    return [...(this.#allowances.get(installationKey(key)) ?? [])];
  }

  async putAllowances(
    key: SlackInstallationKey,
    allowances: readonly AppAllowance[],
  ): Promise<void> {
    this.#allowances.set(installationKey(key), [...allowances]);
  }

  async getChannelBinding(
    key: SlackInstallationKey,
    channelId: string,
  ): Promise<ChannelBinding | undefined> {
    return this.#channels.get(`${installationKey(key)}:${channelId}`);
  }

  async getEventPolicy(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<EventPolicy | undefined> {
    return this.#policies.get(`${installationKey(key)}:${slackUserId}`);
  }

  async putEventPolicy(
    key: SlackInstallationKey,
    slackUserId: string,
    events: EventPolicy,
  ): Promise<void> {
    this.#policies.set(`${installationKey(key)}:${slackUserId}`, events);
  }

  async putChannelBindings(
    key: SlackInstallationKey,
    bindings: readonly ChannelBinding[],
  ): Promise<void> {
    const prefix = `${installationKey(key)}:`;
    for (const kept of [...this.#channels.keys()])
      if (kept.startsWith(prefix)) this.#channels.delete(kept);
    for (const binding of bindings)
      this.#channels.set(`${prefix}${binding.channelId}`, {
        ...binding,
        appId: key.appId,
        enterpriseId: key.enterpriseId,
        teamId: key.teamId,
      });
  }

  async getDelivery(
    key: SlackInstallationKey,
    deliveryId: string,
  ): Promise<SlackDelivery | undefined> {
    return this.#deliveries.get(`${installationKey(key)}:${deliveryId}`);
  }

  async putDelivery(delivery: SlackDelivery): Promise<void> {
    this.#deliveries.set(
      `${installationKey(delivery)}:${delivery.deliveryId}`,
      delivery,
    );
  }

  async archiveThread(binding: ThreadBinding): Promise<void> {
    const key = threadKey(binding);
    this.#archived.set(key, [...(this.#archived.get(key) ?? []), binding]);
  }

  async getArchivedThreads(key: ThreadKey): Promise<ThreadBinding[]> {
    return [...(this.#archived.get(threadKey(key)) ?? [])];
  }

  async beginTurn(
    key: ThreadKey,
    eventId: string,
    now: Date,
    staleAfterMs: number,
  ): Promise<TurnClaim> {
    const current = this.#turns.get(threadKey(key));
    if (this.#finished.has(`${threadKey(key)}:${eventId}`))
      return {
        outcome: "done",
        turn:
          current?.eventId === eventId
            ? current
            : { ...key, eventId, startedAt: now.toISOString(), state: "done" },
      };
    if (current?.eventId === eventId)
      return current.state === "running"
        ? { outcome: "resumed", turn: current }
        : { outcome: "done", turn: current };
    if (
      current?.state === "running" &&
      !turnIsStale(current, now, staleAfterMs)
    )
      return { outcome: "busy", turn: current };
    const turn: ThreadTurn = {
      appId: key.appId,
      channelId: key.channelId,
      enterpriseId: key.enterpriseId,
      eventId,
      startedAt: now.toISOString(),
      state: "running",
      teamId: key.teamId,
      threadTs: key.threadTs,
    };
    this.#turns.set(threadKey(key), turn);
    return { outcome: "started", turn };
  }

  async updateTurn(
    key: ThreadKey,
    eventId: string,
    patch: Partial<
      Pick<ThreadTurn, "heartbeatAt" | "messageTs" | "runId" | "sessionId">
    >,
  ): Promise<void> {
    const current = this.#turns.get(threadKey(key));
    if (current?.eventId === eventId)
      this.#turns.set(threadKey(key), { ...current, ...patch });
  }

  async markStopped(
    key: ThreadKey,
    eventId: string,
    slackUserId: string | undefined,
  ): Promise<void> {
    const current = this.#turns.get(threadKey(key));
    if (current?.eventId === eventId)
      this.#turns.set(threadKey(key), { ...current, stoppedBy: slackUserId });
  }

  async endTurn(key: ThreadKey, eventId: string): Promise<void> {
    this.#finished.add(`${threadKey(key)}:${eventId}`);
    const current = this.#turns.get(threadKey(key));
    if (current?.eventId === eventId)
      this.#turns.set(threadKey(key), { ...current, state: "done" });
  }

  async getTurn(key: ThreadKey): Promise<ThreadTurn | undefined> {
    return this.#turns.get(threadKey(key));
  }

  async holdPrompt(prompt: IncomingPrompt): Promise<void> {
    this.#held.set(`${installationKey(prompt)}:${prompt.eventId}`, prompt);
  }

  async takeHeldPrompt(
    key: SlackInstallationKey,
    eventId: string,
    slackUserId: string,
  ): Promise<IncomingPrompt | undefined> {
    const id = `${installationKey(key)}:${eventId}`;
    const held = this.#held.get(id);
    if (!held || held.userId !== slackUserId) return undefined;
    this.#held.delete(id);
    return held;
  }

  async deleteThread(key: ThreadKey): Promise<void> {
    this.#threads.delete(threadKey(key));
  }

  async setNextApplication(
    key: ThreadKey,
    applicationId: string,
  ): Promise<void> {
    this.#next.set(threadKey(key), applicationId);
  }

  async getNextApplication(key: ThreadKey): Promise<string | undefined> {
    return this.#next.get(threadKey(key));
  }

  async clearNextApplication(key: ThreadKey): Promise<void> {
    this.#next.delete(threadKey(key));
  }

  async takeQuota(
    entries: readonly QuotaEntry[],
    period: string,
  ): Promise<QuotaTake> {
    return this.#quotas.takeQuota(entries, period);
  }

  async quotaUsed(key: string, period: string): Promise<number> {
    return this.#quotas.quotaUsed(key, period);
  }
}
