import { ChartColumnStackedIcon, ChartLineIcon } from "lucide-react";
import {
  aroundText,
  ChartStats,
  FINISHED_FORMAT,
  type Hovered,
  HoverReport,
} from "@/components/chart-stats";
import { Count } from "@/components/count";
import { memo, type ReactNode, useMemo, useState } from "react";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  Scatter,
  XAxis,
  YAxis,
  ZIndexLayer,
  useActiveTooltipLabel,
  usePlotArea,
  useXAxisScale,
  useYAxisScale,
} from "recharts";
import {
  orderAxis,
  rowAt,
  TIP_CARD,
  TipHead,
  TipNote,
  TipStats,
  useWidth,
} from "@/components/chart-parts";
import { type StackedBucket, StackedBars } from "@/components/stacked-bars";
import { ChartContainer, ChartTooltip } from "@/components/ui/chart";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  bucketIndex,
  bucketMsFor,
  chartStart,
  groupsByCount,
  MIN_TYPICAL,
  rollingSpreads,
  type Spread,
  typicalChange,
  typicalOf,
} from "@/lib/chart-trend";
import { DAY_MS, HOUR_MS, niceStep, plural, spanText } from "@/lib/job-times";
import { type HistoryJob, type JobUsage, type Result, resultOf, type Run } from "@/lib/runs";
import { readFlag, saveFlag } from "@/lib/stored-flag";
import { formatMemory } from "@/lib/device";
import { formatTime, startOfHours } from "@/lib/time-zone";
import { resolveRange, type TimeRange } from "@/lib/time-range";
import { cn, count, elapsed, percent } from "@/lib/utils";
import { ShareChart } from "@/components/chart-card";
import { CHART_CARD, SHARE_HIDE } from "@/lib/chart-share";

/** How many runs or jobs ended each way from `at`, in one bar or less. */
export type Tally = { at: number } & Record<Result, number>;

/** One finished run or job on the chart. */
export type ChartPoint = {
  key: string;
  /** When it finished. */
  at: number;
  ms: number;
  result: Result;
  name: string;
  /** The workflow or job it's charted with: one group shows at a time. */
  group: string;
  usage?: JobUsage;
};

// `z` is the drawing order: failures last, so they sit on top where dots crowd.
const RESULT: Record<Result, { label: string; adjective: string; color: string; z: number }> = {
  success: { label: "Succeeded", adjective: "successful", color: "var(--rr-go)", z: 1 },
  failed: { label: "Failed", adjective: "failed", color: "var(--rr-del)", z: 2 },
  cancelled: { label: "Cancelled", adjective: "cancelled", color: "var(--rr-mute)", z: 0 },
};

/** Legend order, and bottom to top in a stacked bar. */
const RESULTS: Result[] = ["success", "failed", "cancelled"];

type Metric = "duration" | "cpu" | "memory";

/** What the dots can show: how long each took, or the CPU or memory it used (p95). */
const METRIC: Record<
  Metric,
  {
    label: string;
    value: (point: ChartPoint) => number;
    scale: (max: number) => ReturnType<typeof yScale>;
    tickText: (value: number) => string;
    tipText: (point: ChartPoint) => string;
  }
> = {
  duration: {
    label: "Duration",
    value: (point) => point.ms,
    scale: (max) => yScale(Math.max(max, 1000), niceStep(Math.max(max, 1000) / 3)),
    tickText: axisTime,
    tipText: (point) => spanText(point.ms),
  },
  cpu: {
    label: "P95 CPU",
    // Only points with usage are given CPU or memory.
    value: (point) => point.usage?.cpuP95 ?? 0,
    scale: () => yScale(1, 0.25, true),
    tickText: percent,
    tipText: ({ usage }) => `${percent(usage!.cpuP95)} of ${plural(usage!.cpus, "vCPU")}`,
  },
  memory: {
    label: "P95 memory",
    value: (point) => point.usage?.memoryP95Mb ?? 0,
    scale: (max) => yScale(Math.max(max, 256), memoryStep(Math.max(max, 256))),
    tickText: (mb) => (mb ? formatMemory(mb) : "0"),
    tipText: ({ usage }) =>
      `${formatMemory(usage!.memoryP95Mb)} of ${formatMemory(usage!.memoryMb)}`,
  },
};

const METRICS: Metric[] = ["duration", "cpu", "memory"];

const HEIGHT = 168;
const MARGIN = { top: 8, right: 8, bottom: 0, left: 0 };
const Y_WIDTH = 40;
const BARS_FLAG = "rr:history-chart-bars";
const DAILY_FLAG = "rr:history-chart-daily";

/**
 * How long one workflow's (or job's) runs took over the page's range, one dot per run in the order
 * they finished: the median of nearby runs as a line, the middle 80% shaded around it, and each
 * failure marked on top. Quiet hours take no room, and cancelled runs show only when picked. Above it,
 * the p50, p90 and max of the successes (or of the result picked), or of those around the hovered
 * dot. Or how many finished per
 * bucket, by result, on a clock-time axis. Pressing a result in the legend shows only that result.
 */
export const DurationChart = memo(function DurationChart({
  points: all,
  range,
  noun,
  group,
  onGroup,
  groupLabel,
  result: filter,
  onResult,
  prior,
  capped,
}: {
  /** Every result's, so the legend can count them all; `result` picks which show. */
  points: ChartPoint[];
  range: TimeRange;
  /** "run" or "job". */
  noun: string;
  /** The group shown, from the URL. Left out, the busiest. */
  group: string | undefined;
  /** Gets undefined when the busiest is picked, so the URL leaves it out. */
  onGroup: (group: string | undefined) => void;
  /** What a group is, such as "Workflow". */
  groupLabel: string;
  /** The one result shown, from the page's Result filter. Left out, all but cancelled. */
  result?: Result;
  /** Gets undefined when the shown result is pressed again. Left out, the chart keeps its own. */
  onResult?: (result: Result | undefined) => void;
  /**
   * The stretch before the range, for the typical time's change: its points (undefined while they
   * load) and what it is, such as "the 7 days before". Left out or null, no change is shown.
   */
  prior?: { points: ChartPoint[] | undefined; phrase: string } | null;
  /** How many the list stops at, when it stopped short of the whole range. */
  capped?: number;
}) {
  const [bars, setBars] = useState(() => readFlag(BARS_FLAG));
  // The count view's bars a day each, whatever the range, rather than as many as fit.
  const [daily, setDaily] = useState(() => readFlag(DAILY_FLAG));
  const [picked, setMetric] = useState<Metric>("duration");
  const [own, setOwn] = useState<Result>();
  // The median, p90 and most of the successes around the hovered dot, in place of the range's.
  const [hovered, setHovered] = useState<Hovered>();
  const result = onResult ? filter : own;
  const pick = onResult ?? setOwn;
  const groups = useMemo(() => groupsByCount(all.map((point) => point.group)), [all]);
  const shown = group !== undefined && groups.includes(group) ? group : groups[0];
  const inGroup = useMemo(() => all.filter((point) => point.group === shown), [all, shown]);

  const points = useMemo(
    () => (result ? inGroup.filter((point) => point.result === result) : inGroup),
    [inGroup, result],
  );

  const sampled = useMemo(() => points.filter((point) => point.usage), [points]);
  // CPU and memory only when some of what's shown reported them.
  const metric = sampled.length > 0 ? picked : "duration";

  const firstAt = useMemo(
    () =>
      points.reduce<number | undefined>(
        (min, { at }) => (min === undefined || at < min ? at : min),
        undefined,
      ),
    [points],
  );

  // A range of a day or less has nothing to put a day per bar on.
  const span = resolveRange(range);
  const spansDays = span.to - span.from > DAY_MS;

  const [ref, frame, bucketMs] = useFrame(range, {
    firstAt,
    bucketMs: bars && daily && spansDays ? DAY_MS : undefined,
  });

  const counts = useMemo(() => {
    const totals: Record<Result, number> = { success: 0, failed: 0, cancelled: 0 };

    for (const point of inGroup) totals[point.result]++;

    return totals;
  }, [inGroup]);

  // The typical time is of the successes, since a failure can end early, or of the result picked.
  const typicalResult = result ?? "success";
  const typical = useMemo(() => typicalOf(timesOf(points, typicalResult)), [points, typicalResult]);
  const priorPoints = prior?.points;

  const change = useMemo(
    () =>
      capped || !priorPoints
        ? null
        : typicalChange(typical, typicalOf(timesOf(priorPoints, typicalResult, shown))),
    [capped, priorPoints, typical, shown, typicalResult],
  );

  // Only the bar view needs them.
  const tallies = useMemo(
    () =>
      bars
        ? points.map((point) => ({
            at: point.at,
            success: 0,
            failed: 0,
            cancelled: 0,
            [point.result]: 1,
          }))
        : [],
    [points, bars],
  );

  function choose(next: boolean) {
    setBars(next);
    saveFlag(BARS_FLAG, next);
  }

  const per = perBar(bucketMs);
  const name = groups.length > 1 ? `${shown} ${noun}s` : `${noun}s`;

  return (
    <div {...CHART_CARD} className="grid gap-3 rounded-xl border bg-card px-4 pt-3 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {!bars && sampled.length > 0 ? (
          <div role="group" aria-label="Measure" className="flex gap-1">
            {METRICS.map((value) => (
              <Button
                key={value}
                size="xs"
                variant={metric === value ? "secondary" : "ghost"}
                aria-pressed={metric === value}
                onClick={() => setMetric(value)}
              >
                {METRIC[value].label}
              </Button>
            ))}
          </div>
        ) : (
          <h2 className="text-sm font-medium first-letter:uppercase">
            {bars ? `${noun}s per ${per}` : `How long ${noun}s took`}
          </h2>
        )}
        <div className="flex min-w-0 items-center gap-2">
          {groups.length > 1 && (
            <Select
              value={shown}
              onValueChange={(next) => onGroup(next === groups[0] ? undefined : next)}
            >
              <SelectTrigger
                {...SHARE_HIDE}
                size="sm"
                aria-label={groupLabel}
                className="h-7 min-w-0 max-w-64"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                {groups.map((each) => (
                  <SelectItem key={each} value={each}>
                    {each}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {bars && spansDays && (
            <Button
              {...SHARE_HIDE}
              size="xs"
              variant={daily ? "secondary" : "ghost"}
              aria-pressed={daily}
              onClick={() => {
                setDaily(!daily);
                saveFlag(DAILY_FLAG, !daily);
              }}
            >
              Per day
            </Button>
          )}
          <div role="group" aria-label="Chart" {...SHARE_HIDE} className="flex gap-1">
            <ChartToggle label="Duration" pressed={!bars} onClick={() => choose(false)}>
              <ChartLineIcon />
            </ChartToggle>
            <ChartToggle label="Count" pressed={bars} onClick={() => choose(true)}>
              <ChartColumnStackedIcon />
            </ChartToggle>
          </div>
          <ShareChart name={bars ? `${noun}s-per-${per}` : `${noun}-times`} />
        </div>
      </div>
      {!bars && metric === "duration" && points.length > 0 && (
        <TimeStats
          typical={typical}
          hovered={hovered}
          noun={`${RESULT[typicalResult].adjective} ${noun}`}
          change={change}
          phrase={prior?.phrase}
          capped={capped ? `newest ${count(capped)} ${noun}s` : undefined}
        />
      )}
      <div ref={ref} className="relative" style={{ height: HEIGHT }}>
        {points.length === 0 ? (
          <p className="grid h-full place-items-center text-sm text-muted-foreground">
            No finished {noun}s in this range.
          </p>
        ) : frame.width === 0 ? null : bars ? (
          <ResultBars
            tallies={tallies}
            frame={frame}
            bucketMs={bucketMs}
            label={`${plural(points.length, noun)} per ${per}, by result`}
          />
        ) : (
          <Trend
            points={metric === "duration" ? points : sampled}
            metric={metric}
            showCancelled={result === "cancelled"}
            onHover={setHovered}
            width={frame.width}
            label={`${METRIC[metric].label} of each of the ${name}, in order: the median of nearby ${noun}s, the middle 80%, and each failure`}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-1 text-xs text-muted-foreground">
        <ResultLegend
          counts={counts}
          trend={!bars}
          active={result}
          onPick={(next) => pick(next === result ? undefined : next)}
        />
        {!bars &&
          (metric === "duration" ? (
            <p>
              One dot per {noun} in the order they finished, with the median of nearby {noun}s
            </p>
          ) : (
            <p>
              {count(sampled.length)} of {plural(points.length, noun)}, from connected machines
            </p>
          ))}
      </div>
    </div>
  );
});

/**
 * How many runs or jobs finished per bar over the range, each bar stacked by result, from counts
 * made elsewhere, such as Admin › Jobs. Bars are `bucketMs` wide, or History's width for the range.
 */
export const CountChart = memo(function CountChart({
  tallies,
  range,
  noun,
  bucketMs: wanted,
}: {
  tallies: Tally[];
  range: TimeRange;
  noun: string;
  bucketMs?: number;
}) {
  const [ref, frame, bucketMs] = useFrame(range, { bucketMs: wanted });

  const counts = useMemo(() => {
    const totals: Record<Result, number> = { success: 0, failed: 0, cancelled: 0 };

    for (const tally of tallies) for (const result of RESULTS) totals[result] += tally[result];

    return totals;
  }, [tallies]);

  const total = counts.success + counts.failed + counts.cancelled;
  const per = perBar(bucketMs);

  return (
    <div {...CHART_CARD} className="grid gap-3 rounded-xl border bg-card px-4 pt-3 pb-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium first-letter:uppercase">{`${noun}s per ${per}`}</h2>
        <ShareChart name={`${noun}s-per-${per}`} />
      </div>
      <div ref={ref} className="relative" style={{ height: HEIGHT }}>
        {total === 0 ? (
          <p className="grid h-full place-items-center text-sm text-muted-foreground">
            No finished {noun}s in this range.
          </p>
        ) : frame.width === 0 ? null : (
          <ResultBars
            tallies={tallies}
            frame={frame}
            bucketMs={bucketMs}
            label={`${plural(total, noun)} per ${per}, by result`}
          />
        )}
      </div>
      <div className="text-xs text-muted-foreground">
        <ResultLegend counts={counts} />
      </div>
    </div>
  );
});

/**
 * Each result's mark, name and count. Under a trend, succeeded shows as the line and its band, and
 * cancelled, which the trend leaves out, looks off unless it's picked. With `onPick`, pressing one
 * shows only that result.
 */
function ResultLegend({
  counts,
  trend,
  active,
  onPick,
}: {
  counts: Record<Result, number>;
  trend?: boolean;
  active?: Result;
  onPick?: (result: Result) => void;
}) {
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-1">
      {RESULTS.map((result) => {
        const off = active ? active !== result : trend && result === "cancelled";
        const label = RESULT[result].label;

        const entry = (
          <>
            {trend && result === "success" ? <TrendMark /> : <ResultMark result={result} />}
            {label}
            <span className="font-medium text-foreground tabular-nums">
              <Count value={counts[result]} />
            </span>
          </>
        );

        return (
          <li
            key={result}
            className={cn(
              "inline-flex items-center gap-1.5",
              off && "opacity-60 [&_span]:text-muted-foreground",
            )}
          >
            {onPick ? (
              <button
                type="button"
                aria-pressed={active === result}
                title={active === result ? "Show every result" : `Show only ${label.toLowerCase()}`}
                onClick={() => onPick(result)}
                className="-mx-1 inline-flex items-center gap-1.5 rounded px-1 hover:text-foreground"
              >
                {entry}
              </button>
            ) : (
              entry
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The times of the runs or jobs that ended with `result`, in `group` when given. */
const timesOf = (points: ChartPoint[], result: Result, group?: string) =>
  points.flatMap((point) =>
    point.result === result && (group === undefined || point.group === group) ? [point.ms] : [],
  );

/**
 * The range's p50, p90 and slowest, or the ones around the hovered dot, over the chart, with how
 * the p50 moved since the stretch before. A handful of runs is too few to go on, so they're dimmed.
 */
function TimeStats({
  typical,
  hovered,
  noun,
  change,
  phrase,
  capped,
}: {
  typical: ReturnType<typeof typicalOf>;
  hovered: Hovered | undefined;
  /** What one is, such as "successful job". */
  noun: string;
  change: number | null;
  phrase: string | undefined;
  /** Why there's no change, when the list stopped short: "newest 500 jobs". */
  capped: string | undefined;
}) {
  if (!typical) return <p className="text-xs text-muted-foreground">No {noun}s in this range</p>;
  const few = !hovered && typical.count < MIN_TYPICAL;
  let note: string;

  if (hovered) note = aroundText(hovered.at);
  else if (few) note = `From ${plural(typical.count, noun)}`;
  else if (capped) note = `${plural(typical.count, noun)}, ${capped}`;
  else if (change !== null && phrase)
    note =
      change === 0
        ? `About the same as ${phrase}`
        : `${spanText(Math.abs(change))} ${change < 0 ? "faster" : "slower"} than ${phrase}`;
  else note = plural(typical.count, noun);

  return (
    <ChartStats
      stats={hovered ?? typical}
      format={spanText}
      mark={<TrendMark />}
      dim={few}
      note={note}
    />
  );
}

const perBar = (bucketMs: number) =>
  bucketMs === HOUR_MS ? "hour" : bucketMs === DAY_MS ? "day" : `${bucketMs / HOUR_MS} hours`;

/**
 * The plot's measured width and time range, in whole buckets so the first and last are full width.
 * With `firstAt`, it starts there instead of at the start of the range, and buckets fit that span.
 */
function useFrame(
  range: TimeRange,
  { firstAt, bucketMs: wanted }: { firstAt?: number; bucketMs?: number },
) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const span = resolveRange(range);
  const from = chartStart(span, firstAt);
  const bucketMs = wanted ?? bucketMsFor(span.to - from);
  // The bucket holding the range's last moment is the last.
  const end = floorTo(span.to - 1, bucketMs) + bucketMs;
  const start = floorTo(from, bucketMs);
  const frame = useMemo(() => ({ start, end, width }), [start, end, width]);

  return [ref, frame, bucketMs] as const;
}

function ChartToggle({
  label,
  pressed,
  onClick,
  children,
}: {
  label: string;
  pressed: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      size="icon-sm"
      variant={pressed ? "secondary" : "ghost"}
      aria-pressed={pressed}
      aria-label={label}
      title={label}
      onClick={onClick}
      className="size-7"
    >
      {children}
    </Button>
  );
}

/** The legend's mark for a result: the same shape the dots use, so color isn't the only cue. */
function ResultMark({ result }: { result: Result }) {
  return (
    <svg aria-hidden viewBox="-5 -5 10 10" className="size-2.5">
      <Mark result={result} x={0} y={0} />
    </svg>
  );
}

// Succeeded is a dot, failed a diamond, cancelled a ring.
function Mark({ result, x, y, big }: { result: Result; x: number; y: number; big?: boolean }) {
  const { color } = RESULT[result];
  const r = big ? 5 : 3.5;

  if (result === "failed") {
    const d = r * 1.25;

    return <path d={`M${x} ${y - d}L${x + d} ${y}L${x} ${y + d}L${x - d} ${y}Z`} fill={color} />;
  }

  if (result === "cancelled")
    return <circle cx={x} cy={y} r={r - 0.75} fill="none" stroke={color} strokeWidth={1.5} />;

  return <circle cx={x} cy={y} r={r} fill={color} fillOpacity={big ? 1 : 0.8} />;
}

type Frame = { start: number; end: number; width: number };

/** A y axis from 0 to a round number at or over `max`, with a tick every `step`. */
// The axis ends at the next whole step above the tallest mark with some headroom, so the tallest
// dot doesn't touch the top. A fixed scale such as CPU (0 to 100%) passes `exact`.
function yScale(max: number, step: number, exact = false) {
  const top = Math.max(step, Math.ceil((exact ? max : max * 1.1) / step) * step);

  return { top, ticks: Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) };
}

const BAND = { fill: "var(--rr-go)", fillOpacity: 0.2 };

const LINE = {
  stroke: "var(--rr-go)",
  strokeWidth: 1.75,
  fill: "none",
  strokeLinejoin: "round",
} as const;

/** One run on the trend, at `x` in run order, with the spread of the successes around it. */
type TrendRow = {
  x: number;
  point: ChartPoint;
  value: number;
  /** A success's median and spread of the successes around it. */
  spread?: ReturnType<typeof rollingSpreads>[number];
  /** The spread of the successes nearest it, for a failure's hover. */
  near?: Spread;
};

/**
 * Each run as a dot, oldest first and evenly spaced, so hours with nothing in them take no room.
 * The median of the successes around each one is a line, with their 10th to 90th percentile shaded
 * around it. Failures (and cancelled runs, when shown) are marked on top.
 */
const Trend = memo(function Trend({
  points,
  metric,
  showCancelled,
  width,
  label,
  onHover,
}: {
  points: ChartPoint[];
  metric: Metric;
  showCancelled: boolean;
  width: number;
  label: string;
  /** Gets the spread around the hovered dot, and undefined when nothing is hovered. */
  onHover: (hovered: Hovered | undefined) => void;
}) {
  const { value, scale, tickText, tipText } = METRIC[metric];

  const shown = useMemo(
    () =>
      points
        .filter((point) => showCancelled || point.result !== "cancelled")
        .sort((a, b) => a.at - b.at),
    [points, showCancelled],
  );

  const { rows, successes } = useMemo(() => {
    const list = shown.flatMap((point, index) => (point.result === "success" ? [index] : []));
    const stats = rollingSpreads(list.map((index) => value(shown[index]!)));
    const spread = new Map(list.map((index, at) => [index, stats[at]!]));
    let next = 0;

    const rows = shown.map((point, index): TrendRow => {
      while (next < list.length - 1 && list[next]! < index) next++;

      return {
        x: index + 0.5,
        point,
        value: value(point),
        spread: spread.get(index),
        near: list.length > 0 ? stats[next] : undefined,
      };
    });

    return { rows, successes: list.length };
  }, [shown, value]);

  // The top fits the band and the marks; a lone slow success doesn't squash the rest.
  const { top, ticks } = useMemo(() => {
    let max = 0;

    for (const row of rows) max = Math.max(max, row.spread ? row.spread.p90 : row.value);

    return scale(max);
  }, [rows, scale]);

  const plotWidth = Math.max(width - Y_WIDTH - MARGIN.right, 1);
  const slot = plotWidth / Math.max(shown.length, 1);

  const axis = useMemo(
    () =>
      orderAxis(
        shown.map((each) => each.at),
        plotWidth,
      ),
    [shown, plotWidth],
  );

  const marks = useMemo(() => {
    const dot = successes === 1 ? 3.5 : slot < 4 ? 1.5 : slot < 12 ? 2.25 : 3;
    const opacity = successes === 1 ? 0.8 : 0.45;

    return {
      successes: rows.filter((row) => row.point.result === "success"),
      // Failures last, so they sit on top where dots crowd.
      marked: rows
        .filter((row) => row.point.result !== "success")
        .sort((a, b) => RESULT[a.point.result].z - RESULT[b.point.result].z),
      dot: ({ cx, cy }: { cx?: number; cy?: number }) => (
        <circle cx={cx} cy={cy} r={dot} fill={RESULT.success.color} fillOpacity={opacity} />
      ),
    };
  }, [rows, successes, slot]);

  return (
    <ChartContainer config={{}} className="aspect-auto h-full w-full">
      <ComposedChart data={rows} aria-label={label} margin={MARGIN}>
        <CartesianGrid vertical={false} stroke="var(--border)" />
        {axis.dayLines.map((index) => (
          <ReferenceLine key={index} x={index} {...axis.dayLine} />
        ))}
        <XAxis {...axis.props} height={22} />
        <YAxis
          domain={[0, top]}
          ticks={ticks}
          tickFormatter={tickText}
          width={Y_WIDTH}
          tickLine={false}
          axisLine={false}
          fontSize={10}
          allowDataOverflow
        />
        <ChartTooltip
          cursor={false}
          isAnimationActive={false}
          content={({ active, label: at }) => {
            const row = active ? rowAt(rows, at) : undefined;

            if (!row) return null;

            return (
              <div className={TIP_CARD}>
                <TipHead mark={<ResultMark result={row.point.result} />} title={row.point.name} />
                <TipNote>Finished {formatTime(row.point.at, FINISHED_FORMAT)}</TipNote>
                <TipStats
                  stats={[
                    { value: tipText(row.point) },
                    { value: RESULT[row.point.result].label.toLowerCase() },
                  ]}
                />
              </div>
            );
          }}
        />
        <TrendColumn rows={rows} slot={slot} />
        {/* With only a few, the middle 80% of a handful of neighbours is just their range. */}
        {successes >= MIN_BAND && (
          <Area
            dataKey={(row: TrendRow) => row.spread && [row.spread.p10, row.spread.p90]}
            {...BAND}
            stroke="none"
            connectNulls
            activeDot={false}
            tooltipType="none"
            isAnimationActive={false}
          />
        )}
        {successes > 1 && (
          <Line
            dataKey={(row: TrendRow) => row.spread?.median}
            {...LINE}
            connectNulls
            dot={false}
            activeDot={false}
            tooltipType="none"
            isAnimationActive={false}
          />
        )}
        <Scatter
          data={marks.successes}
          dataKey="value"
          shape={marks.dot}
          tooltipType="none"
          isAnimationActive={false}
        />
        <Scatter
          data={marks.marked}
          dataKey="value"
          shape={({
            cx = 0,
            cy = 0,
            payload,
          }: {
            cx?: number;
            cy?: number;
            payload?: TrendRow;
          }) => <Mark result={payload!.point.result} x={cx} y={cy} />}
          tooltipType="none"
          isAnimationActive={false}
        />
        <TrendHover rows={rows} />
        <HoverReport rows={rows} pick={hoverSpread} onHover={onHover} />
      </ComposedChart>
    </ChartContainer>
  );
});

/** The spread of the successes around a run, or nearest it when it didn't succeed. */
function hoverSpread(row: TrendRow): Hovered | undefined {
  const spread = row.spread ?? row.near;

  return spread && { ...spread, at: row.point.at };
}

/**
 * The hovered run's column, faintly, behind the marks. Drawn here rather than as the tooltip's
 * cursor, which doesn't land on the hovered run on this number axis.
 */
function TrendColumn({ rows, slot }: { rows: TrendRow[]; slot: number }) {
  const row = rowAt(rows, useActiveTooltipLabel());
  const plot = usePlotArea();
  const x = useXAxisScale();

  if (!row || !plot || !x) return null;
  const width = Math.max(slot, 8);

  return (
    <ZIndexLayer zIndex={50}>
      <rect
        x={Number(x(row.x)) - width / 2}
        y={plot.y}
        width={width}
        height={plot.height}
        fill="var(--foreground)"
        fillOpacity={0.05}
        pointerEvents="none"
      />
    </ZIndexLayer>
  );
}

/** The hovered run's mark, ringed, with the median it's measured against when it didn't succeed. */
function TrendHover({ rows }: { rows: TrendRow[] }) {
  const row = rowAt(rows, useActiveTooltipLabel());
  const x = useXAxisScale();
  const y = useYAxisScale();

  if (!row || !x || !y) return null;
  const hx = Number(x(row.x));
  const hy = Number(y(row.value));

  return (
    <ZIndexLayer zIndex={1200}>
      <g pointerEvents="none">
        {row.point.result !== "success" && row.near !== undefined && (
          <circle cx={hx} cy={Number(y(row.near.median))} r={3} fill="var(--rr-go)" />
        )}
        <circle
          cx={hx}
          cy={hy}
          r={7}
          fill="var(--card)"
          stroke="var(--foreground)"
          strokeOpacity={0.4}
        />
        <Mark result={row.point.result} x={hx} y={hy} big />
      </g>
    </ZIndexLayer>
  );
}

/** How many successes it takes before the middle 80% is shaded. */
const MIN_BAND = 12;

/** The legend's mark for a trend: a line through its band. */
function TrendMark() {
  return (
    <svg aria-hidden viewBox="0 0 14 10" className="h-2.5 w-3.5">
      <rect x={0} y={1} width={14} height={8} rx={1.5} {...BAND} />
      <line x1={0} x2={14} y1={5} y2={5} {...LINE} />
    </svg>
  );
}

const RESULT_SERIES = RESULTS.map((result) => ({
  key: result,
  label: RESULT[result].label,
  color: RESULT[result].color,
}));

/** How many finished per bucket over the frame, each bar stacked by result. */
function ResultBars({
  tallies,
  bucketMs,
  frame,
  label,
}: {
  tallies: Tally[];
  bucketMs: number;
  frame: Frame;
  label: string;
}) {
  const buckets = useMemo(() => {
    const list: StackedBucket[] = [];

    for (let at = frame.start; at < frame.end; at += bucketMs)
      list.push({ start: at, values: Object.fromEntries(RESULTS.map((result) => [result, 0])) });

    for (const tally of tallies) {
      const { values } = list[bucketIndex(tally.at, frame.start, frame.end, bucketMs)]!;

      for (const result of RESULTS) values[result]! += tally[result];
    }

    return list;
  }, [tallies, bucketMs, frame.start, frame.end]);

  return (
    <StackedBars
      buckets={buckets}
      bucketMs={bucketMs}
      series={RESULT_SERIES}
      format={String}
      totalText={count}
      label={label}
      height={HEIGHT}
    />
  );
}

/** The hour or midnight at or before `at`, on a `stepMs` boundary (1, 6 or 12 hours, or a day). */
const floorTo = (at: number, stepMs: number) =>
  startOfHours(at, Math.min(stepMs, DAY_MS) / HOUR_MS);

/** "30s", "5m", "90m": the axis needs no seconds once it counts minutes, and never counts hours. */
function axisTime(ms: number) {
  if (ms === 0) return "0";

  if (ms < 60_000) return `${ms / 1000}s`;

  return ms % 60_000 ? elapsed(ms) : `${ms / 60_000}m`;
}

// 256 MB, 512 MB, 1 GB, 2 GB, 4 GB, ... with about three steps to the top.
function memoryStep(max: number) {
  let step = 256;

  while (step * 3 < max) step *= 2;

  return step;
}

const UNNAMED = "Unnamed workflow";

/** Runs that finished, as chart points, one group per workflow. */
export const runPoints = (runs: Run[]): ChartPoint[] =>
  runs.flatMap((run) =>
    run.status === "completed" && run.wallMs !== null
      ? [
          {
            key: `${run.repositoryId}:${run.runId}:${run.runAttempt}`,
            at: run.updatedAt,
            ms: run.wallMs,
            result: resultOf(run.conclusion),
            name: run.title ?? run.workflow ?? UNNAMED,
            group: run.workflow ?? UNNAMED,
          },
        ]
      : [],
  );

/** Finished jobs, as chart points, one group per job name. */
export const jobPoints = (jobs: HistoryJob[]): ChartPoint[] =>
  jobs.map((job) => ({
    key: String(job.id),
    at: job.completedAt,
    ms: job.completedAt - job.startedAt,
    result: resultOf(job.conclusion),
    name: job.name,
    group: job.name,
    usage: job.usage,
  }));
