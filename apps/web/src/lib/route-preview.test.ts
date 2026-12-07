import { describe, expect, test } from "vitest";
import type { AccountUsage } from "./actions-usage.ts";
import { sampleRouterAccounts } from "./sample/router-setup.ts";
import type { Machine } from "./machines.ts";
import { previewRoute } from "./route-preview.ts";
import { sampleFreeMinutes } from "./sample/free-minutes.ts";

const machine = (
  name: string,
  status: Machine["status"],
  extra: Partial<Machine> = {},
): Machine => ({
  id: name,
  name,
  os: "macos",
  arch: "arm64",
  lastSeenAt: null,
  revokedAt: null,
  createdAt: "2026-11-01T00:00:00Z",
  status,
  ...extra,
});

const idle = { online: true, state: "idle" as const, connectedAt: 0 };
const busy = { online: true, state: "busy" as const, connectedAt: 0 };
const offline = { online: false, state: null, connectedAt: null };

const used = (usedMinutes: number): AccountUsage[] =>
  sampleRouterAccounts("team").map((account) => ({ ...account, usedMinutes }));

const now = new Date("2026-11-30T12:00:00Z");

describe("previewRoute", () => {
  test("an idle machine takes the job ahead of GitHub", () => {
    const preview = previewRoute(
      [{ key: "machine" }, { key: "github" }],
      [machine("mbp", idle)],
      [],
    );

    expect(preview.next).toEqual({ title: "Self-hosted · mbp", why: "mbp is idle" });
    expect(preview.steps.map((step) => step.state)).toEqual(["next", "unreached"]);
  });

  test("a busy or offline machine passes the job to GitHub, saying why", () => {
    expect(
      previewRoute([{ key: "machine" }, { key: "github" }], [machine("mbp", busy)], []).next,
    ).toEqual({ title: "GitHub-hosted", why: "mbp is full (1 of 1 running)" });
    expect(
      previewRoute([{ key: "machine" }, { key: "github" }], [machine("mbp", offline)], []).next
        ?.why,
    ).toBe("mbp is offline");
    expect(
      previewRoute(
        [{ key: "machine" }, { key: "github" }],
        [machine("mbp", idle, { paused: { at: "", by: null } })],
        [],
      ).next?.why,
    ).toBe("mbp is paused");
  });

  test("a limited GitHub step passes the job on past its limit", () => {
    const steps = [
      { key: "github" as const, limit: { percent: 80 } },
      { key: "machine" as const },
      { key: "github" as const },
    ];

    expect(previewRoute(steps, [machine("mini", idle)], used(1500)).next?.title).toBe(
      "GitHub-hosted",
    );
    const past = previewRoute(steps, [machine("mini", idle)], used(2520));
    expect(past.next).toEqual({
      title: "Self-hosted · mini",
      why: "Used 84% of included minutes, past the 80% limit",
    });
    const allBusy = previewRoute(steps, [machine("mini", busy)], used(2520));
    expect(allBusy.next?.title).toBe("GitHub-hosted");
    expect(allBusy.steps.map((step) => step.state)).toEqual(["skipped", "skipped", "next"]);
  });

  test("a machine with a free slot takes the job while busy", () => {
    const steps = [{ key: "machine" as const }, { key: "github" as const }];
    const half = { ...busy, slots: 2, running: 1 };
    expect(previewRoute(steps, [machine("mbp", half)], []).next).toEqual({
      title: "Self-hosted · mbp",
      why: "mbp has a free runner (1 of 2 running)",
    });
    expect(
      previewRoute(steps, [machine("mbp", { ...idle, slots: 2, running: 0 })], []).next?.why,
    ).toBe("mbp is idle");
  });

  test("full machines pass the job on with the gateway's wording", () => {
    const steps = [{ key: "machine" as const }, { key: "github" as const }];
    const full = { ...busy, slots: 2, running: 2 };
    expect(previewRoute(steps, [machine("mbp", full)], []).next?.why).toBe(
      "mbp is full (2 of 2 running)",
    );
    expect(previewRoute(steps, [machine("mbp", full), machine("mini", busy)], []).next?.why).toBe(
      "every machine that fits is full (mbp 2 of 2, mini 1 of 1 running)",
    );
  });

  test("a limit with no quota to check never blocks", () => {
    const preview = previewRoute(
      [{ key: "github", limit: { percent: 80 } }],
      [],
      sampleRouterAccounts("enterprise"),
    );

    expect(preview.next?.title).toBe("GitHub-hosted");
  });

  test("nothing takes the job when every step passes it on", () => {
    expect(previewRoute([{ key: "machine" }], [], []).next).toBeNull();
  });

  test("steps from the machine step on are unknown until the machines load", () => {
    const steps = [
      { key: "github", limit: { percent: 80 } },
      { key: "machine" },
      { key: "github" },
    ] as const;

    const preview = previewRoute([...steps], null, used(2520));
    expect(preview.steps.map((step) => step.state)).toEqual(["skipped", "unknown", "unknown"]);
    expect(preview.next).toBeNull();
  });

  test("Blacksmith stops at its free-minutes limit once they're counted", () => {
    const steps = [
      { key: "blacksmith" as const, limit: { percent: 70 } },
      { key: "github" as const },
    ];

    const minutes = { blacksmith: sampleFreeMinutes("blacksmith", true) }; // 2,140 of 3,000: 71%.
    const past = previewRoute(steps, [], [], minutes, { now });
    expect(past.steps[0]).toEqual({
      state: "skipped",
      reason: "Used 71% of the free minutes, past the 70% limit",
      skip: "Skipped until Dec 1",
    });

    const unknown = previewRoute(steps, [], [], {
      blacksmith: sampleFreeMinutes("blacksmith", false),
    });

    expect(unknown.steps[0]).toEqual({
      state: "next",
      reason: "Blacksmith's free minutes aren't counted yet, so Blacksmith takes it",
    });
  });

  test("Groundbox stops at its free minutes, and is skipped while it would hold jobs", () => {
    const steps = [
      { key: "groundbox" as const, limit: { percent: 40 } },
      { key: "github" as const },
    ];

    const groundbox = sampleFreeMinutes("groundbox", true); // 1,260 of 3,000: 42%.
    expect(previewRoute(steps, [], [], { groundbox }, { now }).steps[0]).toEqual({
      state: "skipped",
      reason: "Used 42% of the free minutes, past the 40% limit",
      skip: "Skipped until Dec 1",
    });
    const held = { ...groundbox, held: "spend_cap" as const };
    expect(previewRoute([{ key: "groundbox" }], [], [], { groundbox: held }).steps[0]).toEqual({
      state: "skipped",
      reason: "Groundbox is at the spend cap set in its dashboard",
      skip: "Skipped · account on hold",
    });
  });

  test("a step past its spend limit is skipped until the month resets", () => {
    const steps = [{ key: "depot" as const, spendLimit: { usd: 20 } }, { key: "github" as const }];
    const past = previewRoute(steps, [], [], {}, { spend: { depot: 24 }, now });
    expect(past.steps[0]).toEqual({
      state: "skipped",
      reason: "This workspace has spent $24 on Depot this month, past its $20 limit",
      skip: "Skipped until Dec 1",
    });
    expect(past.next?.title).toBe("GitHub-hosted");
    const under = previewRoute(steps, [], [], {}, { spend: { depot: 12 }, now });
    expect(under.steps[0]?.state).toBe("next");
    // Spend that couldn't be read never blocks.
    expect(previewRoute(steps, [], [], {}, { spend: null }).steps[0]?.state).toBe("next");
  });

  test("a provider whose GitHub App isn't installed is skipped", () => {
    const steps = [{ key: "depot" as const }, { key: "github" as const }];
    expect(previewRoute(steps, [], [], {}, { installedApps: [] }).steps[0]).toEqual({
      state: "skipped",
      reason: "Depot's GitHub App isn't installed on this account",
      skip: "Skipped · app not installed",
    });
    expect(previewRoute(steps, [], [], {}, { installedApps: ["depot"] }).steps[0]?.state).toBe(
      "next",
    );
    // When we can't tell, it takes the job.
    expect(previewRoute(steps, [], [], {}).steps[0]?.state).toBe("next");
  });

  test("a step below the one that takes the job still says when its own cap or app skips it", () => {
    const steps = [{ key: "github" as const }, { key: "depot" as const, spendLimit: { usd: 20 } }];

    const below = (context: Parameters<typeof previewRoute>[4]) =>
      previewRoute(steps, [], [], {}, { now, ...context }).steps[1];

    expect(below({ spend: { depot: 24 } })).toEqual({
      state: "unreached",
      reason: "",
      skip: "Skipped until Dec 1",
    });
    expect(below({ installedApps: [] })?.skip).toBe("Skipped · app not installed");
    expect(below({ spend: { depot: 2 } })?.skip).toBeUndefined();
  });

  test("a step turned off passes the job on, wherever it sits", () => {
    const steps = [
      { key: "machine" as const, skipped: true as const },
      { key: "github" as const },
      { key: "depot" as const, skipped: true as const },
    ];

    const preview = previewRoute(steps, null, []);
    expect(preview.steps[0]).toEqual({
      state: "skipped",
      reason: "Self-hosted is turned off in the runner order",
      skip: "Skipped · turned off",
    });
    // Machines still loading don't matter once Self-hosted is off.
    expect(preview.next?.title).toBe("GitHub-hosted");
    expect(preview.steps[2]?.skip).toBe("Skipped · turned off");
  });

  test("a skipped machine step says why in a few words", () => {
    const steps = [{ key: "machine" as const }, { key: "github" as const }];
    const skip = (machines: Machine[]) => previewRoute(steps, machines, []).steps[0]?.skip;
    expect(skip([])).toBe("Skipped · none connected");
    expect(skip([machine("mini", offline)])).toBe("Skipped · offline");
    expect(
      skip([machine("mini", idle, { paused: { at: "2026-11-30T00:00:00Z", by: null } })]),
    ).toBe("Skipped · paused");
    expect(skip([machine("mini", busy)])).toBe("Skipped · busy");
  });
});
