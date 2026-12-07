// Sees one provider evaluation (src/reports/evaluations.ts) through, from its start to its last
// attempt, as a Cloudflare Workflow whose instance id is the evaluation's id.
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
// that runs twice does no harm.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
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

export interface EvaluationParams {
  evaluationId: string;
}

// How often a waiting evaluation's row is checked.
const CHECK_EVERY_MS = 5 * 60_000;

export class EvaluationWorkflow extends WorkflowEntrypoint<Env, EvaluationParams> {
  async run(event: Readonly<WorkflowEvent<EvaluationParams>>, step: WorkflowStep) {
    const id = event.payload.evaluationId;
    const db = createDb(this.env.DB);

    for (;;) {
      const waiting = await step.do("check for its run", () => waitingState(db, id));

      if (waiting.state === "ended") return;

      if (waiting.state === "running") break;

      if (waiting.msLeft <= 0) {
        await step.do("give up waiting for its run", () => giveUpWaiting(db, id, waiting.reason));

        return;
      }

      await step.sleep("wait for its run", Math.min(waiting.msLeft, CHECK_EVERY_MS));
    }

    for (;;) {
      let finished: FinishedAttempt;

      try {
        ({ payload: finished } = await step.waitForEvent<FinishedAttempt>("wait for the attempt", {
          type: ATTEMPT_FINISHED,
          timeout: "1 day",
        }));
      } catch {
        await step.do("give up on the attempt", () => giveUpAttempt(db, id));

        return;
      }

      const next = await step.do("settle the attempt", () => settleAttempt(db, id, finished));

      if (next === "ended") return;

      if (next === "stale") continue;

      try {
        await step.do(
          "re-run for the next attempt",
          { retries: { limit: 5, delay: "30 seconds", backoff: "exponential" } },
          () => rerunAttempt(this.env, db, id),
        );
      } catch (error) {
        await step.do("fail the evaluation", () =>
          failRerun(db, id, finished.runAttempt + 1, errorMessage(error)),
        );

        return;
      }
    }
  }
}
