/**
 * The API's logger (@kinhin-relay/log). Every line names an event from API_EVENTS, so a typo fails
 * the typecheck and this list is the catalog of what the API logs. docs/observability.md has the
 * line shape and which events are wide events, the ones dashboards count.
 *
 *   log.info("routing.decision", "job routed", { result: "routed", step: "machine" });
 *
 * Work that spans calls adds its ids once with withLogContext (an entry point) or addLogContext
 * (once they're known), and every line inside carries them.
 */
import { env } from "cloudflare:workers";
import { createLogger, type Level } from "@kinhin-relay/log";
import type { Env } from "./env.ts";

export { addLogContext, withLogContext } from "@kinhin-relay/log";

const API_EVENTS = [
  // Wide events: one per unit of work, with every field a chart groups or filters by.
  "routing.decision",
  "webhook.processed",
  "machine.dispatch",
  // API requests (src/app.ts, src/errors.ts).
  "http.request_failed",
  // GitHub webhooks (src/ingest/webhook-queue.ts).
  "webhook.dead_lettered",
  // The CI history archive (src/ingest/archive.ts).
  "archive.send_failed",
  "webhook.dead_letter_not_archived",
  // The Router (src/durable-objects/router.ts).
  "router.requeued",
  "router.machine_skipped",
  "router.owner_access_unknown",
  "router.spillover_not_sent",
  "router.waiting_count_not_sent",
  "github.runners_unavailable",
  "github.apps_unavailable",
  "provider.health_trial",
  "provider.health_changed",
  "provider.repo_trial",
  "provider.repo_missed",
  "provider.repo_recovered",
  "machine.health_trial",
  "machine.health_changed",
  "machine.health_not_recorded",
  // Everything else, by area.
  "account.deleted",
  "account.github_grant_revoke_failed",
  "admin.dead_letter_discarded",
  "admin.dead_letter_replayed",
  "admin.dead_letters_replayed",
  "admin.price_check_run",
  "admin.user_deleted",
  "admin.user_role_changed",
  "admin.workspace_deleted",
  "ai.call",
  "checks.failing_tests_comment",
  "checks.failing_tests_failed",
  "checks.pr_files_stopped",
  "checks.pull_request_checked",
  "email.no_binding",
  "email.not_rendered",
  "email.operators_not_read",
  "email.send_failed",
  "email.sent",
  "loops.contact_added",
  "loops.contact_failed",
  "evaluation.cancel_failed",
  "evaluation.workflow_not_started",
  "evaluation.workflow_not_stopped",
  "github.enterprise_read_failed",
  "github.membership_sync_skipped",
  "github.rate_limit_read_failed",
  "github.repo_checks_failed",
  "github.run_history_failed",
  "github.runner_group_check_failed",
  "installation_task.dropped",
  "installation_task.job_types_failed",
  "installation_task.pr_files_failed",
  "installation_task.retrying",
  "machine.connection_taken_over",
  "machine.job",
  "machine.mac_app_first_use_not_saved",
  "machine.job_not_reached_runner",
  "machine.routing_label_not_removed",
  "machine.run_job_not_read",
  "machine.sent_job_not_checked",
  "machine.takeover_not_reported",
  "operator.health_alert_not_posted",
  "operator.health_alerts",
  "operator.health_issues_not_recorded",
  "operator.digest_blocks_refused",
  "operator.digest_not_sent",
  "operator.ping_not_sent",
  "operator.ping_not_queued",
  "operator.uninstall_ping_failed",
  "operator.product_events_not_sent",
  "pick.actor_not_found",
  "pick.blocked",
  "pick.check_saving_not_recorded",
  "pick.cleanup_failed",
  "pick.evaluation",
  "pick.gave_up",
  "pick.not_recorded",
  "pick.pinned_job",
  "provider.actions_usage_failed",
  "provider.boat_connect_failed",
  "provider.boat_limits_unreadable",
  "provider.boat_me_unreadable",
  "provider.boat_readiness_unreadable",
  "provider.groundbox_connect_failed",
  "provider.groundbox_key_unreadable",
  "provider.groundbox_revoke_failed",
  "provider.groundbox_unreadable",
  "provider.health_update_failed",
  "provider.price_check",
  "provider.sync_failed",
  "provider.sync_not_queued",
  "retry.annotations_unavailable",
  "retry.cap_reached",
  "retry.decision",
  "runner.poll_message_dropped",
  "runner.version_lookup_failed",
  "status.read_failed",
  "stranded.cleanup_failed",
  "stranded.ended",
  "stranded.not_ended",
  "sweep.orphaned_job_ended",
  "sweep.orphaned_job_failed",
  "sweep.orphaned_jobs",
  "sweep.pick_rescued",
  "sweep.pick_runner_removed",
  "sweep.pick_sweep_failed",
  "sweep.relays_waiting",
  "takeover.checked",
  "takeover.cleanup_failed",
  "takeover.failed",
  "takeover.retrying",
  "telemetry.batch_failed",
  "telemetry.exports_unreadable",
  "telemetry.job_log_failed",
  "telemetry.job_log_not_queued",
  "telemetry.send_failed",
  "telemetry.spans_not_queued",
  "webhook.dead_letter_alert_not_sent",
  "webhook.dead_letters_rising",
  "webhook.last_error_not_recorded",
  "pick.finished",
  "retry.requested",
  "github.membership_sync_failed",
  "github.token_refresh_refused",
  "github.installation_token_minted",
  "github.installation_token_limited",
  "github.token_save_failed",
  "github.authorization_revoked",
  "d1_cache.unreadable",
  "report_cache.put_failed",
  "d1.read_retried",
  "auth.log",
  "flags.evaluation_failed",
  "admin.change",
  "runner.registered_on_org",
  "provider.blacksmith_cli_run",
  "lint.step",
  "container.step",
  "stripe.event_received",
  "stripe.event_failed",
  "stripe.signature_invalid",
] as const;

export type ApiEvent = (typeof API_EVENTS)[number];

const LEVELS: readonly string[] = ["debug", "info", "warn", "error"] satisfies Level[];

export const log = createLogger<ApiEvent>(() => {
  // Read on the first line, once the Worker's bindings exist; tests get an empty env.
  const vars = (env ?? {}) as Partial<Env>;

  return {
    service: "api",
    env: vars.LOG_ENV ?? "production",
    version: vars.CF_VERSION_METADATA?.id,
    level: LEVELS.includes(vars.LOG_LEVEL ?? "") ? (vars.LOG_LEVEL as Level) : "info",
    format: vars.LOG_FORMAT === "pretty" ? "pretty" : "json",
  };
});

/**
 * One `machine.dispatch` line: a job handed to a machine, from its `queued` webhook or from the
 * line of jobs waiting for a slot. `error` when sending threw.
 */
export function logDispatch(fields: {
  source: "webhook" | "waiting_line";
  result: "sent" | "already_sent" | "offline" | "wrong_place" | "error";
  routeId: string;
  machineId: string;
  workspaceId: string;
  jobId?: number;
  sendMs?: number;
  waitMs?: number;
  error?: unknown;
}) {
  const { result } = fields;

  if (result === "sent" || result === "already_sent")
    log.info("machine.dispatch", "job sent to machine", fields);
  else if (result === "error") log.error("machine.dispatch", "job not sent to machine", fields);
  else log.warn("machine.dispatch", "job not sent to machine", fields);
}
