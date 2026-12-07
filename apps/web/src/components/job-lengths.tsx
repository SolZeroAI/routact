import { countStat, TipHead, TipNote, TipStats } from "@/components/chart-parts";
import { Histogram } from "@/components/histogram";
import type { UsageReport } from "@/lib/usage";
import { percent } from "@/lib/utils";
import { ChartCard } from "@/components/chart-card";

/** "45s" or "12m": a bucket edge on the axis. */
const edge = (seconds: number) => (seconds < 60 ? `${seconds}s` : `${seconds / 60}m`);

/** "<10s", "10–30s", "30s–1m", "30m+": the jobs from `from` seconds up to `under`. */
function bucketLabel(from: number, under: number | null) {
  if (under === null) return `${edge(from)}+`;

  if (!from) return `<${edge(under)}`;
  const sameUnit = from < 60 === under < 60;

  return sameUnit ? `${edge(from).slice(0, -1)}–${edge(under)}` : `${edge(from)}–${edge(under)}`;
}

/** The average job's run time: "42s" under a minute, "3.2 min" above. */
function average(seconds: number) {
  return seconds < 60
    ? `${Math.round(seconds)}s`
    : `${(seconds / 60).toFixed(seconds < 600 ? 1 : 0)} min`;
}

/**
 * Usage › Overview's jobs by how long they ran, the ones under a minute (each billed a whole
 * minute) in their own colour.
 */
export function JobLengths({ report }: { report: UsageReport }) {
  const { lengths, totals, shortJobSeconds } = report;
  const counted = lengths.reduce((sum, bucket) => sum + bucket.jobs, 0);

  if (!counted) return null;

  const bars = lengths.map(({ under, jobs }, i) => {
    const from = lengths[i - 1]?.under ?? 0;
    const label = bucketLabel(from, under);
    const short = under !== null && under <= shortJobSeconds;
    const color = short ? "var(--rr-run)" : "var(--rr-idle)";

    return {
      label,
      value: jobs,
      color,
      tip: (
        <>
          <TipHead
            color={color}
            title={`Jobs that ran ${label.replace(/m\b/g, " min").replace("<", "under ")}`}
          />
          {short && <TipNote>Each still bills a whole minute.</TipNote>}
          <TipStats
            stats={[countStat(jobs, "job"), { value: percent(jobs / counted), unit: "of all" }]}
          />
        </>
      ),
    };
  });

  return (
    <ChartCard
      title="How long jobs ran"
      name="job-lengths"
      note={
        <>
          The average job ran {average(totals.runSeconds / Math.max(totals.jobs, 1))}. Jobs under a
          minute still bill a whole one.
          {counted < totals.jobs && " Lengths cover the last 62 days."}
        </>
      }
    >
      <Histogram label="Jobs by how long they ran" bars={bars} />
    </ChartCard>
  );
}
