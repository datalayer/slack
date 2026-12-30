import type { SlackInstallation, SlackInstallationKey } from "./domain.js";
import type { SlackStore } from "./store.js";

/**
 * The bot token of an app in its workspace, for every worker call (answers,
 * updates, streams, deliveries, approval cards, App Home): the one its
 * owner handed over at install, of an active installation only.
 */
export class BotTokens {
  constructor(readonly store: SlackStore) {}

  /** The active installation: its token, and the bot user its sentences name. */
  async active(key: SlackInstallationKey): Promise<SlackInstallation> {
    const installation = await this.store.getInstallation(key);
    if (!installation) throw new Error(NOT_INSTALLED);
    this.tokenOf(installation);
    return installation;
  }

  async token(key: SlackInstallationKey): Promise<string> {
    return (await this.active(key)).botToken;
  }

  /** The token of an installation already read: no second read. */
  tokenOf(installation: SlackInstallation): string {
    if (installation.status !== "active") throw new Error(NOT_INSTALLED);
    return installation.botToken;
  }
}

const NOT_INSTALLED = "No active Slack installation was found.";
