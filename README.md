[![Datalayer](https://images.datalayer.io/legacy/datalayer-25.svg)](https://datalayer.ai)

[![Become a Sponsor](https://img.shields.io/static/v1?label=Become%20a%20Sponsor&message=%E2%9D%A4&logo=GitHub&style=flat&color=1ABC9C)](https://github.com/sponsors/datalayer)

# ☰ 💬 Datalayer for Slack

This service brings a Datalayer agent into a Slack direct message or channel thread, through a Slack app its owner brings for it. Slack is a host of the existing session and approval contracts; it is not a separate agent runtime.

There is no shared Slack app: the service holds no app of its own, no client secret and no OAuth distribution. Every app it answers as is one a person created for an agent (`agent channels slack app create`) and handed over (`agent channels slack install <deployment-uid> --own-app <app id> --channel C…`); see [Bring a Slack app for an agent](#bring-a-slack-app-for-an-agent). What the service says names the app it is said by: its own bot mention, which Slack shows as the app's name.

User and administrator documentation is at [datalayer.ai/docs/agents/channels/slack](https://datalayer.ai/docs/agents/channels/slack).

## Current implementation

The repository currently provides the executable Phase 0/early Phase 2 foundation:

- Bolt for JavaScript 5 on Node.js 20+ and strict TypeScript;
- signed HTTP ingress, each app at its own route (`/slack/apps/<app id>/events`), verified with that app's own signing secret;
- `app_mention` and `message.im` normalization into one thread prompt;
- per-installation user links, default applications, thread/session bindings and event idempotency;
- a fast queue boundary between Slack acknowledgement and agent work;
- a portable Datalayer host client on the generic host contracts ai-agents and the runtime's session API answer every host (no Slack-specific endpoint): the host credential exchange, idempotent turns named by the Slack event id, the AG-UI stream reduced to Slack updates, the thread mapped to its session for deliveries, signed delivery verification and the approval presentation. Since DISCORD DC-004 this is the shared host kit in agent-runtimes' `src/portable/hosts`, imported as `@datalayer/agent-runtimes/lib/portable/hosts` (fixture `lib/portable/hosts/contracts.json`); Slack keeps only its `HostShape` (`src/agent-client.ts`: place, delivery target), and keeps the session uid the runtime mints (a ULID) on the thread's binding;
- progressively updated threaded answers and private setup failures;
- least-privilege scopes, checked on the bot token at install;
- production refusal when only the in-memory development store is configured;
- encrypted, durable installations, each app's bot token chosen by app and workspace for every Slack call;
- **bind at install**: `POST /slack/apps/install` takes the app's id, signing secret and bot token with Datalayer's one-use bind code, checks the token at Slack (`auth.test`, `bots.info`), binds the workspace at `POST /api/ai-agents/v1/agents/hosts/bind` and keeps the answered host key encrypted beside the bot token; every Datalayer call of that installation uses its own key (`src/custom-apps.ts`, `src/host-installations.ts`);
- **account linking**: App Home's _Connect your Datalayer account_ asks a one-use link code (`POST …/self/link-codes`) and opens Datalayer's confirm page (`/hosts/link?code=…`), where the person, signed in, confirms; whether someone is linked is always Datalayer's answer (`GET …/self/links/{user}`); a connected person's Home suggests up to five of the default application's starters (_Try asking …_), read as them from the suggestions of the runtime's `GET /api/v1/agents/current` (agent-runtimes 1.13.31 and later) after the host credential exchange, and says so when they cannot be read;
- **deliveries**: a signed webhook (`POST /datalayer/deliveries/{host}`, registered with `PUT …/self/delivery`, verified with the installation's own secret over `<timestamp>.<body>` within five minutes) and an outbox poller (`GET …/self/deliveries` + ack) feed the queue; each delivery is handled once (`src/deliveries.ts`). The secret is kept with the key Datalayer derived it under and the registration's version, and a push must name that key (`X-Datalayer-Delivery-Key`); a secret kept without one was derived from the platform's shared secret and is accepted until 31 December 2026, 00:00 UTC only. At start and every hour the worker asks Datalayer whether each webhook must be registered again (`GET …/self` answers `delivery.renew`), registers it again at the same address and keeps the new secret, key and version where the old ones were (the kit's `DeliveryRenewal`);
- **approval cards**: `approval.requested` becomes a Block Kit card built from `GET /tool-approvals/{id}/presentation`, every value whole (a long value continues in the next block, never cut); _Approve_ and _Decline_ only when the server says a host may decide and it fits Slack, each opening a confirmation modal; the decision is `POST /agents/hosts/approvals/{id}/decision` with the digest shown, as the person who pressed; otherwise only _Review in Datalayer_. A channel session's card goes privately to its person, the thread showing only _Waiting for …'s decision_; `approval.decided` updates every card, without buttons; `turn.completed` finishes a thread's status that its stream left waiting (`src/approval-card.ts`);
- uninstall cleanup: `app_uninstalled` and `tokens_revoked` end the installation at Datalayer (`DELETE /api/ai-agents/v1/agents/hosts/self`), then remove its key, credentials, bindings and cards; late queued work and deliveries are dropped;
- CI checks that prevent Jupyter, JupyterLab, Lumino, React DOM and Datalayer Jupyter imports.

Added on 16 October 2026 (round 1):

- **ingress**: each signed event is normalized without a network call (`src/ingress.ts`) and persisted once by its event id, with the job, in one transaction. It is acknowledged only after that (`processBeforeResponse`). The app's route checks the signature over the raw body with the app's own signing secret, and refuses a timestamp more than five minutes away, in the past or the future, before Bolt sees the request (`src/custom-apps.ts`). An event that could not be persisted is answered 500, so Slack posts it again. Bot, self, unsupported-subtype and channel (non-mention) messages are ignored.
- **the turn worker** (`src/service.ts`, `src/routing.ts`, `src/worker.ts`):
  - It resolves installation → shared channel (refused) → linked person → application, as described in [Where an agent answers](#where-an-agent-answers). Every refusal is private (ephemeral in a channel) and starts no run.
  - One turn runs at a time per thread. A second prompt is refused privately while one runs. In Solr the claim runs under the thread's lock even before its first turn exists (`src/solr/records.ts`).
  - A long turn is not mistaken for a crashed one: its worker writes a heartbeat every minute, and its queue job renews its five-minute lease every minute. A redelivery resumes, and a new prompt takes over, only once the heartbeat stops.
  - _Stop_ names the run it stops.
  - After a crash, a redelivery resumes the same message, and Datalayer replays the turn rather than running it again.
  - _Use another agent_ and _Start over_ archive the thread's binding and open a new session. Only the person who opened it can use them.
  - An edited direct message offers _Send edited text as a new turn_. A deleted one is told that the record stays.
- **rendering** (`src/presentation.ts`, `src/render.ts`, `src/rate-limit.ts`):
  - The AG-UI stream is reduced to versioned semantic events by the shared reducer (agent-runtimes `src/portable/semanticOfAgUi.ts`, contract `semantic-events.json`, tested there and by the runtime that emits the events); `TurnPresentation` is the shared `TurnState` rendered in Block Kit.
  - Answers stream with `chat.startStream` when the port offers it (`DATALAYER_SLACK_STREAMING`). If Slack refuses to stream there, the turn falls back to one placeholder, updated at most every 1.5 s. Each append carries at most 12,000 characters and a stream at most 38,000, then says once that the rest is in Datalayer. `chat.stopStream` appends only what the stream did not carry (sources, files, the question, the status and the actions), never the answer again; the streamed words are the message's text.
  - A turn's calls are spaced per method and channel. Every Slack call, cards and private words included, waits Slack's `Retry-After` on a 429: the Web client rejects rate-limited calls (`rejectRateLimitedCalls`) instead of pausing its own queue.
  - Tables are shown as blocks, previewed when large. Citations are safe HTTPS links.
  - A plain-text fallback is always present, and Slack's block limits are kept.
- **records** (the `slack` Solr collection, see _Durable storage internals_): installations, links, allowances, channel bindings, deliveries, the turn lock, held prompts, archived bindings, and the next application.
- **operations**:
  - `/healthz` and `/readyz` (the store and the queue only);
  - redacted JSON logs with pseudonymous ids, and identity audit events (`src/observability.ts`);
  - one esbuild bundle (`scripts/bundle.ts`: `dist/index.js`, `dist/dead-letters.js`) gated on its module graph (`npm run check:imports`) and, in CI, on the installed graph of its externals (`npm run check:installed`);
  - a two-stage `Dockerfile` (node 20 slim, non-root): the build stage fetches the pinned agent-runtimes release's `lib/portable` only (`config.agentRuntimesVersion`, `scripts/fetch-agent-runtimes.mjs`) and bundles; the runtime stage installs the externals only (`--omit=dev`: agent-runtimes is an optional peer, which npm never installs, while the peers of the dependencies — `undici` for Bolt — are kept);
  - CI (`.github/workflows/ci.yml`).
- **documents**: `docs/inventory.md` (S-001), `docs/adr/` (S-002) and `docs/threat-model.md` (S-003, draft).

Still missing:

- an OTEL exporter (spans are written as redacted log lines until then);
- Marketplace work.

A workspace token is never used as a human identity. Enterprise Grid organization-wide installation is refused on purpose until its ownership and routing model is implemented.

### Where an agent answers

An agent's owner ships an agent to a workspace through the app they brought for it (`agent channels slack install`, or the agent's Deploy tab → Slack), with a scope:

- **Any channel**: the agent answers wherever its app is invited and mentioned. At most one agent of an app answers in any channel: one Slack bot user cannot be told apart by mention, and one field (`anywhere` at ai-agents) cannot hold two.
- **One channel**: a channel rule binds the channel's id to the agent. In that channel it alone answers, the any-channel agent included.
- Neither: the agent answers in direct messages only, where a person picks among the workspace's agents (the default first).

A channel can also be turned off (`deny`): nobody answers there. In a channel, the thread's own application, a choice or a next session's application other than the one shipped there is refused privately, and a channel no agent was shipped to says its own channel id, so its owner can ship one there; _Use another agent_ is offered in direct messages only. The worker keeps Datalayer's rules per workspace (`GET …/hosts/self`, read again before each prompt) as three records read by key (`channel_bindings`, `app_anywhere`, `app_default`): no lookup scans. ai-agents checks the same rule at every host credential exchange (`place_allows`): nothing in this service authorizes alone. A session's channel (below) is its owner's own binding of a channel and holds without a channel rule.

### A session's channel

The owner of an agent installed in the workspace can declare one of its Slack channels as part of
a session of that agent (in Datalayer: the session's menu, **Channels**; or
`agent sessions channels add`). Only the agent's owner can. At each
mention of the app in a channel the worker first asks ai-agents
(`POST /api/ai-agents/v1/agents/hosts/self/channels/token`, with the workspace's host key, the
channel id, the Slack user's id and display name) whether a session declared the channel
(`src/session-channels.ts`):

- **200**: the mention is a turn of that session, posted with the short-lived channel credential
  to the session's own messages route, idempotent by the Slack event id; the answer is streamed
  into the thread. The Slack author needs no Datalayer account, and the thread is bound to no
  agent: the channel is asked again at each mention, so a link removed at Datalayer stops at the
  next one. For the first mention served through a new link, Datalayer's answer says so
  (`link.first`), and the worker posts once in the thread: _This channel is linked to a Datalayer
  session of <agent>: mentions of <the app> here are part of it. Linked by <name>._
- **404**: no session declared the channel; the mention follows the usual flow below.
- **another refusal** (a paused session, an agent that is not running): said to the person
  privately; no other agent answers in the session's place.

A guest, a person of another organization, a deactivated member, a Slack Connect or shared
channel and a speaker of another workspace are never asked for: the usual refusal applies. The
service sends the channel's id, never a name: it has no scope to read one, so a message is known
as `<name> in Slack channel <channel id>`. Nothing
of the link is stored by this service, and no scope or event beyond the app's is used: only
mentions enter the session.

### An agent posts on its own

An agent can post in a channel without having been asked there. The agent's tool asks Datalayer;
ai-agents decides (the agent's rules, its owner's approval, its own rate limits), then asks this
service, which holds the workspace's bot token. No Slack secret reaches the agent. Two routes sit
beside the delivery route, on the ingress, signed as a delivery is (`src/posts.ts`):

- `POST /datalayer/deliveries/:hostUid/post`: post once. The body names the post, its idempotency
  key, the agent's name, the channel and the words (at most 2000 characters, 16 KB in all).
- `POST /datalayer/deliveries/:hostUid/place`: a channel's name and whether the app is in it,
  for the approval's preview. Nothing is posted.

Both are verified first: `X-Datalayer-Timestamp` within five minutes, `X-Datalayer-Delivery-Key`
required and equal to the key kept with the installation's secret (a secret kept without a key is
refused: no shared-secret window here), and `X-Datalayer-Signature` compared in constant time.
The request is answered at once, with Slack's message id or the refusal. Nothing is queued, held
or tried again later.

The post is a new top-level message, never in a thread: the agent's words as it wrote them
(Slack's markup, nothing escaped, no link added), then a context line, `<agent> · an agent on
Datalayer`. It goes through the service's rate limiter, spaced one second per channel with the
answers posted there; one `Retry-After` of five seconds at most is waited, a longer one is answered
`rate_limited` with the seconds to wait. A key posts once: its claim is taken before the call to
Slack, a second request with the same key is answered `duplicate` and posts nothing, and a failure
at Slack releases the claim so the same key can be sent again. The words are never logged.

| Refusal                | Status | When                                                                                                                                             |
| ---------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unknown_installation` | 404    | No active workspace is bound under that address.                                                                                                 |
| `not_verified`         | 401    | A bad signature, an old timestamp, a missing or another key.                                                                                     |
| `invalid`              | 422    | A body this service does not read: an unknown field, a bad key, no words, a body over 16 KB.                                                     |
| `too_long`             | 422    | More than 2000 characters.                                                                                                                       |
| `mass_mentions`        | 422    | `<!channel>`, `<!here>`, `<!everyone>`, a user group, the bare words `@channel`, `@here`, `@everyone`, or more than five people, unless allowed. |
| `direct_refused`       | 403    | A direct message: an agent posts in channels only.                                                                                               |
| `not_in_place`         | 409    | The app is not in the channel, or Slack knows no such channel (`not_in_channel`, `channel_not_found`, `is_archived`).                            |
| `rate_limited`         | 429    | Slack limits posts to that channel; `Retry-After` and `retry_after` say how long.                                                                |
| `provider`             | 502    | Slack failed otherwise. Nothing was posted.                                                                                                      |

A channel's name is read with `conversations.info`, which needs `channels:read` (or `groups:read`
for a private channel). An app made by `agent channels slack app create` does not request them, so a place's name is answered
empty and `member` is answered `true` without a call to Slack: whether the app is in the channel
is what the post itself answers (`not_in_place`). A workspace whose installation holds one of the
two scopes gets the name (kept in memory five minutes for posts) and the membership (read at each
`/place`).

The post never starts a turn: Slack sends the app's own message back with its `bot_id`, and
`src/ingress.ts` ignores any event of a bot, and any event whose author is the app's own bot
user, before anything else is read (`test/posts.test.ts`).

## Why each scope exists

An app asks exactly five bot scopes and no user scope (`BOT_SCOPES` in `src/bolt.ts`): the install refuses a bot token that lacks one. It subscribes to seven bot events (`CUSTOM_BOT_EVENTS` in `src/custom-apps.ts`, with `assistant_thread_started`, and `agent_session_stopped` for Slack's own Stop on a streamed answer), which the install answers. The app's manifest lives in the agent CLI (`agent_runtimes/commands/channels.py`, `own_app_manifest`): change scopes and events in both places.

| Scope               | Why the app needs it                                                                                                                                  | What it does not allow                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `app_mentions:read` | Receive a mention in a channel the app was invited to (`app_mention`).                                                                                | Reading any other message in the channel.                                         |
| `chat:write`        | Answer in the thread, update and stream the answer (`chat.update`, `chat.startStream`), and send private setup messages (`chat.postEphemeral`).       | Posting in a channel the app was not invited to: there is no `chat:write.public`. |
| `im:history`        | Receive the messages people send in the app's Messages tab (`message.im`).                                                                            | Reading other people's direct messages.                                           |
| `assistant:write`   | Show the default application's starters as the suggested prompts of the app's direct-message thread (`assistant.threads.setSuggestedPrompts`, S-104). | Reading any message.                                                              |
| `users:read`        | Tell a guest or a person of another organization apart (`users.info`), so they are refused by default (S-209).                                        | Reading messages, email addresses or profiles beyond who the member is.           |

Absent until a shipped feature needs them, each behind its own reauthorization:

- `channels:history` and `groups:history`: optional thread context, S-401 and S-402;
- `files:write`: files uploaded to Slack (decided 16 October 2026: a file opens in the conversation in Datalayer instead, through a one-use handoff);
- `commands`.

Because channel history is not read, an edit to a channel message is never delivered. Only edits in direct messages are handled.

## Requirements

- Node.js 20.19 or newer (required for optional `.env` loading)
- npm 10 or newer
- A Slack workspace where you may create an app
- A Datalayer account and an always-on agent
- A SolrCloud with the platform's configset, for the durable store (production requires it)

## Bring a Slack app for an agent

Every Slack app is brought by a person, for an agent they own. Nobody installs a shared app, and Datalayer holds no app, client secret or app-level token of its own.

1. **Create the app** with the agent CLI, with a configuration token of your workspace ([api.slack.com/apps](https://api.slack.com/apps) → _Your App Configuration Tokens_ → **Generate Token**), read without echo:

   ```bash
   read -rs SLACK_CONFIG_TOKEN && export SLACK_CONFIG_TOKEN
   agent channels slack app create --name "Datalayer Exercise"
   ```

   It checks its manifest (`apps.manifest.validate`), creates the app (`apps.manifest.create`), then sets the events and the Request URL (`apps.manifest.update`), which holds the app's id: `/slack/apps/<app id>/events`. The app's secrets go to `~/.datalayer/slack/<app id>.json` (mode 600), where the install reads the signing secret; nothing secret is printed. Without a token it prints every step and creates nothing; `--manual` prints the manifest and the console steps; `agent channels slack app delete <app id>` deletes the app.

2. **Install it to the workspace** on the app's **Install App** page (**Install to Workspace**), and read its **Bot User OAuth Token** (`xoxb-…`) on **OAuth & Permissions**.

3. **Ship the agent through it**, for one channel or any:

   ```bash
   read -rs SLACK_BOT_TOKEN && export SLACK_BOT_TOKEN
   agent channels slack install <deployment-uid> --own-app <app id> --channel C…
   ```

   The CLI makes the pending installation at Datalayer and posts `{bind_code, app_id, signing_secret, bot_token}` to this service's `POST /slack/apps/install`. The service checks the token with `auth.test` (the workspace, the bot user, the five scopes) and `bots.info` (the token is that app's), binds the installation at Datalayer, registers where deliveries are pushed, and keeps the installation and the app, their secrets encrypted. It answers the Request URL and the bot events. The agent's Deploy tab → Slack does the same from the browser (only Datalayer's own origin may post: CORS).

4. **Verify the Request URL** on the app's **App Manifest** page: Slack verifies a URL a manifest set only when asked, and this service answers the challenge once the app is connected (before that, the app is unknown here and the route answers 404).

5. **Invite the app** to the channel and mention it. Each person connects their own Datalayer account from the app's **Home**, or from the button of the private message a first mention is answered with.

Its manifest (`own_app_manifest` in the CLI) has no redirect URL and no token rotation: the bot token handed over is the one every call uses, until the app is uninstalled. It asks `features.agent_view`: Slack takes `agent_view` alone from an app created now ([Migrating to the Agent messaging experience](https://docs.slack.dev/ai/migrating-to-agent-messaging)).

Uninstalling the app in Slack (`app_uninstalled`), or revoking its bot token (`tokens_revoked`), reaches the app's route: the installation ends at Datalayer (`DELETE …/hosts/self`), then its bot token, host key, signing secret and bindings are removed; late queued jobs and deliveries then fail closed.

### How an app's records are kept

Nothing is kept under a shared app's id. An installation is keyed by the app it is of and its workspace, `<app id>:<enterprise id or ->:<team id>`, as the signed event names them (`api_app_id`, `team_id`); every record of that installation (links, threads, turns, allowances, channel bindings, deliveries, approval cards) carries that key in `installation_s`, and removing the installation removes them. The app itself (its signing secret, its bot id) is one record keyed by its app id. Two apps in one workspace are two installations, each with its own agent, token and host key.

## Run it locally

```bash
cd tech/datalayer/slack   # from datalayer-osp/src
cp .env.example .env && chmod 600 .env
npm run dev
```

`.env` is ignored by Git. With `DATALAYER_SLACK_STORE=memory` nothing survives a restart, the app included: hand it over again after each start. For records that last, start a local SolrCloud with the platform's configset (`k8s/services/plane/etc/dockerfiles/datalayer-solr/config` of the services repository) and set `DATALAYER_SLACK_STORE=solr`, `DATALAYER_SOLR_*` and `DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY` (`openssl rand -base64 32`):

```bash
docker run --name datalayer-slack-solr -p 127.0.0.1:8983:8983 \
  -v "$PWD/config:/opt/solr/dlconfig:ro" -d solr:9.10.0 solr-foreground -c
docker exec datalayer-slack-solr solr create -c slack -d /opt/solr/dlconfig -n slack-conf
```

Slack must reach the service: expose port 3000 over HTTPS (a tunnel), set `DATALAYER_SLACK_PUBLIC_URL` to that origin, and point the CLI at it for the app you bring (`DATALAYER_SLACK_URL=https://<your tunnel>` for both `app create` and `install`). Datalayer pushes approvals and finished turns to `<origin>/datalayer/deliveries/<host uid>`; the outbox is also read every `DATALAYER_DELIVERY_POLL_SECONDS` (30), so a missed push still arrives.

A complete agent answer runs on the deployment's session API on its always-on runtime: the deployment must be always on. Every turn goes through the host credential exchange (`POST /api/ai-agents/v1/agents/hosts/self/token`) for the linked Slack member, with the installation's own host key.

## Production (run1)

One service runs on run1 at `slack.datalayer.run`, behind the chart's ingress and certificate, its records in run1's SolrCloud (collection `slack`, made by the plane's `solr-init`). The run1 rc holds `DATALAYER_SLACK_ENABLED=true` and `DATALAYER_SLACK_PUBLIC_URL`, and no Slack app's value: `p reup datalayer-slack` gives the chart the public origin and the Solr user; the chart's Secret keeps the token encryption key it generated once.

A production process must set:

- `NODE_ENV=production` and `DATALAYER_SLACK_STORE=solr`;
- `DATALAYER_SLACK_PUBLIC_URL`, the public HTTPS origin Slack posts each app's events to;
- `DATALAYER_SOLR_URL`, `DATALAYER_SOLR_USERNAME` and `DATALAYER_SOLR_PASSWORD` for the cluster's backed-up SolrCloud, whose collection `slack` exists;
- `DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY` and its explicit key version: it must not change, every kept bot token, signing secret and host key is encrypted with it;
- production `DATALAYER_API_URL` and `DATALAYER_WEB_URL` values.

There is no migration: a record is read as it was written, and the collection's lock documents are made at first start. Production configuration rejects memory storage and a missing public origin.

## Configuration reference

| Variable                                              | Required when                   | Purpose                                                              |
| ----------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------- |
| `PORT`                                                | Always; defaults to `3000`      | The HTTP listener                                                    |
| `DATALAYER_SLACK_ROLE`                                | Optional; defaults to `all`     | `ingress`, `worker` or `all` (one process)                           |
| `DATALAYER_SLACK_STORE`                               | Always                          | `memory` for local work or `solr` for durable work                   |
| `DATALAYER_SLACK_PUBLIC_URL`                          | Production                      | Public HTTPS origin: each app's events, and Datalayer's deliveries   |
| `DATALAYER_SOLR_URL`                                  | Solr store                      | Solr's base URL, ending in `/solr`                                   |
| `DATALAYER_SOLR_USERNAME` / `DATALAYER_SOLR_PASSWORD` | Solr store                      | The platform's Solr user                                             |
| `DATALAYER_SLACK_SOLR_COLLECTION`                     | Solr store; defaults to `slack` | The service's collection                                             |
| `DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY`                | Solr store                      | Base64-encoded 32-byte AES key                                       |
| `DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY_VERSION`        | Solr store                      | Positive key version; defaults to `1`                                |
| `DATALAYER_API_URL`                                   | Always                          | Datalayer host-contract origin                                       |
| `DATALAYER_WEB_URL`                                   | Always                          | Base URL used for docs and session links, and the origin of the card |
| `DATALAYER_DELIVERY_POLL_SECONDS`                     | Optional; defaults to `30`      | How often the outbox is read; `0` never                              |

No variable names a Slack app: an app's id, signing secret and bot token arrive at `POST /slack/apps/install` and are kept in the store.

## Troubleshooting

| Symptom                               | Check                                                                                                                                                                              |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack does not verify the Request URL | The app must be handed over first (`agent channels slack install … --own-app`): before that the route answers 404. Then press **Retry**; the URL is `/slack/apps/<app id>/events`. |
| The install is refused                | The sentence says why: a token Slack refuses, another app's token, a missing scope (add it, reinstall the app, hand over the new token), a bind code used or expired.              |
| App does not receive events           | Subscribe the app to the seven bot events the install answered, under its Request URL, and to Interactivity with the same URL.                                                     |
| App cannot post in a channel          | Invite the app to that channel; it deliberately has no `chat:write.public`.                                                                                                        |
| App Home says **Not connected**       | Choose _Connect your Datalayer account_ and confirm on Datalayer's page.                                                                                                           |
| No approval card arrives              | The deployment must be always on; check that `<origin>/datalayer/deliveries/<host>` is reachable over HTTPS, or wait for the outbox poll.                                          |
| `_Working…_` never becomes an answer  | Inspect the logs. Confirm the deployment is always on and that its runtime is on the `DATALAYER_API_URL` origin.                                                                   |
| Requests are rejected with 401        | The signing secret handed over is not the app's (Basic Information → Signing Secret), or the clock is more than five minutes off.                                                  |
| Solr startup fails                    | Check `DATALAYER_SOLR_URL` and the Solr user, and that the collection `slack` exists (`/readyz` answers `solr`).                                                                   |

## Durable storage internals

Production keeps installations, linked identities, application defaults, thread/session bindings, event claims and the durable worker jobs in the cluster's SolrCloud, in the collection `slack` (the platform's configset, made by the plane's `solr-init`; backed up with the AI collections). Configure:

```text
DATALAYER_SLACK_STORE=solr
DATALAYER_SOLR_URL=http://solr-datalayer-solrcloud-common.datalayer-solr.svc.cluster.local/solr
DATALAYER_SOLR_USERNAME=…
DATALAYER_SOLR_PASSWORD=…
DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY=<base64-encoded 32-byte key>
DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY_VERSION=1
```

Each object is one document (`src/solr-store.ts`, `src/solr/records.ts`): `type_s` its kind (`installation`, `user_link`, `thread`, `thread_history`, `turn`, `finished_event`, `approval_card`, `app_default`, `allowances`, `channel_bindings`, `event_policy`, `delivery`, `held_prompt`, `next_application`, `custom_app`, `claim`, `job`, `usage`, `job_replay`, `payload_access`, `lock`), `uid` a ULID minted by the service, `id` made by Solr, `key_s` its natural key, `installation_s` its installation, an app in a workspace (removing it removes every record of it), the object itself in `record_stored`, and the fields searched on as dynamic fields. Every write commits softly, so the next read sees it.

Solr's only unique field is `id`, which Solr makes, so a natural key's uniqueness is the service's: every write of a keyed record runs under a lock on its key, one of 32 lock documents taken and given back with optimistic concurrency on their `_version_` and held for a fifteen-second lease. A create-if-absent (an event claimed once, a thread's first turn, a quota count) is then as safe as it was in a transaction, provided one holder's work fits in its lease (a few requests).

Create a key with `openssl rand -base64 32` and keep it in the platform secret manager. The key version is stored with every ciphertext so rotation can be introduced without ambiguous decryptions. Slack tokens are encrypted with AES-256-GCM and bound to their installation key as authenticated data.

The queue (`src/solr/queue.ts`) claims a job by a conditional write on its `_version_`, so several workers never take the same job. Failed jobs retry with bounded exponential backoff, become dead after five attempts, and jobs abandoned by a worker are reclaimed after five minutes (a job being worked renews its lease every minute). An inbound event's claim and its job are written under the claim's lock, the job first: a failure between the two can enqueue a job twice (the turn's own claim answers the second), never lose one.

Dead jobs are handled with `DATALAYER_OPERATOR_KEY=<your Datalayer key> node dist/dead-letters.js list | replay <id> | payload <id> <reason>`, in a service pod (it reads the service's `DATALAYER_SOLR_*`): `kubectl exec -n datalayer-api deploy/datalayer-slack-worker -- env DATALAYER_OPERATOR_KEY=<your Datalayer key> node dist/dead-letters.js list`. The key is checked at IAM (`GET /api/iam/v1/whoami` at `DATALAYER_IAM_URL`, core1 by default): the operator is the person it is, and only with the `platform_admin` role; their uid is what every replay and payload read keeps. A job's id is its uid. `list` shows metadata and a hash of each payload, never its words. `replay` puts a dead job back to work once, and every replay, refused or not, is kept (`job_replay`) with the operator. `payload` reads a dead job's payload only (a live job or an unknown id is refused), needs a reason of ten characters or more, is kept (`payload_access`), and its credentials are redacted. Neither the container's user nor a name typed in the environment is ever taken for the operator.

The service and the dead-letters bin use the same Solr user: the separate database role that once kept dead payloads from the service (S-405) has no Solr counterpart. Who may run the bin is who may exec into a service pod (Kubernetes RBAC, recorded in the API server's audit log) and holds a Datalayer key with the `platform_admin` role; the uid IAM names is the operator every record keeps.

## Checks

```bash
npm run check
```

This runs formatting, lint, type checking, the bundle-graph gate, unit tests, and the esbuild bundle. In the monorepo, agent-runtimes' `lib/portable` comes from its `watch:lib`; in a standalone clone, run `npm run fetch:agent-runtimes` after `npm install` first.

## Security boundary

- Each Slack request is verified at its app's own route, with that app's signing secret (Bolt's `verifySlackRequest`) and a five-minute window either way; the service serves no shared events route.
- A Slack bot or installation token never represents the human asking the question.
- The linked Datalayer principal is carried by an audience-bound host token.
- An app receives only direct mentions and direct messages; it does not request channel-history scopes.
- Slack event ids are claimed before a turn, so a retry cannot start a second turn; a delivery is claimed once too.
- An agent's own post is asked by Datalayer only, signed with the installation's own secret under the key kept with it; a mass mention is refused unless Datalayer allowed it, and the words are never logged.
- Each installation's host key is answered once at install and kept encrypted beside its bot token, as is the app's signing secret, never logged; deliveries are verified with that installation's own secret.
- An approval is decided only by the person who pressed, exchanged for their own host token: Datalayer decides only its owner's, and only the digest the card showed.
- The authoritative conversation, approval and audit record remains in Datalayer.

User and administrator documentation is at [datalayer.ai/docs/agents/channels/slack](https://datalayer.ai/docs/agents/channels/slack).

## The core1 and run1 hosts

Datalayer's planes are served at `core1.datalayer.run` (core: IAM) and `run1.datalayer.run` (runtimes and AI). The service keeps its own host, `slack.datalayer.run`: each app's Request URL is `https://slack.datalayer.run/slack/apps/<app id>/events`.
