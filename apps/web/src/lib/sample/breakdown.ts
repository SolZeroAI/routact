// GET /api/usage/breakdown in the dev preview: a month of CI with a weekday rhythm, split by
// operating system, provider, job type or repo, enough for the share cards.
import { DAY_MS } from "@/lib/job-times";
import { seededRandom } from "./shared";

// Each cut's rows as shares of the minutes, with the USD a minute costs on each.
const CUTS: Record<string, { key: string; share: number; perMinute: number }[]> = {
  os: [
    { key: "linux", share: 0.71, perMinute: 0.006 },
    { key: "macos", share: 0.18, perMinute: 0.062 },
    { key: "windows", share: 0.11, perMinute: 0.01 },
  ],
  provider: [
    { key: "github", share: 0.38, perMinute: 0.016 },
    { key: "blacksmith", share: 0.28, perMinute: 0.004 },
    { key: "machine", share: 0.18, perMinute: 0 },
    { key: "depot", share: 0.12, perMinute: 0.004 },
    { key: "namespace", share: 0.04, perMinute: 0.004 },
  ],
  job_type: [
    { key: "test", share: 0.38, perMinute: 0.01 },
    { key: "build", share: 0.24, perMinute: 0.02 },
    { key: "e2e", share: 0.18, perMinute: 0.01 },
    { key: "lint", share: 0.09, perMinute: 0.006 },
    { key: "deploy", share: 0.06, perMinute: 0.006 },
    { key: "other", share: 0.05, perMinute: 0.006 },
  ],
  repository: [
    { key: "acme/web", share: 0.41, perMinute: 0.012 },
    { key: "acme/ios", share: 0.22, perMinute: 0.05 },
    { key: "acme/api", share: 0.19, perMinute: 0.008 },
    { key: "acme/infra", share: 0.1, perMinute: 0.006 },
    { key: "acme/docs", share: 0.05, perMinute: 0.006 },
    { key: "acme/cli", share: 0.03, perMinute: 0.006 },
  ],
};

export function sampleBreakdown(
  query: URLSearchParams,
  { from, to }: { from: number; to: number },
) {
  const by = query.get("by") ?? "repository";
  const repo = query.get("repo");
  const scale = repo ? (CUTS.repository!.find((row) => row.key === repo)?.share ?? 0) : 1;
  const random = seededRandom(7);
  const firstDay = Math.floor(from / DAY_MS);

  const days = Array.from(
    { length: Math.max(1, Math.ceil((to - from) / DAY_MS)) },
    (_, i) => (firstDay + i) * DAY_MS,
  );

  // Weekdays busy, weekends quiet.
  const daily = days.map((day) => {
    const weekday = new Date(day).getUTCDay();
    const base = weekday === 0 || weekday === 6 ? 2000 : 7500;

    return Math.round(base * (0.75 + random() * 0.5) * scale);
  });

  const minutes = daily.reduce((sum, value) => sum + value, 0);

  const rows = (CUTS[by] ?? []).map(({ key, share, perMinute }) => {
    const part = repo && by === "repository" ? (key === repo ? 1 : 0) : share;

    return {
      key,
      jobs: Math.round((minutes * part) / 4.5),
      minutes: Math.round(minutes * part),
      cost: Math.round(minutes * part * perMinute * 100) / 100,
      failures: Math.round((minutes * part) / 4.5 / 25),
      ...(query.get("perDay") === "1" && {
        perDay: { minutes: daily.map((value) => Math.round(value * part)) },
      }),
    };
  });

  const shown = rows.filter((row) => row.minutes > 0);

  const sum = (key: "jobs" | "minutes" | "cost" | "failures") =>
    shown.reduce((total, row) => total + row[key], 0);

  return {
    by,
    from,
    to,
    days: days.map((day) => new Date(day).toISOString().slice(0, 10)),
    total: {
      jobs: sum("jobs"),
      minutes: sum("minutes"),
      cost: sum("cost"),
      failures: sum("failures"),
    },
    rows: shown,
    rest: null,
    ...(by === "job_type" && { ai: true }),
  };
}
