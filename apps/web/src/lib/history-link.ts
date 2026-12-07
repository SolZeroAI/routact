// The History page a chart's bar opens: a click on a day lands on that day's runs.
import { RAW_RETENTION_DAYS } from "@kinhin-relay/api-types";
import { useNavigate } from "@tanstack/react-router";
import type { StackedBucket } from "@/components/stacked-bars";
import { DAY_MS } from "@/lib/job-times";
import { unlessDefault } from "@/lib/search-params";
import { customRange, customRangeStart, type TimeRange } from "@/lib/time-range";
import { dateText, startOfDay } from "@/lib/time-zone";

/** History's range for the days from `start` up to `end`, with `end` no later than `now`. */
function historyDays(start: number, end: number, now = Date.now()): TimeRange {
  return customRange(dateText(startOfDay(start)), dateText(Math.min(end - 1, now)));
}

/**
 * A stacked bar chart's `select`: a click on a bar opens History on the days it covers, narrowed to
 * `repo` unless it's "all". Bars from before History reaches back go nowhere.
 */
export function useHistoryDrill(bucketMs: number, repo?: string) {
  const navigate = useNavigate();
  const earliest = customRangeStart(RAW_RETENTION_DAYS);
  const hint = `Click to see the runs ${bucketMs > DAY_MS ? "that week" : "that day"} in History.`;
  const search = { repo: unlessDefault(repo, "all") };

  return ({ start }: StackedBucket) =>
    startOfDay(start) < earliest
      ? null
      : {
          hint,
          go: () =>
            void navigate({
              to: "/history",
              search: { ...search, range: historyDays(start, start + bucketMs) },
            }),
        };
}
