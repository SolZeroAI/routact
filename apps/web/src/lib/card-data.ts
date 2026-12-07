// A share card's numbers (components/share-card.tsx) from the usage breakdowns lib/share-card.ts
// reads: kept apart from the reads so tests can load it.

import { count } from "./utils";

type Counts = { jobs: number; minutes: number; cost: number; failures: number };

type Row = Counts & { key: string; perDay?: { minutes: number[] } };

export type Breakdown = {
  days?: string[];
  total: Counts;
  rows: Row[];
  rest: (Counts & { rows: number }) | null;
  ai?: boolean;
};

/** One part of a whole: an operating system, a provider, a job type or a repo. */
export type Slice = { key: string; minutes: number; cost: number };

export type CardData = {
  from: number;
  to: number;
  minutes: number;
  jobs: number;
  /** The share of jobs that didn't fail, or null with no jobs. */
  passed: number | null;
  /** Estimated USD at list prices. */
  cost: number;
  /** Minutes on each day of the range, oldest first. */
  daily: { day: string; minutes: number }[];
  os: Slice[];
  providers: Slice[];
  /** Null when AI is off or hasn't labeled any job. */
  jobTypes: Slice[] | null;
  /** Busiest first, the rest added up under OTHER. */
  repos: Slice[];
};

/** The slice that adds up the rest. */
export const OTHER = "other";

const sliceOf = ({ key, minutes, cost }: Row): Slice => ({ key, minutes, cost });

/** The `top` biggest slices by minutes, the rest (and any OTHER slice already there) under OTHER. */
export function topSlices(slices: Slice[], top: number): Slice[] {
  const shown = slices.filter((slice) => slice.minutes > 0);
  const sorted = shown.filter((slice) => slice.key !== OTHER).sort((a, b) => b.minutes - a.minutes);
  const others = shown.filter((slice) => slice.key === OTHER);

  if (sorted.length + others.length <= top) return [...sorted, ...others];

  const folded = [...sorted.slice(top - 1), ...others];

  const rest: Slice = {
    key: OTHER,
    minutes: folded.reduce((sum, slice) => sum + slice.minutes, 0),
    cost: folded.reduce((sum, slice) => sum + slice.cost, 0),
  };

  return [...sorted.slice(0, top - 1), rest];
}

/** The breakdowns a card reads, by cut. */
export type CardBreakdowns = Record<"os" | "provider" | "job_type" | "repository", Breakdown>;

/** A card's numbers over `window`. */
export function toCardData(
  { os, provider: providers, job_type: types, repository: repos }: CardBreakdowns,
  window: { from: number; to: number },
): CardData {
  const { total } = os;
  const days = providers.days ?? [];
  const labeled = types.rows.filter((row) => row.key !== "unknown" && row.minutes > 0);
  const repoSlices = repos.rows.map(sliceOf);

  if (repos.rest)
    repoSlices.push({ key: OTHER, minutes: repos.rest.minutes, cost: repos.rest.cost });

  return {
    ...window,
    minutes: total.minutes,
    jobs: total.jobs,
    passed: total.jobs ? 1 - total.failures / total.jobs : null,
    cost: total.cost,
    daily: days.map((day, i) => ({
      day,
      minutes: providers.rows.reduce((sum, row) => sum + (row.perDay?.minutes[i] ?? 0), 0),
    })),
    os: os.rows.map(sliceOf),
    providers: providers.rows.map(sliceOf),
    jobTypes: types.ai && labeled.length ? labeled.map(sliceOf) : null,
    repos: repoSlices,
  };
}

/** "$3.1K", "$948", "$0": spend at a glance, whole dollars. */
export const compactMoney = (usd: number) =>
  usd >= 1000 ? `$${count(usd)}` : `$${Math.round(usd)}`;
