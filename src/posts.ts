import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  DELIVERY_HEADER,
  DELIVERY_KEY_HEADER,
  DELIVERY_ROUTE,
  deliverySignature,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  type Logger,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import type { CustomRoute } from "@slack/bolt";
import type { KnownBlock } from "@slack/types";
import { z } from "zod";

import type { SlackInstallation } from "./domain.js";
import { sectionsOf } from "./presentation.js";
import { RateLimitedError } from "./rate-limit.js";
import {
  CHANNEL_READ_SCOPES,
  slackErrorOf,
  type SlackMessage,
  type SlackPort,
} from "./slack-port.js";
import type { SlackStore } from "./store.js";

/**
 * An agent posts to a channel on its own: Datalayer (ai-agents) asks, signed
 * as its deliveries are, and this service posts a new top-level message in
 * the channel, marked as the agent's. Answered at once, with Slack's message
 * id or the refusal: never queued, never held for later, never in a thread.
 * The words posted are never logged.
 */

/** Where Datalayer asks for a post, and for a channel's name, beside the delivery route. */
export const POST_ROUTE = `${DELIVERY_ROUTE}/post`;
export const PLACE_ROUTE = `${DELIVERY_ROUTE}/place`;

/** The largest body either route reads. */
export const POST_BODY_LIMIT = 16 * 1024;
/** How old a signed request may be, in seconds. */
export const POST_TOLERANCE_SECONDS = 300;
/** A post's words, in characters. */
export const POST_TEXT_LIMIT = 2000;
/** More distinct people mentioned than this is a mass mention. */
export const POST_MENTION_LIMIT = 5;

const NAME_TTL_MS = 5 * 60 * 1000;
const NAME_CACHE_SIZE = 500;
const POSTED_CACHE_SIZE = 1000;

export type PostRefusalCode =
  | "unknown_installation"
  | "not_verified"
  | "invalid"
  | "too_long"
  | "mass_mentions"
  | "direct_refused"
  | "not_in_place"
  | "rate_limited"
  | "provider";

const STATUS: Record<PostRefusalCode, number> = {
  direct_refused: 403,
  invalid: 422,
  mass_mentions: 422,
  not_in_place: 409,
  not_verified: 401,
  provider: 502,
  rate_limited: 429,
  too_long: 422,
  unknown_installation: 404,
};

/** What each refusal says: one sentence, no secret, none of the post's words. */
export const POST_WORDS = {
  directRefused:
    "An agent does not post in a direct message in Slack: it posts in a channel.",
  invalid: "The request is not one this service reads.",
  massMentions: `This text would notify many people (@channel, @here, @everyone, a user group, or more than ${POST_MENTION_LIMIT} people): it is posted only when notifying everyone was allowed.`,
  notInPlace:
    "The agent's Slack app is not in that channel, or it does not exist: invite the app there first.",
  notVerified: "The request was not signed by Datalayer for this workspace.",
  provider: (code?: string) =>
    `Slack did not take the post${code ? ` (${code})` : ""}: nothing was posted.`,
  rateLimited: (seconds: number) =>
    `Slack is limiting posts to this channel: try again in ${seconds} second${seconds === 1 ? "" : "s"}.`,
  tooLarge: `The request is larger than ${POST_BODY_LIMIT / 1024} KB.`,
  tooLong: `A post is at most ${POST_TEXT_LIMIT} characters.`,
  unknownInstallation: "No Slack workspace is installed under this address.",
} as const;

/** What a route answers: the status, the JSON body, and `Retry-After` when limited. */
export type PostAnswer = Readonly<{
  body: Record<string, unknown>;
  retryAfter?: number;
  status: number;
}>;

function refusal(
  code: PostRefusalCode,
  detail: string,
  retryAfter?: number,
): PostAnswer {
  return {
    body: {
      ok: false,
      error: code,
      detail,
      ...(retryAfter === undefined ? {} : { retry_after: retryAfter }),
    },
    retryAfter,
    status: STATUS[code],
  };
}

const placeSchema = z
  .object({
    kind: z.enum(["channel", "direct"]),
    id: z.string().min(1).max(64),
  })
  .strict();

const postSchema = z
  .object({
    post: z.string().min(1).max(64),
    key: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    deployment_uid: z.string().min(1).max(128),
    agent: z.string().trim().min(1).max(80),
    place: placeSchema,
    text: z.string(),
    mass_mentions: z.boolean().optional(),
  })
  .strict();

const placeBodySchema = z.object({ place: placeSchema }).strict();

/** A channel's id (public or private); a direct message's starts with D, a member's with U or W. */
const CHANNEL_ID = /^[CG][A-Z0-9]{2,}$/;
const DIRECT_ID = /^[DUW][A-Z0-9]{2,}$/;

const BROADCAST =
  /<!(?:channel|here|everyone)(?:\|[^>]*)?>|<!subteam\^[^>]*>|(?:^|[^\w@])@(?:channel|here|everyone)\b/i;
const USER_MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

/**
 * Whether a text would notify many: Slack's broadcasts (`<!channel>`,
 * `<!here>`, `<!everyone>`), a user group (`<!subteam^…>`), the bare words
 * `@channel`, `@here`, `@everyone`, or more than five distinct people.
 */
export function notifiesMany(text: string): boolean {
  if (BROADCAST.test(text)) return true;
  const people = new Set<string>();
  for (const match of text.matchAll(USER_MENTION)) people.add(match[1] ?? "");
  return people.size > POST_MENTION_LIMIT;
}

/**
 * The message an agent posts: its words as written (Slack's own markup, no
 * escaping, no link added), then who said them, in a context block.
 */
export function agentPost(agent: string, text: string): SlackMessage {
  const blocks: KnownBlock[] = [
    ...sectionsOf(text),
    {
      type: "context",
      elements: [
        {
          type: "plain_text",
          text: `${agent.replace(/\s+/g, " ")} · an agent on Datalayer`,
        },
      ],
    },
  ];
  return { blocks, text };
}

type Headers = (name: string) => string | undefined;

export type ChannelPostsOptions = Readonly<{
  logger?: Logger;
  /** Milliseconds, for the name cache. */
  now?: () => number;
  nowSeconds?: () => number;
}>;

export class ChannelPosts {
  /** A channel's name, kept a few minutes: `<hostUid>:<channel>`. */
  readonly #names = new Map<string, { at: number; name: string }>();
  /** What a key posted, kept while this process lives: answered to a duplicate. */
  readonly #posted = new Map<string, string>();

  constructor(
    readonly store: Pick<
      SlackStore,
      "claimEvent" | "getInstallationByHostUid" | "releaseEvent"
    >,
    /** The port every post waits out a 429 on (`retryingSlackPort`). */
    readonly slack: Pick<SlackPort, "channelOf" | "postChannel">,
    readonly options: ChannelPostsOptions = {},
  ) {}

  #now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * The installation, read once, when the request is Datalayer's for it: a
   * fresh timestamp, the key the registration was answered named in its
   * header, and the signature of `<timestamp>.<body>` under the
   * installation's own secret, compared in constant time.
   */
  async #verified(
    hostUid: string,
    header: Headers,
    rawBody: Buffer,
  ): Promise<{ installation: SlackInstallation } | { refused: PostAnswer }> {
    const installation = hostUid
      ? await this.store.getInstallationByHostUid(hostUid)
      : undefined;
    if (!installation?.deliverySecret || installation.status !== "active")
      return {
        refused: refusal(
          "unknown_installation",
          POST_WORDS.unknownInstallation,
        ),
      };
    const unverified = {
      refused: refusal("not_verified", POST_WORDS.notVerified),
    };
    const timestamp = header(TIMESTAMP_HEADER) ?? "";
    const signature = header(SIGNATURE_HEADER) ?? "";
    const key = header(DELIVERY_KEY_HEADER) ?? "";
    // No shared-secret window for posts: the key is required, and the kept one.
    if (!installation.deliveryKey || key !== installation.deliveryKey)
      return unverified;
    if (!/^\d{1,12}$/.test(timestamp)) return unverified;
    const stamp = Number(timestamp);
    const now = this.options.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - stamp) > POST_TOLERANCE_SECONDS) return unverified;
    const expected = Buffer.from(
      deliverySignature(installation.deliverySecret, stamp, rawBody),
    );
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return unverified;
    return { installation };
  }

  #parsed(rawBody: Buffer): unknown {
    try {
      return JSON.parse(rawBody.toString("utf8")) as unknown;
    } catch {
      return undefined;
    }
  }

  #canRead(installation: SlackInstallation): boolean {
    return CHANNEL_READ_SCOPES.some((scope) =>
      installation.scopes.includes(scope),
    );
  }

  #keepName(hostUid: string, channelId: string, name: string): void {
    const key = `${hostUid}:${channelId}`;
    this.#names.delete(key);
    this.#names.set(key, { at: this.#now(), name });
    if (this.#names.size > NAME_CACHE_SIZE) {
      const oldest = this.#names.keys().next().value;
      if (oldest !== undefined) this.#names.delete(oldest);
    }
  }

  #keptName(hostUid: string, channelId: string): string | undefined {
    const kept = this.#names.get(`${hostUid}:${channelId}`);
    return kept && this.#now() - kept.at < NAME_TTL_MS ? kept.name : undefined;
  }

  /** The channel's name for an answer: kept, read once, or "" when it cannot be read. */
  async #nameOf(
    hostUid: string,
    installation: SlackInstallation,
    channelId: string,
  ): Promise<string> {
    const kept = this.#keptName(hostUid, channelId);
    if (kept !== undefined) return kept;
    if (!this.#canRead(installation)) return "";
    try {
      const name =
        (await this.slack.channelOf(installation, channelId))?.name ?? "";
      this.#keepName(hostUid, channelId, name);
      return name;
    } catch {
      return "";
    }
  }

  #failed(error: unknown): PostAnswer {
    if (error instanceof RateLimitedError) {
      const seconds = Math.max(1, Math.ceil(error.retryAfter));
      return refusal("rate_limited", POST_WORDS.rateLimited(seconds), seconds);
    }
    const code = slackErrorOf(error);
    if (
      code === "not_in_channel" ||
      code === "channel_not_found" ||
      code === "is_archived"
    )
      return refusal("not_in_place", POST_WORDS.notInPlace);
    return refusal(
      "provider",
      POST_WORDS.provider(
        code && /^[a-z_]{1,64}$/.test(code) ? code : undefined,
      ),
    );
  }

  /** `POST /datalayer/deliveries/:hostUid/post`. */
  async post(
    hostUid: string,
    header: Headers,
    rawBody: Buffer,
  ): Promise<PostAnswer> {
    const verified = await this.#verified(hostUid, header, rawBody);
    if ("refused" in verified) return verified.refused;
    const workspace = verified.installation;
    const parsed = postSchema.safeParse(this.#parsed(rawBody));
    if (!parsed.success) return refusal("invalid", POST_WORDS.invalid);
    const body = parsed.data;
    const named = header(DELIVERY_HEADER);
    if (named !== undefined && named !== body.post)
      return refusal("invalid", POST_WORDS.invalid);
    if (body.text.trim().length === 0)
      return refusal("invalid", POST_WORDS.invalid);
    if ([...body.text].length > POST_TEXT_LIMIT)
      return refusal("too_long", POST_WORDS.tooLong);
    if (body.mass_mentions !== true && notifiesMany(body.text))
      return refusal("mass_mentions", POST_WORDS.massMentions);
    const channelId = body.place.id;
    if (body.place.kind === "direct" || DIRECT_ID.test(channelId))
      return refusal("direct_refused", POST_WORDS.directRefused);
    if (!CHANNEL_ID.test(channelId))
      return refusal("invalid", POST_WORDS.invalid);

    const claim = `post:${hostUid}:${body.key}`;
    if (!(await this.store.claimEvent(claim)))
      return {
        body: {
          ok: true,
          duplicate: true,
          id: this.#posted.get(claim) ?? "",
          place: {
            id: channelId,
            name: this.#keptName(hostUid, channelId) ?? "",
          },
        },
        status: 200,
      };
    // The name is read beside the post, not after it; it never fails the post.
    const naming = this.#nameOf(hostUid, workspace, channelId);
    let id: string;
    try {
      id = await this.slack.postChannel(
        workspace,
        channelId,
        agentPost(body.agent, body.text),
      );
    } catch (error) {
      // Nothing was posted: the same key may be sent again.
      await this.store.releaseEvent(claim);
      const answer = this.#failed(error);
      this.options.logger?.warn("channel_post.refused", {
        error: answer.body.error,
        host: hostUid,
        post: body.post,
      });
      return answer;
    }
    this.#posted.set(claim, id);
    if (this.#posted.size > POSTED_CACHE_SIZE) {
      const oldest = this.#posted.keys().next().value;
      if (oldest !== undefined) this.#posted.delete(oldest);
    }
    this.options.logger?.info("channel_post.posted", {
      host: hostUid,
      post: body.post,
    });
    return {
      body: {
        ok: true,
        id,
        place: { id: channelId, name: await naming },
        duplicate: false,
      },
      status: 200,
    };
  }

  /** `POST /datalayer/deliveries/:hostUid/place`: a channel's name, and whether @Datalayer is in it. */
  async place(
    hostUid: string,
    header: Headers,
    rawBody: Buffer,
  ): Promise<PostAnswer> {
    const verified = await this.#verified(hostUid, header, rawBody);
    if ("refused" in verified) return verified.refused;
    const workspace = verified.installation;
    const parsed = placeBodySchema.safeParse(this.#parsed(rawBody));
    if (!parsed.success) return refusal("invalid", POST_WORDS.invalid);
    const channelId = parsed.data.place.id;
    if (parsed.data.place.kind === "direct" || DIRECT_ID.test(channelId))
      return refusal("direct_refused", POST_WORDS.directRefused);
    if (!CHANNEL_ID.test(channelId))
      return refusal("invalid", POST_WORDS.invalid);
    const unread: PostAnswer = {
      // No scope to read a channel: its name is not known, and whether
      // @Datalayer is in it is what the post itself answers.
      body: { ok: true, place: { id: channelId, name: "" }, member: true },
      status: 200,
    };
    if (!this.#canRead(workspace)) return unread;
    try {
      // Read each time: whether @Datalayer was invited is never a kept answer.
      const channel = await this.slack.channelOf(workspace, channelId);
      if (!channel) return refusal("not_in_place", POST_WORDS.notInPlace);
      this.#keepName(hostUid, channelId, channel.name);
      return {
        body: {
          ok: true,
          place: { id: channelId, name: channel.name },
          member: channel.member,
        },
        status: 200,
      };
    } catch (error) {
      if (slackErrorOf(error) === "missing_scope") return unread;
      return this.#failed(error);
    }
  }
}

type RoutedRequest = IncomingMessage & {
  params?: Record<string, string | string[]>;
};

/** The body, or nothing when it is larger than the limit. */
async function rawBodyOf(
  request: IncomingMessage,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > POST_BODY_LIMIT) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** One of the two routes as an HTTP handler: the body read once, bounded, the answer written. */
export function postRoute(
  handle: (
    hostUid: string,
    header: Headers,
    rawBody: Buffer,
  ) => Promise<PostAnswer>,
) {
  return async (
    request: RoutedRequest,
    response: ServerResponse,
  ): Promise<void> => {
    const write = (answer: PostAnswer) => {
      response.writeHead(answer.status, {
        "content-type": "application/json",
        ...(answer.retryAfter === undefined
          ? {}
          : { "retry-after": String(answer.retryAfter) }),
      });
      response.end(JSON.stringify(answer.body));
    };
    try {
      const named = request.params?.hostUid;
      const header: Headers = (name) => {
        const value = request.headers[name.toLowerCase()];
        return Array.isArray(value) ? value[0] : value;
      };
      const rawBody = await rawBodyOf(request);
      if (!rawBody) return write(refusal("invalid", POST_WORDS.tooLarge));
      return write(
        await handle(typeof named === "string" ? named : "", header, rawBody),
      );
    } catch {
      // Nothing is known to be posted: said as a provider failure, no detail of the error.
      return write(refusal("provider", POST_WORDS.provider()));
    }
  };
}

/** The two routes, served beside the delivery route. */
export function postRoutes(posts: () => ChannelPosts): CustomRoute[] {
  return [
    {
      handler: (request, response) =>
        void postRoute((...input) => posts().post(...input))(request, response),
      method: ["POST"],
      path: POST_ROUTE,
    },
    {
      handler: (request, response) =>
        void postRoute((...input) => posts().place(...input))(
          request,
          response,
        ),
      method: ["POST"],
      path: PLACE_ROUTE,
    },
  ];
}
