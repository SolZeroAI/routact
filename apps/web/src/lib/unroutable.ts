// Why jobs couldn't route (GET /api/workspaces/:id/unroutable), for the Router page, and the
// words for each reason, which Admin › Routing shares.
import type { SkipReason } from "@kinhin-relay/activity";
import { RUNNER_KEYS, RUNNER_LABELS, type RunnerKey } from "@kinhin-relay/runner-order";
import { DOCS_URL } from "@/components/site-footer";
import { api } from "@/lib/api";
import { startOfDay } from "@/lib/time-zone";

export type SetupReason =
  | "install_suspended"
  | "no_repo_access"
  | "runner_group"
  | "unreadable_job"
  | "other";

/** What kept a relay from routing, without its count. */
export type ReasonKey =
  | { kind: "routing"; provider: string; reason: string }
  | { kind: "setup"; provider: null; reason: SetupReason };

export type FailedJob = {
  at: number;
  repository: string | null;
  runId: number | null;
  runAttempt: number | null;
  workflow: string | null;
  job: string | null;
};

export type UnroutableReason = ReasonKey & { count: number; latest: FailedJob };

export type UnroutableReport = {
  from: number;
  to: number;
  failed: number;
  reasons: UnroutableReason[];
};

export const UNROUTABLE_DAYS = 7;

/** The last UNROUTABLE_DAYS days, today included, from the reader's midnight. */
export function getUnroutable(workspaceId: string, now = Date.now()) {
  const from = startOfDay(now, 1 - UNROUTABLE_DAYS);

  return api<UnroutableReport>(
    `/workspaces/${encodeURIComponent(workspaceId)}/unroutable?from=${from}&to=${now}`,
  );
}

const ROUTING_REASONS: Record<SkipReason | "not_in_order", string> = {
  no_machine: "no machine online and idle",
  machine_full: "every machine full",
  machine_paused: "machine paused",
  machine_not_shared: "machine only runs its owner's jobs",
  machine_unhealthy: "machine failing jobs in setup",
  github_rate_limited: "GitHub API limit reached",
  public_repo: "public repo",
  personal_account: "personal account",
  not_configured: "not set on the relay",
  no_size: "no runner that size",
  too_many_labels: "more than one label",
  not_provider_label: "label isn't the provider's",
  minutes_limit: "over the minutes limit",
  minutes_runway: "minutes running out",
  provider_unhealthy: "not picking up jobs",
  spend_limit: "over the spend limit",
  start_limit: "out of job starts",
  provider_held: "provider would hold it",
  provider_no_access: "provider can't see the repo",
  turned_off: "turned off in the runner order",
  not_in_order: "not in the runner order",
};

const SETUP_REASONS: Record<SetupReason, string> = {
  install_suspended: "GitHub App install suspended",
  no_repo_access: "No access to the repo",
  runner_group: "Runner group leaves the repo out",
  unreadable_job: "Couldn't read the job",
  other: "Other setup problem",
};

const isRunnerKey = (key: string): key is RunnerKey =>
  (RUNNER_KEYS as readonly string[]).includes(key);

const providerName = (key: string) =>
  isRunnerKey(key) ? RUNNER_LABELS[key] : key.charAt(0).toUpperCase() + key.slice(1);

/** "Self-hosted: no machine online and idle", or a setup problem's own words. */
export function reasonText(reason: ReasonKey) {
  if (reason.kind === "setup") return SETUP_REASONS[reason.reason];
  const text = ROUTING_REASONS[reason.reason as SkipReason] ?? reason.reason.replaceAll("_", " ");

  return `${providerName(reason.provider)}: ${text}`;
}

/** The reason's code, as the API and logs spell it. */
export const reasonCode = (reason: ReasonKey) =>
  reason.kind === "setup" ? reason.reason : `${reason.provider}.${reason.reason}`;

/** Where to fix a reason: a dashboard page, the docs, or only a hint when it's fixed on this page. */
export type ReasonFix =
  | { label: string; to: "/runners" | "/usage" | "/settings/github" | "/settings/providers" }
  | { label: string; to: "/providers/$provider"; provider: string }
  | { label: string; href: string }
  | { label: string };

const RELAY_DOCS = `${DOCS_URL}/reference/relay-inputs`;

export function reasonFix(reason: ReasonKey): ReasonFix | null {
  if (reason.kind === "setup") {
    if (reason.reason === "unreadable_job" || reason.reason === "other") return null;

    return { label: "Check GitHub access", to: "/settings/github" };
  }

  const { provider } = reason;
  const name = providerName(provider);
  const page = { to: "/providers/$provider" as const, provider };

  switch (reason.reason as SkipReason) {
    case "no_machine":
    case "machine_full":
    case "machine_paused":
    case "machine_not_shared":
    case "machine_unhealthy":
      return { label: "Check your runners", to: "/runners" };
    case "minutes_limit":
    case "minutes_runway":
    case "spend_limit":
      return provider === "github"
        ? { label: "See GitHub minutes", to: "/usage" }
        : { label: `See ${name} usage`, ...page };
    case "start_limit":
    case "provider_held":
    case "provider_unhealthy":
      return { label: `See ${name}`, ...page };
    case "provider_no_access":
      return { label: "Check provider connections", to: "/settings/providers" };
    case "not_configured":
    case "too_many_labels":
    case "not_provider_label":
      return { label: "See relay inputs", href: RELAY_DOCS };
    case "no_size":
      return { label: "Pick a size it sells, or add a step that has it" };
    case "turned_off":
      return { label: "Turn it back on in the runner order" };
    default:
      return null;
  }
}
