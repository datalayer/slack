import {
  answerHealth,
  type ReadinessChecks,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import type { CustomRoute } from "@slack/bolt";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Liveness and readiness as Bolt routes (S-101): the
 * shared host kit's `/healthz` and `/readyz`, served by Bolt's receiver.
 */
export function healthRoutes(checks: ReadinessChecks): CustomRoute[] {
  return ["/healthz", "/readyz"].map((path) => ({
    method: ["GET"],
    path,
    handler: (request: IncomingMessage, response: ServerResponse) => {
      answerHealth(checks, request, response);
    },
  }));
}
