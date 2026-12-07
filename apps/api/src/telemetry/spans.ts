// Workflow runs as OpenTelemetry spans, in OTLP/HTTP JSON. A run attempt is one trace: the run is
// its root span, each job a child, and each job holds a "Waiting for a runner" span and its steps.
// Attributes follow the CI/CD semantic conventions (cicd.*, vcs.*), plus kinhin-relay.* for what
// only Kinhin Relay knows: where a job ran, how long it waited, and what it used.
//
// Ids are hashes of GitHub's ids, so a job's spans can go out when the job finishes and the run's
// when the run does, and the backend joins them into one trace. A redelivered webhook makes the
// same spans again rather than a second trace.
import type { JobStep, WorkflowJob, WorkflowRun } from "@kinhin-relay/github-webhooks";
import type { JobUsage } from "@kinhin-relay/machine-protocol";
import { jobUrl } from "../reports/run-job.ts";

export type AttributeValue = string | number | boolean | string[];

export type Attributes = Record<string, AttributeValue | null | undefined>;

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: "server" | "internal";
  // Epoch milliseconds.
  start: number;
  end: number;
  attributes: Attributes;
  // Set when the span failed: its status becomes ERROR with this message.
  error?: string;
}

export interface Repository {
  id: number;
  fullName: string;
}

/** The resource for one repository's spans. service.name is added when they're sent. */
export function repositoryResource(repository: Repository): Attributes {
  return {
    "vcs.repository.name": repository.fullName,
    "vcs.repository.url.full": `https://github.com/${repository.fullName}`,
    "vcs.owner.name": repository.fullName.split("/")[0],
  };
}

async function hashId(text: string, bytes: number) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

  return Array.from(new Uint8Array(digest, 0, bytes), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
}

/** A job's span id. */
export const jobSpanId = (jobId: number) => hashId(`job:${jobId}`, 8);

/** A job step's span id. */
export const stepSpanId = (jobId: number, step: number) => hashId(`job:${jobId}:step:${step}`, 8);

/** A run attempt's trace id, and its root span's id. */
export async function runIds(repositoryId: number, runId: number, runAttempt: number) {
  const key = `${repositoryId}:${runId}:${runAttempt}`;

  return { traceId: await hashId(`trace:${key}`, 16), spanId: await hashId(`run:${key}`, 8) };
}

// GitHub's conclusions as cicd.pipeline.result / cicd.pipeline.task.run.result.
const RESULTS: Record<string, string> = {
  success: "success",
  neutral: "success",
  failure: "failure",
  cancelled: "cancellation",
  skipped: "skip",
  timed_out: "timeout",
};

const FAILED = new Set(["failure", "timeout", "error"]);

function result(conclusion: string | null) {
  const value = conclusion ? (RESULTS[conclusion] ?? "error") : "error";
  // error.type is required on failed spans; GitHub's conclusion is the most specific we have.
  const failed = FAILED.has(value);

  return { value, error: failed ? (conclusion ?? "error") : undefined };
}

const time = (iso: string | null | undefined) => {
  const ms = iso ? Date.parse(iso) : Number.NaN;

  return Number.isNaN(ms) ? null : ms;
};

/**
 * Who a job is, in the CI/CD conventions' names: on its span, and on the resource of its log
 * records (src/telemetry/logs.ts), so a tool can match one to the other.
 */
export function jobAttributes(
  repository: Repository,
  job: Pick<WorkflowJob, "id" | "runId" | "name" | "workflowName">,
): Attributes {
  return {
    "cicd.pipeline.name": job.workflowName,
    "cicd.pipeline.run.id": String(job.runId),
    "cicd.pipeline.task.name": job.name,
    "cicd.pipeline.task.run.id": String(job.id),
    "cicd.pipeline.task.run.url.full": jobUrl(repository.fullName, job.runId, job.id),
  };
}

const runUrl = (repository: Repository, runId: number, attempt: number) =>
  `https://github.com/${repository.fullName}/actions/runs/${runId}/attempts/${attempt}`;

export interface RunDetails {
  repository: Repository;
  run: WorkflowRun;
  // The run's pick, when it had one: the provider it chose and the ones it passed over, with why.
  route: { provider: string | null; skipped: string[] } | null;
  // Kinhin Relay started this attempt because the last one's runner failed (src/routing/retries.ts).
  retry: boolean;
}

/** The root span of a finished run attempt, or null when GitHub didn't say when it started. */
export async function runSpan({ repository, run, route, retry }: RunDetails): Promise<Span | null> {
  const start = time(run.runStartedAt);
  const end = time(run.updatedAt);

  if (start === null || end === null) return null;
  const ids = await runIds(repository.id, run.id, run.runAttempt);
  const { value, error } = result(run.conclusion);

  return {
    ...ids,
    name: run.workflowName ? `RUN ${run.workflowName}` : "RUN",
    kind: "server",
    start,
    end: Math.max(start, end),
    attributes: {
      "cicd.pipeline.name": run.workflowName,
      "cicd.pipeline.run.id": String(run.id),
      "cicd.pipeline.run.url.full": run.htmlUrl ?? runUrl(repository, run.id, run.runAttempt),
      "cicd.pipeline.result": value,
      "cicd.pipeline.action.name": "RUN",
      "error.type": error,
      "vcs.ref.head.name": run.headBranch,
      "vcs.ref.head.revision": run.headSha,
      "vcs.change.id": run.pullRequestNumber === null ? null : String(run.pullRequestNumber),
      "kinhin-relay.run.attempt": run.runAttempt,
      "kinhin-relay.run.event": run.event,
      "kinhin-relay.run.title": run.displayTitle,
      "kinhin-relay.run.actor": run.triggeredBy?.login ?? run.actorLogin,
      "kinhin-relay.routed": route !== null,
      "kinhin-relay.route.provider": route?.provider,
      "kinhin-relay.route.skipped": route?.skipped.length ? route.skipped : null,
      "kinhin-relay.retry": retry,
    },
    error,
  };
}

export interface JobDetails {
  repository: Repository;
  job: WorkflowJob;
  // Where it ran: the provider (machine, github, depot, ...) and the runner's name. Null when no
  // runner took it.
  ranOn: { provider: string; runner: string } | null;
  usage: JobUsage | null;
}

/** A finished job's span, its wait for a runner, and its steps. Empty when GitHub sent no times. */
export async function jobSpans({ repository, job, ranOn, usage }: JobDetails): Promise<Span[]> {
  const queued = time(job.createdAt);
  const started = time(job.startedAt);
  const end = time(job.completedAt);

  if (queued === null || end === null) return [];
  const { traceId, spanId: runSpanId } = await runIds(repository.id, job.runId, job.runAttempt);
  const spanId = await jobSpanId(job.id);
  const { value, error } = result(job.conclusion);
  const ran = started !== null && started >= queued;

  const spans: Span[] = [
    {
      traceId,
      spanId,
      parentSpanId: runSpanId,
      name: job.name,
      kind: "internal",
      start: queued,
      end: Math.max(queued, end),
      attributes: {
        ...jobAttributes(repository, job),
        "cicd.pipeline.task.run.result": value,
        "cicd.worker.name": job.runnerName,
        "error.type": error,
        "vcs.ref.head.name": job.headBranch,
        "vcs.ref.head.revision": job.headSha,
        "kinhin-relay.labels": job.labels,
        "kinhin-relay.provider": ranOn?.provider,
        "kinhin-relay.runner": ranOn?.runner,
        "kinhin-relay.queue.wait_ms": ran ? started - queued : null,
        // GitHub rounds each job up to whole minutes.
        "kinhin-relay.billed_minutes": ran
          ? Math.max(1, Math.ceil((end - started) / 60_000))
          : null,
        "kinhin-relay.cpu.p95": usage?.cpuP95,
        "kinhin-relay.memory.p95_mb": usage?.memoryP95Mb,
        "kinhin-relay.cpus": usage?.cpus,
        "kinhin-relay.memory_mb": usage?.memoryMb,
      },
      error,
    },
  ];

  if (ran && started > queued)
    spans.push({
      traceId,
      spanId: await hashId(`job:${job.id}:wait`, 8),
      parentSpanId: spanId,
      name: "Waiting for a runner",
      kind: "internal",
      start: queued,
      end: started,
      attributes: { "kinhin-relay.provider": ranOn?.provider },
    });

  const steps = await Promise.all(
    (job.steps ?? []).map((step) => stepSpan(traceId, spanId, job.id, step)),
  );

  for (const span of steps) if (span) spans.push(span);

  return spans;
}

async function stepSpan(
  traceId: string,
  parentSpanId: string,
  jobId: number,
  step: JobStep,
): Promise<Span | null> {
  const start = time(step.startedAt);
  const end = time(step.completedAt);

  // Skipped steps and ones that never ran have no times worth drawing.
  if (start === null || end === null || step.conclusion === "skipped") return null;
  const { value, error } = result(step.conclusion);

  return {
    traceId,
    spanId: await stepSpanId(jobId, step.number),
    parentSpanId,
    name: step.name,
    kind: "internal",
    start,
    end: Math.max(start, end),
    attributes: {
      "kinhin-relay.step.number": step.number,
      "kinhin-relay.step.result": value,
      "error.type": error,
    },
    error,
  };
}

/** A small trace for the Settings page's test button: a run with one job, ending now. */
export async function testSpans(now = Date.now()): Promise<Span[]> {
  const traceId = await hashId(`test:${now}`, 16);
  const spanId = await hashId(`test-run:${now}`, 8);
  const attributes = { "kinhin-relay.test": true };

  return [
    {
      traceId,
      spanId,
      name: "RUN Kinhin Relay test",
      kind: "server",
      start: now - 3_000,
      end: now,
      attributes,
    },
    {
      traceId,
      spanId: await hashId(`test-job:${now}`, 8),
      parentSpanId: spanId,
      name: "Test job",
      kind: "internal",
      start: now - 2_500,
      end: now - 500,
      attributes,
    },
  ];
}

// OTLP/JSON encoding (opentelemetry-proto's JSON mapping): ids as hex, nanosecond times and 64-bit
// ints as strings, enums as numbers.
const KIND = { internal: 1, server: 2 } as const;
const STATUS_ERROR = 2;

function encodeValue(value: AttributeValue): Record<string, unknown> {
  if (Array.isArray(value))
    return { arrayValue: { values: value.map((v) => ({ stringValue: v })) } };

  if (typeof value === "boolean") return { boolValue: value };

  if (typeof value === "number")
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };

  return { stringValue: value };
}

export function encodeAttributes(attributes: Attributes) {
  return Object.entries(attributes).flatMap(([key, value]) =>
    value === null || value === undefined ? [] : [{ key, value: encodeValue(value) }],
  );
}

export const nanos = (ms: number) => `${Math.round(ms)}000000`;

export const SCOPE = { name: "kinhin-relay" };

/** The OTLP export request for some spans, one entry per resource. */
export function otlpRequest(groups: { resource: Attributes; spans: Span[] }[]) {
  return {
    resourceSpans: groups.map(({ resource, spans }) => ({
      resource: { attributes: encodeAttributes(resource) },
      scopeSpans: [
        {
          scope: SCOPE,
          spans: spans.map((span) => ({
            traceId: span.traceId,
            spanId: span.spanId,
            ...(span.parentSpanId && { parentSpanId: span.parentSpanId }),
            name: span.name,
            kind: KIND[span.kind],
            startTimeUnixNano: nanos(span.start),
            endTimeUnixNano: nanos(span.end),
            attributes: encodeAttributes(span.attributes),
            status: span.error ? { code: STATUS_ERROR, message: span.error } : {},
          })),
        },
      ],
    })),
  };
}
