// Usage and free-check savings for the dev preview (lib/sample/answers.ts).
import type { FreeCheckSavings, UsageReport, UsageRow } from "@/lib/usage";

const TOTAL_KEYS = [
  "jobs",
  "shortJobs",
  "runSeconds",
  "billedMinutes",
  "shortBilledMinutes",
  "cost",
  "shortCost",
  "roundingCost",
] as const satisfies (keyof UsageReport["totals"])[];

/** Example usage over `days`. */
export function sampleUsageReport(days: number): UsageReport {
  const scale = days / 30;

  const row = (
    key: string,
    label: string,
    perMinute: number,
    jobs: number,
    shortJobs: number,
    billedMinutes: number,
  ): UsageRow => {
    const j = Math.round(jobs * scale);
    const s = Math.round(shortJobs * scale);
    const b = Math.round(billedMinutes * scale);

    return {
      key,
      label,
      perMinute,
      jobs: j,
      shortJobs: s,
      runSeconds: b * 40,
      billedMinutes: b,
      shortBilledMinutes: s,
      cost: b * perMinute,
      shortCost: s * perMinute,
      roundingCost: b * perMinute * 0.33,
    };
  };

  const byRunner = [
    row("github:macos", "macOS", 0.062, 120, 40, 900),
    { ...row("github:linux-2-core", "ubuntu-latest", 0.006, 2400, 1500, 6200), size: { vcpus: 2 } },
    {
      ...row(
        "blacksmith:blacksmith-4vcpu-ubuntu-2404",
        "blacksmith-4vcpu-ubuntu-2404",
        0.008,
        600,
        200,
        1800,
      ),
      size: { vcpus: 4 },
    },
    row("self-hosted:default", "Self-hosted", 0, 300, 90, 1400),
  ];

  const totals = Object.fromEntries(
    TOTAL_KEYS.map((key) => [key, byRunner.reduce((total, r) => total + r[key], 0)]),
  ) as UsageReport["totals"];

  // Everything but macOS went through the router.
  const routed = {
    jobs: totals.jobs - byRunner[0]!.jobs,
    minutes: totals.billedMinutes - byRunner[0]!.billedMinutes,
  };

  return {
    days,
    shortJobSeconds: 60,
    totals,
    byRunner,
    byRepository: [
      { repository: "acme/app", private: true, jobs: 1800, shortJobs: 1100, shortCost: 8.9 },
      { repository: "acme/docs", private: false, jobs: 400, shortJobs: 380, shortCost: 0 },
    ],
    lengths: (
      [
        [10, 260],
        [30, 690],
        [60, 680],
        [120, 410],
        [300, 380],
        [600, 220],
        [1800, 150],
        [null, 30],
      ] as const
    ).map(([under, jobs]) => ({ under, jobs: Math.round(jobs * scale) })),
    routed: {
      ...routed,
      prior: { jobs: Math.round(routed.jobs * 0.88), minutes: Math.round(routed.minutes * 0.91) },
      kept: {
        since: Date.UTC(2026, 9, 3),
        jobs: Math.round(routed.jobs * 2.4),
        minutes: Math.round(routed.minutes * 2.3),
      },
    },
  };
}

/** Example savings from the free checks over `days`. */
export function sampleCheckSavings(days: number): FreeCheckSavings {
  const perMinute = 0.006;
  const title = Math.round(110 * (days / 30));
  const lint = Math.round(90 * (days / 30));
  // PR title checks in both repos, lint only in acme/app.
  const docs = Math.round(title * 0.55);
  const app = title - docs + lint;

  return {
    days,
    runner: { label: "ubuntu-latest", perMinute },
    checks: title + lint,
    savedCost: app * perMinute,
    byCheck: [
      { check: "PR title", checks: title, savedCost: (title - docs) * perMinute },
      { check: "Lint", checks: lint, savedCost: lint * perMinute },
    ],
    byRepository: [
      { repository: "acme/app", private: true, checks: app, savedCost: app * perMinute },
      { repository: "acme/docs", private: false, checks: docs, savedCost: 0 },
    ],
  };
}
