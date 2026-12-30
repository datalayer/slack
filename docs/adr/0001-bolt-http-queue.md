# ADR 0001: Bolt for JavaScript, signed HTTPS and a durable queue

- **Status:** accepted on 7 October 2026. Recorded on 16 October 2026 (S-002).

## Context

The service receives Slack Events API deliveries and interactive actions, for
every app a person brought for an agent. Slack expects an acknowledgement within three seconds and retries
deliveries that are not acknowledged. An answer comes from a Datalayer session
that can run for minutes and needs approvals. The service has to:

- scale beyond one replica;
- survive restarts without losing acknowledged work;
- never run a turn twice.

## Decision

1. **TypeScript on Node.js ≥ 20 with `@slack/bolt`.** Bolt is the official
   Slack framework. It gives the signature verification (raw body,
   constant-time comparison, a five-minute window), used at each app's own
   route with that app's signing secret, the listeners and the Web API client. The business rules live outside the Bolt
   listeners (`src/service.ts`, `src/deliveries.ts`, `src/routing.ts`), so
   tests drive them with fixtures.
2. **Signed HTTPS only, each app at its own route.** No app is shared: every
   app is brought by a person (`agent channels slack app create`, then
   `agent channels slack install <deployment-uid> --own-app <app id>`), its
   events posted to `/slack/apps/<app id>/events` and verified with its own
   signing secret. There is no Socket Mode and no OAuth distribution. Config
   validation refuses production without a public origin and the durable
   store.
3. **Persist, then acknowledge, then work.** A listener normalizes the event
   and enqueues it, and Bolt acknowledges it. A worker claims the event id once
   (`slack_event_claims`) and does the work. The production queue is Postgres
   (`slack_jobs`, `FOR UPDATE SKIP LOCKED`, exponential retry, dead after five
   attempts, a five-minute lease that is reclaimed).
4. **Postgres from the plane's CloudNativePG operator** holds the store and the
   queue: one infrastructure family the plane already runs.

## Rejected alternatives

- **ai-agents' own `/slack` routes** (services e5fcfb9f, removed in
  **52f89858**). ai-agents served `POST /slack/events` and kept bot tokens
  among the owner's secrets. That made Slack a second agent host inside the
  authority, with Slack-specific authorization paths and tokens in the wrong
  store. It was replaced by generic `/agents/hosts` contracts that any host uses
  (ADR 0002). Consequence: nothing Slack-specific remains in ai-agents.
- **Socket Mode in production.** One WebSocket per app means no horizontal
  ingress, no standard load balancing or health checks, and a single
  connection whose drop stalls every workspace. Slack recommends HTTP for
  distributed apps. It stays as a development transport.
- **Doing the work inside the listener.** A slow Datalayer turn would miss
  Slack's three-second window, and Slack would retry. Retries would then
  depend on idempotency alone, and a restart would lose the in-flight turn.
- **Python (Bolt for Python) beside the services.** Rejected because the
  portable clients and reducers that Slack reuses (Core, agent-runtimes) are
  TypeScript.
- **A new queue family (Redis, Pulsar, Kafka).** Postgres already holds the
  installations, and a job enqueued in the same database can share its
  transaction with the idempotency claim.

## Consequences

- The service needs a Postgres database and an encryption key before
  production (needs_user: N3, N4).
- Ingress replicas and workers can scale apart: the same image runs with the
  queue consumer on or off (A-17, the chart in `k8s/services`).
- `/healthz` reports liveness. `/readyz` checks only the database and the
  queue, never Slack or Datalayer, so a dependency outage does not flap the
  pods.

## Note, 13 November 2026

The store and the queue moved from Postgres to the cluster's SolrCloud, in
the collection `slack` (the user: "we should not use postgresql at all";
version 0.2.0). The decisions above stand: persist, then acknowledge, then
work. Points 3 and 4 now read Solr: a job is claimed by a conditional write
on its `_version_`, retried, dead after five attempts and reclaimed after a
five-minute lease; the idempotency claim and its job are written under the
claim's lock, the job first, rather than in one transaction (a failure
between the two can enqueue a duplicate, which the turn's claim answers,
never lose an event). `/readyz` checks the collection.
