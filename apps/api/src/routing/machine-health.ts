// Skipping a machine that keeps failing its jobs before they get going, kept free of Durable Object
// APIs so it can be tested on its own.
//
// A machine (a connected one or a runner added from GitHub) can stay online and idle while every
// job it takes fails in GitHub's "Set up job", such as when its disk is full. GitHub keeps
// reporting it idle, so without this each pick would choose it again. A job that failed with a
// full disk trips it at once; any other setup failure trips it after a few in a row. The Router
// then skips it until a timer runs out, lets one job through as a trial, and clears it once a job
// gets past setup there. Same timers as a hosted provider's runner type (provider-health.ts).
//
// Each finished job on a machine reaches the Router of the job's workspace (machineJobEnded).

import type { MachineUnhealthy } from "@kinhin-relay/activity";
import {
  FIRST_BACKOFF_MS,
  MAX_BACKOFF_MS,
  TRIP_AFTER,
  trialDue,
  WINDOW_MS,
} from "./provider-health.ts";

export type { MachineUnhealthy };

// TRIP_AFTER jobs in a row failed in setup trip a machine; one with a full disk is enough. Setup
// failures further apart than WINDOW_MS don't add up: an old one says little about now.
export { TRIP_AFTER, WINDOW_MS };

// What GitHub, the runner or a tool writes when a disk fills up (macOS and Linux, then Windows).
const DISK_FULL = [
  /no space left on device/i,
  /\bENOSPC\b/,
  /not enough (?:free )?space on the disk/i,
  /disk quota exceeded/i,
];

/** Whether a job's annotations say its machine ran out of disk. */
export const diskFull = (messages: string[]) =>
  messages.some((message) => DISK_FULL.some((pattern) => pattern.test(message)));

/** How a finished job on a machine went, as far as the machine's health goes. */
export type MachineOutcome = { passed: true } | { passed: false; diskFull: boolean };

/** A machine's state in one workspace's Router, by machine id. Kept only while it's failing. */
export interface MachineHealth {
  // Why it tripped (or is about to): a full disk, or jobs that kept failing in setup.
  cause: MachineUnhealthy["cause"];
  // Setup failures in a row.
  failures: number;
  lastFailedAt: number;
  // When it tripped, or null while it's only failing.
  trippedAt: number | null;
  // When the next trial job may go.
  retryAt: number;
  backoffMs: number;
  // When the trial job went, or null while none is out.
  trialAt: number | null;
}

/**
 * The next state after a finished job: a job that got past setup clears it (null), one that failed
 * in setup adds to the streak and trips it, or backs it off again when it was the trial.
 */
export function afterJob(
  state: MachineHealth | undefined,
  outcome: MachineOutcome,
  now: number,
): MachineHealth | null {
  if (outcome.passed) return null;
  const cause = outcome.diskFull ? "disk_full" : (state?.cause ?? "setup_failed");

  if (state?.trippedAt != null) {
    // Only the trial job's failure backs it off: others are jobs it took before it tripped.
    const backoffMs =
      state.trialAt === null ? state.backoffMs : Math.min(state.backoffMs * 2, MAX_BACKOFF_MS);

    return {
      ...state,
      cause,
      failures: state.failures + 1,
      lastFailedAt: now,
      backoffMs,
      retryAt: state.trialAt === null ? state.retryAt : now + backoffMs,
      trialAt: null,
    };
  }

  const recent = state && now - state.lastFailedAt < WINDOW_MS;
  const failures = recent ? state.failures + 1 : 1;
  const trips = outcome.diskFull || failures >= TRIP_AFTER;

  return {
    cause,
    failures,
    lastFailedAt: now,
    trippedAt: trips ? now : null,
    retryAt: now + FIRST_BACKOFF_MS,
    backoffMs: FIRST_BACKOFF_MS,
    trialAt: null,
  };
}

/** What a pick does with a machine: take it, take it as the trial job, or skip it. */
export type MachineGate = "ok" | "trial" | "skip";

export function machineGate(state: MachineHealth | undefined, now: number): MachineGate {
  if (state?.trippedAt == null) return "ok";

  return trialDue(state, now) ? "trial" : "skip";
}

/** A tripped machine as Activity and the Runners page show it. */
export const unhealthyOf = (
  { cause, failures, retryAt }: MachineHealth,
  machine: string,
): MachineUnhealthy => ({ machine, cause, failures, retryAt });
