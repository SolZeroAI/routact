import { queryOptions, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";

/** GET /api/workspaces/current/setup: whether the workspace has a runner and has routed a job. */
export type WorkspaceSetup = { runners: boolean; routed: boolean };

/** A setup step the sidebar marks on its page until it's done. */
export type SetupStep = keyof WorkspaceSetup;

// Read again every minute until both steps are done, so the sidebar's cue goes once the first
// runner connects or the first job routes, wherever the user is. After that it never asks again.
const POLL_MS = 60_000;

const workspaceSetupQuery = queryOptions({
  queryKey: ["workspace-setup"],
  queryFn: () => api<WorkspaceSetup>("/workspaces/current/setup"),
  staleTime: POLL_MS,
  refetchInterval: (query) =>
    query.state.data?.runners && query.state.data.routed ? false : POLL_MS,
});

/** Whether `step` is still to do. False until the status loads, or when it can't be read. */
export function useAwaitingSetup(step: SetupStep | undefined) {
  const { data } = useQuery({ ...workspaceSetupQuery, enabled: step !== undefined });

  return step !== undefined && data !== undefined && !data[step];
}
