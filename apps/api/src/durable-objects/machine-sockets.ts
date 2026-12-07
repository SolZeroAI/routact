// What MachineLink (src/durable-objects/machine-link.ts) keeps about the routes it sent, and the
// helpers for its hibernating sockets, shared with its Effect work (src/effect/machine-link.ts).
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { runJob } from "../reports/run-job.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import type { RunnerScope } from "../github/runners-api.ts";
import { placeNow, type Route } from "../routing/routing.ts";
import { CLOSE, type SessionState } from "./machine-session.ts";

// What MachineLink keeps for a route it handed to the machine, until the machine says the job is
// over. Its presence stops a redelivered webhook from minting a second runner.
export interface SentRoute {
  workspaceId: string;
  // The job it was sent for. A re-run routed again on the same route is another job.
  jobId?: number;
  // Unset while the JIT config is being minted.
  sentAt?: number;
  // The job's runner and where it's registered, so a job that never reached it can go elsewhere
  // (src/routing/stranded-jobs.ts). Missing from routes sent before this was kept.
  runner?: {
    machineId: string;
    installationId: number;
    repo: string;
    id: number;
    scope: RunnerScope;
  };
  // When to check that the job reached its runner, set when the machine drops (watchSent).
  checkAt?: number;
  // The machine said the runner is over (finished or failed), so it can't take the job.
  runnerGone?: boolean;
}

export const SENT_KEY = "sent:";

// One per route holding a slot for its job (MachineHold), whichever workspace made it.
export const HOLD_KEY = "hold:";

// Close codes this side sends. When the machine echoes one back, webSocketClose sees it again.
export const OWN_CLOSE_CODES = new Set<number>(Object.values(CLOSE));

export function attachment(ws: WebSocket) {
  return ws.deserializeAttachment() as SessionState | null;
}

// Whether the gateway hasn't closed this socket yet (shut).
export function isOpen(ws: WebSocket) {
  return attachment(ws)?.closedAt === undefined;
}

// Closes a socket from this side and marks it closed, so the alarm, a late webSocketClose and a
// later replace or revoke leave it alone even while the machine never answers the close.
export function shut(ws: WebSocket, code: number, reason: string) {
  const session = attachment(ws);

  if (session) {
    try {
      ws.serializeAttachment({ ...session, closedAt: Date.now() });
    } catch {
      // Already closed.
    }
  }

  close(ws, code, reason);
}

// Closing an already-closed socket throws; that's fine here.
export function close(ws: WebSocket, code: number, reason: string) {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

// Where the machine on this socket runs a route's job now (placeNow).
export function placeOn(ws: WebSocket, route: Route) {
  const hello = attachment(ws)?.hello;

  return hello ? placeNow(route, hello) : null;
}

/** An installation token for a sent route's checks, asked for once and only when needed. */
export function lazyToken(env: Env, workspaceId: string, installationId: number) {
  let token: Promise<string> | undefined;

  return () => (token ??= workspaceInstallationToken(env, workspaceId, installationId));
}

/** What the machine is told about a route's job, read while its runner is minted. A job the machine
 * can't name still runs. */
export async function readRunJob(env: Env, workspaceId: string, route: Route) {
  if (route.jobId === undefined) return undefined;

  return runJob(createDb(env.DB), workspaceId, {
    jobId: route.jobId,
    machineId: route.machineId,
  }).catch((error) => {
    log.error("machine.run_job_not_read", "run job not read", {
      routeId: route.id,
      jobId: route.jobId,
      error,
    });

    return undefined;
  });
}
