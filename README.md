[![Datalayer](https://images.datalayer.io/legacy/datalayer-25.svg)](https://datalayer.ai)

[![Become a Sponsor](https://img.shields.io/static/v1?label=Become%20a%20Sponsor&message=%E2%9D%A4&logo=GitHub&style=flat&color=1ABC9C)](https://github.com/sponsors/datalayer)

# ☰ 💬 @Datalayer for Slack

`@Datalayer` brings an existing Datalayer LOOP application or running agent into a Slack direct message or channel thread. Slack is a host of the existing session and approval contracts; it is not a separate agent runtime.

User and administrator documentation is at [datalayer.ai/docs/agents/channels/slack](https://datalayer.ai/docs/agents/channels/slack).

## Current implementation

The repository currently provides the executable Phase 0/early Phase 2 foundation:

- Bolt for JavaScript 5 on Node.js 20+ and strict TypeScript;
- Socket Mode for local development and signed HTTP mode for deployed environments;
- `app_mention` and `message.im` normalization into one thread prompt;
- per-installation user links, default applications, thread/session bindings and event idempotency;
- a fast queue boundary between Slack acknowledgement and agent work;
- a portable Datalayer host client on the generic host contracts ai-agents and the runtime's session API answer every host (no Slack-specific endpoint): the host credential exchange, idempotent turns named by the Slack event id, the AG-UI stream reduced to Slack updates, the thread mapped to its session for deliveries, signed delivery verification and the approval presentation. Since DISCORD DC-004 this is the shared host kit in agent-runtimes' `src/portable/hosts`, imported as `@datalayer/agent-runtimes/lib/portable/hosts` (fixture `lib/portable/hosts/contracts.json`); Slack keeps only its `HostShape` (`src/agent-client.ts`: place, delivery target), and keeps the session uid the runtime mints (a ULID) on the thread's binding;
- progressively updated threaded answers and private setup failures;
- least-privilege manifests for development, staging and production;
- production refusal when only the in-memory development store is configured;
- encrypted, durable Slack OAuth installations with workspace-specific token routing;
- **bind at install**: the Deploy card's one-use `datalayer_bind` code rides in a signed, one-use OAuth `state`; the callback binds the workspace at `POST /api/ai-agents/v1/agents/hosts/bind` and keeps the answered host key encrypted beside the bot token; every Datalayer call of that workspace uses its own key (`src/oauth-state.ts`, `src/host-installations.ts`);
- **account linking**: App Home's _Connect your Datalayer account_ asks a one-use link code (`POST …/self/link-codes`) and opens Datalayer's confirm page (`/hosts/link?code=…`), where the person, signed in, confirms; whether someone is linked is always Datalayer's answer (`GET …/self/links/{user}`); a connected person's Home suggests up to five of the default application's starters (_Try asking …_), read as them from the suggestions of the runtime's `GET /api/v1/agents/current` (agent-runtimes 1.13.31 and later) after the host credential exchange, and says so when they cannot be read;
- **deliveries**: a signed webhook (`POST /datalayer/deliveries/{host}`, registered with `PUT …/self/delivery`, verified with the installation's own secret over `<timestamp>.<body>` within five minutes) and an outbox poller (`GET …/self/deliveries` + ack) feed the queue; each delivery is handled once (`src/deliveries.ts`). The secret is kept with the key Datalayer derived it under and the registration's version, and a push must name that key (`X-Datalayer-Delivery-Key`); a secret kept without one was derived from the platform's shared secret and is accepted until 31 December 2026, 00:00 UTC only. At start and every hour the worker asks Datalayer whether each webhook must be registered again (`GET …/self` answers `delivery.renew`), registers it again at the same address and keeps the new secret, key and version where the old ones were (the kit's `DeliveryRenewal`);
- **approval cards**: `approval.requested` becomes a Block Kit card built from `GET /tool-approvals/{id}/presentation`, every value whole (a long value continues in the next block, never cut); _Approve_ and _Decline_ only when the server says a host may decide and it fits Slack, each opening a confirmation modal; the decision is `POST /agents/hosts/approvals/{id}/decision` with the digest shown, as the person who pressed; otherwise only _Review in Datalayer_. A channel session's card goes privately to its person, the thread showing only _Waiting for …'s decision_; `approval.decided` updates every card, without buttons; `turn.completed` finishes a thread's status that its stream left waiting (`src/approval-card.ts`);
- uninstall cleanup: `app_uninstalled` and `tokens_revoked` end the installation at Datalayer (`DELETE /api/ai-agents/v1/agents/hosts/self`), then remove its key, credentials, bindings and cards; late queued work and deliveries are dropped;
- CI checks that prevent Jupyter, JupyterLab, Lumino, React DOM and Datalayer Jupyter imports.

Added on 16 October 2026 (round 1):

- **ingress**: each signed event is normalized without a network call (`src/ingress.ts`) and persisted once by its event id, with the job, in one transaction. It is acknowledged only after that (`processBeforeResponse`). Bolt checks the signature over the raw body. A timestamp more than five minutes away, in the past or the future, is refused in front of Bolt (`src/health.ts`). Bot, self, unsupported-subtype and channel (non-mention) messages are ignored.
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

- the service deployed at a public HTTPS address, and that address in the Deploy card (`SLACK_APP_URL`);
- the staging and production Slack apps registered from the manifests;
- an OTEL exporter (spans are written as redacted log lines until then);
- Marketplace work.

The service says this through configuration rather than using a workspace token as a human identity. Enterprise Grid organization-wide installation is refused on purpose until its ownership and routing model is implemented.

### Where an agent answers

An agent's owner ships any of their agents to a workspace from Datalayer (Settings → Slack, or the agent's Deploy tab → Slack), with a scope:

- **Any channel**: the agent answers wherever @Datalayer is invited and mentioned. At most one agent of a workspace answers in any channel: one Slack bot user cannot be told apart by mention, and one field (`anywhere` at ai-agents) cannot hold two.
- **One channel**: a channel rule binds the channel's id to the agent. In that channel it alone answers, the any-channel agent included.
- Neither: the agent answers in direct messages only, where a person picks among the workspace's agents (the default first).

A channel can also be turned off (`deny`): nobody answers there. In a channel, the thread's own application, a choice or a next session's application other than the one shipped there is refused privately, and a channel no agent was shipped to says its own channel id, so its owner can ship one there; _Use another agent_ is offered in direct messages only. The worker keeps Datalayer's rules per workspace (`GET …/hosts/self`, read again before each prompt) as three records read by key (`channel_bindings`, `app_anywhere`, `app_default`): no lookup scans. ai-agents checks the same rule at every host credential exchange (`place_allows`): nothing in this service authorizes alone. A session's channel (below) is its owner's own binding of a channel and holds without a channel rule.

### A session's channel

The owner of an agent installed in the workspace can declare one of its Slack channels as part of
a session of that agent (in Datalayer: the session's menu, **Channels**; or
`agent sessions channels add`). Only the agent's owner can. At each
`@Datalayer` mention in a channel the worker first asks ai-agents
(`POST /api/ai-agents/v1/agents/hosts/self/channels/token`, with the workspace's host key, the
channel id, the Slack user's id and display name) whether a session declared the channel
(`src/session-channels.ts`):

- **200**: the mention is a turn of that session, posted with the short-lived channel credential
  to the session's own messages route, idempotent by the Slack event id; the answer is streamed
  into the thread. The Slack author needs no Datalayer account, and the thread is bound to no
  agent: the channel is asked again at each mention, so a link removed at Datalayer stops at the
  next one. For the first mention served through a new link, Datalayer's answer says so
  (`link.first`), and the worker posts once in the thread: _This channel is linked to a Datalayer
  session of <agent>: mentions of @Datalayer here are part of it. Linked by <name>._
- **404**: no session declared the channel; the mention follows the usual flow below.
- **another refusal** (a paused session, an agent that is not running): said to the person
  privately; no other agent answers in the session's place.

A guest, a person of another organization, a deactivated member, a Slack Connect or shared
channel and a speaker of another workspace are never asked for: the usual refusal applies. The
service sends the channel's id, never a name: it has no scope to read one, so a message is known
as `<name> in Slack channel <channel id>`. Nothing
of the link is stored by this service, and no scope or event beyond the manifest's is used: only
mentions enter the session.

### An agent posts on its own

An agent can post in a channel without having been asked there. The agent's tool asks Datalayer;
ai-agents decides (the agent's rules, its owner's approval, its own rate limits), then asks this
service, which holds the workspace's bot token. No Slack secret reaches the agent. Two routes sit
beside the delivery route, on the ingress, signed as a delivery is (`src/posts.ts`):

- `POST /datalayer/deliveries/:hostUid/post`: post once. The body names the post, its idempotency
  key, the agent's name, the channel and the words (at most 2000 characters, 16 KB in all).
- `POST /datalayer/deliveries/:hostUid/place`: a channel's name and whether @Datalayer is in it,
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
| `not_in_place`         | 409    | @Datalayer is not in the channel, or Slack knows no such channel (`not_in_channel`, `channel_not_found`, `is_archived`).                         |
| `rate_limited`         | 429    | Slack limits posts to that channel; `Retry-After` and `retry_after` say how long.                                                                |
| `provider`             | 502    | Slack failed otherwise. Nothing was posted.                                                                                                      |

A channel's name is read with `conversations.info`, which needs `channels:read` (or `groups:read`
for a private channel). The manifests do not request them, so today a place's name is answered
empty and `member` is answered `true` without a call to Slack: whether @Datalayer is in the channel
is what the post itself answers (`not_in_place`). A workspace whose installation holds one of the
two scopes gets the name (kept in memory five minutes for posts) and the membership (read at each
`/place`).

The post never starts a turn: Slack sends the app's own message back with its `bot_id`, and
`src/ingress.ts` ignores any event of a bot, and any event whose author is @Datalayer's own bot
user, before anything else is read (`test/posts.test.ts`).

## Why each scope exists

The manifests request exactly five bot scopes and no user scope: the baseline three, and `assistant:write` and `users:read`, decided by the user on 16 October 2026. `scripts/manifest.ts` parses each manifest as YAML and holds it to a strict schema (a key moved out of its parent fails), to exactly these scopes and seven events (with `assistant_thread_started`, and `agent_session_stopped` for Slack's own Stop on a streamed answer), the Agent surface (`features.assistant_view`), and to its environment's URLs, Socket Mode and token rotation; `test/manifest.test.ts` and `npm run manifest:check` fail if a manifest asks for more.

| Scope               | Why @Datalayer needs it                                                                                                                                  | What it does not allow                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `app_mentions:read` | Receive `@Datalayer …` in a channel the app was invited to (`app_mention`).                                                                              | Reading any other message in the channel.                                         |
| `chat:write`        | Answer in the thread, update and stream the answer (`chat.update`, `chat.startStream`), and send private setup messages (`chat.postEphemeral`).          | Posting in a channel the app was not invited to: there is no `chat:write.public`. |
| `im:history`        | Receive the messages people send in @Datalayer's Messages tab (`message.im`).                                                                            | Reading other people's direct messages.                                           |
| `assistant:write`   | Show the default application's starters as the suggested prompts of @Datalayer's direct-message thread (`assistant.threads.setSuggestedPrompts`, S-104). | Reading any message.                                                              |
| `users:read`        | Tell a guest or a person of another organization apart (`users.info`), so they are refused by default (S-209).                                           | Reading messages, email addresses or profiles beyond who the member is.           |

Absent until a shipped feature needs them, each behind its own reauthorization:

- `channels:history` and `groups:history`: optional thread context, S-401 and S-402;
- `files:write`: files uploaded to Slack (decided 16 October 2026: a file opens in the conversation in Datalayer instead, through a one-use handoff);
- `commands`.

Because channel history is not read, an edit to a channel message is never delivered. Only edits in direct messages are handled.

## Requirements

- Node.js 20.19 or newer (required for optional `.env` loading)
- npm 10 or newer
- A Slack development sandbox
- A Datalayer development account and deployed LOOP application
- A SolrCloud with the platform's configset only for HTTP/OAuth or production setup

## What can be tested today

The quickest supported setup is one development workspace over Socket Mode. It exercises App Home, direct messages, channel mentions, queuing, thread binding and Slack response updates without a public URL or database.

A complete agent answer runs on the deployment's session API (`POST {session_api.url}`, AG-UI over server-sent events) on its always-on runtime: the deployment must be always on. A workspace installed through OAuth from the Deploy card holds its own host key, bound at install; every turn then goes through the host credential exchange (`POST /api/ai-agents/v1/agents/hosts/self/token`) for the linked Slack user. In development, `DATALAYER_HOST_KEY` stands in for a workspace without its own. Without one, development seeds one Slack-user-to-Datalayer-principal link from `.env` and uses `DATALAYER_DEV_HOST_TOKEN` — the developer's own key, on their own deployment. Do not use that shortcut outside `NODE_ENV=development`.

## Workspace and distribution model

There are two distinct setup paths:

| Path                | Who configures Slack                                                                             | Installation method                                | Intended use                                          |
| ------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------- | ----------------------------------------------------- |
| Datalayer workspace | A Datalayer developer                                                                            | Development manifest, Socket Mode and local tokens | Development and internal testing                      |
| Customer workspace  | Datalayer configures the app once; a customer workspace administrator only approves installation | Public Datalayer OAuth install URL                 | External customer use, unlisted pilot and Marketplace |

### Datalayer's own workspace

The instructions in the next section are for Datalayer developers. The `Datalayer Dev` app belongs to Datalayer's development workspace. A developer creates it from [`manifests/development.yaml`](manifests/development.yaml), obtains its `xapp-` and `xoxb-` credentials, and runs the adapter locally over Socket Mode. These credentials are internal secrets and must never be given to customers.

### Third-party customer workspaces

The product goal is that any eligible Slack customer can register with Datalayer, install `@Datalayer` in a workspace they administer, connect their Datalayer organization and account, select an allowed LOOP application, and talk to it by direct message or `@Datalayer` mention.

A customer does **not** create a separate Slack app, paste a manifest, generate an app token or send Datalayer an `xoxb-` token. Datalayer owns one staging/production Slack application and publishes an **Install @Datalayer** link backed by `GET /slack/install`. Slack's OAuth consent flow issues a workspace-specific installation to Datalayer; the service encrypts it and selects it by app, enterprise and team for every Slack API call.

The intended customer journey is:

1. Sign in or register at Datalayer and select a Datalayer organization.
2. Choose **Install @Datalayer in Slack**.
3. Select a Slack workspace and approve the five bot scopes listed in [Why each scope exists](#why-each-scope-exists).
4. Return to Datalayer, bind the Slack workspace to the selected organization and choose allowed/default LOOP applications.
5. Open App Home and connect the individual Slack member to their Datalayer identity through a one-use browser handoff.
6. Invite `@Datalayer` to a channel and mention it, or send it a direct message.

The encrypted multi-workspace OAuth store, reinstall handling, tenant-specific token routing and uninstall cleanup are implemented. Public customer registration is **not available yet**: the authoritative Datalayer host contracts (installation binding, account links, the audience-bound host-token exchange, deliveries, approval presentation, revocation) are built in ai-agents but not deployed, and neither is this adapter; it keeps a host key per workspace, asks link codes from App Home, receives deliveries and renders approval cards, but has not run against a real workspace. Public distribution operations are also missing. Until those are implemented and tested, use only the Datalayer development workspace flow below; do not onboard third-party customers manually with shared tokens.

## Create a Slack application, step by step

This is how `Datalayer Dev` (`A0CAMVC1E1E`) was made on 16 October 2026, and how staging and production are made. Slack creates the app from its manifest through its API; the steps a person does are marked **(you)**. Nothing secret is printed or committed: everything goes to `~/.datalayer/datalayerrc-core1`.

### Development (`Datalayer Dev`, Socket Mode, on your machine)

1. **(you) A configuration token.** At [api.slack.com/apps](https://api.slack.com/apps), signed in to the Datalayer workspace, under **Your App Configuration Tokens** choose **Generate Token** and the workspace. Store both tokens without echo:
   ```bash
   read -rsp "access token: " T; echo; read -rsp "refresh token: " R; echo
   [ -n "$T" ] && [ -n "$R" ] && printf '\nexport DATALAYER_SLACK_CONFIG_TOKEN=%s\nexport DATALAYER_SLACK_CONFIG_REFRESH_TOKEN=%s\n' "$T" "$R" >> ~/.datalayer/datalayerrc-core1 && echo saved; unset T R
   ```
   The access token lives 12 hours; `make slack-app` rotates it on every run and saves both new tokens.
2. **Create the app:** `make slack-app ENV=development`. It validates [`manifests/development.yaml`](manifests/development.yaml), creates the app, saves `DATALAYER_SLACK_DEVELOPMENT_APP_ID`, `_CLIENT_ID`, `_CLIENT_SECRET` and `_SIGNING_SECRET` to the rc, and prints the install link. Run again, it updates the app from the manifest.
3. **(you) Install it** from the printed link (or the app's **Install App** page): **Allow**.
4. **(you) The bot token:** the app's **OAuth & Permissions** page → **Bot User OAuth Token** (`xoxb-…`).
5. **(you) The Socket Mode token:** **Basic Information → App-Level Tokens → Generate Token and Scopes**, name `datalayer-local`, scope `connections:write` → the `xapp-…` token (Socket Mode itself is already on: the development manifest sets `socket_mode_enabled: true`).
6. **(you) Store both without echo:**
   ```bash
   read -rsp "xoxb token: " B; echo; read -rsp "xapp token: " A; echo
   [ -n "$B" ] && [ -n "$A" ] && printf '\nexport DATALAYER_SLACK_DEVELOPMENT_BOT_TOKEN=%s\nexport DATALAYER_SLACK_DEVELOPMENT_APP_TOKEN=%s\n' "$B" "$A" >> ~/.datalayer/datalayerrc-core1 && echo saved; unset A B
   ```
7. **`.env` from the rc** (git-ignored, mode 600): `DATALAYER_SLACK_APP_ID`, `DATALAYER_SLACK_SIGNING_SECRET`, `DATALAYER_SLACK_BOT_TOKEN`, `DATALAYER_SLACK_APP_TOKEN`, `DATALAYER_SLACK_CLIENT_ID`, `DATALAYER_SLACK_CLIENT_SECRET` from the `DATALAYER_SLACK_DEVELOPMENT_*` values; `DATALAYER_SLACK_TEAM_ID` and `DATALAYER_SLACK_BOT_USER_ID` from Slack's `auth.test` with the bot token; `DATALAYER_API_URL=https://run1.datalayer.run` (the host contracts run on run1); `DATALAYER_DEFAULT_APP_ID` the **deployment** uid of an application kept always on that does **not** sign its users (an application with D-21 user signing refuses development mode's key with 401); `DATALAYER_DEV_PRINCIPAL_ID` and `DATALAYER_DEV_SLACK_USER_ID` (your Datalayer uid and Slack member id).
8. **Run it:** with `DATALAYER_API_KEY` exported for the account that owns that deployment, `make dev-socket`. In Slack: write to **Datalayer Dev** in a direct message, or `/invite @Datalayer Dev` to a channel and mention it in every message there (thread replies included; decided 16 October 2026). A refused turn is said to you privately with the reason (a spent daily limit, a user token missing).

### Production (HTTP, on run1)

1. **The public address:** `slack.datalayer.run`, a DNS record pointing to run1's Traefik load balancer (the manifest's origin, `scripts/manifest.ts`). The chart's ingress and its cert-manager certificate (letsencrypt, HTTP-01) exist as soon as `p reup datalayer-slack` has run, the service on or off; the certificate is issued once the name resolves.
2. **The chart's Secret** exists on run1 too (`datalayer-slack-env`, its state secret and token encryption key generated once and kept). The records are kept in run1's SolrCloud, collection `slack` (made by the plane's `solr-init`, AI set).
3. **Create the app and deploy it:** `make slack-app ENV=production DEPLOY=1`, once the certificate is ready (Slack calls the events URL to verify it). Its id, client id, client secret and signing secret, and its public origin, go to `~/.datalayer/datalayerrc-run1` as `DATALAYER_SLACK_APP_ID`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_SIGNING_SECRET` and `_PUBLIC_URL`. Nothing secret is printed, and no Secret is written by hand: up.sh gives these values to the chart on every reup, which writes them into `datalayer-slack-env`.
4. **(you) Turn the service on:** `DATALAYER_SLACK_ENABLED=true` in `~/.datalayer/datalayerrc-run1`, then `p reup datalayer-slack`; up.sh refuses while one of the app's values is missing. The ingress and worker roles start; the first makes the collection's lock documents. Slack verifies the events URL once the service answers.
5. **(you) Install it** to a workspace from the Studio: an application → **Deploy** → **Slack** card → **Install @Datalayer**, which binds the installation to that application.

Staging is the same with `ENV=staging` and `slack-staging.datalayer.run`, should one be wanted: one service runs on run1, as the app whose values the run1 rc holds.

## Creating and updating the Slack apps

There is one Slack app per environment, each made from its manifest: `Datalayer Dev` (`manifests/development.yaml`, Socket Mode, Datalayer's own workspace), staging (`manifests/staging.yaml`, `slack-staging.datalayer.run`) and production (`manifests/production.yaml`, `Datalayer`, `slack.datalayer.run`). Create them with the script (path A); the console (path B) is the fallback when no configuration token is at hand. Never edit an app's scopes, events or URLs in the console afterwards: change `app-manifest.template.yaml`, render, and update the app with the script, so the manifests stay the record.

### A. With the script (`make slack-app`)

1. **Get a configuration token, once.** Sign in at [api.slack.com/apps](https://api.slack.com/apps) with an account of the workspace the app will belong to. Under _Your App Configuration Tokens_, choose **Generate Token**, pick that workspace and copy both values it shows: the access token (`xoxe.xoxp-…`) and the refresh token (`xoxe-…`).
2. **Put them in the core1 rc**, with an editor or with the `read -rsp` lines of [Development, step 1](#development-datalayer-dev-socket-mode-on-your-machine), never with `echo` (the shell history keeps it):

   ```bash
   # ~/.datalayer/datalayerrc-core1
   export DATALAYER_SLACK_CONFIG_TOKEN='xoxe.xoxp-…'
   export DATALAYER_SLACK_CONFIG_REFRESH_TOKEN='xoxe-…'
   ```

   The access token lives twelve hours and every rotation spends the refresh token. The script rotates first and writes both new values back, so after the first run never paste the old pair again; if a run fails before saving, generate a new pair.

3. **Check the manifests** (the template renders each environment's file; CI fails on drift):

   ```bash
   cd tech/datalayer/slack   # from datalayer-osp/src
   npm run manifest:render   # only after changing app-manifest.template.yaml
   npm run manifest:check
   ```

4. **Create the app.** For development:

   ```bash
   make slack-app ENV=development
   ```

   Slack validates the manifest (`apps.manifest.validate`), then creates the app (`apps.manifest.create`). The script prints the app id, what changed and an install link, and saves `DATALAYER_SLACK_DEVELOPMENT_APP_ID`, `_CLIENT_ID`, `_CLIENT_SECRET` and `_SIGNING_SECRET` to the core1 rc. Slack answers the secrets only on create: they are nowhere else.

   For production (the service on run1), so the app is also deployed:

   ```bash
   make slack-app ENV=production DEPLOY=1
   ```

   Its id, client id, client secret, signing secret and public origin go to `~/.datalayer/datalayerrc-run1` (`DATALAYER_SLACK_APP_ID`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_SIGNING_SECRET`, `_PUBLIC_URL`); `p reup datalayer-slack` gives them to the chart, which writes the Secret. `DEPLOY=1` refuses the Socket Mode development app: the service on run1 takes Slack's requests over HTTP.

5. **Finish in the console what the manifest API cannot set** ([api.slack.com/apps](https://api.slack.com/apps) → the app):
   - **Basic Information → Display Information:** the app icon (512–2000 px square) and, for staging and production, the long description.
   - **Development only, Socket Mode:** **Basic Information → App-Level Tokens → Generate Token and Scopes**, name `datalayer-local`, scope `connections:write`, and copy the `xapp-…` value into `.env` as `DATALAYER_SLACK_APP_TOKEN`. Then **Install App → Install to Workspace**, approve the five scopes and copy the **Bot User OAuth Token** (`xoxb-…`) as `DATALAYER_SLACK_BOT_TOKEN`. Continue at [Datalayer workspace setup](#datalayer-workspace-setup-socket-mode), step 4.
   - **Staging and production:** **Manage Distribution → Activate Public Distribution**, after Slack's checklist (HTTPS redirect URL, no hard-coded information) is green; without it only the app's own workspace can install. Do not install from the console: a workspace installs from the application's Deploy tab in Datalayer, so it is bound at install.

6. **Deploy and check (production).** In `~/.datalayer/datalayerrc-run1`, set `DATALAYER_SLACK_ENABLED=true` (`DATALAYER_SLACK_PUBLIC_URL` was written by `DEPLOY=1`), then run `p reup datalayer-slack`. When `/readyz` answers 200, open the app's **Event Subscriptions** page: the Request URL must show _Verified_ (Slack sends its challenge when the address changes; press **Retry** if it was saved before the service ran). Then add @Datalayer from an application's Deploy tab and follow [HTTP and OAuth development](#http-and-oauth-development), step 5, from _Then open @Datalayer's Home_.

To change an app later, edit the template, render, and run the same `make slack-app ENV=…`: when the rc names the app it is updated (`apps.manifest.update`); Slack then answers no credentials, so `DEPLOY=1` deploys the ones the core1 rc kept. A change of scopes asks each workspace to reinstall. The `Datalayer Dev` app was created this way on 16 October 2026 (`A0CAMVC1E1E`).

### B. In the console, without a configuration token

Follow [Datalayer workspace setup](#datalayer-workspace-setup-socket-mode), steps 2 and 3, with the environment's manifest: **Create New App → From an app manifest**, pick the workspace, paste the YAML, create. Then copy **Basic Information → App Credentials** (App ID, Client ID, Client Secret, Signing Secret) into the rc or `.env` yourself, and do step 5 of path A. The script's later updates take over the app once its id is in the rc as `DATALAYER_SLACK_<ENV>_APP_ID`.

### C. An app a person brings, for one agent (`agent channels slack app create`)

The apps above are Datalayer's own, one per environment. An app a person brings for one agent (`src/custom-apps.ts`, connected with `agent channels slack install AGENT --own-app A…`) is made by the agent CLI, not by `make slack-app`:

```bash
read -rs SLACK_CONFIG_TOKEN && export SLACK_CONFIG_TOKEN   # a configuration token, as in path A, step 1
agent channels slack app create --name "Datalayer Exercise"
```

It checks its manifest (`apps.manifest.validate`), creates the app (`apps.manifest.create`), then sets the events and the Request URL (`apps.manifest.update`), which holds the app's id: `/slack/apps/<app id>/events`. The app's secrets go to `~/.datalayer/slack/<app id>.json` (mode 600), where `install --own-app` reads the signing secret; nothing secret is printed. It then prints what stays with a person: install the app to the workspace, read its bot token, ship an agent through it, verify the Request URL on the app's **App Manifest** page (Slack verifies a URL a manifest set only when asked, and this service answers the challenge once the app is connected), invite it to a channel. Without a token it prints every step and creates nothing; `--manual` prints the manifest and the console steps.

Its manifest lives in the CLI (`agent_runtimes/commands/channels.py`, `own_app_manifest`): no redirect URL, no token rotation, and the bot scopes and events of this service (`BOT_SCOPES` in `src/bolt.ts`, `CUSTOM_BOT_EVENTS` in `src/custom-apps.ts`). Change them in both places: the install refuses a token that lacks a scope, and answers the events to subscribe to. It asks `features.agent_view`, where the manifests here ask `features.assistant_view`: Slack takes `agent_view` alone from an app created now, and keeps `assistant_view` for older apps until February 2027 ([Migrating to the Agent messaging experience](https://docs.slack.dev/ai/migrating-to-agent-messaging)).

## Datalayer workspace setup: Socket Mode

Follow these steps in order. They create a development-only Slack app and keep all work in memory.

### 1. Install the repository

```bash
cd tech/datalayer/slack   # from datalayer-osp/src
npm ci
cp .env.example .env
chmod 600 .env
```

The development commands load `.env` automatically. The file is ignored by Git.

### 2. Create the Slack app from the manifest

1. Open [Slack API apps](https://api.slack.com/apps), choose **Create New App**, then **From an app manifest**.
2. Select the development workspace.
3. Choose YAML and paste [`manifests/development.yaml`](manifests/development.yaml).
4. Review and create the app.
5. Under **Install App**, choose **Install to Workspace**, approve the scopes, and copy the **Bot User OAuth Token** beginning with `xoxb-`.

The development manifest intentionally disables token rotation for this single-workspace static-token workflow. [Slack does not allow rotation to be turned off after it is enabled](https://docs.slack.dev/authentication/using-token-rotation/). If an existing development app already has rotation enabled, either use the HTTP/OAuth setup below or create a fresh development app from the current manifest. Staging and production keep rotation enabled.

### 3. Create the Socket Mode token

1. In the app's **Settings → Socket Mode**, enable Socket Mode.
2. In **Settings → Basic Information → App-Level Tokens**, choose **Generate Token and Scopes**.
3. Name it `datalayer-local`, add the app-level `connections:write` scope, generate it, and copy the `xapp-` value.

The [`connections:write` scope](https://docs.slack.dev/reference/scopes/connections.write/) belongs to the app-level token; it is not a bot scope.

### 4. Collect the Slack identifiers

- `DATALAYER_SLACK_APP_ID`: **Settings → Basic Information → App Credentials → App ID**.
- `DATALAYER_SLACK_TEAM_ID`: the workspace ID returned by Slack's `auth.test` method.
- `DATALAYER_SLACK_BOT_USER_ID`: the `user_id` returned by the same call.

Put the bot token into `.env` temporarily, load it, and ask Slack for the two identifiers:

```bash
set -a
. ./.env
set +a
curl --fail-with-body --silent --show-error \
  -H "Authorization: Bearer ${DATALAYER_SLACK_BOT_TOKEN}" \
  https://slack.com/api/auth.test
```

The response must contain `"ok":true`. Copy `team_id` to `DATALAYER_SLACK_TEAM_ID` and `user_id` to `DATALAYER_SLACK_BOT_USER_ID`. Do not paste the response into an issue or commit it.

### 5. Collect the Datalayer development values

You need four values from the Datalayer environment that will receive the turn:

- `DATALAYER_API_URL`: origin exposing the Slack host turn contract, without a trailing API path;
- `DATALAYER_DEFAULT_APP_ID`: the uid of your deployment of the LOOP application, kept always on (Studio → Deploy);
- `DATALAYER_DEV_PRINCIPAL_ID`: the Datalayer principal represented by your Slack user;
- `DATALAYER_API_KEY`: the existing development API key exported in your shell. The Makefile maps it to the adapter's development host-token variable only for the child process.

You also need your Slack member ID for `DATALAYER_DEV_SLACK_USER_ID`. In Slack, open your profile, choose **More → Copy member ID**.

Use the Datalayer CLI to sign in and display your principal UID:

```bash
datalayer login
datalayer whoami --details
```

Copy the displayed `UID` into `DATALAYER_DEV_PRINCIPAL_ID`. Confirm that the CLI's existing API key is exported in your shell:

```bash
test -n "${DATALAYER_API_KEY}" && echo "Datalayer API key is available"
```

The local Makefile passes `DATALAYER_API_KEY` to the adapter as `DATALAYER_DEV_HOST_TOKEN` only in the `dev-socket` process. It does not copy the credential into `.env`, logs or command output. This existing API key is a development bootstrap only; third-party customers must use the audience-bound account-link and host-token exchange described above.

If the deployment is not kept always on, or the target Datalayer environment does not yet run the session API with `external_event_id`, Slack setup can still be verified through App Home and receipt of events, but prompts cannot complete.

### 6. Fill `.env`

Set these values and leave the Solr and OAuth values blank:

```dotenv
NODE_ENV=development
PORT=3000
DATALAYER_SLACK_TRANSPORT=socket
DATALAYER_SLACK_STORE=memory

DATALAYER_API_URL=https://your-datalayer-api.example
DATALAYER_WEB_URL=https://datalayer.ai
DATALAYER_DEFAULT_APP_ID=your-deployed-application-id
DATALAYER_DEV_PRINCIPAL_ID=your-datalayer-principal-id
DATALAYER_DEV_SLACK_USER_ID=U0123456789

DATALAYER_SLACK_APP_ID=A0123456789
DATALAYER_SLACK_APP_TOKEN=xapp-...
DATALAYER_SLACK_BOT_TOKEN=xoxb-...
DATALAYER_SLACK_BOT_USER_ID=U0123456789
DATALAYER_SLACK_TEAM_ID=T0123456789
```

Never commit `.env`, Slack tokens, Datalayer tokens, database passwords or encryption keys.

### 7. Validate and start

```bash
make check
make dev-socket
```

Successful startup ends with a message similar to:

```text
@Datalayer Slack is listening on 3000 (socket).
```

Keep that terminal running.

`make dev-socket` fails before starting when `DATALAYER_API_KEY` is unavailable. To bypass the Makefile intentionally, provide the adapter-specific value for one command:

```bash
DATALAYER_DEV_HOST_TOKEN="${DATALAYER_API_KEY}" npm run dev:socket
```

### 8. Exercise the app

1. Open the app in Slack and select its **Home** tab. It should show **Account: Connected** and the configured default application.
2. Send a direct message such as `Summarize the launch risks`.
3. Invite the app to a test channel, then send `@Datalayer summarize the launch risks`.
4. Confirm the reply is in the mention's thread, not a new top-level message.

If the Datalayer host contract is available, the `_Working…_` placeholder is progressively replaced by the answer. If it is unavailable, see the terminal error and the troubleshooting table below; do not interpret the placeholder as a successful run.

### 9. Bind the development app to run1 (its own host key)

Development mode's key (`DATALAYER_DEV_HOST_TOKEN`) answers turns, but it binds nothing: no session is mapped, so approvals, finished turns and other deliveries never reach Slack, App Home cannot link a person, and the channel rules and handoffs have no installation to apply to. To try those with `Datalayer Dev` over Socket Mode, give it a real host installation on run1, as the Deploy card does for a deployed workspace. You need your Datalayer API key, the uid of a deployment you own that is kept always on, and the `DATALAYER_SLACK_APP_ID` and `DATALAYER_SLACK_TEAM_ID` of your `.env`.

1. **Set up the installation** as the deployment's owner. The answer holds a one-use bind code, valid ten minutes; it is kept in a shell variable, never printed:

   ```bash
   API=https://run1.datalayer.run/api/ai-agents/v1/agents/hosts
   DEPLOYMENT=your-deployment-uid
   CODE=$(curl --fail-with-body -sS -X POST "$API" \
     -H "Authorization: Bearer ${DATALAYER_API_KEY}" -H 'content-type: application/json' \
     -d "{\"kind\":\"slack\",\"name\":\"Datalayer Dev\",\"deployments\":[\"$DEPLOYMENT\"],\"default_deployment\":\"$DEPLOYMENT\"}" \
     | jq -r .bind_code)
   test -n "$CODE" && [ "$CODE" != null ] && echo "bind code received"
   ```

2. **Bind it as the workspace.** The external id is `<app id>:-:<team id>` (`-` when there is no Enterprise Grid). The host key is answered once, so it goes straight to `.env`:

   ```bash
   set -a; . ./.env; set +a
   KEY=$(curl --fail-with-body -sS -X POST "$API/bind" -H 'content-type: application/json' \
     -d "{\"code\":\"$CODE\",\"external_id\":\"${DATALAYER_SLACK_APP_ID}:-:${DATALAYER_SLACK_TEAM_ID}\",\"name\":\"Datalayer Dev\"}" \
     | jq -r .host_key)
   test -n "$KEY" && [ "$KEY" != null ] && printf 'DATALAYER_HOST_KEY=%s\n' "$KEY" >> .env && echo "host key saved to .env"
   unset CODE KEY
   ```

   A spent or expired code answers an error and saves nothing: run step 1 again.

3. **Restart** `make dev-socket` (with `DATALAYER_API_URL=https://run1.datalayer.run` in `.env`). With `DATALAYER_HOST_KEY` set, every turn goes through the host credential exchange for the linked Slack member, and the outbox is read every `DATALAYER_DELIVERY_POLL_SECONDS` (30): Socket Mode needs no public address for deliveries.

4. **Link yourself.** Open **Datalayer Dev → Home** in Slack and choose _Connect your Datalayer account_. It opens `/hosts/link?code=…` on `DATALAYER_WEB_URL`; that page must reach run1's ai-agents (a landing whose API is run1). If yours reaches another plane, copy the `code` from the opened address and confirm it yourself within ten minutes:

   ```bash
   curl --fail-with-body -sS -X POST "$API/links" \
     -H "Authorization: Bearer ${DATALAYER_API_KEY}" -H 'content-type: application/json' \
     -d '{"code":"the-code-from-the-address"}' | jq '{success, host: .host.name}'
   ```

   App Home then says you are connected. Each other person links the same way, with their own key.

5. **Try it:** a prompt in a direct message or a mention, then a tool that asks approval (the card, privately in a channel), a decision in Datalayer's Tool Approvals (every card updated).

To end the installation, uninstall the app in Slack (it calls `DELETE …/self`), or end it yourself and remove the key:

```bash
curl --fail-with-body -sS -X DELETE "$API/self" \
  -H "X-Datalayer-Host-Key: $(sed -n 's/^DATALAYER_HOST_KEY=//p' .env)" >/dev/null && echo ended
sed -i '/^DATALAYER_HOST_KEY=/d' .env
```

## HTTP and OAuth development

Use this path to test public HTTPS ingress, multi-workspace installation, encrypted credentials, token rotation and uninstall cleanup. It requires a public HTTPS tunnel and a SolrCloud with the platform's configset.

### 1. Start Solr

Use a development SolrCloud, or start an isolated local one with the platform's configset (`k8s/services/plane/etc/dockerfiles/datalayer-solr/config` of the services repository) and make the collection:

```bash
docker run --name datalayer-slack-solr -p 127.0.0.1:8983:8983 \
  -v "$PWD/config:/opt/solr/dlconfig:ro" -d solr:9.10.0 solr-foreground -c
docker exec datalayer-slack-solr solr create -c slack -d /opt/solr/dlconfig -n slack-conf
```

This example password is only for a database bound to your development machine. Use a secret manager and TLS for any shared environment.

### 2. Expose port 3000 over HTTPS

For example, with ngrok:

```bash
ngrok http 3000
```

Copy the generated HTTPS origin, such as `https://example.ngrok-free.app`. Tunnel hostnames often change when restarted; update Slack and `.env` whenever yours changes.

### 3. Configure Slack URLs

In the development app settings, set these exact URLs using the tunnel origin:

- **OAuth & Permissions → Redirect URLs:** `https://example.ngrok-free.app/slack/oauth/callback`
- **Event Subscriptions → Request URL:** `https://example.ngrok-free.app/slack/events`
- **Interactivity & Shortcuts → Request URL:** `https://example.ngrok-free.app/slack/events`

Disable Socket Mode for this HTTP test. Copy the App ID, Client ID, Client Secret and Signing Secret from **Basic Information → App Credentials**.

### 4. Configure durable OAuth

Generate two different secrets:

```bash
openssl rand -base64 32
openssl rand -hex 32
```

Use the first as `DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY` and the second as `DATALAYER_SLACK_STATE_SECRET`. Configure `.env`:

```dotenv
NODE_ENV=development
PORT=3000
DATALAYER_SLACK_TRANSPORT=http
DATALAYER_SLACK_STORE=solr
DATALAYER_SOLR_URL=http://127.0.0.1:8983/solr
DATALAYER_SOLR_USERNAME=solr
DATALAYER_SOLR_PASSWORD=any-for-a-local-solr-without-auth

DATALAYER_SLACK_APP_ID=A0123456789
DATALAYER_SLACK_SIGNING_SECRET=...
DATALAYER_SLACK_CLIENT_ID=...
DATALAYER_SLACK_CLIENT_SECRET=...
DATALAYER_SLACK_STATE_SECRET=at-least-32-random-characters
DATALAYER_SLACK_REDIRECT_URI=https://example.ngrok-free.app/slack/oauth/callback
DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY=base64-encoded-32-byte-key
DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY_VERSION=1

DATALAYER_API_URL=https://your-datalayer-api.example
DATALAYER_WEB_URL=https://datalayer.ai
```

The static `DATALAYER_SLACK_BOT_TOKEN`, `DATALAYER_SLACK_APP_TOKEN`, `DATALAYER_SLACK_TEAM_ID` and `DATALAYER_SLACK_BOT_USER_ID` values are not used by the HTTP OAuth path.

### 5. Run and install

```bash
npm run dev:http
```

Install from Datalayer: on the agent's Deploy tab, the Slack card's _Install @Datalayer_ sets up a host installation at ai-agents and opens `https://example.ngrok-free.app/slack/install?datalayer_bind=dlhc_…` (for a local landing, set its `SLACK_APP_URL` to your tunnel origin). This service puts the code in a signed, one-use OAuth `state` and sends you to Slack; at the callback it binds the workspace (`POST /api/ai-agents/v1/agents/hosts/bind`), stores the installation, the host key and, when the delivery address registers, its signing secret, all encrypted in Solr, and makes the installation's default deployment the workspace's default. An expired or spent code stores nothing: the page says to install again from the Deploy tab. Reinstalling without a code (a scope change) keeps the key the workspace had.

In development, `/slack/install` without a code still runs Bolt's plain install (unbound: App Home says the workspace is not connected). Outside development it is refused with a page pointing to the Deploy tab.

Then open @Datalayer's **Home** in Slack and choose _Connect your Datalayer account_: Datalayer's `/hosts/link` page shows the workspace and your Slack member and links them to you on _Link_. The link works once, for ten minutes.

Uninstalling the Slack app (or revoking its bot token) tells Datalayer (`DELETE …/hosts/self`), then deletes its OAuth credentials, host key and tenant bindings; late queued jobs and deliveries then fail closed.

Datalayer pushes approvals and finished turns to `<origin>/datalayer/deliveries/<host uid>` (origin: `DATALAYER_SLACK_PUBLIC_URL`, else that of `DATALAYER_SLACK_REDIRECT_URI`); the outbox is also read every `DATALAYER_DELIVERY_POLL_SECONDS` (30), so a missed push still arrives.

## Production checklist

Do not deploy the development shortcut. A production process must set:

- `NODE_ENV=production`, `DATALAYER_SLACK_TRANSPORT=http` and `DATALAYER_SLACK_STORE=solr`;
- `DATALAYER_SOLR_URL`, `DATALAYER_SOLR_USERNAME` and `DATALAYER_SOLR_PASSWORD` for the cluster's backed-up SolrCloud, whose collection `slack` exists;
- `DATALAYER_SLACK_APP_ID`, `DATALAYER_SLACK_SIGNING_SECRET`, `DATALAYER_SLACK_CLIENT_ID`, `DATALAYER_SLACK_CLIENT_SECRET`, `DATALAYER_SLACK_STATE_SECRET` and the exact `DATALAYER_SLACK_REDIRECT_URI`;
- `DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY` from a secret manager and its explicit key version;
- production `DATALAYER_API_URL` and `DATALAYER_WEB_URL` values;
- the URLs from [`manifests/production.yaml`](manifests/production.yaml), reachable over HTTPS.

Start with `npm run build && npm start`: there is no migration, a record is read as it was written, and the collection's lock documents are made at first start. Production configuration rejects memory storage, any `DATALAYER_DEV_HOST_TOKEN` and any shared `DATALAYER_HOST_KEY`: each installation keeps its own key, bound at install. Do not expose production until ai-agents' host contracts are deployed and the operational health endpoints and public policy/support flows are implemented.

## Configuration reference

| Variable                                                      | Required when                   | Purpose                                                  |
| ------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------- |
| `PORT`                                                        | Always; defaults to `3000`      | Bolt HTTP listener or local Socket Mode process port     |
| `DATALAYER_SLACK_TRANSPORT`                                   | Always                          | `socket` locally or `http` for public ingress            |
| `DATALAYER_SLACK_STORE`                                       | Always                          | `memory` for local work or `solr` for durable/OAuth work |
| `DATALAYER_SOLR_URL`                                          | Solr store                      | Solr's base URL, ending in `/solr`                       |
| `DATALAYER_SOLR_USERNAME` / `DATALAYER_SOLR_PASSWORD`         | Solr store                      | The platform's Solr user                                 |
| `DATALAYER_SLACK_SOLR_COLLECTION`                             | Solr store; defaults to `slack` | The service's collection                                 |
| `DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY`                        | Solr store                      | Base64-encoded 32-byte AES key                           |
| `DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY_VERSION`                | Solr store                      | Positive key version; defaults to `1`                    |
| `DATALAYER_SLACK_APP_TOKEN`                                   | Socket Mode                     | App-level `xapp-` token with `connections:write`         |
| `DATALAYER_SLACK_BOT_TOKEN`                                   | Static development install      | Workspace bot `xoxb-` token                              |
| `DATALAYER_SLACK_APP_ID`                                      | Seeded development or Solr      | Slack application ID                                     |
| `DATALAYER_SLACK_TEAM_ID` / `DATALAYER_SLACK_BOT_USER_ID`     | Seeded Socket Mode development  | Workspace and installed bot user identifiers             |
| `DATALAYER_SLACK_SIGNING_SECRET`                              | HTTP                            | Verifies signed Slack requests                           |
| `DATALAYER_SLACK_CLIENT_ID` / `DATALAYER_SLACK_CLIENT_SECRET` | OAuth; required in production   | Slack OAuth application credentials                      |
| `DATALAYER_SLACK_STATE_SECRET`                                | OAuth; required in production   | At least 32 characters for OAuth state signing           |
| `DATALAYER_SLACK_REDIRECT_URI`                                | OAuth; required in production   | Exact public OAuth callback URL                          |
| `DATALAYER_API_URL`                                           | Always                          | Datalayer host-contract origin                           |
| `DATALAYER_WEB_URL`                                           | Always                          | Base URL used for docs and session links                 |
| `DATALAYER_DEFAULT_APP_ID`                                    | Seeded development              | Deployment uid selected for prompts                      |
| `DATALAYER_HOST_KEY`                                          | Development only                | One host key for workspaces installed without OAuth      |
| `DATALAYER_SLACK_PUBLIC_URL`                                  | Optional                        | Public HTTPS origin Datalayer pushes deliveries to       |
| `DATALAYER_DELIVERY_POLL_SECONDS`                             | Optional; defaults to `30`      | How often the outbox is read; `0` never                  |
| `DATALAYER_DEV_*`                                             | Socket Mode development only    | Temporary principal/link/token bootstrap                 |

## Troubleshooting

| Symptom                                         | Check                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATALAYER_SLACK_APP_TOKEN` configuration error | Socket Mode needs an `xapp-` token with `connections:write`.                                                                                                                                                                                                  |
| `not_authed` or `invalid_auth` from Slack       | Recopy the correct bot/app token. If rotation was enabled, the static token may have expired; use OAuth or recreate the development app.                                                                                                                      |
| App does not receive events                     | Confirm Socket Mode is enabled for the socket path, or that Slack verifies the exact `/slack/events` HTTPS URL for HTTP.                                                                                                                                      |
| App cannot post in a channel                    | Invite `@Datalayer` to that channel; the manifest deliberately omits `chat:write.public`.                                                                                                                                                                     |
| App Home says **Not connected**                 | Choose _Connect your Datalayer account_ and confirm on Datalayer's page. Without that button the workspace was installed without the Deploy card's code: install again from the Deploy tab. In Socket Mode development, verify `DATALAYER_DEV_SLACK_USER_ID`. |
| The install page refuses                        | Start from the agent's Deploy tab: its code is good for ten minutes and works once.                                                                                                                                                                           |
| No approval card arrives                        | The deployment must be kept always on; check that `<origin>/datalayer/deliveries/<host>` is reachable over HTTPS, or wait for the outbox poll.                                                                                                                |
| App Home says no default application            | Set `DATALAYER_DEFAULT_APP_ID` and restart.                                                                                                                                                                                                                   |
| `_Working…_` never becomes an answer            | Inspect the terminal. Confirm the host key or development token, the deployment uid, that it is kept always on and that its runtime is on the `DATALAYER_API_URL` origin.                                                                                     |
| HTTP requests are rejected                      | Confirm the tunnel URL, `DATALAYER_SLACK_SIGNING_SECRET`, system clock and Slack Request URLs.                                                                                                                                                                |
| OAuth callback fails                            | The Slack redirect URL and `DATALAYER_SLACK_REDIRECT_URI` must match exactly, including path and HTTPS origin.                                                                                                                                                |
| Solr startup fails                              | Check `DATALAYER_SOLR_URL` and the Solr user, and that the collection `slack` exists (`/readyz` answers `solr`).                                                                                                                                              |

## Durable storage internals

Production keeps installations, linked identities, application defaults, thread/session bindings, event claims and the durable worker jobs in the cluster's SolrCloud, in the collection `slack` (the platform's configset, made by the plane's `solr-init`; backed up with the AI collections). Configure:

```text
DATALAYER_SLACK_STORE=solr
DATALAYER_SOLR_URL=http://solr-datalayer-solrcloud-common.datalayer-solr.svc.cluster.local/solr
DATALAYER_SOLR_USERNAME=…
DATALAYER_SOLR_PASSWORD=…
DATALAYER_SLACK_APP_ID=A…
DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY=<base64-encoded 32-byte key>
DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY_VERSION=1
```

Each object is one document (`src/solr-store.ts`, `src/solr/records.ts`): `type_s` its kind (`installation`, `oauth_installation`, `user_link`, `thread`, `thread_history`, `turn`, `finished_event`, `approval_card`, `app_default`, `allowances`, `channel_bindings`, `event_policy`, `delivery`, `held_prompt`, `next_application`, `custom_app`, `claim`, `job`, `usage`, `job_replay`, `payload_access`, `lock`), `uid` a ULID minted by the service, `id` made by Solr, `key_s` its natural key, `installation_s` its workspace (removing a workspace removes every record of it), the object itself in `record_stored`, and the fields searched on as dynamic fields. Every write commits softly, so the next read sees it.

Solr's only unique field is `id`, which Solr makes, so a natural key's uniqueness is the service's: every write of a keyed record runs under a lock on its key, one of 32 lock documents taken and given back with optimistic concurrency on their `_version_` and held for a fifteen-second lease. A create-if-absent (an event claimed once, a thread's first turn, a quota count) is then as safe as it was in a transaction, provided one holder's work fits in its lease (a few requests).

Staging and production manifests turn on token rotation: Slack's bot token then lives twelve hours. The worker refreshes it before any post when it expires within two hours (`src/bot-tokens.ts`, with `DATALAYER_SLACK_CLIENT_ID` and `DATALAYER_SLACK_CLIENT_SECRET`), so answers, deliveries and approval cards keep working after a quiet spell with no inbound event. The refresh token is kept encrypted beside the bot token.

Create a key with `openssl rand -base64 32` and keep it in the platform secret manager. The key version is stored with every ciphertext so rotation can be introduced without ambiguous decryptions. Slack tokens are encrypted with AES-256-GCM and bound to their installation key as authenticated data.

The queue (`src/solr/queue.ts`) claims a job by a conditional write on its `_version_`, so several workers never take the same job. Failed jobs retry with bounded exponential backoff, become dead after five attempts, and jobs abandoned by a worker are reclaimed after five minutes (a job being worked renews its lease every minute). An inbound event's claim and its job are written under the claim's lock, the job first: a failure between the two can enqueue a job twice (the turn's own claim answers the second), never lose one.

Dead jobs are handled with `DATALAYER_OPERATOR_KEY=<your Datalayer key> node dist/dead-letters.js list | replay <id> | payload <id> <reason>`, in a service pod (it reads the service's `DATALAYER_SOLR_*`): `kubectl exec -n datalayer-api deploy/datalayer-slack-worker -- env DATALAYER_OPERATOR_KEY=<your Datalayer key> node dist/dead-letters.js list`. The key is checked at IAM (`GET /api/iam/v1/whoami` at `DATALAYER_IAM_URL`, core1 by default): the operator is the person it is, and only with the `platform_admin` role; their uid is what every replay and payload read keeps. A job's id is its uid. `list` shows metadata and a hash of each payload, never its words. `replay` puts a dead job back to work once, and every replay, refused or not, is kept (`job_replay`) with the operator. `payload` reads a dead job's payload only (a live job or an unknown id is refused), needs a reason of ten characters or more, is kept (`payload_access`), and its credentials are redacted. Neither the container's user nor a name typed in the environment is ever taken for the operator.

The service and the dead-letters bin use the same Solr user: the separate database role that once kept dead payloads from the service (S-405) has no Solr counterpart. Who may run the bin is who may exec into a service pod (Kubernetes RBAC, recorded in the API server's audit log) and holds a Datalayer key with the `platform_admin` role; the uid IAM names is the operator every record keeps.

## Checks

```bash
npm run check
```

This runs formatting, lint, type checking, the bundle-graph gate and manifest checks, unit tests, and the esbuild bundle. In the monorepo, agent-runtimes' `lib/portable` comes from its `watch:lib`; in a standalone clone, run `npm run fetch:agent-runtimes` after `npm install` first.

Render the three manifests after changing the template:

```bash
npm run manifest:render
```

`npm run manifest:render` refuses a template whose rendering does not validate. `npm run manifest:check` (CI) fails when a committed manifest is not byte for byte what the template renders, or does not validate on its own. The check validates against the schema of the fields this app uses; it does not call Slack's `apps.manifest.validate`, which needs an app configuration token.

## Security boundary

- Slack request verification is delegated to Bolt's signed HTTP receiver in HTTP mode.
- A Slack bot or installation token never represents the human asking the question.
- The linked Datalayer principal is carried by an audience-bound host token.
- The baseline app receives only direct mentions and direct messages; it does not request channel-history scopes.
- Slack event ids are claimed before a turn, so a retry cannot start a second turn; an OAuth state and a delivery are each claimed once too.
- An agent's own post is asked by Datalayer only, signed with the installation's own secret under the key kept with it; a mass mention is refused unless Datalayer allowed it, and the words are never logged.
- Each workspace's host key is answered once at install and kept encrypted beside its bot token, never logged; deliveries are verified with that installation's own secret.
- An approval is decided only by the person who pressed, exchanged for their own host token: Datalayer decides only its owner's, and only the digest the card showed.
- The authoritative conversation, approval and audit record remains in Datalayer.

User and administrator documentation will be published at [datalayer.ai/docs/agents/channels/slack](https://datalayer.ai/docs/agents/channels/slack).

## The core1 and run1 hosts

Datalayer's planes are now served at `core1.datalayer.run` (core: IAM) and `run1.datalayer.run` (runtimes and AI); `prod1` and `r1` are no longer served. The bot keeps its own host, `slack.datalayer.run`, so its endpoint is unchanged. The app's settings in api.slack.com/apps that still name `prod1` or `r1` (an OAuth redirect, a link) are to be taken over later.
