import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import { runInObject } from "./run-effect.ts";
import { MAX_LIFETIME_MS } from "../routing/container-runner.ts";
import type { Env } from "../env.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { containerAlarm, ContainerHost, type ContainerWork } from "../effect/container-runner.ts";
import { DurableStorage } from "../effect/durable-storage.ts";
import { WorkerEnv } from "../effect/worker-env.ts";

export type { ContainerWork } from "../effect/container-runner.ts";

// Installation tokens last an hour. One is reused across checks for a bit less than that.
const TOKEN_REUSE_MS = 50 * 60_000;

// One per queued `runs-on: kinhin-relay-container` job, addressed by job id. Mints a one-job JIT
// runner on that label and boots a container that runs it (container/Dockerfile). GitHub hands
// the runner any queued job with the label in the org, which is fine: every such job gets its own
// container. An alarm checks on the container every minute, stops one that never got a job or ran
// too long, and deletes the runner if it's still registered. The launch and the checks run
// through Effect (src/effect/container-runner.ts).
export class ContainerRunner extends DurableObject<Env> {
  // The installation token, kept in memory while the object is awake.
  private cachedToken?: { value: string; at: number };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The inactivity timeout doesn't survive a restart (a deploy), so set it again.
    const container = ctx.container;

    if (container?.running)
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(MAX_LIFETIME_MS));
  }

  // Idempotent: a redelivered or retried `queued` webhook for the same job does nothing.
  async start(work: ContainerWork): Promise<void> {
    if (await this.ctx.storage.get("started")) return;
    await this.ctx.storage.put({ started: true, work });
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const host = {
      container: this.ctx.container,
      waitUntil: (promise: Promise<void>) => this.ctx.waitUntil(promise),
      token: (installationId: number) => this.token(installationId),
    };

    const run = containerAlarm().pipe(
      Effect.provideService(WorkerEnv, this.env),
      Effect.provideService(DurableStorage, this.ctx.storage),
      Effect.provideService(ContainerHost, host),
    );

    await runInObject(run);
  }

  private async token(installationId: number) {
    const now = Date.now();

    if (!this.cachedToken || now - this.cachedToken.at > TOKEN_REUSE_MS)
      this.cachedToken = { value: await appInstallationToken(this.env, installationId), at: now };

    return this.cachedToken.value;
  }
}
