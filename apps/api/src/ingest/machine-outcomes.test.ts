import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import { describe, expect, test, vi } from "vitest";
import { machineOutcome } from "./machine-outcomes.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

const message = (job: Partial<JobMessage["job"]>) =>
  ({ event: "workflow_job", action: "completed", job: { id: 1, ...job } }) as JobMessage;

const DISK = "tar: Write failed: No space left on device";

describe("machineOutcome", () => {
  test("a job that passed or got past setup clears the machine", async () => {
    const annotations = vi.fn(async () => []);
    expect(await machineOutcome(message({ conclusion: "success" }), annotations)).toEqual({
      passed: true,
    });
    expect(
      await machineOutcome(message({ conclusion: "failure", ranSteps: true }), annotations),
    ).toEqual({ passed: true });
    expect(
      await machineOutcome(message({ conclusion: "timed_out", ranSteps: true }), annotations),
    ).toEqual({ passed: true });
    // Only a failure's annotations are read.
    expect(annotations).toHaveBeenCalledTimes(1);
  });

  test("a job that ended in setup counts against it", async () => {
    expect(
      await machineOutcome(message({ conclusion: "failure", ranSteps: false }), async () => []),
    ).toEqual({ passed: false, diskFull: false });
  });

  test("a full disk counts in any step", async () => {
    for (const ranSteps of [true, false, null])
      expect(
        await machineOutcome(message({ conclusion: "failure", ranSteps }), async () => [DISK]),
      ).toEqual({ passed: false, diskFull: true });
  });

  test("unreadable annotations fall back to the steps", async () => {
    expect(
      await machineOutcome(message({ conclusion: "failure", ranSteps: false }), async () => {
        throw new Error("403");
      }),
    ).toEqual({ passed: false, diskFull: false });
  });

  test("a cancelled job, or one with no steps to tell, says nothing", async () => {
    const annotations = async () => [];
    expect(await machineOutcome(message({ conclusion: "cancelled" }), annotations)).toBeNull();
    expect(await machineOutcome(message({ conclusion: "skipped" }), annotations)).toBeNull();
    expect(
      await machineOutcome(message({ conclusion: "failure", ranSteps: null }), annotations),
    ).toBeNull();
  });
});
