import { app } from "./app.ts";
import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import type { Env } from "./env.ts";
import type { InstallationTask } from "./github/installation-queue.ts";
import type { OperatorPingMessage } from "./operator/ping-queue.ts";
import type { TelemetryMessage } from "./telemetry/export.ts";
import type { JobLogMessage } from "./telemetry/logs.ts";
import { wellKnown } from "./auth/well-known.ts";
import { handleQueue } from "./effect/queue.ts";
import { handleScheduled } from "./effect/scheduled.ts";

export { ContainerRunner } from "./durable-objects/container-runner.ts";

export { BlacksmithSyncer } from "./durable-objects/blacksmith-syncer.ts";

export { LintRunner } from "./durable-objects/lint-runner.ts";

export { MachineLink } from "./durable-objects/machine-link.ts";

export { PickRunner } from "./durable-objects/pick-runner.ts";

export { Router } from "./durable-objects/router.ts";

export { StrandedJob } from "./durable-objects/stranded-job.ts";

export { ProviderTakeover } from "./durable-objects/provider-takeover.ts";

export { EvaluationWorkflow } from "./workflows/evaluation.ts";

// HTTP, queues and crons all run through Effect (src/effect). GitHub webhooks arrive on a queue
// from the ingress Worker (apps/webhooks), not over HTTP; the cron's per-installation work, the
// spans for workspaces' trace exports and the jobs whose logs they export have queues of their own
// (src/effect/queue.ts). The crons' tasks are listed in src/effect/scheduled.ts.
export default {
  fetch: (request, env, ctx) => wellKnown(request, env) ?? app.fetch(request, env, ctx),
  queue: (batch, env) => handleQueue(batch, env),
  scheduled: (controller, env) => handleScheduled(controller, env),
} satisfies ExportedHandler<
  Env,
  WebhookMessage | InstallationTask | TelemetryMessage | JobLogMessage | OperatorPingMessage
>;
