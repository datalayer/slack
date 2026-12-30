import {
  DatalayerHostClient,
  DELIVERY_ROUTE,
  DeliveryPoller,
  DeliveryRenewal,
  deliveryRoute,
  DevelopmentCredentials,
  healthServer,
  HostKeyCredentials,
  HostStarters,
  HttpAgentClient,
  InstallationCredentials,
  Logger,
  LogTracer,
  type DeliveryJob,
  type HostKeyLookup,
} from "@datalayer/agent-runtimes/lib/portable/hosts";

import { slackShape } from "./agent-client.js";
import { BotTokens, slackTokenRefresh } from "./bot-tokens.js";
import {
  BoltSlackPort,
  createBoltApp,
  oauthConfigured,
  registerSlackListeners,
  seedDevelopmentInstallation,
} from "./bolt.js";
import { deliveryUrlOf, readConfig } from "./config.js";
import {
  createCustomAppsBolt,
  customAppRoutes,
  slackAuthPort,
} from "./custom-apps.js";
import { DeliveryHandler, deliverySinkOf } from "./deliveries.js";
import { healthRoutes } from "./health.js";
import { LOG_SALT } from "./observability.js";
import { HostInstallations } from "./host-installations.js";
import { SignedStateStore } from "./oauth-state.js";
import {
  INBOUND_PURGE_MS,
  type SlackInstallationKey,
  type ThreadKey,
} from "./domain.js";
import { ChannelPosts, postRoutes } from "./posts.js";
import { createRuntimeResources } from "./resources.js";
import { SlackAgentService } from "./service.js";
import { SessionChannels } from "./session-channels.js";
import { bothTracers, OtlpTracer } from "./tracing.js";

async function main(): Promise<void> {
  const config = readConfig();
  const client = new DatalayerHostClient(config.DATALAYER_API_URL);
  const resources = await createRuntimeResources(config, (store) => {
    return new HostInstallations(store, client, {
      deliveryUrlOf: (hostUid) => deliveryUrlOf(config, hostUid),
      logger: console,
      webUrl: config.DATALAYER_WEB_URL,
    });
  });
  const { hosts, queue, store } = resources;
  await seedDevelopmentInstallation(config, store, client);

  // Each workspace's own key, kept when it was bound (in development, from the environment).
  const hostKeyFor: HostKeyLookup<ThreadKey> = async (request) =>
    hosts.hostKeyOf(request.provenance);
  const keyed = new HostKeyCredentials(
    config.DATALAYER_API_URL,
    hostKeyFor,
    slackShape,
  );
  const credentials = new InstallationCredentials(
    keyed,
    config.NODE_ENV === "development" && config.DATALAYER_DEV_HOST_TOKEN
      ? new DevelopmentCredentials(
          config.DATALAYER_API_URL,
          config.DATALAYER_DEV_HOST_TOKEN,
        )
      : undefined,
  );
  const agents = new HttpAgentClient(
    config.DATALAYER_API_URL,
    credentials,
    slackShape,
    fetch,
    hostKeyFor,
  );

  // A delivery is enqueued once by its uid, pushed or polled.
  const enqueueDelivery = async (job: DeliveryJob): Promise<void> => {
    await queue.enqueue(
      job,
      `delivery:${job.hostUid}:${job.delivery.delivery}`,
    );
  };
  // The Bolt app custom apps' requests are handed to (custom-apps.ts): the
  // same listeners as Datalayer's app's, authorized per app from the store.
  const customApps = createCustomAppsBolt(config, store);
  // An agent's own posts: asked by Datalayer beside the delivery route,
  // posted through the service's port and limiter (made below, with the app).
  const started: { posts?: ChannelPosts } = {};
  const posts = (): ChannelPosts => {
    if (!started.posts) throw new Error("The service is still starting.");
    return started.posts;
  };
  const publicUrl =
    config.DATALAYER_SLACK_PUBLIC_URL ??
    (config.DATALAYER_SLACK_REDIRECT_URI
      ? new URL(config.DATALAYER_SLACK_REDIRECT_URI).origin
      : `http://localhost:${config.PORT}`);
  const app = createBoltApp(config, {
    customRoutes: [
      ...healthRoutes({
        solr: resources.ready,
        queue: () => queue.ready(),
      }),
      ...customAppRoutes({
        auth: slackAuthPort(customApps.client),
        bolt: customApps,
        hosts,
        logger: new Logger(undefined, undefined, LOG_SALT),
        publicUrl,
        store,
        webUrl: config.DATALAYER_WEB_URL,
      }),
      {
        handler: (request, response) =>
          void deliveryRoute(deliverySinkOf(store), enqueueDelivery)(
            request,
            response,
          ),
        method: ["POST"],
        path: DELIVERY_ROUTE,
      },
      ...postRoutes(posts),
    ],
    installationStore: resources.installationStore,
    stateStore:
      oauthConfigured(config) && config.DATALAYER_SLACK_STATE_SECRET
        ? new SignedStateStore(config.DATALAYER_SLACK_STATE_SECRET, (nonce) =>
            store.claimEvent(nonce),
          )
        : undefined,
  });
  // Rotating bot tokens (staging and production manifests) are refreshed
  // before a worker post, even when no inbound event refreshed them (S-102).
  const installationStore = resources.installationStore;
  const tokens = new BotTokens(store, {
    refresh:
      config.DATALAYER_SLACK_CLIENT_ID && config.DATALAYER_SLACK_CLIENT_SECRET
        ? slackTokenRefresh(
            app.client,
            config.DATALAYER_SLACK_CLIENT_ID,
            config.DATALAYER_SLACK_CLIENT_SECRET,
          )
        : undefined,
    rotated: installationStore
      ? (key, installation) => installationStore.rotateBot(key, installation)
      : undefined,
  });
  const slack = new BoltSlackPort(app.client, store, {
    streaming: config.DATALAYER_SLACK_STREAMING,
    tokens,
  });
  // Spans as log lines, and exported to the plane's collector when it is
  // configured (S-101).
  const logTracer = new LogTracer(new Logger(undefined, undefined, LOG_SALT));
  const exported =
    config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT && config.DATALAYER_OTEL_API_KEY
      ? new OtlpTracer(
          config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
          config.DATALAYER_OTEL_API_KEY,
          { logger: new Logger(undefined, undefined, LOG_SALT) },
        )
      : undefined;
  const tracer = exported ? bothTracers(logTracer, exported) : logTracer;
  const service = new SlackAgentService(
    store,
    agents,
    slack,
    config.DATALAYER_WEB_URL,
    hosts,
    {
      // A session's channel is asked of Datalayer at each channel mention.
      channels: new SessionChannels(config.DATALAYER_API_URL, (key) =>
        hosts.hostKeyOf(key),
      ),
      events: config.DATALAYER_SLACK_EVENTS,
      tracer,
      quotas: {
        application: config.DATALAYER_SLACK_QUOTA_APPLICATION,
        organization: config.DATALAYER_SLACK_QUOTA_ORGANIZATION,
        user: config.DATALAYER_SLACK_QUOTA_USER,
        installation: config.DATALAYER_SLACK_QUOTA_WORKSPACE,
      },
    },
  );
  started.posts = new ChannelPosts(store, service.slack, {
    logger: new Logger(undefined, undefined, LOG_SALT),
  });
  const deliveries = new DeliveryHandler(
    store,
    client,
    keyed,
    // Cards and their updates wait out a 429 like every other post (S-206).
    service.slack,
    config.DATALAYER_WEB_URL,
  );
  const role = config.DATALAYER_SLACK_ROLE;
  const listenerParts = {
    starters: new HostStarters(
      config.DATALAYER_API_URL,
      keyed,
      (key: SlackInstallationKey) => hosts.hostKeyOf(key),
    ),
    tracer,
    deliveries,
    hosts,
    tokens,
  };
  registerSlackListeners(app, config, service, queue, {
    ...listenerParts,
    consume: role !== "ingress",
  });
  // The same listeners for every custom app; the one queue is consumed once.
  registerSlackListeners(customApps, config, service, queue, {
    ...listenerParts,
    consume: false,
  });
  const poller = new DeliveryPoller(
    deliverySinkOf(store),
    client,
    enqueueDelivery,
  );
  // A webhook whose secret rests on a key Datalayer no longer signs with is
  // registered again, and its new secret kept where the old one was.
  const renewal = new DeliveryRenewal(
    deliverySinkOf(store),
    client,
    (hostUid, kept) => hosts.keepDeliverySecret(hostUid, kept),
  );

  // A worker serves only its health; Slack's requests reach the ingress.
  const health =
    role === "worker"
      ? healthServer({
          solr: resources.ready,
          queue: () => queue.ready(),
        }).listen(config.PORT)
      : undefined;
  if (role !== "worker") await app.start(config.PORT);
  if (role !== "ingress") {
    poller.start(config.DATALAYER_DELIVERY_POLL_SECONDS);
    renewal.start();
  }
  app.logger.info(
    `@Datalayer Slack (${role}) is listening on ${config.PORT} (${config.DATALAYER_SLACK_TRANSPORT}).`,
  );

  // Inbound events' idempotency records are forgotten once expired (S-004).
  const purge = setInterval(() => {
    void store
      .purgeInbound(new Date())
      .catch((error: unknown) =>
        app.logger.warn("Could not purge expired Slack event records", error),
      );
  }, INBOUND_PURGE_MS);
  purge.unref();

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    clearInterval(purge);
    poller.stop();
    renewal.stop();
    health?.close();
    if (role !== "worker") await app.stop();
    await resources.close();
    await exported?.flush();
  };
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
