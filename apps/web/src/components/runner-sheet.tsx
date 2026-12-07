import { RunnerLabels } from "@/components/runner-labels";
import { sizeText } from "@kinhin-relay/providers";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { BranchHeading } from "@/components/branch-heading";
import { toggleKey } from "@/components/group-summary";
import { CommitBy } from "@/components/commit";
import { CopyButton } from "@/components/add-runner";
import { providerOf, providerStyle, RunnerMark } from "@/components/providers";
import { TimeRangePicker } from "@/components/range-picker";
import { MachineHealthNote, RunnerUpdateNote } from "@/components/runner-card";
import { withRunner } from "@/components/runner-panel-link";
import { Facts, LINK, Links, RunLink } from "@/components/run-sheet";
import { StatusIcon } from "@/components/status-icon";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { PHONE_HIDDEN } from "@/components/ui/table";
import { timeAgo } from "@/lib/activity";
import { clock, DAY_MS, HOUR_MS, p90Text, plural } from "@/lib/job-times";
import { type Machine, useWorkspaceMachine } from "@/lib/machines";
import { onlineSpans, type RunnerBucket } from "@/lib/runner-days";
import { getRunnerReport, type RunnerJob, type RunnerReport } from "@/lib/runner-report";
import { groupByBranch } from "@/lib/branch-groups";
import { isLongWait } from "@/lib/runs";
import { unlessDefault, useSetSearch } from "@/lib/search-params";
import { RUNNER_DEFAULT_RANGE, RUNNER_RANGES } from "@/lib/panels";
import { rangePhrase, resolveRange, type TimeRange } from "@/lib/time-range";
import { formatDateTime, formatTime, shortDate, startOfDay } from "@/lib/time-zone";
import { minutes } from "@/lib/usage";
import { cn, count, niceMax, percent } from "@/lib/utils";
import { PublicRepoMark } from "@/components/public-repo";

const MACHINE = "machine:";

// A runner's report over a range, kept so reopening a runner shows it at once. A window that runs to
// now is read again after a minute, since a runner's numbers move as it takes jobs; one that's
// over, such as yesterday, stays put.
function useRunnerReport(key: string, range: TimeRange) {
  return useQuery({
    queryKey: ["runner-report", key, range],
    queryFn: async () => {
      const window = resolveRange(range);
      const report = await getRunnerReport(key, window);

      return { range, report, ended: window.to <= Date.now() - 60_000 };
    },
    staleTime: (query) => (query.state.data?.ended ? Infinity : 60_000),
    // The last report stays up while another range loads.
    placeholderData: keepPreviousData,
  });
}

/**
 * One runner's detail panel: its times, jobs per day, when it was online (a connected machine) and
 * the jobs it ran last. Which runner is open lives in the URL (`?runner=`), so any page can open
 * it and the back button steps out of it.
 */
export function RunnerSheet({ runnerKey, range }: { runnerKey: string; range: TimeRange }) {
  const navigate = useNavigate();
  const close = () => void navigate({ to: ".", search: withRunner(), resetScroll: false });
  const setSearch = useSetSearch<{ runnerRange?: TimeRange }>();

  const setRange = (next: TimeRange) =>
    setSearch({ runnerRange: unlessDefault(next, RUNNER_DEFAULT_RANGE) });

  const { data: shown, isError: failed } = useRunnerReport(runnerKey, range);
  const machine = useMachine(runnerKey);

  return (
    <Sheet open onOpenChange={(open) => !open && close()}>
      <SheetContent aria-describedby={undefined} widthKey="runner-panel-width">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 px-5 py-5 sm:px-6">
          {failed ? (
            <>
              <SheetTitle className="sr-only">Runner</SheetTitle>
              <p className="pt-8 text-sm text-muted-foreground">
                Couldn't load this runner. Try again in a moment.
              </p>
            </>
          ) : !shown ? (
            <Placeholder />
          ) : (
            <RunnerView
              report={shown.report}
              machine={machine}
              reportRange={shown.range}
              range={range}
              onRange={setRange}
            />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

// A machine's live state from the workspace's machines, for whether it's online now.
function useMachine(key: string) {
  return useWorkspaceMachine(key.startsWith(MACHINE) ? key.slice(MACHINE.length) : null) ?? null;
}

function RunnerView({
  report,
  machine,
  reportRange,
  range,
  onRange,
}: {
  report: RunnerReport;
  machine: Machine | null;
  /** The range `report` is for, which lags `range` while another loads. */
  reportRange: TimeRange;
  range: TimeRange;
  onRange: (range: TimeRange) => void;
}) {
  const loading = reportRange !== range;
  const { environment: env, stat, missed } = report;
  const provider = providerOf(env);
  const detail = [env.detail, sizeText(env.size)].filter(Boolean).join(" · ");
  const sent = stat.runs + missed;
  const phrase = rangePhrase(reportRange);

  return (
    <>
      <header className="grid gap-1 pr-8">
        <SheetTitle className="flex items-center gap-2.5">
          <RunnerMark runner={env} />
          <span className="min-w-0 break-words">{env.label}</span>
        </SheetTitle>
        {detail && <SheetDescription className="pl-[38px]">{detail}</SheetDescription>}
        {machine && <Labels machine={machine} />}
        {machine && <RunnerUpdateNote machine={machine} className="pl-[38px] text-xs" />}
        {machine && <MachineHealthNote machine={machine} className="pl-[38px] text-xs" />}
      </header>

      <div className={cn("grid gap-6 transition-opacity", loading && "opacity-60")}>
        <TimeRangePicker {...RUNNER_RANGES} value={range} onChange={onRange} />
        <Facts
          className="sm:grid-cols-4"
          items={[
            [
              "Jobs",
              <>
                {count(stat.runs)}
                {missed > 0 && (
                  <span
                    className="block text-xs text-muted-foreground"
                    title={`Started ${percent(stat.runs / sent)} of the jobs sent here`}
                  >
                    {missed} not picked up
                  </span>
                )}
              </>,
            ],
            ["Success", stat.runs ? percent(stat.successes / stat.runs) : "—"],
            ["Median wait", clock(stat.waitMs)],
            [
              "Median run",
              <>
                {clock(stat.medianMs)}
                {stat.p90Ms !== null && (
                  <span className="block text-xs text-muted-foreground">{p90Text(stat)}</span>
                )}
              </>,
            ],
          ]}
        />

        {report.connections && <Uptime report={report} phrase={phrase} machine={machine} />}
        <Throughput report={report} phrase={phrase} />
        <RecentJobs report={report} />
      </div>

      <Links>
        <Link to="/performance" search={{ view: "runners" }} className={LINK}>
          Compare runners in Performance
          <ChevronRightIcon aria-hidden className="size-3.5" />
        </Link>
        {provider === "machine" ? (
          <Link to="/runners" className={LINK}>
            Open in Runners
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </Link>
        ) : (
          <Link to="/providers/$provider" params={{ provider }} className={LINK}>
            Your usage on {providerStyle(provider).name}
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </Link>
        )}
      </Links>
    </>
  );
}

/**
 * A self-hosted runner's labels, as GitHub lists them: the ones a job's `runs-on` or `machine:`
 * matches, then the one Kinhin Relay added to route jobs to a runner added from GitHub.
 */
function Labels({ machine }: { machine: Machine }) {
  const labels = [
    ...(machine.labels ?? []),
    ...(machine.routingLabel ? [machine.routingLabel] : []),
  ];

  if (labels.length === 0) return null;

  return (
    <p className="flex items-center gap-1 pl-[38px] text-xs text-muted-foreground">
      <RunnerLabels labels={labels} className="min-w-0" />
      <CopyButton text={labels.join(", ")} label="Copy labels" className="-my-1.5 shrink-0" />
    </p>
  );
}

function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="grid gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium">{title}</h3>
        {aside && <span className="text-xs text-muted-foreground tabular-nums">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

/** A time as "3:00 PM" today, or "Nov 13, 3:00 PM" on another day. */
function timeLabel(ms: number) {
  const time = formatTime(ms, { hour: "numeric", minute: "2-digit" });

  return startOfDay(ms) === startOfDay(Date.now()) ? time : `${shortDate(ms)}, ${time}`;
}

/** When a bar starts, as its tooltip and the busiest line name it. */
const barLabel = (start: number, bucketMs: number) =>
  bucketMs >= DAY_MS ? shortDate(start) : timeLabel(start);

/** What each bar counts, for the chart's title. */
const perBar = (bucketMs: number) =>
  bucketMs >= DAY_MS ? "day" : bucketMs >= HOUR_MS ? "hour" : "15 minutes";

/**
 * A strip across the window, filled where the machine was online. It starts where the jobs
 * chart's first bar does, so the two line up.
 */
function Uptime({
  report,
  phrase,
  machine,
}: {
  report: RunnerReport;
  phrase: string;
  machine: Machine | null;
}) {
  const { to } = report;
  const from = report.buckets[0]!.start;
  const now = Date.now();

  const spans = onlineSpans(
    report.connections ?? [],
    {
      online: Boolean(machine?.status?.online),
      connectedAt: machine?.status?.connectedAt ?? null,
      lastSeenAt: machine?.lastSeenAt ? Date.parse(machine.lastSeenAt) : null,
    },
    from,
    now,
    to,
  );

  const onlineMs = spans.reduce((sum, [start, end]) => sum + (end - start), 0);
  const span = to - from;
  const share = percent(onlineMs / span);

  return (
    <Section title="Online" aside={`${share} of ${phrase}`}>
      <div
        role="img"
        aria-label={`Online ${share} of the time`}
        className="relative h-3 overflow-hidden rounded-sm bg-secondary"
      >
        {spans.map(([start, end]) => (
          <span
            key={start}
            title={`${formatDateTime(start)} to ${
              end >= now - 60_000 ? "now" : formatDateTime(end)
            }`}
            className="absolute inset-y-0 min-w-px bg-go"
            style={{
              left: `${((start - from) / span) * 100}%`,
              width: `${((end - start) / span) * 100}%`,
            }}
          />
        ))}
      </div>
      <Axis from={from} to={to} />
    </Section>
  );
}

/** The window's two ends under a chart: days, or times of day for a window under two days. */
function Axis({ from, to }: { from: number; to: number }) {
  const now = Date.now();
  const short = to - from <= 2 * DAY_MS;
  const label = short ? timeLabel : shortDate;

  return (
    <div className="flex justify-between text-[11px] text-muted-foreground tabular-nums">
      <span>{label(from)}</span>
      <span>{to >= now - 60_000 ? (short ? "Now" : "Today") : label(to - 1)}</span>
    </div>
  );
}

/** Jobs per bar, failures stacked on top, with the time spent running them. */
function Throughput({ report, phrase }: { report: RunnerReport; phrase: string }) {
  const bars = report.buckets;
  const busyMs = bars.reduce((sum, bar) => sum + bar.busyMs, 0);
  const most = niceMax(Math.max(...bars.map((bar) => bar.jobs)));

  const busiest = bars.reduce<RunnerBucket | null>(
    (best, bar) => (bar.jobs > (best?.jobs ?? 0) ? bar : best),
    null,
  );

  const title = `Jobs per ${perBar(report.bucketMs)}`;

  return (
    <Section title={title} aside={`${minutes(busyMs / 60_000)} min running jobs`}>
      {report.stat.runs === 0 ? (
        <p className="text-sm text-muted-foreground">No jobs in {phrase}.</p>
      ) : (
        <>
          <div className="flex h-24 items-end gap-[2px]" role="img" aria-label={title}>
            {bars.map((bar) => {
              const ok = bar.jobs - bar.failures;

              return (
                <div
                  key={bar.start}
                  title={`${barLabel(bar.start, report.bucketMs)}: ${plural(bar.jobs, "job")}${
                    bar.failures ? `, ${bar.failures} failed` : ""
                  } · ${minutes(bar.busyMs / 60_000)} min`}
                  className="flex h-full min-w-0 flex-1 flex-col justify-end rounded-t-[2px] hover:bg-secondary/60"
                >
                  {bar.failures > 0 && (
                    <span
                      className="block bg-destructive/80"
                      style={{ height: `${(bar.failures / most) * 100}%` }}
                    />
                  )}
                  <span
                    className={cn("block bg-go/70", bar.jobs === 0 && "h-px bg-border")}
                    style={bar.jobs ? { height: `${(ok / most) * 100}%` } : undefined}
                  />
                </div>
              );
            })}
          </div>
          <Axis from={bars[0]!.start} to={report.to} />
          {busiest && (
            <p className="text-xs text-muted-foreground">
              Busiest {report.bucketMs >= DAY_MS ? "on" : "at"}{" "}
              {barLabel(busiest.start, report.bucketMs)} with {plural(busiest.jobs, "job")}.
            </p>
          )}
        </>
      )}
    </Section>
  );
}

function RecentJobs({ report }: { report: RunnerReport }) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());

  if (!report.recent.length) return null;

  return (
    <Section title="Recent jobs">
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full divide-y text-sm tabular-nums">
          <thead className="bg-secondary/40">
            <tr className="text-xs text-muted-foreground">
              <th scope="col" className="py-2 pr-4 pl-3 text-left font-normal">
                Job
              </th>
              <th scope="col" className={cn("py-2 pr-4 text-right font-normal", PHONE_HIDDEN)}>
                Wait
              </th>
              <th scope="col" className={cn("py-2 pr-4 text-right font-normal", PHONE_HIDDEN)}>
                Run
              </th>
              <th scope="col" className={cn("py-2 pr-3 text-right font-normal", PHONE_HIDDEN)}>
                Finished
              </th>
            </tr>
          </thead>
          {groupByBranch(report.recent).map((group) => (
            <tbody key={group.key}>
              {group.branch === null ? (
                <RecentJobRow job={group.items[0]!} />
              ) : (
                <>
                  <tr className="border-b bg-secondary/20">
                    <th
                      scope="rowgroup"
                      colSpan={4}
                      className="py-1.5 pr-3 pl-2 text-left font-normal"
                    >
                      <BranchHeading
                        group={group}
                        open={!folded.has(group.key)}
                        onToggle={() => setFolded((keys) => toggleKey(keys, group.key))}
                      />
                    </th>
                  </tr>
                  {!folded.has(group.key) &&
                    group.items.map((job, index) => (
                      <RecentJobRow
                        key={job.id}
                        job={job}
                        grouped
                        newCommit={index > 0 && job.sha !== group.items[index - 1]!.sha}
                      />
                    ))}
                </>
              )}
            </tbody>
          ))}
        </table>
      </div>
    </Section>
  );
}

/**
 * A job's row. `grouped` indents it on a rail under its group's heading, with no dividers between a
 * group's jobs, only a short one from the rail where a `newCommit`'s jobs start.
 */
function RecentJobRow({
  job,
  grouped = false,
  newCommit = false,
}: {
  job: RunnerJob;
  grouped?: boolean;
  newCommit?: boolean;
}) {
  const wait = job.queuedAt === null ? null : job.startedAt - job.queuedAt;
  const run = job.completedAt - job.startedAt;
  const longWait = isLongWait(wait) && "font-semibold text-run";

  return (
    <tr
      className={cn(
        "hover:bg-secondary/30",
        newCommit &&
          "[&>td]:border-t [&>th]:after:absolute [&>th]:after:top-0 [&>th]:after:right-0 [&>th]:after:left-[17.5px] [&>th]:after:h-px [&>th]:after:bg-border",
      )}
    >
      <th
        scope="row"
        className={cn(
          "py-2 pr-4 text-left font-normal",
          grouped
            ? "relative pl-9 before:absolute before:inset-y-0 before:left-[17.5px] before:w-px before:bg-border"
            : "pl-3",
        )}
      >
        <RunLink run={job} job={job.id} className="group inline-flex min-w-0 items-start gap-2">
          <StatusIcon
            status="completed"
            conclusion={job.conclusion ?? "unknown"}
            className="mt-0.5 size-4"
          />
          <span className="min-w-0">
            <span className="block underline-offset-4 group-hover:underline">{job.name}</span>
            <span className="flex flex-wrap items-center gap-x-2.5 text-xs text-muted-foreground">
              <span>
                {job.workflow && `${job.workflow} · `}
                {job.repository}
                <PublicRepoMark repository={job.repository} />
              </span>
              <CommitBy actor={job.actor} agent={job.agent} sha={job.sha} />
            </span>
            {/* Phones have no room for the time columns, so the times go under the job. */}
            <span className="mt-0.5 flex flex-wrap gap-x-2.5 text-xs text-muted-foreground tabular-nums sm:hidden">
              <span className={cn(longWait)}>Waited {clock(wait)}</span>
              <span>Ran {clock(run)}</span>
              <span>{timeAgo(job.completedAt)}</span>
            </span>
          </span>
        </RunLink>
      </th>
      <td
        className={cn("py-2 pr-4 text-right align-top whitespace-nowrap", PHONE_HIDDEN, longWait)}
      >
        {clock(wait)}
      </td>
      <td className={cn("py-2 pr-4 text-right align-top whitespace-nowrap", PHONE_HIDDEN)}>
        {clock(run)}
      </td>
      <td
        className={cn(
          "py-2 pr-3 text-right align-top whitespace-nowrap text-muted-foreground",
          PHONE_HIDDEN,
        )}
      >
        {timeAgo(job.completedAt)}
      </td>
    </tr>
  );
}

/** Holds the panel's space while the report loads. */
function Placeholder() {
  return (
    <div aria-busy aria-label="Loading runner" className="grid gap-6">
      <SheetTitle className="sr-only">Runner</SheetTitle>
      <div className="grid gap-2 pr-8">
        <span className="h-5 w-56 max-w-full rounded-sm bg-secondary" />
        <span className="h-3 w-40 rounded-sm bg-secondary" />
      </div>
      <div className="h-14 rounded-lg border" />
      <div className="h-24 rounded-lg bg-secondary/40" />
      <div className="grid rounded-lg border">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="flex h-10 items-center gap-4 px-3">
            <span className="h-3 w-40 max-w-[50%] rounded-sm bg-secondary" />
          </div>
        ))}
      </div>
    </div>
  );
}
