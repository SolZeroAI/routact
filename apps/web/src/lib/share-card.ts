// Reads what a share card shows (components/share-card.tsx): a workspace's CI minutes, jobs and
// estimated spend over a range, split by operating system, provider, job type and repo, from
// GET /api/usage/breakdown, which covers the last 62 days.
import type { BreakdownBy } from "@kinhin-relay/api-types";
import { api } from "@/lib/api";
import { type Breakdown, type CardData, toCardData } from "@/lib/card-data";
import { type RangeOptions, resolveRange, type TimeRange, windowQuery } from "@/lib/time-range";
import { zoneOffset } from "@/lib/time-zone";

/** The ranges a card covers: those that fit in what the breakdown reads. */
export const CARD_RANGES: RangeOptions = {
  presets: ["7d", "30d", "week", "lastweek", "month", "lastmonth"],
};

/** The Usage page's range when a card can cover it, else this month. */
export const cardRange = (range: TimeRange): TimeRange =>
  CARD_RANGES.presets.includes(range as never) ? range : "month";

function getBreakdown(by: BreakdownBy, range: TimeRange, repo?: string, perDay = false) {
  const window = resolveRange(range);

  const query = windowQuery(window, {
    by,
    repo,
    limit: "100",
    perDay: perDay ? "1" : undefined,
    utcOffset: String(zoneOffset(window.to)),
  });

  return api<Breakdown>(`/usage/breakdown?${query}`);
}

/** The card's numbers for a range, over every repo or `repo` alone. */
export async function getCardData(range: TimeRange, repo?: string): Promise<CardData> {
  const [os, provider, job_type, repository] = await Promise.all([
    getBreakdown("os", range, repo),
    getBreakdown("provider", range, repo, true),
    getBreakdown("job_type", range, repo),
    getBreakdown("repository", range, repo),
  ]);

  return toCardData({ os, provider, job_type, repository }, resolveRange(range));
}

/** The repos a card can narrow to, busiest first. */
export async function getCardRepos(range: TimeRange) {
  const { rows } = await getBreakdown("repository", range);

  return rows.map((row) => row.key);
}
