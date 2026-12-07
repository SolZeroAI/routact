import type { RunnerStep } from "@kinhin-relay/runner-order";
import { describe, expect, test } from "vitest";
import type { AccountUsage } from "./actions-usage";
import { sampleFreeMinutes } from "./sample/free-minutes.ts";
import { capReached, handoffText, unreachableText } from "./spend-caps";

const account: AccountUsage = {
  installationId: 1,
  accountLogin: "acme",
  accountType: "Organization",
  status: "ok",
  reason: null,
  plan: "team",
  quotaMinutes: 3000,
  usedMinutes: 1200,
  grossAmount: 0,
  netAmount: 0,
  burnRatePerHour: null,
  budget: null,
  cycleStart: "2026-11-01",
  readAt: null,
  spendApp: true,
  enterprise: null,
};

const blacksmith = { blacksmith: sampleFreeMinutes("blacksmith", true) };

describe("a step turned off", () => {
  test("doesn't block the same provider below", () => {
    const steps: RunnerStep[] = [
      { key: "blacksmith", limit: { percent: 90 }, skipped: true },
      { key: "blacksmith", limit: { percent: 50 } },
    ];

    expect(unreachableText(steps, 1)).toBeNull();
  });
});

describe("unreachableText", () => {
  test("flags a repeat whose cap the same provider above already passed", () => {
    const steps: RunnerStep[] = [
      { key: "blacksmith", limit: { percent: 90 } },
      { key: "github", limit: { percent: 80 } },
      { key: "blacksmith", limit: { percent: 50 } },
      { key: "depot", spendLimit: { usd: 20 } },
      { key: "depot", spendLimit: { usd: 50 } },
      { key: "github", spendLimit: { usd: 100 } },
      { key: "github" },
    ];

    expect(steps.map((_, index) => unreachableText(steps, index))).toEqual([
      null,
      null,
      "Never reached: the Blacksmith step above has the same or a higher cap.",
      null,
      // A higher cap than the step above: it takes jobs between $20 and $50.
      null,
      // A different kind of cap than the GitHub step above.
      null,
      null,
    ]);
  });
});

describe("capReached", () => {
  const capped = (step: RunnerStep, accounts = [account], spend = {}) =>
    capReached(step, accounts, blacksmith, spend);

  test("a minutes limit is reached once the used share meets it", () => {
    expect(capped({ key: "github", limit: { percent: 40 } })).toBe(true);
    expect(capped({ key: "github", limit: { percent: 50 } })).toBe(false);
    // The sample's Blacksmith has used 2,140 of 3,000.
    expect(capped({ key: "blacksmith", limit: { percent: 70 } })).toBe(true);
    expect(capped({ key: "blacksmith", limit: { percent: 90 } })).toBe(false);
  });

  test("a spend cap is reached once the month's spend meets it", () => {
    expect(capped({ key: "ubicloud", spendLimit: { usd: 50 } }, [account], { ubicloud: 50 })).toBe(
      true,
    );
    expect(capped({ key: "ubicloud", spendLimit: { usd: 50 } }, [account], { ubicloud: 12 })).toBe(
      false,
    );
    expect(capped({ key: "ubicloud", spendLimit: { usd: 50 } }, [account], {})).toBe(false);
    expect(capped({ key: "github", spendLimit: { usd: 5 } }, [{ ...account, netAmount: 6 }])).toBe(
      true,
    );
  });

  test("a step with both caps closes at either", () => {
    const step: RunnerStep = { key: "blacksmith", limit: { percent: 90 }, spendLimit: { usd: 50 } };
    expect(capped(step, [account], { blacksmith: 60 })).toBe(true);
    expect(capped(step, [account], { blacksmith: 10 })).toBe(false);
    expect(capped({ ...step, limit: { percent: 70 } }, [account], { blacksmith: 10 })).toBe(true);
  });

  test("a step without a cap never is", () => {
    expect(capped({ key: "github" })).toBe(false);
    expect(capped({ key: "machine" })).toBe(false);
  });
});

describe("handoffText", () => {
  test("says what sends a job on, from how the step above is set up", () => {
    expect(handoffText({ key: "machine" })).toBe("When every runner is busy or offline");
    expect(handoffText({ key: "github", limit: { percent: 100 } })).toBe(
      "Once GitHub-hosted's included minutes are used",
    );
    expect(handoffText({ key: "blacksmith", limit: { percent: 80 } })).toBe(
      "Once 80% of Blacksmith's free minutes are used",
    );
    expect(handoffText({ key: "boat", spendLimit: { usd: 50 } })).toBe("Once $50 is spent on Boat");
    expect(handoffText({ key: "depot" })).toBe("When Depot can't start the job");
    expect(handoffText({ key: "depot", skipped: true })).toBe("It's turned off, so jobs go on");
  });
});
