// Every successful run of one workflow over the window, for its page: a faint dot per run in the
// order they finished, so quiet days take no room, a line through the median of nearby runs, and
// evaluation runs as rings. A run can use more than one runner, so runs take no runner's color.
// Under them, like volume under a stock chart, a bar per run (or per few runs, where they crowd)
// of the job time it took, stacked by the runner each job ran on.
import { memo, useMemo, useState } from "react";
import {
  Bar,
  type BarShapeProps,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  Scatter,
  XAxis,
  YAxis,
} from "recharts";
import {
  DASHED_CURSOR,
  orderAxis,
  rowAt,
  TIP_CARD,
  TipHead,
  TipRow,
  useWidth,
} from "@/components/chart-parts";
import { aroundText, ChartStats, type Hovered, HoverReport } from "@/components/chart-stats";
import { ChartContainer, ChartTooltip } from "@/components/ui/chart";
import { MIN_TYPICAL, rollingSpreads, type Spread, typicalOf } from "@/lib/chart-trend";
import { clock, niceStep, plural, spanText, type WorkflowRunPoint } from "@/lib/job-times";
import { formatDateTime, shortDate } from "@/lib/time-zone";
import {
  type ChartMetric,
  groupRuns,
  jobTimeByRunner,
  median,
  runValue,
} from "@/lib/workflow-runs";

export type ChartRunner = { key: string; name: string; color: string };

export type { ChartMetric };

const TOP = 12;
const PLOT = 150;
const GAP = 10;
const VOLUME = 40;
const AXIS = 26;
const HEIGHT = TOP + PLOT + GAP + VOLUME + AXIS;
const RIGHT = 12;

/** The narrowest volume bar: runs crowded closer than this share one. */
const MIN_BAR = 3;

function costStep(max: number) {
  const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10];

  return steps.find((step) => step >= max / 4) ?? 10;
}

const costText = (usd: number) => (usd === 0 ? "$0" : `$${usd.toFixed(usd < 0.01 ? 3 : 2)}`);

/** One run on the chart, at `x` in run order. */
type Row = {
  x: number;
  run: WorkflowRunPoint;
  value: number | null;
  /** The median and spread of the routed runs around it. */
  spread?: Spread;
  /** Which volume bar it's in. */
  group: number;
  /** Its bar's job time by runner, on the run in the middle of the bar. */
  volume?: Map<string, number>;
  /** How many runs from that bar's left edge to this run's centre. */
  volumeOffset?: number;
};

export function WorkflowRunsChart({
  runs,
  runners,
  metric,
}: {
  /** Successful runs, oldest first. */
  runs: WorkflowRunPoint[];
  /** Every runner the runs used, for the volume bars' colors. */
  runners: ChartRunner[];
  metric: ChartMetric;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const cost = metric === "cost";
  const plotWidth = Math.max(width - leftOf(metric) - RIGHT, 1);
  const size = Math.max(1, Math.ceil(MIN_BAR / (plotWidth / Math.max(runs.length, 1))));

  // The p50, p90 and max over the chart follow the hovered run. Only they re-render on hover: the
  // plot is memoized, as redrawing hundreds of dots and bars per mouse move drops frames.
  const [hovered, setHovered] = useState<Hovered>();

  const { rows, groups, routed, typical } = useMemo(() => {
    const groups = groupRuns(
      runs.map((run, index) => ({ run, index })),
      size,
    ).map((group) => ({
      first: group[0]!.index,
      runs: group.map((each) => each.run),
      byRunner: jobTimeByRunner(group.map((each) => each.run)),
    }));

    const rows: Row[] = runs.map((run, index) => ({
      x: index + 0.5,
      run,
      value: runValue(run, metric),
      group: 0,
    }));

    groups.forEach((group, at) => {
      for (let index = group.first; index < group.first + group.runs.length; index++)
        rows[index]!.group = at;
      const middle = rows[group.first + Math.floor(group.runs.length / 2)]!;
      middle.volume = group.byRunner;
      middle.volumeOffset = middle.x - group.first;
    });
    const valued = rows.filter((row) => row.value !== null);
    const routed = valued.filter((row) => !row.run.evaluation);
    const spreads = rollingSpreads(routed.map((row) => row.value!));
    routed.forEach((row, at) => (row.spread = spreads[at]));

    return {
      rows,
      groups,
      routed,
      typical: typicalOf(routed.map((row) => row.value!)),
    };
  }, [runs, metric, size]);

  return (
    <div ref={ref} className="grid w-full gap-3">
      {typical && (
        <ChartStats
          stats={hovered ?? typical}
          format={cost ? costText : spanText}
          mark={<MedianMark />}
          dim={!hovered && typical.count < MIN_TYPICAL}
          note={hovered ? aroundText(hovered.at) : plural(typical.count, "run")}
        />
      )}
      {width > 0 && (
        <RunsPlot
          rows={rows}
          groups={groups}
          routed={routed}
          runners={runners}
          metric={metric}
          width={width}
          size={size}
          onHover={setHovered}
        />
      )}
    </div>
  );
}

type Group = { first: number; runs: WorkflowRunPoint[]; byRunner: Map<string, number> };

const leftOf = (metric: ChartMetric) => (metric === "cost" ? 52 : 44);

/** The plot itself, memoized so hovering (which moves the stats above it) doesn't redraw it. */
const RunsPlot = memo(function RunsPlot({
  rows,
  groups,
  routed,
  runners,
  metric,
  width,
  size,
  onHover,
}: {
  rows: Row[];
  groups: Group[];
  routed: Row[];
  runners: ChartRunner[];
  metric: ChartMetric;
  width: number;
  /** Runs per volume bar. */
  size: number;
  onHover: (hovered: Hovered | undefined) => void;
}) {
  const cost = metric === "cost";
  const format = cost ? costText : clock;
  const left = leftOf(metric);
  const plotWidth = Math.max(width - left - RIGHT, 1);
  const slot = plotWidth / Math.max(rows.length, 1);

  const max =
    Math.max(
      ...rows.map((row) => row.value ?? 0),
      cost ? 0.01 : metric === "wait" ? 10_000 : 60_000,
    ) * 1.08;

  const step = cost ? costStep(max) : niceStep(max / 4);
  const yMax = Math.ceil(max / step) * step;
  const ticks = Array.from({ length: Math.round(yMax / step) + 1 }, (_, i) => i * step);

  const volumeMax = Math.max(
    ...groups.map((group) => [...group.byRunner.values()].reduce((sum, ms) => sum + ms, 0)),
    1,
  );

  const barWidth = Math.max(1, slot * size - (slot * size > 4 ? 1 : 0));

  const axis = useMemo(
    () =>
      orderAxis(
        rows.map((row) => row.run.at),
        plotWidth,
      ),
    [rows, plotWidth],
  );

  // Stable across renders, so Recharts keeps its bars and dots instead of remounting them.
  const volumeBars = useMemo(
    () =>
      runners.map((runner) => ({
        runner,
        dataKey: (row: Row) => row.volume?.get(runner.key),
        // A bar spans every run in its group, from the group's first.
        shape: ({ x = 0, y, width = 0, height, payload }: BarShapeProps) => (
          <rect
            x={x + width / 2 - (payload as Row).volumeOffset! * slot}
            y={y}
            width={barWidth}
            height={height}
            fill={runner.color}
          />
        ),
      })),
    [runners, slot, barWidth],
  );

  return (
    <ChartContainer config={{}} className="aspect-auto w-full" style={{ height: HEIGHT }}>
      <ComposedChart
        data={rows}
        aria-label={`${cost ? "Cost" : metric === "wait" ? "Wait" : "Time"} of each successful run in order, with the job time each run used by runner`}
        margin={{ top: TOP, right: RIGHT, bottom: 0, left: 0 }}
      >
        <CartesianGrid vertical={false} yAxisId="value" stroke="var(--border)" />
        {axis.dayLines.map((index) => (
          <ReferenceLine key={index} x={index} yAxisId="value" {...axis.dayLine} />
        ))}
        <XAxis {...axis.props} height={AXIS} axisLine={{ stroke: "var(--border)" }} />
        {/* Both axes span the plot: values in its top PLOT px, the volume bars in its bottom VOLUME px. */}
        <YAxis
          yAxisId="value"
          domain={[(-yMax * (GAP + VOLUME)) / PLOT, yMax]}
          ticks={ticks}
          tickFormatter={format}
          width={left}
          tickLine={false}
          axisLine={false}
          fontSize={11}
          allowDataOverflow
        />
        <YAxis
          yAxisId="volume"
          hide
          domain={[0, (volumeMax * (PLOT + GAP + VOLUME)) / VOLUME]}
          allowDataOverflow
        />
        <ChartTooltip
          cursor={DASHED_CURSOR}
          isAnimationActive={false}
          content={({ active, label }) => {
            const row = active ? rowAt(rows, label) : undefined;
            const group = row && groups[row.group];

            if (!group) return null;

            return (
              <div className={TIP_CARD}>
                <RunsTip
                  runs={group.runs}
                  byRunner={group.byRunner}
                  runners={runners}
                  metric={metric}
                />
              </div>
            );
          }}
        />
        {volumeBars.map(({ runner, dataKey, shape }) => (
          <Bar
            key={runner.key}
            yAxisId="volume"
            stackId="volume"
            dataKey={dataKey}
            fill={runner.color}
            shape={shape}
            tooltipType="none"
            isAnimationActive={false}
          />
        ))}
        <Scatter
          yAxisId="value"
          dataKey={routedValue}
          shape={RunDot}
          tooltipType="none"
          isAnimationActive={false}
        />
        {routed.length > 1 && (
          <Line
            yAxisId="value"
            dataKey={medianOf}
            connectNulls
            stroke="var(--foreground)"
            strokeWidth={2}
            strokeLinejoin="round"
            dot={false}
            activeDot={false}
            tooltipType="none"
            isAnimationActive={false}
          />
        )}
        <Scatter
          yAxisId="value"
          dataKey={evaluationValue}
          shape={EvaluationDot}
          tooltipType="none"
          isAnimationActive={false}
        />
        <HoverReport rows={rows} pick={hoverSpread} onHover={onHover} />
      </ComposedChart>
    </ChartContainer>
  );
});

const medianOf = (row: Row) => row.spread?.median;

// The dots read the chart's own rows, with no value where a run isn't theirs. A Scatter given its
// own `data` adds those rows' x values to the axis again, and Recharts' hover then lands on the
// wrong run (often the last) instead of the one under the cursor.
const routedValue = (row: Row) => (row.run.evaluation ? null : row.value);
const evaluationValue = (row: Row) => (row.run.evaluation ? row.value : null);

type DotProps = { cx?: number; cy?: number };

/** A routed run. */
const RunDot = ({ cx, cy }: DotProps) =>
  cy == null || Number.isNaN(cy) ? null : (
    <circle cx={cx} cy={cy} r={2.5} fill="var(--muted-foreground)" fillOpacity={0.4} />
  );

/** An evaluation run, as a ring. */
const EvaluationDot = ({ cx, cy }: DotProps) =>
  cy == null || Number.isNaN(cy) ? null : (
    <circle
      cx={cx}
      cy={cy}
      r={4.5}
      fill="var(--card)"
      stroke="var(--foreground)"
      strokeWidth={1.5}
    />
  );

const hoverSpread = (row: Row): Hovered | undefined =>
  row.spread && { ...row.spread, at: row.run.at };

/** The median line's mark. */
function MedianMark() {
  return <span aria-hidden className="block h-0.5 w-3 rounded bg-foreground" />;
}

function RunsTip({
  runs,
  byRunner,
  runners,
  metric,
}: {
  runs: WorkflowRunPoint[];
  byRunner: Map<string, number>;
  runners: ChartRunner[];
  metric: ChartMetric;
}) {
  const one = runs.length === 1 ? runs[0]! : null;

  const values = runs.flatMap((run) => {
    const value = runValue(run, metric);

    return value === null ? [] : [value];
  });

  const format = metric === "cost" ? costText : clock;
  const label = metric === "cost" ? "Cost" : metric === "wait" ? "Longest wait" : "Run time";

  return (
    <>
      <TipHead
        title={
          one
            ? formatDateTime(one.at)
            : `${shortDate(runs[0]!.at)}${shortDate(runs.at(-1)!.at) === shortDate(runs[0]!.at) ? "" : ` – ${shortDate(runs.at(-1)!.at)}`}`
        }
        aside={one?.evaluation ? "Evaluation run" : one ? undefined : `${runs.length} runs`}
      />
      {values.length > 0 && (
        <TipRow
          label={one ? label : `Median ${label.toLowerCase()}`}
          value={format(one ? values[0]! : median(values)!)}
        />
      )}
      <p className="mt-1 text-muted-foreground">Job time by runner</p>
      {runners
        .filter((runner) => byRunner.has(runner.key))
        .map((runner) => (
          <TipRow
            key={runner.key}
            mark={
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-[3px]"
                style={{ background: runner.color }}
              />
            }
            label={runner.name}
            value={clock(byRunner.get(runner.key)!)}
          />
        ))}
    </>
  );
}
