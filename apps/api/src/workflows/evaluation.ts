// The Workflow that sees one provider evaluation through. Its body is Effect code
// (src/effect/evaluation.ts), with this instance's steps as the WorkflowSteps service.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import type { Env } from "../env.ts";
import { runEvaluation, WorkflowSteps } from "../effect/evaluation.ts";
import { WorkerEnv } from "../effect/worker-env.ts";

export interface EvaluationParams {
  evaluationId: string;
}

export class EvaluationWorkflow extends WorkflowEntrypoint<Env, EvaluationParams> {
  async run(event: Readonly<WorkflowEvent<EvaluationParams>>, step: WorkflowStep) {
    const run = runEvaluation(event.payload.evaluationId).pipe(
      Effect.provideService(WorkerEnv, this.env),
      Effect.provideService(WorkflowSteps, step),
    );

    await Effect.runPromise(run);
  }
}
