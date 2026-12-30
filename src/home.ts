import type { Starter } from "@datalayer/agent-runtimes/lib/portable/hosts";
import type { HomeView, KnownBlock } from "@slack/types";

import type {
  AppAllowance,
  EventPolicy,
  SlackInstallationKey,
  StarterSource,
} from "./domain.js";
import { StoreLinks, type AccountLinks } from "./host-installations.js";
import { bounded, escapeSlack } from "./presentation.js";
import { SELF } from "./slack-port.js";
import type { SlackStore } from "./store.js";

export const CONNECT_ACTION = "datalayer_connect_account";
export const UNLINK_ACTION = "datalayer_unlink_account";
export const DOCS_ACTION = "open_datalayer_slack_docs";
export const SUPPORT_ACTION = "open_datalayer_support";
/** A person's quiet or noisy choice on their Home (S-308). */
export const EVENTS_ACTION = "datalayer_event_policy";

/** The words @Datalayer's Home and the docs page share (S-108). */
export const HOME_WORDS = {
  connect: "Connect your Datalayer account",
  unlink: "Unlink my account",
  guide: "Read the guide",
  support: "Get help",
  privacy:
    "Datalayer reads direct messages and messages that mention the app. It does not read ambient channel history, and Slack data is not used to train models.",
  tryAsking: "Try asking",
  startersUnread:
    "What it suggests asking could not be read from Datalayer just now. Open this Home again later.",
  answers: "How answers show their work",
  quiet: "Quiet: one status line",
  noisy: "Noisy: every step it took, listed",
} as const;

/** Where each application answers, after its name on Home: said, never what routes a turn. */
export const SCOPE_WORDS: Record<AppAllowance["scope"], string> = {
  anywhere: " — any channel",
  channels: " — its channels",
  direct: " — direct messages only",
};

/** The person's choice of quiet or noisy answers (S-308), the one in force selected. */
function eventsBlocks(events: EventPolicy): KnownBlock[] {
  const options = (["quiet", "noisy"] as const).map((value) => ({
    text: { type: "plain_text" as const, text: HOME_WORDS[value] },
    value,
  }));
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `*${HOME_WORDS.answers}*` },
    },
    {
      type: "actions",
      elements: [
        {
          type: "radio_buttons",
          action_id: EVENTS_ACTION,
          initial_option: options.find((one) => one.value === events),
          options,
        },
      ],
    },
  ];
}

/** How many of an application's starters App Home suggests. */
export const HOME_STARTERS = 5;

/** The starters App Home suggests: the default application's, read as this person. */
function startersBlocks(
  name: string,
  starters: readonly Starter[] | "unread",
): KnownBlock[] {
  if (starters === "unread")
    return [
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: HOME_WORDS.startersUnread }],
      },
    ];
  if (starters.length === 0) return [];
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: bounded(
          `*${HOME_WORDS.tryAsking} ${escapeSlack(name)}*\n${starters
            .slice(0, HOME_STARTERS)
            .map(
              (starter) =>
                `• *${escapeSlack(starter.label)}*: ${escapeSlack(bounded(starter.message, 400))}`,
            )
            .join("\n")}`,
          3_000,
        ),
      },
    },
  ];
}

/** A usage line for App Home (S-404): this person's turns against their quota. */
export type HomeUsage = Readonly<{
  used: number;
  limit: number;
  window: string;
}>;

/**
 * @Datalayer's Home (S-104): whether this person's
 * Datalayer account is connected; the applications this workspace allows
 * from Slack and the default; the privacy line; *Connect your Datalayer
 * account* (a fresh one-use link) or *Unlink my account*; the guide and
 * support. A workspace installed without Datalayer's code says so instead.
 */
export async function homeView(
  store: SlackStore,
  key: SlackInstallationKey,
  slackUserId: string,
  webUrl: string,
  links: AccountLinks = new StoreLinks(store),
  usage?: HomeUsage,
  /** Where the default application's starters are read (S-104), for a connected person. */
  starters?: StarterSource,
  /** How this person's answers show their work, their own choice or the default (S-308). */
  events?: EventPolicy,
): Promise<HomeView> {
  const [link, applicationId, allowances] = await Promise.all([
    links.linkOf(key, slackUserId),
    store.getDefaultApplication(key),
    store.getAllowances(key),
  ]);
  const connected = Boolean(link);
  const connectUrl = connected
    ? undefined
    : await links.connectUrlOf(key, slackUserId);
  const base = webUrl.replace(/\/+$/, "");
  const enabled = allowances.filter((one) => one.enabled);
  const defaultName =
    allowances.find((one) => one.applicationId === applicationId)?.name ??
    applicationId;
  // Said when they cannot be read, never silently left out.
  const suggested: readonly Starter[] | "unread" =
    connected && applicationId && starters
      ? await starters
          .startersOf(key, slackUserId, applicationId)
          .catch(() => "unread" as const)
      : [];

  const buttons: KnownBlock = {
    type: "actions",
    elements: [
      ...(connectUrl
        ? [
            {
              type: "button" as const,
              style: "primary" as const,
              text: { type: "plain_text" as const, text: HOME_WORDS.connect },
              url: connectUrl,
              action_id: CONNECT_ACTION,
            },
          ]
        : []),
      ...(connected && links.unlink
        ? [
            {
              type: "button" as const,
              text: { type: "plain_text" as const, text: HOME_WORDS.unlink },
              action_id: UNLINK_ACTION,
              confirm: {
                title: {
                  type: "plain_text" as const,
                  text: "Unlink your account?",
                },
                text: {
                  type: "plain_text" as const,
                  text: "Your agents stop answering you here until you connect again. Your Datalayer records stay in Datalayer.",
                },
                confirm: { type: "plain_text" as const, text: "Unlink" },
                deny: { type: "plain_text" as const, text: "Keep it" },
              },
            },
          ]
        : []),
      {
        type: "button",
        text: { type: "plain_text", text: HOME_WORDS.guide },
        url: `${base}/docs/agents/channels/slack`,
        action_id: DOCS_ACTION,
      },
      {
        type: "button",
        text: { type: "plain_text", text: HOME_WORDS.support },
        url: `${base}/docs/agents/channels/slack#troubleshooting`,
        action_id: SUPPORT_ACTION,
      },
    ],
  };

  const applications: KnownBlock[] =
    enabled.length > 0
      ? [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*Agents you can ask from Slack*\n${enabled
                .slice(0, 20)
                .map(
                  (one) =>
                    `• ${escapeSlack(one.name)}${one.isDefault ? " (default)" : ""}${SCOPE_WORDS[one.scope]}`,
                )
                .join("\n")}`,
            },
          },
        ]
      : [];

  return {
    type: "home",
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "Datalayer", emoji: true },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: connected
            ? `Ask a Datalayer agent in a direct message, or invite ${SELF} to a channel and mention it.`
            : connectUrl
              ? "Connect your Datalayer account before asking an agent from Slack: Datalayer asks you to sign in, then to confirm. The link works once, for ten minutes; open this Home again for another."
              : "This workspace is not connected to Datalayer yet: the agent's owner connects this app from the agent's Deploy tab in Datalayer.",
        },
      },
      { type: "divider" },
      {
        type: "section",
        fields: [
          {
            type: "mrkdwn",
            text: `*Account*\n${connected ? "Connected" : "Not connected"}`,
          },
          {
            type: "mrkdwn",
            text: `*Default agent*\n${defaultName ? escapeSlack(defaultName) : "Not configured"}`,
          },
        ],
      },
      ...applications,
      ...startersBlocks(defaultName ?? "", suggested),
      ...(connected && events ? eventsBlocks(events) : []),
      ...(usage
        ? [
            {
              type: "context" as const,
              elements: [
                {
                  type: "mrkdwn" as const,
                  text: `You asked ${usage.used} of ${usage.limit} questions this ${usage.window}.`,
                },
              ],
            },
          ]
        : []),
      buttons,
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: HOME_WORDS.privacy }],
      },
    ],
  };
}
