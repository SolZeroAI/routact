import type { RequestContext } from "../request-context.ts";
import type { RequestInput } from "../effect/request.ts";
import { withStatus } from "../web-response.ts";
import { z } from "zod";
import {
  cancelEvaluation,
  evaluationReport,
  evaluationWorkflows,
  isEvaluable,
  listEvaluations,
  recentEvaluations,
  retryEvaluation,
  startEvaluation,
} from "../reports/evaluations.ts";
import { importing, runHistoryState, withGitHubWorkflows } from "../ingest/run-history.ts";
import { canManage } from "../auth/roles.ts";
import { jobFailure } from "../reports/job-failures.ts";
import { workspaceProviderApps } from "../providers/connections/provider-apps.ts";
import { AppError } from "@kinhin-relay/errors";
import { AUTO_SIZES, labelForSize, providerPlans } from "@kinhin-relay/providers";
import { currentProviders } from "../providers/catalog/provider-catalog.ts";

const StartBody = z.object({
  repositoryId: z.number().int().positive(),
  workflowPath: z.string().trim().min(1).max(512),
  provider: z.string().trim().min(1).max(64),
  vcpus: z.number().int().min(1).max(64),
  workflowName: z.string().trim().max(256).nullish(),
  // `kinhin-relay benchmark` on a repo that doesn't route the workflow on its default branch: the
  // branch it's about to push and the commit, whose push run becomes attempt 1.
  push: z
    .object({
      branch: z.string().trim().min(1).max(255),
      sha: z
        .string()
        .regex(/^[0-9a-f]{40}$/i)
        .transform((sha) => sha.toLowerCase()),
    })
    .nullish(),
});

const Id = z.coerce.number().int().positive();

// Provider evaluations (src/reports/evaluations.ts): run a workflow on a provider five times and compare it
// with its recent runs. Any member can look; owners and admins start and stop them, since the runs
// cost money on the provider.
//
// The handlers need c.var.user, c.var.workspace and c.var.role. The dashboard reaches them with its
// session and active workspace (evaluationRoutes); `kinhin-relay eval` with its machine token, as the
// machine's owner in the workspace it names (routes/machines/machine-evaluations.ts). Both start the
// same evaluation, so each can follow one the other started.
export const evaluationHandlers = {
  workflows: async (c: RequestContext) => {
    const { workspace } = c.var;
    const workflows = await evaluationWorkflows(c.var.db, workspace.id);

    const history = workspace.installationId
      ? await runHistoryState(c.var.db, workspace.installationId)
      : null;

    // Still importing: add what GitHub lists, so a workflow can be picked before its runs are in.
    if (workspace.installationId && importing(history))
      return {
        workflows: await withGitHubWorkflows(c.env, c.var.db, workspace.installationId, workflows),
      };

    return { workflows };
  },
  // The new installation's run history import (src/ingest/run-history.ts), which the dashboard polls.
  // Null when the workspace never had one.
  history: async (c: RequestContext) => {
    const { installationId } = c.var.workspace;

    return {
      history: installationId ? await runHistoryState(c.var.db, installationId) : null,
    };
  },
  // The providers an evaluation can run on, with the sizes each offers and where to sign up, for
  // `kinhin-relay eval`'s pick (the dashboard has these in its own bundle).
  providers: async (_c: RequestContext) => ({
    providers: currentProviders()
      .filter((p) => isEvaluable(p.id) && p.status !== "off")
      .map((p) => ({
        id: p.id,
        name: p.name,
        connectUrl: providerPlans(p.id)?.connectUrl ?? null,
        sizes: evaluationSizes(p.id),
      })),
  }),
  // Whether the provider's GitHub App is on the workspace's account, for the Connect step:
  // `installed` is null when GitHub can't tell (a personal account), and the person confirms it.
  providerApp: async (c: RequestContext, input: RequestInput) => {
    const provider = input.query.provider;

    if (!provider) throw new AppError("INVALID_REQUEST");
    const { installed, account } = await workspaceProviderApps(c.env, c.var.db, c.var.workspace.id);

    return {
      installed: installed === null ? null : (installed as string[]).includes(provider),
      account,
      workspace: { id: c.var.workspace.id, name: c.var.workspace.name, slug: c.var.workspace.slug },
      canStart: canManage(c.var.role),
    };
  },
  // A provider's evaluations from the last 30 days, with their headline numbers, for its page.
  recent: async (c: RequestContext, input: RequestInput) => {
    const provider = input.query.provider;

    if (!provider) throw new AppError("INVALID_REQUEST");

    return {
      evaluations: await recentEvaluations(c.var.db, c.var.workspace.id, provider),
    };
  },
  list: async (c: RequestContext, input: RequestInput) => ({
    evaluations: await listEvaluations(
      c.var.db,
      c.var.workspace.id,
      input.query.provider || undefined,
    ),
  }),
  postList: async (c: RequestContext, input: RequestInput) => {
    const body = StartBody.safeParse(input.body);

    if (!body.success) throw new AppError("INVALID_REQUEST");
    const { workspace } = c.var;
    const { push, ...rest } = body.data;

    const id = await startEvaluation(c.env, c.var.db, {
      ...rest,
      ...(push && { push }),
      workspaceId: workspace.id,
      installationId: workspace.installationId,
      userId: c.var.user?.id ?? null,
    });

    return withStatus(input.response, 201, { id });
  },
  byId: async (c: RequestContext, input: RequestInput) =>
    await evaluationReport(c.var.db, c.var.workspace.id, input.params.id ?? ""),
  // Why one of an evaluation's failed jobs failed, as History shows it.
  byIdJobsByJobIdFailure: async (c: RequestContext, input: RequestInput) => {
    const jobId = Id.safeParse(input.params.jobId ?? "");

    if (!jobId.success) throw new AppError("INVALID_REQUEST");

    const failure = await jobFailure(
      c.var.db,
      c.env,
      c.var.workspace.id,
      c.var.user!.id,
      jobId.data,
    );

    if (!failure) throw new AppError("NOT_FOUND");

    return failure;
  },
  postByIdRetry: async (c: RequestContext, input: RequestInput) => {
    await retryEvaluation(c.env, c.var.db, c.var.workspace.id, input.params.id ?? "");

    return { ok: true };
  },
  postByIdCancel: async (c: RequestContext, input: RequestInput) => {
    await cancelEvaluation(c.env, c.var.db, c.var.workspace.id, input.params.id ?? "");

    return { ok: true };
  },
};

/** The sizes a provider offers for an evaluation, with the label each gets, as the dashboard lists them. */
function evaluationSizes(provider: string) {
  return AUTO_SIZES.flatMap((vcpus) => {
    const label = labelForSize(provider, vcpus, 0);

    return label ? [{ vcpus, label }] : [];
  }).filter((size, i, all) => all.findIndex((other) => other.label === size.label) === i);
}
