import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import { runInObject } from "./run-effect.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { DurableStorage } from "../effect/durable-storage.ts";
import { runTakeoverPhase, type Phase, type TakeoverWork } from "../effect/provider-takeover.ts";
import { WorkerEnv } from "../effect/worker-env.ts";
import { TAKEOVER_AFTER_MS } from "../routing/provider-takeover.ts";
import { traced } from "../tracing.ts";
import { log } from "../log.ts";

export type { TakeoverWork } from "../effect/provider-takeover.ts";

// A check that fails (GitHub slow or down for a moment) is tried again this many times, RETRY_MS
// apart, before the job is left as it is.
const MAX_FAILURES = 3;
const RETRY_MS = 30_000;

// One per routed job on a hosted provider's label (src/routing/provider-takeover.ts), addressed by
// takeoverName. A minute after the job queued it asks GitHub whether a runner took it. If one did,
// the provider can see the repo. If not, and the provider ran a job of the repo lately, it asks
// again every minute up to SLOW_START_MS. Then, it acts as a one-job runner on the job's label, claims the
// job and fails it with the reason, tells the Router the provider missed the repo, and once the
// run finishes re-runs its relay so the pick goes elsewhere. The phases run through Effect
// (src/effect/provider-takeover.ts); this class keeps the storage, the alarm and the retries.
export class ProviderTakeover extends DurableObject<Env> {
  // Idempotent: a job is only watched once. True when this call started it.
  async start(work: TakeoverWork): Promise<boolean> {
    if (await this.ctx.storage.get("work")) return false;
    await this.ctx.storage.put({ work, phase: "takeover" satisfies Phase });
    await this.ctx.storage.setAlarm(Math.max(Date.now(), work.queuedAt + TAKEOVER_AFTER_MS));

    return true;
  }

  async alarm() {
    const work = await this.ctx.storage.get<TakeoverWork>("work");
    const phase = await this.ctx.storage.get<Phase>("phase");

    if (!work || !phase) return;

    const ids = {
      workspaceId: work.workspaceId,
      jobId: work.jobId,
      repo: work.repo,
      runId: work.runId,
      provider: work.key,
    };

    const run = runTakeoverPhase(work, phase).pipe(
      Effect.provideService(WorkerEnv, this.env),
      Effect.provideService(DurableStorage, this.ctx.storage),
    );

    let result: string;

    try {
      result = await traced(
        `takeover.${phase}`,
        { "github.job_id": work.jobId, "github.repository": work.repo },
        () => runInObject(run),
      );
      await this.ctx.storage.put("failures", 0);
    } catch (error) {
      const failures = ((await this.ctx.storage.get<number>("failures")) ?? 0) + 1;

      if (failures < MAX_FAILURES) {
        result = "retrying";
        await this.ctx.storage.put("failures", failures);
        await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
        log.warn("takeover.retrying", "takeover check failed; trying again", {
          phase,
          ...ids,
          failures,
          error: errorMessage(error),
        });
      } else {
        result = "error";
        log.error("takeover.failed", "takeover failed", { phase, ...ids, error });
      }
    }

    log.info("takeover.checked", "takeover checked", { phase, ...ids, result });
  }
}
