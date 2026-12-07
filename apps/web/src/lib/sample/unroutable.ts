// Why jobs couldn't route, for the dev preview (lib/sample/answers.ts), like GET
// /api/workspaces/:id/unroutable.
import { startOfDay } from "../time-zone";
import { UNROUTABLE_DAYS, type UnroutableReport } from "../unroutable.ts";

const HOUR = 3_600_000;

/** Dev preview: a week with a few jobs that found nowhere to run. */
export function sampleUnroutable(now = Date.now()): UnroutableReport {
  const latest = (hoursAgo: number, repository: string, workflow: string, job: string) => ({
    at: now - hoursAgo * HOUR,
    repository,
    runId: 9_100_000_000 + hoursAgo,
    runAttempt: 1,
    workflow,
    job,
  });

  const reasons: UnroutableReport["reasons"] = [
    {
      kind: "routing",
      provider: "machine",
      reason: "machine_paused",
      count: 9,
      latest: latest(2, "acme/app", "CI", "test"),
    },
    {
      kind: "routing",
      provider: "github",
      reason: "minutes_limit",
      count: 4,
      latest: latest(20, "acme/app", "Release", "build"),
    },
    {
      kind: "routing",
      provider: "blacksmith",
      reason: "spend_limit",
      count: 2,
      latest: latest(30, "acme/api", "CI", "lint"),
    },
    {
      kind: "routing",
      provider: "github",
      reason: "no_size",
      count: 1,
      latest: latest(50, "acme/api", "Nightly", "e2e"),
    },
    {
      kind: "setup",
      provider: null,
      reason: "no_repo_access",
      count: 1,
      latest: latest(80, "acme/docs", "Deploy", "publish"),
    },
  ];

  return {
    from: startOfDay(now, 1 - UNROUTABLE_DAYS),
    to: now,
    failed: reasons.reduce((n, r) => n + r.count, 0),
    reasons,
  };
}
