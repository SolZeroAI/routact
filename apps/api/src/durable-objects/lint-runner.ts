import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import { runInObject } from "./run-effect.ts";
import type { LintTool } from "@kinhin-relay/lint-runner/protocol";
import type { Env } from "../env.ts";
import type { LintWork } from "../checks/lint-check.ts";
import { DurableStorage } from "../effect/durable-storage.ts";
import { lintAlarm, lintJob, type LintJobAnswer } from "../effect/lint-runner.ts";
import { WorkerEnv } from "../effect/worker-env.ts";

// One per commit to lint (see lintTarget for the name), or per native lint job (`job:<id>`). Reads
// the repo's `checks.lint`, opens a check run per tool, boots the lint container without internet
// access, streams the commit's tarball into it, finishes each check run with its tool's result,
// and stops the container. Everything happens in the alarm, so a redelivered webhook never opens
// the runs twice. The lint itself is Effect code (src/effect/lint-runner.ts).
export class LintRunner extends DurableObject<Env> {
  // Idempotent: a second start for the same commit does nothing.
  async start(work: LintWork): Promise<void> {
    if (await this.ctx.storage.get("started")) return;
    await this.ctx.storage.put({ started: true, work });
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const run = lintAlarm(this.ctx.container).pipe(
      Effect.provideService(WorkerEnv, this.env),
      Effect.provideService(DurableStorage, this.ctx.storage),
    );

    await runInObject(run);
  }

  /**
   * For a native `checks/lint` workflow job (src/checks/native-checks.ts): lints a commit now with
   * the job's own tools and returns the job's verdict, what to log with it, and its step log.
   */
  async lintJob(
    target: { repo: string; headSha: string },
    tools: LintTool[],
    paths: string[],
    jobToken?: string,
  ): Promise<LintJobAnswer> {
    const run = lintJob(this.ctx.container, target, tools, paths, jobToken).pipe(
      Effect.provideService(WorkerEnv, this.env),
    );

    return runInObject(run);
  }
}
