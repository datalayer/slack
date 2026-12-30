import {
  DEFAULT_QUOTAS,
  HostRefusedError,
  Logger,
  noTracer,
  quotaEntries,
  quotaWords,
  resetOf,
  systemClock,
  windowOf,
  type AgentClient,
  type Clock,
  type QuotaLimits,
  type Tracer,
} from "@datalayer/agent-runtimes/lib/portable/hosts";

import { StoreLinks, type AccountLinks } from "./host-installations.js";
import type {
  IncomingPrompt,
  SlackInstallationKey,
  ThreadKey,
  TurnRequest,
} from "./domain.js";
import { LOG_SALT, traceAttributes } from "./observability.js";
import { openValueOf, STOP_ACTION, stripAppMention } from "./presentation.js";
import { retryingSlackPort, SlackRateLimiter } from "./rate-limit.js";
import { TurnRenderer } from "./render.js";
import { TurnRouting, type Refusal, type Resolved } from "./routing.js";
import {
  linkNotice,
  type LinkedChannel,
  type SessionChannelSource,
} from "./session-channels.js";
import {
  isDirectChannel,
  SELF,
  selfNamed,
  type SlackMessage,
  type SlackPort,
} from "./slack-port.js";
import { turnAliveAt, type SlackStore } from "./store.js";

/** A running turn that said nothing for this long may be taken over (a crashed worker). */
export const TURN_STALE_AFTER_MS = 15 * 60 * 1000;

/**
 * A running turn of the same event is resumed only once it is older than the
 * queue's lease (`solr/queue.ts`, five minutes): before that, its worker
 * may still be alive, and the job is a duplicate in flight.
 */
export const RESUME_AFTER_MS = 5 * 60 * 1000;
/**
 * How often the worker answering a turn says it is alive (S-207): well
 * within `RESUME_AFTER_MS` and `TURN_STALE_AFTER_MS`, so a long turn is never
 * resumed by a redelivery nor taken over by a new prompt while it runs.
 */
export const TURN_HEARTBEAT_MS = 60 * 1000;

/** Slack's answer when the person is gone from the workspace: their link ends (S-103). */
export const GONE_USER_ERRORS = new Set([
  "user_not_found",
  "user_disabled",
  "account_inactive",
]);

/**
 * What the Stop button carries: the session, the run it names and the event
 * that began it. The busy notice's Stop (S-206) also names its thread
 * (`c`, `t`), as the selector does: it is sent privately, and its own
 * message is no message of the thread's.
 */
export type StopValue = Readonly<{
  s: string;
  r?: string;
  e: string;
  c?: string;
  t?: string;
}>;

/** What the busy notice says (S-206): with a Stop on it while the running answer has a session. */
export function busyNotice(
  thread: ThreadKey,
  running: Readonly<{ eventId: string; runId?: string; sessionId?: string }>,
): SlackMessage {
  if (!running.sessionId)
    return {
      text: `${SELF} is still answering in this thread. Wait for its answer, then ask again.`,
    };
  const text = `${SELF} is still answering in this thread. Wait for its answer, or stop it here, then ask again.`;
  return {
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: STOP_ACTION,
            style: "danger",
            text: { type: "plain_text", text: "Stop" },
            value: JSON.stringify({
              c: thread.channelId,
              e: running.eventId,
              r: running.runId,
              s: running.sessionId,
              t: thread.threadTs,
            } satisfies StopValue),
            accessibility_label: "Stop the answer being written in this thread",
          },
        ],
      },
    ],
    text,
  };
}

export type ServiceOptions = Readonly<{
  clock?: Clock;
  limiter?: SlackRateLimiter;
  logger?: Logger;
  cadenceMs?: number;
  staleAfterMs?: number;
  resumeAfterMs?: number;
  /** Questions an hour per person, workspace, organization and application (S-404). */
  quotas?: QuotaLimits;
  /** quiet (one status line) or noisy (every tool listed) answers (S-308). */
  events?: "quiet" | "noisy";
  /** How often a running turn's heartbeat is written (`TURN_HEARTBEAT_MS`). */
  heartbeatMs?: number;
  /** A span per turn (S-101): its session, and its run once the stream names it. */
  tracer?: Tracer;
  /**
   * Whether a Slack channel is a session's: a mention there is a turn of
   * that session, said by its Slack author. Without it, no channel is.
   */
  channels?: SessionChannelSource;
}>;

function slackErrorOf(error: unknown): string | undefined {
  const data = (error as { data?: { error?: unknown } } | undefined)?.data;
  return typeof data?.error === "string" ? data.error : undefined;
}

/**
 * The turn worker (S-202 to S-207): resolve who asks and
 * which application answers; one turn at a time per thread (a second prompt
 * is refused privately while one runs); the session created or resumed with
 * the speaker and Slack provenance, idempotent by the Slack event id; its
 * semantic events rendered at a bounded cadence; a redelivery after a crash
 * resumes the same message, and Datalayer replays rather than runs again.
 */
export class SlackAgentService {
  readonly routing: TurnRouting;
  readonly limiter: SlackRateLimiter;
  readonly logger: Logger;
  /** Slack, every call waiting out a 429 (S-206): what all but a turn's answer posts through. */
  readonly slack: SlackPort;
  /** Slack as given: a turn's renderer paces and retries its own calls on it. */
  readonly #paced: SlackPort;
  readonly #clock: Clock;

  constructor(
    readonly store: SlackStore,
    readonly agents: AgentClient<ThreadKey>,
    slack: SlackPort,
    readonly webUrl: string,
    /** Who is linked, and how one connects: Datalayer's record, through the host key. */
    readonly links: AccountLinks = new StoreLinks(store),
    readonly options: ServiceOptions = {},
  ) {
    this.#clock = options.clock ?? systemClock;
    this.limiter = options.limiter ?? new SlackRateLimiter(this.#clock);
    this.#paced = slack;
    this.slack = retryingSlackPort(slack, this.limiter);
    this.logger = options.logger ?? new Logger(undefined, undefined, LOG_SALT);
    this.routing = new TurnRouting(store, links, webUrl, this.slack);
  }

  /** Say something to one person only; a person gone from Slack is unlinked (fail closed). */
  async privately(
    key: SlackInstallationKey | ThreadKey,
    userId: string,
    message: SlackMessage,
  ): Promise<void> {
    try {
      await this.slack.postPrivate(key, userId, message);
    } catch (error) {
      const code = slackErrorOf(error);
      if (!code || !GONE_USER_ERRORS.has(code)) throw error;
      await this.links.unlink?.(key, userId);
      this.logger.audit("identity.unlinked", {
        installation: `${key.appId}:${key.enterpriseId ?? "-"}:${key.teamId}`,
        reason: code,
        user: userId,
      });
    }
  }

  async #refused(
    prompt: IncomingPrompt,
    refusal: Refusal | "busy" | "empty" | "quota" | "channel",
  ): Promise<void> {
    this.logger.audit("identity.refused", {
      installation: `${prompt.appId}:${prompt.enterpriseId ?? "-"}:${prompt.teamId}`,
      reason: refusal,
      user: prompt.userId,
    });
    // The event's idempotency record says it was answered with a refusal (S-004).
    await this.store.settleInbound(prompt.eventId, "refused");
  }

  async handlePrompt(
    prompt: IncomingPrompt,
    botUserId?: string,
  ): Promise<void> {
    // A session's channel first: its mention is a turn of that session, and
    // its author needs no Datalayer account.
    if (await this.#channelTurn(prompt, botUserId)) return;
    // Datalayer's rules for this installation, read again now (S-403): a
    // channel turned off, a rule removed or changed holds at this mention,
    // not only once App Home is opened. A refusal there is the exchange's to
    // say; anything else fails the job, which is retried.
    await this.links.refreshAllowances?.(prompt).catch((error: unknown) => {
      if (error instanceof HostRefusedError && error.status < 500) return;
      throw error;
    });
    const resolution = await this.routing.resolve(prompt);
    if (!resolution.ok) {
      if (resolution.refusal === "not-installed") {
        await this.store.settleInbound(prompt.eventId, "refused");
        return; // late work is dropped
      }
      if (resolution.refusal === "deactivated") {
        // Slack says the person is deactivated: their link ends (S-103).
        await this.links.unlink?.(prompt, prompt.userId);
        this.logger.audit("identity.unlinked", {
          installation: `${prompt.appId}:${prompt.enterpriseId ?? "-"}:${prompt.teamId}`,
          reason: "deleted",
          user: prompt.userId,
        });
      }
      if (resolution.refusal === "no-application" && resolution.message?.blocks)
        await this.store.holdPrompt(prompt);
      await this.#refused(prompt, resolution.refusal);
      if (resolution.message)
        await this.privately(prompt, prompt.userId, resolution.message);
      return;
    }
    const { resolved } = resolution;

    const text = stripAppMention(prompt.text, botUserId);
    if (!text) {
      await this.store.settleInbound(prompt.eventId, "refused");
      await this.privately(prompt, prompt.userId, {
        text: `Add a question after ${SELF}.`,
      });
      return;
    }

    const now = new Date(this.#clock.now());
    const claim = await this.#claim(prompt, resolved.applicationId, now);
    if (!claim) return;

    const request: TurnRequest = {
      applicationId: resolved.applicationId,
      externalEventId: prompt.eventId,
      externalUserId: prompt.userId,
      principalId: resolved.principalId,
      prompt: text,
      provenance: {
        appId: prompt.appId,
        channelId: prompt.channelId,
        enterpriseId: prompt.enterpriseId,
        teamId: prompt.teamId,
        threadTs: prompt.threadTs,
      },
      // The thread's session, kept on its binding; without one (a first
      // question, or the first after Start over or a switch) the runtime
      // mints a new one, kept below from the turn.
      sessionId: resolved.binding?.sessionId,
    };

    let turn;
    try {
      // The exchange is the authorization: the linked person may open this
      // application, now. A resumed turn sends the same event id: Datalayer
      // answers the original turn and runs nothing again.
      turn = await this.agents.startTurn(request);
    } catch (error) {
      await this.store.endTurn(prompt, prompt.eventId);
      if (error instanceof HostRefusedError && error.status < 500) {
        await this.#refused(prompt, "no-access");
        await this.privately(prompt, prompt.userId, {
          text: `Datalayer did not let this turn start: ${error.detail} Read ${this.webUrl}/docs/agents/channels/slack#troubleshooting`,
        });
        return;
      }
      await this.store.settleInbound(prompt.eventId, "failed");
      throw error;
    }

    await this.#answer(prompt, claim, turn, request, now, resolved);
  }

  /**
   * The thread's turn claimed for this event, and its quotas taken: nothing
   * when the event was answered already, is being answered, or was refused
   * (said privately here).
   */
  async #claim(
    prompt: IncomingPrompt,
    applicationId: string,
    now: Date,
  ): Promise<Awaited<ReturnType<SlackStore["beginTurn"]>> | undefined> {
    const claim = await this.store.beginTurn(
      prompt,
      prompt.eventId,
      now,
      this.options.staleAfterMs ?? TURN_STALE_AFTER_MS,
    );
    if (claim.outcome === "done") return undefined; // a duplicate of an answered event
    if (
      claim.outcome === "resumed" &&
      now.getTime() - turnAliveAt(claim.turn) <
        (this.options.resumeAfterMs ?? RESUME_AFTER_MS)
    )
      return undefined; // the same event, its worker still answering (its heartbeat is recent)
    if (claim.outcome === "busy") {
      await this.#refused(prompt, "busy");
      await this.privately(
        prompt,
        prompt.userId,
        busyNotice(prompt, claim.turn),
      );
      return undefined;
    }

    // Quotas before any costly work; a resumed turn was counted already.
    if (claim.outcome === "started") {
      const installation = await this.store.getInstallation(prompt);
      const limits = this.options.quotas ?? DEFAULT_QUOTAS;
      const taken = await this.store.takeQuota(
        quotaEntries(
          limits,
          {
            applicationId,
            externalUserId: prompt.userId,
            installation: `${prompt.appId}:${prompt.enterpriseId ?? "-"}:${prompt.teamId}`,
            organizationId: installation?.datalayerOrganizationId,
          },
          // The keys Slack's counts were kept under (`workspace:<id>`).
          "workspace",
        ),
        windowOf(now),
      );
      if (!taken.ok) {
        await this.store.endTurn(prompt, prompt.eventId);
        await this.#refused(prompt, "quota");
        await this.privately(prompt, prompt.userId, {
          text: selfNamed(
            quotaWords(
              {
                limit: taken.entry.limit,
                ok: false,
                resetsAt: resetOf(now),
                scope: taken.entry.scope,
              },
              "this workspace",
            ),
          ),
        });
        return undefined;
      }
    }
    return claim;
  }

  /**
   * The turn's answer rendered into its thread. With `resolved` the thread
   * is bound to its application's session; a turn of a session's channel
   * binds nothing: the channel is asked of Datalayer at each mention.
   */
  async #answer(
    prompt: IncomingPrompt,
    claim: Awaited<ReturnType<SlackStore["beginTurn"]>>,
    turn: Awaited<ReturnType<AgentClient<ThreadKey>["startTurn"]>>,
    request: TurnRequest,
    now: Date,
    resolved?: Resolved,
  ): Promise<void> {
    const renderer = new TurnRenderer(this.#paced, this.limiter, prompt, {
      askValue: prompt.eventId,
      cadenceMs: this.options.cadenceMs,
      // The person's own choice first, then the service's default (S-308).
      events:
        (await this.store.getEventPolicy(prompt, prompt.userId)) ??
        this.options.events,
      clock: this.#clock,
      messageTs: claim.turn.messageTs,
      // *Open in Datalayer* mints a one-use handoff on each press, for this
      // conversation's person only (S-306): no link is made at turn start.
      openValue: openValueOf(turn.sessionId, prompt.userId),
      recipientUserId: prompt.userId,
    });
    const stopValue = (runId?: string): string =>
      JSON.stringify({
        e: prompt.eventId,
        r: runId,
        s: turn.sessionId,
      } satisfies StopValue);
    renderer.stopValue = stopValue();

    // While this worker answers, it says so every minute (S-207): on real
    // time, unref'd, and stopped with the turn.
    const heartbeat = setInterval(() => {
      void this.store
        .updateTurn(prompt, prompt.eventId, {
          heartbeatAt: new Date(this.#clock.now()).toISOString(),
        })
        .catch((error: unknown) =>
          this.logger.warn("turn.heartbeat_failed", {
            error_name: error instanceof Error ? error.name : "unknown",
          }),
        );
    }, this.options.heartbeatMs ?? TURN_HEARTBEAT_MS);
    heartbeat.unref();

    // The turn's span (S-101): its conversation's pseudonyms, its session,
    // and its run once the stream names it (read when the span ends).
    const spanned: Record<string, string> = {
      ...traceAttributes(prompt),
      "datalayer.session": turn.sessionId,
    };
    // Where the event's turn ended, and what answered it (S-004).
    let messageTs: string | undefined;
    let settled: "answered" | "failed" = "failed";
    await (this.options.tracer ?? noTracer).span(
      "slack.turn",
      spanned,
      async () => {
        try {
          const begun = await renderer.begin();
          messageTs = begun;
          await this.store.updateTurn(prompt, prompt.eventId, {
            messageTs: begun,
            sessionId: turn.sessionId,
          });
          const binding = resolved && {
            ...request.provenance,
            applicationId: resolved.applicationId,
            lastEventId: prompt.eventId,
            lastRunId: resolved.binding?.lastRunId,
            openedByPrincipalId:
              resolved.binding?.openedByPrincipalId ?? resolved.principalId,
            // Until the turn finishes, its status message waits for an answer: a
            // turn paused on an approval is finished by `turn.completed`.
            pendingMessageTs: begun,
            sessionId: turn.sessionId,
            updatedAt: now.toISOString(),
            visibility: resolved.visibility,
          };
          if (binding) {
            await this.store.putThread(binding);
            await this.store.clearNextApplication(prompt);
          }

          for await (const event of turn.updates) {
            if (turn.run.id && renderer.runId !== turn.run.id) {
              renderer.runId = turn.run.id;
              spanned["datalayer.turn"] = turn.run.id;
              renderer.stopValue = stopValue(turn.run.id);
              await this.store.updateTurn(prompt, prompt.eventId, {
                runId: turn.run.id,
              });
            }
            await renderer.apply(event);
          }
          // A stopped session's stream just ends (S-205): the Stop, pressed in
          // any worker, left its mark on the turn, and the answer says who.
          if (!renderer.presentation.ended) {
            const ended = await this.store.getTurn(prompt);
            if (ended?.eventId === prompt.eventId && ended.stoppedBy) {
              renderer.stoppedBy = ended.stoppedBy;
              await renderer.apply({ kind: "stop" });
            }
          }
          await renderer.finish();
          if (binding)
            await this.store.putThread({
              ...binding,
              lastRunId: turn.run.id ?? binding.lastRunId,
              pendingMessageTs: renderer.presentation.ended
                ? undefined
                : binding.pendingMessageTs,
              updatedAt: new Date(this.#clock.now()).toISOString(),
            });
          settled = "answered";
        } catch (error) {
          this.logger.warn("turn.interrupted", {
            error_name: error instanceof Error ? error.name : "unknown",
          });
          await renderer.apply({
            kind: "error",
            message: "The connection to Datalayer was interrupted.",
          });
          await renderer.finish().catch(() => undefined);
        } finally {
          clearInterval(heartbeat);
          await this.store.endTurn(prompt, prompt.eventId);
        }
      },
    );
    await this.store.settleInbound(prompt.eventId, settled, {
      messageTs,
      sessionId: turn.sessionId,
      turnId: turn.run.id,
    });
  }

  /**
   * A mention in a channel a session declared: a turn of that session, said
   * by its Slack author. Answers whether the mention was handled here; a
   * channel no session declared is left to the application flow. A guest, a
   * person of another organization or a deactivated member is left to it
   * too, where they are refused.
   */
  async #channelTurn(
    prompt: IncomingPrompt,
    botUserId?: string,
  ): Promise<boolean> {
    const channels = this.options.channels;
    if (!channels || isDirectChannel(prompt.channelId)) return false;
    // Slack Connect, a shared channel, a speaker of another workspace: who
    // writes is not this workspace's to vouch for. Left to the application
    // flow, which refuses them.
    if (
      prompt.isExtShared ||
      (prompt.userTeamId &&
        prompt.userTeamId !== prompt.teamId &&
        prompt.enterpriseId === undefined)
    )
      return false;
    const installation = await this.store.getInstallation(prompt);
    if (!installation || installation.status !== "active") return false;
    const member = await this.slack.memberOf(prompt, prompt.userId);
    if (member.guest || member.external || member.deactivated) return false;
    let linked: LinkedChannel | undefined;
    try {
      linked = await channels.of(prompt, prompt.channelId, {
        id: prompt.userId,
        name: member.name,
      });
    } catch (error) {
      // The channel is a session's, and Datalayer refuses it now (a paused
      // session, an agent that is not running): said privately, and nothing
      // is asked of another agent in its place.
      if (!(error instanceof HostRefusedError) || error.status >= 500)
        throw error;
      await this.#refused(prompt, "channel");
      await this.privately(prompt, prompt.userId, {
        text: `Datalayer did not let this message into the channel's session: ${error.detail}`,
      });
      return true;
    }
    if (!linked) return false;

    const text = stripAppMention(prompt.text, botUserId);
    if (!text) {
      await this.store.settleInbound(prompt.eventId, "refused");
      await this.privately(prompt, prompt.userId, {
        text: `Add a question after ${SELF}.`,
      });
      return true;
    }
    const now = new Date(this.#clock.now());
    const claim = await this.#claim(prompt, linked.address, now);
    if (!claim) return true;
    const request: TurnRequest = {
      applicationId: linked.address,
      externalEventId: prompt.eventId,
      externalUserId: prompt.userId,
      // No Datalayer account speaks: the channel credential names the author.
      principalId: "",
      prompt: text,
      provenance: {
        appId: prompt.appId,
        channelId: prompt.channelId,
        enterpriseId: prompt.enterpriseId,
        teamId: prompt.teamId,
        threadTs: prompt.threadTs,
      },
      sessionId: linked.sessionId,
    };
    let turn;
    try {
      turn = await linked.agents.startTurn(request);
    } catch (error) {
      await this.store.endTurn(prompt, prompt.eventId);
      if (error instanceof HostRefusedError && error.status < 500) {
        await this.#refused(prompt, "channel");
        await this.privately(prompt, prompt.userId, {
          text: `Datalayer did not let this message into the channel's session: ${error.detail}`,
        });
        return true;
      }
      await this.store.settleInbound(prompt.eventId, "failed");
      throw error;
    }
    this.logger.info("channel.turn", { session: linked.address });
    // Said once, in the thread of the first mention served through a new
    // link: the people of the channel learn what their mentions are part of.
    if (linked.linked)
      await this.slack
        .postThread(prompt, { text: linkNotice(linked.linked) })
        .catch((error: unknown) =>
          this.logger.warn("channel.notice_failed", {
            error_name: error instanceof Error ? error.name : "unknown",
          }),
        );
    await this.#answer(prompt, claim, turn, request, now);
    return true;
  }

  /**
   * Stop (S-207): only the run the button names, only while it runs, only
   * for a person linked in this workspace; Datalayer stops it as that person
   * (their own exchange), so a person who may not open the application
   * cannot stop it either.
   */
  async stop(
    thread: ThreadKey,
    value: StopValue,
    slackUserId: string,
  ): Promise<"stopped" | "not-running" | "not-a-member" | "not-linked"> {
    const turn = await this.store.getTurn(thread);
    if (
      !turn ||
      turn.state !== "running" ||
      turn.eventId !== value.e ||
      turn.sessionId !== value.s ||
      (value.r !== undefined && turn.runId !== value.r)
    )
      return "not-running";
    // A guest, a person of another organization or a deactivated member is
    // offered no link, here either (S-209).
    const member = await this.slack.memberOf(thread, slackUserId);
    if (member.guest || member.external || member.deactivated)
      return "not-a-member";
    const link = await this.links.linkOf(thread, slackUserId);
    if (!link) return "not-linked";
    const binding = await this.store.getThread(thread);
    if (!binding) return "not-running";
    // Marked first: the stream may end before Datalayer answers the stop.
    await this.store.markStopped(thread, value.e, slackUserId);
    try {
      await this.agents.stopTurn(value.s, {
        applicationId: binding.applicationId,
        externalEventId: `stop:${value.e}`,
        externalUserId: slackUserId,
        principalId: link.principalId,
        prompt: "",
        provenance: thread,
        sessionId: value.s,
      });
    } catch (error) {
      await this.store.markStopped(thread, value.e, undefined);
      throw error;
    }
    return "stopped";
  }

  /**
   * Slack's own Stop (S-206, `agent_session_stopped`): pressed on a streamed
   * answer, it names only its thread, so the thread's running turn is the
   * one stopped, under the same rules as the button's.
   */
  async stopRunning(
    thread: ThreadKey,
    slackUserId: string,
  ): Promise<"stopped" | "not-running" | "not-a-member" | "not-linked"> {
    const turn = await this.store.getTurn(thread);
    if (!turn || turn.state !== "running" || !turn.sessionId)
      return "not-running";
    return this.stop(
      thread,
      { e: turn.eventId, r: turn.runId, s: turn.sessionId },
      slackUserId,
    );
  }
}

export function slackThreadKey(input: {
  appId: string;
  channel: string;
  enterpriseId?: string;
  teamId: string;
  threadTs?: string;
  ts: string;
}): ThreadKey {
  return {
    appId: input.appId,
    channelId: input.channel,
    enterpriseId: input.enterpriseId,
    teamId: input.teamId,
    threadTs: input.threadTs ?? input.ts,
  };
}
