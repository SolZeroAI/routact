import { describe, expect, test } from "vitest";
import {
  afterJob,
  diskFull,
  machineGate,
  TRIP_AFTER,
  WINDOW_MS,
  type MachineHealth,
} from "./machine-health.ts";
import { FIRST_BACKOFF_MS, MAX_BACKOFF_MS, TRIAL_TIMEOUT_MS } from "./provider-health.ts";

const MIN = 60_000;
const now = 1_000 * MIN;
const failed = { passed: false, diskFull: false } as const;
const full = { passed: false, diskFull: true } as const;
const passed = { passed: true } as const;

const tripped: MachineHealth = {
  cause: "disk_full",
  failures: 1,
  lastFailedAt: now - 20 * MIN,
  trippedAt: now - 20 * MIN,
  retryAt: now - 10 * MIN,
  backoffMs: FIRST_BACKOFF_MS,
  trialAt: null,
};

describe("diskFull", () => {
  test("reads a full disk from the runner's or a tool's words", () => {
    expect(
      diskFull([
        "Can't use 'tar -xzf' extract archive file: x.tar.gz (tar outputs 'STDERR: index.js: Write failed: No space left on device')",
      ]),
    ).toBe(true);
    expect(diskFull(["Error: ENOSPC: no space left, write"])).toBe(true);
    expect(diskFull(["There is not enough space on the disk."])).toBe(true);
    expect(diskFull(["Process completed with exit code 1."])).toBe(false);
    expect(diskFull([])).toBe(false);
  });
});

describe("afterJob", () => {
  test("a full disk trips the machine at once", () => {
    expect(afterJob(undefined, full, now)).toEqual({
      cause: "disk_full",
      failures: 1,
      lastFailedAt: now,
      trippedAt: now,
      retryAt: now + FIRST_BACKOFF_MS,
      backoffMs: FIRST_BACKOFF_MS,
      trialAt: null,
    });
  });

  test(`other setup failures trip it after ${TRIP_AFTER} in a row`, () => {
    let state = afterJob(undefined, failed, now) ?? undefined;

    for (let i = 1; i < TRIP_AFTER; i++) {
      expect(state?.trippedAt).toBeNull();
      state = afterJob(state, failed, now + i * MIN) ?? undefined;
    }

    expect(state).toMatchObject({ cause: "setup_failed", failures: TRIP_AFTER });
    expect(state?.trippedAt).toBe(now + (TRIP_AFTER - 1) * MIN);
  });

  test("failures far apart start the streak over", () => {
    const first = afterJob(undefined, failed, now)!;
    const second = afterJob(first, failed, now + WINDOW_MS + 1)!;
    expect(second.failures).toBe(1);
  });

  test("a job past setup clears it", () => {
    expect(afterJob(tripped, passed, now)).toBeNull();
    expect(afterJob(undefined, passed, now)).toBeNull();
  });

  test("a failed trial backs off, doubling up to the cap", () => {
    const trial = { ...tripped, trialAt: now - MIN };
    const next = afterJob(trial, failed, now)!;
    expect(next).toMatchObject({
      trialAt: null,
      backoffMs: 2 * FIRST_BACKOFF_MS,
      retryAt: now + 2 * FIRST_BACKOFF_MS,
      // A full disk stays the cause until a job passes.
      cause: "disk_full",
      failures: 2,
    });
    const capped = afterJob({ ...trial, backoffMs: MAX_BACKOFF_MS }, failed, now)!;
    expect(capped.backoffMs).toBe(MAX_BACKOFF_MS);
  });

  test("a failure that wasn't the trial keeps the timer", () => {
    const next = afterJob(tripped, full, now)!;
    expect(next.retryAt).toBe(tripped.retryAt);
    expect(next.backoffMs).toBe(FIRST_BACKOFF_MS);
  });
});

describe("machineGate", () => {
  test("lets a healthy or merely failing machine take jobs", () => {
    expect(machineGate(undefined, now)).toBe("ok");
    expect(machineGate({ ...tripped, trippedAt: null }, now)).toBe("ok");
  });

  test("skips a tripped machine until its trial is due", () => {
    expect(machineGate({ ...tripped, retryAt: now + MIN }, now)).toBe("skip");
    expect(machineGate(tripped, now)).toBe("trial");
  });

  test("one trial at a time, until it times out", () => {
    expect(machineGate({ ...tripped, trialAt: now - MIN }, now)).not.toBe("trial");
    expect(machineGate({ ...tripped, trialAt: now - TRIAL_TIMEOUT_MS }, now)).toBe("trial");
  });
});
