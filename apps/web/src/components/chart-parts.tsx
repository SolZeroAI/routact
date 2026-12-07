// Pieces the dashboard's charts share: hover tooltips, stacked bar segments and the width
// a chart draws at.
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { periodStarts } from "@/lib/chart-trend";
import { DAY_MS } from "@/lib/job-times";
import { shortDate, startOfDay, startOfHours, zoneFormat } from "@/lib/time-zone";
import { cn, count } from "@/lib/utils";

/** A tooltip line: a label, with its value on the right. */
export function TipRow({ mark, label, value }: { mark?: ReactNode; label: string; value: string }) {
  return (
    <p className="flex items-center gap-1.5 text-muted-foreground">
      {mark}
      {label}
      <span className="ml-auto pl-3 font-medium text-foreground tabular-nums">{value}</span>
    </p>
  );
}

/** A hover card's first line: a swatch and what's under the pointer, with a quiet note on the right. */
export function TipHead({
  color,
  mark,
  title,
  aside,
}: {
  /** A swatch of this fill before the title. */
  color?: string;
  /** Any other mark before the title, in place of a swatch. */
  mark?: ReactNode;
  title: string;
  aside?: string;
}) {
  return (
    <p className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium">
      {color && (
        <span aria-hidden className="size-2 shrink-0 rounded-[3px]" style={{ background: color }} />
      )}
      {mark}
      <span className="min-w-0 truncate">{title}</span>
      {aside && <span className="ml-auto pl-4 font-normal text-muted-foreground">{aside}</span>}
    </p>
  );
}

/** A hover card's one line on what the numbers mean. */
export function TipNote({ children }: { children: ReactNode }) {
  return <p className="mt-0.5 leading-snug text-muted-foreground">{children}</p>;
}

/** A count for TipStats, its noun made plural to match: { value: "1.2K", unit: "jobs" }. */
export const countStat = (value: number, noun: string) => ({
  value: count(value),
  unit: value === 1 ? noun : `${noun}s`,
});

/** A hover card's numbers in one row, each a value with its unit after it: "369 jobs  15% of all". */
export function TipStats({ stats }: { stats: { value: string; unit?: string }[] }) {
  return (
    <p className="mt-1.5 flex flex-wrap gap-x-3 tabular-nums">
      {stats.map(({ value, unit }) => (
        <span key={unit ?? value}>
          <span className="font-medium text-foreground">{value}</span>
          {unit && <span className="text-muted-foreground"> {unit}</span>}
        </span>
      ))}
    </p>
  );
}

/** Diagonal stripes for an SVG fill (`url(#id)`), drawn in `fill` with gaps between. */
export function HatchPattern({
  id,
  fill,
  className,
  opacity,
}: {
  id: string;
  fill?: string;
  className?: string;
  opacity?: number;
}) {
  return (
    <pattern
      id={id}
      width={5}
      height={5}
      patternUnits="userSpaceOnUse"
      patternTransform="rotate(45)"
    >
      <rect width={2} height={5} fill={fill} className={className} opacity={opacity} />
    </pattern>
  );
}

/** A bar segment standing on `bottom`, with its top corners rounded. */
export function topRounded(x: number, bottom: number, width: number, height: number, r: number) {
  const radius = Math.min(r, width / 2, height);
  const top = bottom - height;

  return [
    `M${x} ${bottom}`,
    `V${top + radius}`,
    `Q${x} ${top} ${x + radius} ${top}`,
    `H${x + width - radius}`,
    `Q${x + width} ${top} ${x + width} ${top + radius}`,
    `V${bottom}Z`,
  ].join("");
}

/** A hover card's box, positioned by whoever places it. */
export const TIP_CARD =
  "pointer-events-none z-10 grid w-max max-w-64 grid-cols-[minmax(0,1fr)] gap-0.5 rounded-lg border bg-popover px-3 py-2.5 text-xs shadow-lg";

/** A tooltip over the plot, kept inside it. */
export function ChartTip({
  x,
  y,
  width,
  children,
}: {
  x: number;
  y: number;
  width: number;
  children: ReactNode;
}) {
  const right = x > width / 2;

  return (
    <div
      role="status"
      className={cn("absolute", TIP_CARD)}
      style={{
        top: Math.max(y - 12, 0),
        ...(right ? { right: width - x + 12 } : { left: x + 12 }),
      }}
    >
      {children}
    </div>
  );
}

/** An element's width, kept up to date as it resizes. */
export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;

    if (!element) return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);

    return () => observer.disconnect();
  }, []);

  return [ref, width] as const;
}

const HOUR_FORMAT: Intl.DateTimeFormatOptions = { hour: "numeric" };
const DAY_FORMAT: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };

/**
 * The axis labels that fit, taken in the order given so the first win (dates before hours): each
 * at least 56px from the others, and none past `maxX`.
 */
function thinLabels<L extends { x: number; text: string }>(candidates: L[], maxX: number) {
  const kept: L[] = [];

  for (const label of candidates)
    if (label.x <= maxX && kept.every((other) => Math.abs(other.x - label.x) >= 56))
      kept.push(label);

  return kept;
}

/**
 * A Recharts x axis under runs spaced by order rather than time, run `i` spanning `i` to `i + 1`
 * (rows carry `x: i + 0.5`): the date where each day starts and, over three days or less, every few
 * hours too where there's room, in `plotWidth` px. `dayLines` are the runs that start a new day,
 * for a faint line between days.
 */
export function orderAxis(times: number[], plotWidth: number) {
  const days = periodStarts(times, (at) => startOfDay(at));
  const hours = days.length > 3 ? [] : periodStarts(times, (at) => startOfHours(at, 3));
  const day = zoneFormat(DAY_FORMAT);
  const hour = zoneFormat(HOUR_FORMAT);
  const slot = plotWidth / Math.max(times.length, 1);

  // A label sits at the left edge of its first run's column.
  const label = (index: number, format: Intl.DateTimeFormat) => ({
    index,
    x: index * slot,
    text: format.format(times[index]!),
  });

  const kept = thinLabels(
    [...days.map((index) => label(index, day)), ...hours.map((index) => label(index, hour))],
    plotWidth - 32,
  );

  const text = new Map(kept.map((each) => [each.index, each.text]));

  return {
    dayLines: days.slice(1),
    /** A day line's look, behind the marks. */
    dayLine: { stroke: "var(--border)", strokeDasharray: "2 3", zIndex: -50 },
    props: {
      type: "number" as const,
      dataKey: "x",
      domain: [0, Math.max(times.length, 1)],
      allowDataOverflow: true,
      ticks: [...text.keys()],
      interval: 0 as const,
      tickFormatter: (index: number) => text.get(index) ?? "",
      tick: { textAnchor: "start" as const },
      tickLine: false,
      axisLine: false,
      fontSize: 10,
    },
  };
}

/** The row under an `orderAxis` chart's tooltip, from its x label (row `i` sits at `i + 0.5`). */
export const rowAt = <R,>(rows: R[], label: unknown) =>
  typeof label === "number" ? rows[Math.floor(label)] : undefined;

// 1, 2, 5, 10, 20, 50, ... so the axis lands on round numbers with about three steps.
function roundStep(max: number) {
  for (let scale = 1; ; scale *= 10)
    for (const step of [1, 2, 5]) if (step * scale * 3 >= max) return step * scale;
}

/** A count axis from 0 past `max` at round steps, between `top` and `bottom` px. */
export function countScale(max: number, top: number, bottom: number) {
  const step = roundStep(Math.max(max, 1));
  const end = Math.ceil((Math.max(max, 1) * 1.05) / step) * step;
  const y = (value: number) => top + (1 - value / end) * (bottom - top);
  const ticks = Array.from({ length: Math.round(end / step) + 1 }, (_, i) => i * step);

  return { y, ticks };
}

/** A Recharts count axis from 0 past `max`, on the same round steps as `countScale`. */
export function countAxis(max: number) {
  const { ticks } = countScale(max, 0, 1);

  return {
    domain: [0, ticks.at(-1)!],
    ticks,
    tickFormatter: count,
    width: 40,
    tickLine: false,
    axisLine: false,
    fontSize: 10,
    allowDataOverflow: true,
  };
}

/** Recharts' hover band behind a bar: the whole column, faintly. Inline, so the chart's own
 * cursor style doesn't win. */
export const BAR_CURSOR = {
  stroke: "none",
  style: { fill: "var(--foreground)", fillOpacity: 0.05 },
};

/** Recharts' dashed hover line, for a chart that mixes dots and bars. Inline, like BAR_CURSOR. */
export const DASHED_CURSOR = {
  style: { stroke: "var(--foreground)", strokeDasharray: "3 3" },
};

/** Recharts' hover line down a line chart. Inline, like BAR_CURSOR. */
export const LINE_CURSOR = { style: { stroke: "var(--foreground)", strokeOpacity: 0.15 } };

/** A Recharts x axis over bar indexes `i`: Recharts drops labels that would touch, keeping the last. */
export const INDEX_AXIS = {
  dataKey: "i",
  interval: "preserveEnd" as const,
  minTickGap: 12,
  tickLine: false,
  axisLine: false,
  fontSize: 10,
};

/** Which of `n` bars get labels: about 14, counted back from the last. */
export function labelledIndexes(n: number) {
  const every = Math.max(1, Math.ceil(n / 14));

  return Array.from({ length: n }, (_, i) => i).filter((i) => (n - 1 - i) % every === 0);
}

export const DAY_LABEL: Intl.DateTimeFormatOptions = {
  weekday: "short",
  month: "short",
  day: "numeric",
};

// Day and week bars read midday, so a daylight saving change doesn't move the date.
const noon = (start: number) => start + DAY_MS / 2;

/** A day or week bar's axis label. */
export const dayTick = (start: number) => shortDate(noon(start));

/** A day or week bar's hover card title. */
export const dayHeading = (start: number, bucketMs: number) =>
  `${bucketMs > DAY_MS ? "Week of " : ""}${zoneFormat(DAY_LABEL).format(noon(start))}`;
