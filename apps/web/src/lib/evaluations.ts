// Provider evaluations (apps/api/src/reports/evaluations.ts): a workflow run five times on a provider,
// compared with its recent runs. These mirror the API's shapes.
import { AUTO_SIZES, labelForSize } from "@kinhin-relay/providers";
import { api } from "@/lib/api";

export const EVALUATION_RUNS = 5;

export type EvaluationState =
  | "dispatching"
  | "waiting"
  | "running"
  | "done"
  | "failed"
  | "cancelled";

export interface EvaluationWorkflow {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  path: string;
  runs: number;
  baselineRuns: number;
  medianMs: number | null;
  /** null while the run history is still being read: GitHub listed the workflow, no run named it yet. */
  relayed: boolean | null;
  dispatched: boolean;
}

export interface Split {
  waitMs: number;
  runMs: number;
}

export interface AttemptJob {
  /** The GitHub job's id, for reading why it failed. */
  id: number;
  name: string;
  status: "queued" | "running" | "done";
  conclusion: string | null;
  /** The step that failed, such as "2. Set up runner". */
  failedStep: string | null;
  split: Split | null;
  /** What it cost at its runner's list price once finished, or null without one. */
  usd: number | null;
  onProvider: boolean;
}

export interface Attempt {
  attempt: number;
  status: "waiting" | "running" | "done";
  conclusion: string | null;
  ms: number | null;
  /** The run's cost at list prices, once done; null when a job ran without a price. */
  usd: number | null;
  jobs: AttemptJob[];
}

export interface JobComparison {
  name: string;
  baseline: Split | null;
  cold: Split | null;
  warm: Split | null;
  /** Medians of what the job cost at list prices: today, run 1, and runs 2 on. */
  usd: { baseline: number | null; cold: number | null; warm: number | null };
  onProvider: boolean;
}

export interface EvaluationReport {
  id: string;
  state: EvaluationState;
  error: string | null;
  provider: string;
  vcpus: number;
  label: string;
  repositoryId: number;
  repository: string;
  workflow: string | null;
  workflowPath: string;
  ref: string;
  /** On a branch `kinhin-relay benchmark` pushed: the commit whose push run is run 1. */
  headSha: string | null;
  runs: number;
  runId: number | null;
  createdAt: number;
  finishedAt: number | null;
  attempts: Attempt[];
  baseline: {
    /** The default branch's runs, or pull requests' for a workflow that runs only on them. */
    from: "default_branch" | "pull_request";
    runs: number;
    medianMs: number | null;
    waitMs: number | null;
    usd: number | null;
  };
  cold: { ms: number | null; waitMs: number | null; usd: number | null };
  warm: { ms: number | null; waitMs: number | null; usd: number | null };
  jobs: JobComparison[];
  /** Runs of this workflow on the provider since the evaluation, evaluations left out. */
  routedRuns: number;
}

export interface EvaluationSummary {
  id: string;
  state: EvaluationState;
  provider: string;
  repository: string;
  workflow: string | null;
  workflowPath: string;
  attempt: number;
  runs: number;
  createdAt: number;
}

/** A provider's evaluation from the last RECENT_DAYS days, with its headline numbers. */
export interface RecentEvaluation {
  id: string;
  state: EvaluationState;
  provider: string;
  repositoryId: number;
  repository: string;
  workflow: string | null;
  workflowPath: string;
  vcpus: number;
  attempt: number;
  runs: number;
  createdAt: number;
  /** Runs that finished, and their median time and cost (warm runs, else the cold one). */
  finished: number;
  ms: number | null;
  usd: number | null;
  /** The workflow's recent runs the evaluation compares against. */
  baselineMs: number | null;
  baselineUsd: number | null;
  /** Runs of this workflow on the provider since, evaluations left out. */
  routedRuns: number;
}

/** How long an evaluation stays listed: after this, Performance tells the story. */
export const RECENT_DAYS = 30;
export const ACTIVE_STATES: EvaluationState[] = ["dispatching", "waiting", "running"];

/** The sizes a provider offers for an evaluation, with the label each gets. */
export function evaluationSizes(provider: string) {
  return AUTO_SIZES.flatMap((vcpus) => {
    const label = labelForSize(provider, vcpus, 0);

    return label ? [{ vcpus, label }] : [];
  }).filter((size, i, all) => all.findIndex((other) => other.label === size.label) === i);
}

export const getEvaluationWorkflows = () =>
  api<{ workflows: EvaluationWorkflow[] }>("/evaluations/workflows").then((r) => r.workflows);

/** The new installation's run history import (apps/api/src/run-history.ts); null when it had none. */
export type RunHistory = { state: "queued" | "running" | "done" | "failed"; runs: number } | null;

export const getRunHistory = () =>
  api<{ history: RunHistory }>("/evaluations/history").then((r) => r.history);

export const listEvaluations = (provider: string) =>
  api<{ evaluations: EvaluationSummary[] }>(
    `/evaluations?provider=${encodeURIComponent(provider)}`,
  ).then((r) => r.evaluations);

export const getRecentEvaluations = (provider: string) =>
  api<{ evaluations: RecentEvaluation[] }>(
    `/evaluations/recent?provider=${encodeURIComponent(provider)}`,
  ).then((r) => r.evaluations);

export const getEvaluation = (id: string) =>
  api<EvaluationReport>(`/evaluations/${encodeURIComponent(id)}`);

export const startEvaluation = (body: {
  repositoryId: number;
  workflowPath: string;
  /** Its name, for a workflow no run named yet. */
  workflowName?: string;
  provider: string;
  vcpus: number;
}) =>
  api<{ id: string }>("/evaluations", {
    method: "POST",
    body: JSON.stringify(body),
  });

export const retryEvaluation = (id: string) =>
  api<{ ok: true }>(`/evaluations/${encodeURIComponent(id)}/retry`, {
    method: "POST",
  });

export const cancelEvaluation = (id: string) =>
  api<{ ok: true }>(`/evaluations/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
  });

/** Where to edit a workflow file on GitHub. */
export const editUrl = (repository: string, ref: string, path: string) =>
  `https://github.com/${repository}/edit/${encodeURIComponent(ref)}/${path}`;

/** A job's page on GitHub. */
export const jobUrl = (report: Pick<EvaluationReport, "repository" | "runId">, jobId: number) =>
  `https://github.com/${report.repository}/actions/runs/${report.runId}/job/${jobId}`;

export const runUrl = (report: Pick<EvaluationReport, "repository" | "runId">, attempt?: number) =>
  report.runId
    ? `https://github.com/${report.repository}/actions/runs/${report.runId}${attempt ? `/attempts/${attempt}` : ""}`
    : null;
