import type { RunnerOrder } from "@kinhin-relay/runner-order";
import { api } from "@/lib/api";

/**
 * GET/PUT /api/workspaces/:id/runner-order. `isDefault` until the workspace saves one. `version`
 * changes whenever the order does. The workspace's lists the repos with their own order.
 */
export type RunnerOrderResponse = {
  order: RunnerOrder;
  isDefault: boolean;
  version?: string;
  ownOrders?: { repositoryId: number; repository: string }[];
};

/** The order a repo's jobs walk: its own, or the workspace's (`scope`). */
export type RepoRunnerOrder = RunnerOrderResponse & {
  scope: "workspace" | "repository";
  repository: string;
  repositoryId: number;
  /** Whether the signed-in user can change it: owners, admins, and people who can push to it. */
  canEdit: boolean;
};

const path = (workspaceId: string, repo?: string) =>
  `/workspaces/${encodeURIComponent(workspaceId)}/runner-order${repo ? `?${new URLSearchParams({ repo })}` : ""}`;

export function getRunnerOrder(workspaceId: string) {
  return api<RunnerOrderResponse>(path(workspaceId));
}

export function getRepoRunnerOrder(workspaceId: string, repo: string) {
  return api<RepoRunnerOrder>(path(workspaceId, repo));
}

/**
 * Saves the workspace's order, or gives `repo` its own. A refused order fails with
 * RUNNER_ORDER_INVALID, its message the first problem found.
 */
export function saveRunnerOrder(workspaceId: string, order: RunnerOrder, repo?: string) {
  return api<RunnerOrderResponse>(path(workspaceId, repo), {
    method: "PUT",
    body: JSON.stringify(order),
  });
}

/** Puts `repo` back on the workspace's order. */
export function removeRepoOrder(workspaceId: string, repo: string) {
  return api<RunnerOrderResponse>(path(workspaceId, repo), { method: "DELETE" });
}
