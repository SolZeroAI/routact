import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import { runInObject } from "./run-effect.ts";
import type { Env } from "../env.ts";
import { DurableStorage } from "../effect/durable-storage.ts";
import { PickHost, runPick } from "../effect/pick-runner.ts";
import { WorkerEnv } from "../effect/worker-env.ts";
import { MAX_ATTEMPTS, RUN_STALE_MS } from "../routing/pick-attempts.ts";
import type { PickWork, RescueResult } from "../routing/pick.ts";
import { traced } from "../tracing.ts";
import { withLogContext } from "../log.ts";

export type { PickStage, PickWork, RescueResult } from "../routing/pick.ts";

// One per queued `pick` job, addressed by job id. Acts as a one-job runner: registers a JIT runner
// on the `kinhin-relay` label, claims a job, and reports the route as its `runner` output without
// running any steps. GitHub hands a runner any pending job with its label, so the job it claims
// may be another repo's in the same org. A personal account has no org runners, so its runner
// registers on the job's own repo and can only claim that repo's jobs. The route is for the
// claimed job's own repo and run.
// A claimed job whose steps are Kinhin Relay checks (src/checks/native-checks.ts) is answered here instead:
// the check runs in this object and the job completes as passed or failed, with no route.
//
// Because the runner can take another job, or time out, the job it was made for could be left with
// no runner at all. So when a runner is done, it asks GitHub whether its own job is still queued and,
// if so, starts a replacement (afterAttempt). A job GitHub will never offer it, because the Default
// runner group leaves the repo out (src/routing/pick-access.ts), gets no runner at all: the reason goes to
// Activity and to a failed check run on the commit, and the object stops trying. The 15-minute sweep (src/routing/pick-sweep.ts) catches runs a
// deploy cut off, and removes pick runners left registered on GitHub.
// The pick itself runs through Effect (src/effect/pick-runner.ts); what it does with the job it
// claimed is src/routing/pick.ts.
export class PickRunner extends DurableObject<Env> {
  // Idempotent: a redelivered or retried `queued` webhook for the same job does nothing.
  async start(work: PickWork): Promise<void> {
    if (await this.ctx.storage.get("started")) return;
    await this.ctx.storage.put({ started: true, work, attempt: 1 });
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** Whether a runner for this job is waiting to start or still running. */
  async active(): Promise<boolean> {
    if (await this.ctx.storage.get("work")) return true;
    const runningSince = await this.ctx.storage.get<number>("runningSince");

    return runningSince !== undefined && Date.now() - runningSince < RUN_STALE_MS;
  }

  /**
   * Starts another runner for a relay the sweep found still queued, unless one is already active or
   * the job has used its attempts. The runner checks the job is still queued before registering.
   */
  async rescue(work: PickWork): Promise<RescueResult> {
    if (await this.active()) return "active";
    const attempt = ((await this.ctx.storage.get<number>("attempt")) ?? 1) + 1;

    if (attempt > MAX_ATTEMPTS) return "exhausted";
    await this.ctx.storage.put({ started: true, work, attempt });
    await this.ctx.storage.delete("runningSince");
    await this.ctx.storage.setAlarm(Date.now());

    return "rescued";
  }

  async alarm() {
    const work = await this.ctx.storage.get<PickWork>("work");

    if (!work) return;
    const attempt = (await this.ctx.storage.get<number>("attempt")) ?? 1;
    const retries = (await this.ctx.storage.get<number>("transientRetries")) ?? 0;
    await this.ctx.storage.delete("work");
    await this.ctx.storage.put("runningSince", Date.now());

    const run = runPick(work, attempt, retries).pipe(
      Effect.provideService(WorkerEnv, this.env),
      Effect.provideService(DurableStorage, this.ctx.storage),
      Effect.provideService(PickHost, { waitUntil: (promise) => this.ctx.waitUntil(promise) }),
    );

    try {
      await withLogContext(
        { jobId: work.jobId, installationId: work.installationId, repo: work.repo, attempt },
        () =>
          traced(
            "pick.run",
            {
              "github.job_id": work.jobId,
              "github.installation_id": work.installationId,
              "github.repository": work.repo,
              "kinhin-relay.pick.attempt": attempt,
            },
            () => runInObject(run),
          ),
      );
    } finally {
      await this.ctx.storage.delete("runningSince");
    }
  }
}
