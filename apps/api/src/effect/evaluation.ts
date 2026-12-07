// Sees one provider evaluation (src/reports/evaluations.ts) through, from its start to its last
// attempt, as the body of a Cloudflare Workflow whose instance id is the evaluation's id.
//
// 1. Until the evaluation has its run (a dispatch, or a branch push's run), check its row every
//    few minutes, and end it once it has waited too long. The webhooks that find the run update
//    the row themselves.
// 2. Then wait for each attempt's `completed` event, which the webhook consumer sends here
//    (advanceEvaluation), and either end the evaluation or re-run its run as the next attempt.
//    A re-run GitHub refuses is tried again with backoff before the evaluation fails, and an
//    attempt that never finishes ends it after a day.
//
// The evaluation's row stays the record the dashboard reads; every step works on it, so a step
// that runs twice does no harm. Each step is a Workflow step, so a restarted instance replays them.
import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { createDb, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  ATTEMPT_FINISHED,
  failRerun,
  type FinishedAttempt,
  giveUpAttempt,
  giveUpWaiting,
  rerunAttempt,
  settleAttempt,
  waitingState,
} from "../reports/evaluations.ts";
import { call } from "./call.ts";
import { WorkerEnv } from "./worker-env.ts";

/** The running Workflow instance's steps. */
export class WorkflowSteps extends Context.Service<WorkflowSteps, WorkflowStep>()(
  "api/WorkflowSteps",
) {}

// How often a waiting evaluation's row is checked.
const CHECK_EVERY_MS = 5 * 60_000;

const RERUN_RETRIES: WorkflowStepConfig = {
  retries: { limit: 5, delay: "30 seconds", backoff: "exponential" },
};

type Round = "next" | "ended";

/** A Workflow step: `run` once, its result kept for a replay. */
function step<A extends Rpc.Serializable<A>>(name: string, run: () => Promise<A>) {
  return Effect.service(WorkflowSteps).pipe(
    Effect.flatMap((steps) => call(() => steps.do(name, run))),
  );
}

function retriedStep<A extends Rpc.Serializable<A>>(
  name: string,
  config: WorkflowStepConfig,
  run: () => Promise<A>,
) {
  return Effect.service(WorkflowSteps).pipe(
    Effect.flatMap((steps) => call(() => steps.do(name, config, run))),
  );
}

function sleep(name: string, ms: number) {
  return Effect.service(WorkflowSteps).pipe(
    Effect.flatMap((steps) => call(() => steps.sleep(name, ms))),
  );
}

function nextFinishedAttempt() {
  return Effect.service(WorkflowSteps).pipe(
    Effect.flatMap((steps) =>
      call(() =>
        steps.waitForEvent<FinishedAttempt>("wait for the attempt", {
          type: ATTEMPT_FINISHED,
          timeout: "1 day",
        }),
      ),
    ),
    Effect.map((event) => event.payload),
  );
}

// Phase 1: checks the row until the evaluation has its run, ended, or waited too long.
const awaitRun = Effect.fnUntraced(function* (db: Db, id: string) {
  const check = step("check for its run", () => waitingState(db, id));

  type Waiting = Effect.Success<typeof check>;

  const msLeft = (waiting: Waiting) =>
    Match.value(waiting).pipe(
      Match.when({ state: "waiting" }, (found) => Math.max(found.msLeft, 0)),
      Match.orElse(() => 0),
    );

  // Sleeps between checks while there's time left; the last check decides.
  function pause(waiting: Waiting) {
    const left = Effect.succeed(msLeft(waiting) > 0);
    const nap = sleep("wait for its run", Math.min(msLeft(waiting), CHECK_EVERY_MS));

    return nap.pipe(Effect.when(left));
  }

  const round = check.pipe(Effect.tap(pause));

  const last = yield* round.pipe(Effect.repeat({ while: (waiting) => msLeft(waiting) > 0 }));

  const giveUp = (reason: string) =>
    step("give up waiting for its run", () => giveUpWaiting(db, id, reason)).pipe(
      Effect.map((): Round => "ended"),
    );

  return yield* Match.value(last).pipe(
    Match.when({ state: "running" }, () => Effect.succeed<Round>("next")),
    Match.when({ state: "waiting" }, (waiting) => giveUp(waiting.reason)),
    Match.orElse(() => Effect.succeed<Round>("ended")),
  );
});

// Re-runs the run for the next attempt; one GitHub keeps refusing fails the evaluation.
function rerun(env: Env, db: Db, id: string, finished: FinishedAttempt) {
  const failed = (message: string) =>
    step("fail the evaluation", () => failRerun(db, id, finished.runAttempt + 1, message)).pipe(
      Effect.map((): Round => "ended"),
    );

  return retriedStep("re-run for the next attempt", RERUN_RETRIES, () =>
    rerunAttempt(env, db, id),
  ).pipe(
    Effect.map((): Round => "next"),
    Effect.catch((failure) => failed(failure.message)),
  );
}

// Phase 2, one attempt: waits for it to finish, then ends the evaluation or re-runs it. An
// attempt that never finishes ends it.
const attemptRound = Effect.fnUntraced(function* (env: Env, db: Db, id: string) {
  const gaveUp = step("give up on the attempt", () => giveUpAttempt(db, id)).pipe(
    Effect.map((): Round => "ended"),
  );

  const settle = (finished: FinishedAttempt) =>
    step("settle the attempt", () => settleAttempt(db, id, finished)).pipe(
      Effect.flatMap((next) =>
        Match.value(next).pipe(
          Match.when("ended", () => Effect.succeed<Round>("ended")),
          Match.when("stale", () => Effect.succeed<Round>("next")),
          Match.orElse(() => rerun(env, db, id, finished)),
        ),
      ),
    );

  return yield* nextFinishedAttempt().pipe(
    Effect.matchEffect({ onFailure: () => gaveUp, onSuccess: settle }),
  );
});

/** Runs one evaluation's Workflow to its end. */
export const runEvaluation = Effect.fn("evaluation.run")(function* (id: string) {
  const env: Env = yield* WorkerEnv;
  const db = createDb(env.DB);
  const started = yield* awaitRun(db, id);

  const rounds = attemptRound(env, db, id).pipe(
    Effect.repeat({ while: (round) => round === "next" }),
  );

  const running = Effect.succeed(started === "next");

  yield* rounds.pipe(Effect.when(running));
});
