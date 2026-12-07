import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import { runInObject } from "./run-effect.ts";
import type { Env } from "../env.ts";
import { endStrandedJob, type StrandedResult, type StrandedWork } from "../effect/stranded-job.ts";
import { WorkerEnv } from "../effect/worker-env.ts";
import { traced } from "../tracing.ts";
import { log } from "../log.ts";

export type { StrandedWork } from "../effect/stranded-job.ts";

// One per route whose job no machine can take (src/routing/stranded-jobs.ts), addressed by route
// id. Its alarm ends the job through Effect (src/effect/stranded-job.ts).
export class StrandedJob extends DurableObject<Env> {
  // Idempotent: the job is only ended once. True when this call started it.
  async start(work: StrandedWork): Promise<boolean> {
    if (await this.ctx.storage.get("started")) return false;
    await this.ctx.storage.put({ started: true, work });
    await this.ctx.storage.setAlarm(Date.now());

    return true;
  }

  async alarm() {
    const work = await this.ctx.storage.get<StrandedWork>("work");

    if (!work) return;
    await this.ctx.storage.delete("work");
    let result: StrandedResult | "error";

    try {
      result = await traced(
        "stranded.end",
        {
          "kinhin-relay.route_id": work.routeId,
          "github.job_id": work.jobId,
          "github.repository": work.repo,
        },
        () => runInObject(endStrandedJob(work).pipe(Effect.provideService(WorkerEnv, this.env))),
      );
    } catch (error) {
      result = "error";
      log.error("stranded.not_ended", "stranded job not ended", { ...work, error });
    }

    log.info("stranded.ended", "stranded job", { ...work, result });
  }
}
