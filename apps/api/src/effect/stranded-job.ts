import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { routeLabel } from "../routing/routing.ts";
import {
  jobStillQueued,
  STRANDED_MESSAGES,
  strandedRunnerName,
  type StrandedReason,
} from "../routing/stranded-jobs.ts";
import { endOfferedJob } from "./one-job-runner.ts";
import { WorkerEnv } from "./worker-env.ts";

export interface StrandedWork {
  routeId: string;
  jobId: number;
  installationId: number;
  repo: string;
  reason: StrandedReason;
}

/** How a stranded job's ending went, as logged. */
export type StrandedResult = "not_queued" | "no_job" | "ended";

// How long the runner waits for GitHub to offer it the job.
const WAIT_FOR_JOB_MS = 2 * 60_000;

/**
 * Ends a job no machine can take (src/routing/stranded-jobs.ts): acts as a one-job runner on the
 * route's label, claims the job and fails it with the reason, so the run finishes now instead of
 * sitting queued for 24 hours, and automatic retries can pick again.
 */
export const endStrandedJob = Effect.fn("stranded.end")(function* (work: StrandedWork) {
  const env: Env = yield* WorkerEnv;
  const db = createDb(env.DB);
  const token = yield* Effect.tryPromise(() => appInstallationToken(env, work.installationId));

  const queued = yield* Effect.tryPromise(() =>
    jobStillQueued(db, async () => token, work.repo, work.jobId),
  );

  const ending = endOfferedJob(
    {
      db,
      token,
      installationId: work.installationId,
      repo: work.repo,
      name: strandedRunnerName(work.routeId),
      labels: [routeLabel(work.routeId)],
      waitMs: WAIT_FOR_JOB_MS,
      cleanupEvent: "stranded.cleanup_failed",
      logFields: { msg: "kinhin-relay stranded runner registered on the org", ...work },
    },
    () => ({ error: STRANDED_MESSAGES[work.reason], result: "ended" as const }),
  );

  const notQueued = Effect.succeed<StrandedResult>("not_queued");

  return yield* Match.value(queued).pipe(
    Match.when(true, () => ending),
    Match.orElse(() => notQueued),
  );
});
