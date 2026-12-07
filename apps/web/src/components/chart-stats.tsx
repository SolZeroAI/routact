// The p50, p90 and max over a run-order chart, which follow the hovered dot: the range's when
// nothing is hovered, or those of the runs around the dot. History's duration chart and a
// workflow's runs chart on Performance both use it.
import { type ReactNode, useEffect } from "react";
import { useActiveTooltipLabel } from "recharts";
import { rowAt } from "@/components/chart-parts";
import type { Spread } from "@/lib/chart-trend";
import { formatTime } from "@/lib/time-zone";
import { cn } from "@/lib/utils";

/** The median, p90 and most of the runs around a hovered dot, and when that run finished. */
export type Hovered = Pick<Spread, "median" | "p90" | "max"> & { at: number };

/** "Nov 26, 10:53 PM": when a hovered run finished. */
export const FINISHED_FORMAT: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
};

/** The note beside the stats while a dot is hovered. */
export const aroundText = (at: number) => `Around ${formatTime(at, FINISHED_FORMAT)}`;

export function ChartStats({
  stats,
  format,
  mark,
  dim,
  note,
}: {
  stats: Pick<Spread, "median" | "p90" | "max">;
  format: (value: number) => string;
  /** The median line's mark, so p50 reads as the line. */
  mark?: ReactNode;
  /** Too few runs to go on. */
  dim?: boolean;
  /** One quiet line at the row's end, such as the change since the stretch before. */
  note?: string;
}) {
  const items = [
    { label: "p50", value: stats.median, mark },
    { label: "p90", value: stats.p90 },
    { label: "max", value: stats.max },
  ];

  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-5 gap-y-1 text-xs text-muted-foreground">
      <dl className="flex flex-wrap gap-x-5 gap-y-1">
        {items.map(({ label, value, mark }) => (
          <div key={label} className="inline-flex items-baseline gap-1.5">
            {mark && <span className="self-center">{mark}</span>}
            <dt>{label}</dt>
            <dd
              className={cn(
                "text-sm font-medium tabular-nums",
                dim ? "text-muted-foreground" : "text-foreground",
              )}
            >
              {format(value)}
            </dd>
          </div>
        ))}
      </dl>
      {note && <p>{note}</p>}
    </div>
  );
}

/**
 * Inside a run-order chart: tells `onHover` the spread around the hovered row (from `pick`), and
 * undefined when nothing is hovered.
 */
export function HoverReport<Row extends { x: number }>({
  rows,
  pick,
  onHover,
}: {
  rows: Row[];
  pick: (row: Row) => Hovered | undefined;
  onHover: (hovered: Hovered | undefined) => void;
}) {
  const row = rowAt(rows, useActiveTooltipLabel());
  const hovered = row && pick(row);
  const { median, p90, max, at } = hovered ?? {};
  useEffect(
    () => onHover(median === undefined ? undefined : { median, p90: p90!, max: max!, at: at! }),
    [median, p90, max, at, onHover],
  );
  useEffect(() => () => onHover(undefined), [onHover]);

  return null;
}
