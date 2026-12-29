import {
  LINK_PAGE_PATH,
  type BoundHost,
  type DeliverySecret,
  type HostProvider,
  type DatalayerHostClient,
  scopeOf,
} from "@datalayer/agent-runtimes/lib/portable/hosts";

import {
  externalIdOf,
  type SlackInstallation,
  type SlackInstallationKey,
} from "./domain.js";
import type { SlackStore } from "./store.js";

/** An installation with the delivery secret it keeps replaced: its key and version with it. */
function withDeliverySecret(
  installation: SlackInstallation,
  kept: DeliverySecret,
): SlackInstallation {
  return {
    ...installation,
    deliveryKey: kept.key,
    deliverySecret: kept.secret,
    deliveryVersion: kept.version,
  };
}

/** Whether a Slack user is linked, and how one connects. */
export interface AccountLinks {
  /** The Datalayer principal a Slack user is linked to, when linked. */
  linkOf(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<{ principalId: string } | undefined>;
  /**
   * The landing's confirm page with a fresh one-use link code (ten
   * minutes); `undefined` when the workspace was never bound to Datalayer.
   */
  connectUrlOf(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<string | undefined>;
  /** End a Slack user's link (their Unlink, or they are gone from Slack). */
  unlink?(key: SlackInstallationKey, slackUserId: string): Promise<boolean>;
  /**
   * Read the installation's applications and channel rules from Datalayer
   * again (S-403): before each prompt is routed, so a change there holds at
   * the very next mention.
   */
  refreshAllowances?(key: SlackInstallationKey): Promise<void>;
}

/** The links the store keeps: the development seed, and tests. */
export class StoreLinks implements AccountLinks {
  constructor(readonly store: SlackStore) {}

  async linkOf(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<{ principalId: string } | undefined> {
    const link = await this.store.getUserLink(key, slackUserId);
    return link?.status === "active"
      ? { principalId: link.datalayerPrincipalId }
      : undefined;
  }

  async connectUrlOf(): Promise<string | undefined> {
    return undefined;
  }

  async unlink(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<boolean> {
    const link = await this.store.getUserLink(key, slackUserId);
    if (!link || link.status !== "active") return false;
    await this.store.putUserLink({ ...link, status: "revoked" });
    return true;
  }
}

export type HostInstallationsOptions = Readonly<{
  /** Where Datalayer pushes this installation's deliveries; none: the outbox only. */
  deliveryUrlOf?: (hostUid: string) => string | undefined;
  logger?: Pick<Console, "warn">;
  webUrl: string;
}>;

/**
 * Each workspace as a Datalayer host installation: bound at install with
 * the code the Deploy card passed, its key kept
 * encrypted beside the Slack installation and used for every call of that
 * workspace; its people linked at Datalayer; ended at Datalayer when Slack
 * uninstalls it.
 */
export class HostInstallations implements AccountLinks {
  constructor(
    readonly store: SlackStore,
    readonly client: DatalayerHostClient,
    readonly options: HostInstallationsOptions,
  ) {}

  /**
   * Bind the workspace with the Deploy card's code, saying which app this is —
   * Datalayer's own (`datalayer`) or the person's (`custom`, with its app
   * id): its key, answered once. Datalayer refuses another app than the one
   * the installation was registered for.
   */
  async bind(
    key: SlackInstallationKey,
    code: string,
    name: string | undefined,
    app: { provider: HostProvider; customAppId?: string },
  ): Promise<BoundHost> {
    return this.client.bind({
      code,
      externalId: externalIdOf(key),
      name,
      provider: app.provider,
      customAppId: app.customAppId,
    });
  }

  /**
   * Keep a Slack installation, with the host it was just bound to when it
   * was: its key beside the bot token, the installation's default deployment
   * as the workspace's default, and the delivery address registered.
   * A reinstall without a code keeps the key the workspace already had.
   */
  async keep(
    installation: SlackInstallation,
    bound?: BoundHost,
  ): Promise<void> {
    await this.store.putInstallation(
      bound
        ? {
            ...installation,
            datalayerHostKey: bound.hostKey,
            datalayerHostUid: bound.hostUid,
          }
        : installation,
    );
    if (!bound) return;
    if (bound.defaultDeployment)
      await this.store.setDefaultApplication(
        installation,
        bound.defaultDeployment,
      );
    await this.registerDelivery(installation, bound);
  }

  /**
   * Register where Datalayer pushes this installation's deliveries, and keep
   * the secret they are signed with. Without a public address, or when it is
   * refused, the outbox poller reads them instead.
   */
  async registerDelivery(
    key: SlackInstallationKey,
    bound: Pick<BoundHost, "hostKey" | "hostUid">,
  ): Promise<boolean> {
    const url = this.options.deliveryUrlOf?.(bound.hostUid);
    if (!url) return false;
    try {
      const hook = await this.client.setWebhook(bound.hostKey, url);
      const installation = await this.store.getInstallation(key);
      if (!installation) return false;
      await this.store.putInstallation(
        withDeliverySecret(installation, {
          key: hook.key,
          secret: hook.signingSecret,
          version: hook.version,
        }),
      );
      return true;
    } catch (error) {
      this.options.logger?.warn(
        `The delivery address was not registered; the outbox is read instead: ${(error as Error).message}`,
      );
      return false;
    }
  }

  /**
   * Keep the secret a webhook registered again is signed with
   * (`DeliveryRenewal`), where the old one was: the installation bound to
   * `hostUid`, its key and version beside it.
   */
  async keepDeliverySecret(
    hostUid: string,
    kept: DeliverySecret,
  ): Promise<void> {
    const installation = await this.store.getInstallationByHostUid(hostUid);
    if (!installation) return;
    await this.store.putInstallation(withDeliverySecret(installation, kept));
  }

  /** The workspace's own host key, kept when it was bound. */
  async hostKeyOf(key: SlackInstallationKey): Promise<string | undefined> {
    const installation = await this.store.getInstallation(key);
    if (!installation || installation.status !== "active") return undefined;
    return installation.datalayerHostKey;
  }

  async linkOf(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<{ principalId: string } | undefined> {
    const hostKey = await this.hostKeyOf(key);
    if (!hostKey) return new StoreLinks(this.store).linkOf(key, slackUserId);
    // Datalayer is the record of who is linked: the person confirmed it there.
    const state = await this.client.linkState(hostKey, slackUserId);
    return state.linked && state.principalUid
      ? { principalId: state.principalUid }
      : undefined;
  }

  async connectUrlOf(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<string | undefined> {
    const hostKey = await this.hostKeyOf(key);
    if (!hostKey) return undefined;
    const { code } = await this.client.linkCode(hostKey, slackUserId);
    return `${this.options.webUrl.replace(/\/+$/, "")}${LINK_PAGE_PATH}?code=${encodeURIComponent(code)}`;
  }

  /** End a Slack user's link at Datalayer (`DELETE …/self/links/{user}`). */
  async unlink(
    key: SlackInstallationKey,
    slackUserId: string,
  ): Promise<boolean> {
    const hostKey = await this.hostKeyOf(key);
    if (!hostKey) return new StoreLinks(this.store).unlink(key, slackUserId);
    return (await this.client.unlink(hostKey, slackUserId)) > 0;
  }

  /**
   * The applications and channel rules Datalayer has for this installation,
   * kept to route and to choose from: both replaced wholesale, so what
   * Datalayer dropped is gone here too (S-403).
   */
  async refreshAllowances(key: SlackInstallationKey): Promise<void> {
    const hostKey = await this.hostKeyOf(key);
    if (!hostKey) return;
    const self = await this.client.self(hostKey);
    const now = new Date().toISOString();
    await this.store.putAllowances(
      key,
      self.deployments.map((one) => ({
        ...key,
        applicationId: one.uid,
        scope: scopeOf(self, one.uid),
        configuredBy: self.accountUid,
        enabled: one.alwaysOn && !self.paused,
        isDefault: one.uid === self.defaultDeployment,
        name: one.agentspecName || one.uid,
        updatedAt: now,
      })),
    );
    // Replaced wholesale too: a default Datalayer no longer has is forgotten here.
    await this.store.setDefaultApplication(key, self.defaultDeployment);
    await this.store.setAnywhereApplication(key, self.anywhere || undefined);
    await this.store.putChannelBindings(
      key,
      self.channels.map((channel) => ({
        ...key,
        applicationId: channel.deployment || undefined,
        channelId: channel.id,
        state: channel.state,
        updatedAt: now,
        updatedBy: self.accountUid,
      })),
    );
  }

  /**
   * Slack uninstalled the app, or revoked its bot token: the installation
   * ends at Datalayer (`DELETE /agents/hosts/self`: its links, bindings and
   * outbox with it), then its key, bindings and cards are purged here. The
   * purge happens even when Datalayer cannot be reached: the key is gone, so
   * nothing here can use it again.
   */
  async uninstall(key: SlackInstallationKey): Promise<void> {
    const installation = await this.store.getInstallation(key);
    try {
      if (installation?.datalayerHostKey)
        await this.client.uninstalled(installation.datalayerHostKey);
    } catch (error) {
      this.options.logger?.warn(
        `Datalayer was not told of the uninstall: ${(error as Error).message}`,
      );
    } finally {
      await this.store.deleteInstallation(key);
      // A custom app the person brought (custom-apps.ts) is installed in
      // one workspace: its signing secret goes with its installation.
      if (await this.store.getCustomApp(key.appId))
        await this.store.deleteCustomApp(key.appId);
    }
  }
}
