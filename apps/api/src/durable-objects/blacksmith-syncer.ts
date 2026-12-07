import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type { CliRequest, CliResponse } from "@kinhin-relay/blacksmith-cli/protocol";
import type { Env } from "../env.ts";
import { runBlacksmithCli } from "../effect/blacksmith-syncer.ts";

// One per workspace (named by its id). Runs Blacksmith's CLI in the Blacksmith container
// (packages/blacksmith-cli) for the workspace's Blacksmith connection: a check of the token, or the
// hourly usage read. Runs go one at a time, so a test of the token never stops the container under
// an hourly sync. The container stops after each run; the token only travels in the request. The
// run itself is Effect code (src/effect/blacksmith-syncer.ts).
export class BlacksmithSyncer extends DurableObject<Env> {
  private readonly oneAtATime = Semaphore.makeUnsafe(1);

  run(request: CliRequest): Promise<CliResponse> {
    const run = runBlacksmithCli(this.ctx.container, request);

    return Effect.runPromise(this.oneAtATime.withPermits(1)(run));
  }
}
