// Bars for how many things fell in each range, such as jobs by how long they ran or pull requests
// by their CI minutes. Bars stand side by side, one per range, labelled under the axis.
import type { ReactNode } from "react";
import { Bar, BarChart, CartesianGrid, Cell, ReferenceLine, XAxis, YAxis } from "recharts";
import { BAR_CURSOR, countAxis, TIP_CARD, useWidth } from "@/components/chart-parts";
import { ChartContainer, ChartTooltip } from "@/components/ui/chart";

export type HistogramBar = { label: string; value: number; color: string; tip: ReactNode };

/** A dashed line across the bars at `at`, counted in bars from the left edge (1.5 is mid second). */
export type HistogramMarker = { at: number; label: string };

// The count axis's width, which countAxis sets.
const AXIS_WIDTH = 40;

export function Histogram({
  bars,
  label,
  markers = [],
  height = 160,
}: {
  bars: HistogramBar[];
  label: string;
  markers?: HistogramMarker[];
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  // Bars take about half their slot, up to 44px. The number axis gives them no width of its own.
  const barSize = Math.max(Math.min(((width - AXIS_WIDTH) / bars.length) * 0.55, 44), 1);
  // Each bar sits at the middle of its slot on a 0..bars.length axis, so markers can fall between.
  const data = bars.map((bar, i) => ({ ...bar, at: i + 0.5 }));
  const y = countAxis(Math.max(...bars.map((bar) => bar.value), 1));

  // Labels too close to each other drop the right one, so they never overlap.
  const placed = markers
    .toSorted((a, b) => a.at - b.at)
    .filter((marker, i, all) => i === 0 || marker.at - all[i - 1]!.at > 0.75);

  return (
    <ChartContainer ref={ref} config={{}} className="aspect-auto w-full" style={{ height }}>
      <BarChart data={data} aria-label={label} margin={{ top: 18, right: 0, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} stroke="var(--border)" />
        <XAxis
          dataKey="at"
          type="number"
          domain={[0, bars.length]}
          ticks={data.map((bar) => bar.at)}
          tickFormatter={(at: number) => bars[Math.floor(at)]?.label ?? ""}
          interval={0}
          tickLine={false}
          axisLine={false}
          fontSize={10}
        />
        <YAxis {...y} />
        <ChartTooltip
          cursor={BAR_CURSOR}
          isAnimationActive={false}
          content={({ active, payload }) =>
            active && payload?.[0] ? (
              <div className={TIP_CARD}>{(payload[0].payload as HistogramBar).tip}</div>
            ) : null
          }
        />
        <Bar dataKey="value" barSize={barSize} radius={[2, 2, 0, 0]} isAnimationActive={false}>
          {data.map((bar) => (
            <Cell key={bar.label} fill={bar.color} />
          ))}
        </Bar>
        {placed.map((marker) => (
          <ReferenceLine
            key={marker.label}
            x={marker.at}
            stroke="var(--foreground)"
            strokeOpacity={0.55}
            strokeDasharray="3 3"
            label={{
              value: marker.label,
              position: marker.at > bars.length - 0.6 ? "insideTopRight" : "top",
              fill: "var(--foreground)",
              fontSize: 10,
              fontWeight: 500,
            }}
          />
        ))}
      </BarChart>
    </ChartContainer>
  );
}
