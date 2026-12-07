// A bar per hour, day or week stacked by series. The Providers page stacks billed minutes by provider,
// the Router page runs by how they were routed.
import { type ReactNode, useState } from "react";
import { Bar, BarChart, type BarShapeProps, CartesianGrid, XAxis, YAxis } from "recharts";
import {
  BAR_CURSOR,
  countAxis,
  DAY_LABEL,
  dayHeading,
  dayTick,
  INDEX_AXIS,
  TIP_CARD,
  TipHead,
  TipNote,
  TipRow,
  topRounded,
} from "@/components/chart-parts";
import { ChartContainer, ChartTooltip } from "@/components/ui/chart";
import { DAY_MS } from "@/lib/job-times";
import { shortDate, startOfDay, zoneFormat, zoneParts } from "@/lib/time-zone";
import { cn } from "@/lib/utils";

/** A series' fill for bars, and for its swatch when that differs (stripes, say). */
export type Series<K extends string = string> = {
  key: K;
  label: string;
  color: string;
  swatch?: string;
};

export type StackedBucket = { start: number; values: Record<string, number> };

const HOUR_LABEL: Intl.DateTimeFormatOptions = { hour: "numeric" };

// How many hours apart hourly bars' labels may be.
const HOUR_STEPS = [1, 2, 3, 6, 12, 24];

/** An hourly bar's axis label: its hour ("3 PM"), or its date at midnight. */
const hourTick = (start: number) =>
  startOfDay(start) === start ? shortDate(start) : zoneFormat(HOUR_LABEL).format(start);

/**
 * A palette for series with no colour of their own, such as providers (several share their
 * brand's grey), in order of size. Past its end everything is grey.
 */
export const SERIES_COLORS = [
  "var(--job-test)",
  "var(--job-build)",
  "var(--job-lint)",
  "var(--job-e2e)",
  "var(--job-deploy)",
  "var(--job-other)",
];

export const seriesColor = (index: number) => SERIES_COLORS[index] ?? "var(--job-none)";

export function Swatch({ color, className }: { color: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-2.5 shrink-0 rounded-[3px]", className)}
      style={{ background: color }}
    />
  );
}

/**
 * A chart's legend. With `onPick`, each entry is a button that shows only its series, and the
 * others fade until it's picked again.
 */
const ITEM = "inline-flex items-center gap-1.5";

export function Legend({
  series,
  only,
  onPick,
}: {
  series: Series[];
  only?: string | null;
  onPick?: (key: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {series.map((s) => {
        const mark = (
          <>
            <Swatch color={s.swatch ?? s.color} />
            {s.label}
          </>
        );

        const picked = only === s.key;

        return onPick ? (
          <button
            key={s.key}
            type="button"
            aria-pressed={picked}
            title={picked ? "Show every series" : `Show only ${s.label}`}
            onClick={() => onPick(s.key)}
            className={cn(
              ITEM,
              "rounded-sm transition-opacity hover:text-foreground",
              only && !picked && "opacity-40",
            )}
          >
            {mark}
          </button>
        ) : (
          <span key={s.key} className={ITEM}>
            {mark}
          </span>
        );
      })}
    </div>
  );
}

/**
 * Which series a chart shows when its legend can pick one: all of them, or only the picked one.
 * Spread `legend` into the Legend and draw `shown`.
 */
export function useSeriesPick<S extends { key: string }>(series: S[]) {
  const [only, setOnly] = useState<string | null>(null);
  const picked = only !== null && series.some((s) => s.key === only) ? only : null;

  return {
    shown: picked === null ? series : series.filter((s) => s.key === picked),
    legend: {
      only: picked,
      onPick: (key: string) => setOnly((current) => (current === key ? null : key)),
    },
  };
}

/** Bars stacked bottom up in `series` order. `format` writes a value for the tooltip. */
export function StackedBars({
  buckets,
  bucketMs,
  series,
  format,
  label,
  height = 200,
  totalText,
  defs,
  select,
}: {
  buckets: StackedBucket[];
  bucketMs: number;
  series: Series[];
  format: (value: number) => string;
  label: string;
  height?: number;
  /** The bar's total for the top of its hover card, such as "1.2K min". */
  totalText?: (total: number) => string;
  /** SVG patterns the series' colours refer to. */
  defs?: ReactNode;
  /** Where a click on a bar goes, with a line for its hover card, or null when it goes nowhere. */
  select?: (bucket: StackedBucket) => { hint: string; go: () => void } | null;
}) {
  const valuesOf = (bucket: StackedBucket) => series.map((s) => bucket.values[s.key] ?? 0);
  const totals = buckets.map((bucket) => valuesOf(bucket).reduce((n, v) => n + v, 0));
  const hourly = bucketMs < DAY_MS;
  // About 14 labels, fewer when the axis drops ones that would touch: hourly bars' every 1, 2, 3, 6
  // or 12 hours from midnight, so they land on round hours; day and week bars' counted back from the last.
  const labelEvery = Math.max(1, Math.ceil(buckets.length / 14));
  const labelHours = HOUR_STEPS.find((hours) => hours >= labelEvery) ?? 24;

  const labelled = (bucket: StackedBucket, i: number) =>
    hourly
      ? zoneParts(bucket.start).hour % labelHours === 0
      : (buckets.length - 1 - i) % labelEvery === 0;

  const tick = (bucket: StackedBucket) => (hourly ? hourTick(bucket.start) : dayTick(bucket.start));

  const heading = (bucket: StackedBucket) =>
    hourly
      ? `${zoneFormat(DAY_LABEL).format(bucket.start)}, ${zoneFormat(HOUR_LABEL).format(bucket.start)} – ${zoneFormat(HOUR_LABEL).format(bucket.start + bucketMs)}`
      : dayHeading(bucket.start, bucketMs);

  const data = buckets.map((bucket, i) => ({ ...bucket, i }));

  // A segment with a 2px gap below it when something sits under it, and rounded corners when it's
  // the top of its bar.
  const segment =
    (index: number) =>
    ({ x, y, width, height, index: at }: BarShapeProps) => {
      const values = valuesOf(buckets[at]!);

      if (!values[index]) return <g />;
      const gap = values.slice(0, index).some(Boolean) ? 2 : 0;
      const top = !values.slice(index + 1).some(Boolean);
      const d = topRounded(x, y + height - gap, width, Math.max(height - gap, 1), top ? 2 : 0);

      return <path d={d} fill={series[index]!.color} />;
    };

  return (
    <ChartContainer config={{}} className="aspect-auto w-full" style={{ height }}>
      <BarChart
        data={data}
        aria-label={label}
        margin={{ top: 10, right: 0, bottom: 0, left: 0 }}
        barCategoryGap="25%"
        style={{ overflow: "visible", cursor: select ? "pointer" : undefined }}
        onClick={(state) => {
          const bucket = buckets[Number(state.activeTooltipIndex)];

          if (bucket) select?.(bucket)?.go();
        }}
      >
        {defs && <defs>{defs}</defs>}
        <CartesianGrid vertical={false} stroke="var(--border)" />
        <XAxis
          {...INDEX_AXIS}
          ticks={data.filter(({ i }) => labelled(buckets[i]!, i)).map(({ i }) => i)}
          tickFormatter={(i: number) => tick(buckets[i]!)}
        />
        <YAxis {...countAxis(Math.max(...totals, 1))} />
        <ChartTooltip
          cursor={BAR_CURSOR}
          isAnimationActive={false}
          content={({ active, payload }) => {
            const bucket = payload?.[0]?.payload as (typeof data)[number] | undefined;

            if (!active || !bucket) return null;
            const drill = select?.(bucket);

            return (
              <div className={TIP_CARD}>
                <TipHead title={heading(bucket)} aside={totalText?.(totals[bucket.i] ?? 0)} />
                {series.toReversed().map((s) => {
                  const value = bucket.values[s.key] ?? 0;

                  if (!value) return null;

                  return (
                    <TipRow
                      key={s.key}
                      mark={<Swatch color={s.swatch ?? s.color} className="size-2" />}
                      label={s.label}
                      value={format(value)}
                    />
                  );
                })}
                {drill && <TipNote>{drill.hint}</TipNote>}
              </div>
            );
          }}
        />
        {series.map((s, index) => (
          <Bar
            key={s.key}
            dataKey={(row: (typeof data)[number]) => row.values[s.key] ?? 0}
            stackId="bars"
            fill={s.color}
            maxBarSize={72}
            shape={segment(index)}
            isAnimationActive={false}
          />
        ))}
      </BarChart>
    </ChartContainer>
  );
}
