import { keepPreviousData, queryOptions, useQuery } from "@tanstack/react-query";
import { Link, type LinkProps, useLocation, useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon, CircleSlashIcon, ExternalLinkIcon, TimerOffIcon } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { CommitBy } from "@/components/commit";
import { JobFailureSection } from "@/components/job-failure";
import { RunnerLink, type RunnerRef } from "@/components/runner-link";
import { StatusIcon } from "@/components/status-icon";
import { WorkflowLink } from "@/components/workflow-link";
import { CLOSED_PANELS } from "@/lib/panels";
import { WalkLines } from "@/components/walk-lines";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { timeAgo } from "@/lib/activity";
import { authDisabled } from "@/lib/auth-client";
import {
  type Environment,
  isSlow,
  progressOf,
  progressText,
  slowText,
  timeLeft,
} from "@/lib/job-times";
import { useLiveRefresh } from "@/lib/live-refresh";
import {
  getJobSteps,
  getRunJobs,
  isFailure,
  isLongWait,
  type JobStep,
  jobUrl,
  type Run,
  type RunHeader,
  type RunIds,
  type RunJob,
  runParam,
  type RunStatus,
  triggerText,
} from "@/lib/runs";
import type { RouteWalk } from "@/lib/route-walk";
import { useNow } from "@/lib/use-now";
import { cn, elapsed } from "@/lib/utils";
import { PublicRepoMark } from "@/components/public-repo";

// While a run is going, how often an open run's jobs and a running job's steps are refetched.
// Paused while the tab is hidden or idle (lib/live-refresh.ts).
const REFRESH_MS = 5_000;

/** The page's environments, by key. */
export type Environments = Map<string, Environment>;

/**
 * A link that opens a run, or one of its jobs, in History's panel. On History it's a search change
 * on the page already loaded, keeping its filters, so there's nothing to preload. From another page
 * it opens History on that run, and a runner's or workflow's panel closes.
 */
export function RunLink({
  run,
  job,
  ...props
}: { run: RunIds; job?: number } & Omit<LinkProps, "to" | "from" | "search"> & {
    className?: string;
    onPointerEnter?: () => void;
    onPointerLeave?: () => void;
    onFocus?: () => void;
    "aria-current"?: "true";
  }) {
  const onHistory = useLocation({ select: (location) => location.pathname === "/history" });

  return (
    <Link
      from="/history"
      to="/history"
      search={(prev) => ({
        ...(onHistory ? prev : {}),
        ...CLOSED_PANELS,
        run: runParam(run),
        job,
      })}
      preload={false}
      {...props}
    />
  );
}

/**
 * A run's jobs, as a query: kept once the run is done, read again after a refresh's worth while
 * it's going, and asked again whenever the run's status changes. History hovers prefetch it, so a
 * run opens with its jobs already there.
 */
export function runJobsQuery(run: RunIds, status: RunStatus) {
  return queryOptions({
    queryKey: ["run-jobs", runParam(run), status],
    queryFn: () => getRunJobs(run),
    staleTime: status === "completed" ? Infinity : REFRESH_MS,
  });
}

// A job still queued has waited until now, and one still running has run until now.
function waitOf(job: RunJob, now: number) {
  if (job.queuedAt === null) return null;
  const end = job.startedAt ?? (job.status === "queued" ? now : null);

  return end === null ? null : end - job.queuedAt;
}

const ranOf = (job: RunJob, now: number) =>
  job.startedAt === null ? null : (job.completedAt ?? now) - job.startedAt;

// A job's run time, and under it how that compares with its usual time on the runner: time left
// while it runs, and a warning when it ran or is running meaningfully slower than usual. Nothing
// when it's within its normal range.
function RanCell({ job, now }: { job: RunJob; now: number }) {
  const ran = ranOf(job, now);

  const progress =
    ran !== null && job.status === "in_progress" ? progressOf(job.typical, ran) : null;

  const slowDone = job.status === "completed" && ran !== null && isSlow(job.typical, ran);
  const slow = progress?.state === "slow" || slowDone;

  const under = progress
    ? progressText(progress, elapsed)
    : slowDone && job.typical
      ? slowText(job.typical, elapsed)
      : null;

  return (
    <>
      {elapsed(ran)}
      {under && (
        <span
          className={cn("block text-xs text-muted-foreground", slow && "text-run")}
          title={
            job.typical
              ? `Usually takes ${elapsed(job.typical.medianMs)} on this runner, from its last ${job.typical.samples} successful runs`
              : undefined
          }
        >
          {under}
        </span>
      )}
    </>
  );
}

/**
 * History's detail panel: one run attempt and its jobs, or with `jobId` one of those jobs and its
 * steps. Which one is open lives in the URL (`?run=` and `?job=`), so it can be linked to and the
 * back button steps out of it. `run` is the run from the list, when the list has it.
 */
export function RunSheet({
  ids,
  jobId,
  run,
  environments,
}: {
  ids: RunIds;
  jobId: number | undefined;
  run: Run | undefined;
  environments: Environments;
}) {
  const navigate = useNavigate();

  const close = () =>
    void navigate({
      from: "/history",
      to: "/history",
      search: (prev) => ({ view: prev.view }),
      resetScroll: false,
    });

  // The run's status from the list when it has it, else from the detail once that loads. The panel
  // is keyed on the run, so `ids` never changes under it.
  const jobsQuery = useQuery({
    ...runJobsQuery(ids, run?.status ?? "completed"),
    // A run whose status moved keeps showing its last jobs while the new ones load.
    placeholderData: keepPreviousData,
  });

  const detail = jobsQuery.data ?? null;
  // A failed refresh keeps showing the last answer; the next tick retries.
  const failed = jobsQuery.isError && !detail;
  const header: RunHeader | null = run ?? detail?.run ?? null;
  const status = header?.status ?? "completed";
  const running = status !== "completed";
  useLiveRefresh(() => jobsQuery.refetch(), {
    intervalMs: REFRESH_MS,
    enabled: running && !authDisabled,
  });

  // Times of jobs still going run to now. Once the run has finished they stop where it did, so a
  // job GitHub never said finished (a lost webhook) doesn't keep counting.
  const ticking = useNow(
    running && Boolean(detail?.jobs.some((job) => job.status !== "completed")),
  );

  const ended = detail ? Math.max(0, ...detail.jobs.map((job) => job.completedAt ?? 0)) : 0;
  const now = running ? ticking : (run?.updatedAt ?? ended);

  // A runner's name from the page's environments first, then the detail's own.
  const own = useMemo(() => new Map(detail?.environments.map((env) => [env.key, env])), [detail]);

  const runnerOf = (key: string): RunnerRef =>
    environments.get(key) ?? own.get(key) ?? { key, label: key };

  const job = jobId === undefined ? undefined : detail?.jobs.find((each) => each.id === jobId);

  let body: ReactNode;

  if (failed) body = <Empty>Couldn't load this run. Try again in a moment.</Empty>;
  else if (!detail) body = <JobsPlaceholder rows={Math.max(run?.environments.length ?? 0, 2)} />;
  else if (!header) body = <Empty>Nothing is known about this run yet.</Empty>;
  else if (jobId !== undefined)
    body = job ? (
      <JobView
        ids={ids}
        header={header}
        job={job}
        now={now}
        running={running}
        runnerOf={runnerOf}
      />
    ) : (
      <Empty>This job isn't part of the run anymore.</Empty>
    );
  else
    body = (
      <RunView
        ids={ids}
        run={run}
        header={header}
        jobs={detail.jobs}
        walk={detail.walk}
        now={now}
        running={running}
        runnerOf={runnerOf}
      />
    );

  return (
    <Sheet open onOpenChange={(open) => !open && close()}>
      <SheetContent aria-describedby={undefined} widthKey="history-panel-width">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 px-5 py-5 sm:px-6">{body}</div>
      </SheetContent>
    </Sheet>
  );
}

// Each view titles the panel itself; until one shows, this names it for screen readers.
const UNTITLED = <SheetTitle className="sr-only">Workflow run</SheetTitle>;

function Empty({ children }: { children: ReactNode }) {
  return (
    <>
      {UNTITLED}
      <p className="pt-8 text-sm text-muted-foreground">{children}</p>
    </>
  );
}

/** The runner a job ran on, by its environment key. */
type RunnerOf = (key: string) => RunnerRef;

function RunView({
  ids,
  run,
  header,
  jobs,
  walk,
  now,
  running,
  runnerOf,
}: {
  ids: RunIds;
  run: Run | undefined;
  header: RunHeader;
  jobs: RunJob[];
  walk: RouteWalk | null;
  now: number;
  running: boolean;
  runnerOf: RunnerOf;
}) {
  const firstQueued = Math.min(...jobs.map((job) => job.queuedAt ?? job.startedAt ?? Infinity));
  const startedAt = run?.startedAt ?? (Number.isFinite(firstQueued) ? firstQueued : null);
  const wallMs = (running ? null : run?.wallMs) ?? (startedAt === null ? null : now - startedAt);
  const failedJobs = jobs.filter((job) => isFailure(job.conclusion)).length;

  // Until the slowest job still going should be done. Jobs GitHub hasn't queued yet aren't known.
  const left = running
    ? timeLeft(
        jobs.filter((job) => job.status !== "completed"),
        now,
      )
    : null;

  let longest: { job: RunJob; wait: number } | null = null;

  for (const job of jobs) {
    const wait = waitOf(job, now);

    if (isLongWait(wait) && wait > (longest?.wait ?? 0)) longest = { job, wait };
  }

  let note: string | null = null;

  if (longest) {
    const { job, wait } = longest;
    const verb = job.status === "queued" ? "has waited" : "waited";
    const runner = job.environment ? runnerOf(job.environment).label : "a runner";
    note = `${job.name} ${verb} ${elapsed(wait)} for ${runner}.`;
  } else if (running) note = "Jobs that need others show up once GitHub queues them.";

  const workflowLink = <WorkflowLink repository={header.repository} workflow={header.workflow} />;

  return (
    <>
      <header className="grid gap-1 pr-8">
        <SheetTitle className="flex items-start gap-2">
          <StatusIcon status={header.status} conclusion={header.conclusion} className="mt-0.5" />
          <span className="min-w-0 break-words">{header.title ?? workflowLink}</span>
        </SheetTitle>
        <SheetDescription className="flex flex-wrap items-center gap-x-2.5 pl-[26px]">
          <span>
            {header.title && header.workflow && <>{workflowLink} · </>}
            {header.repository}
            <PublicRepoMark repository={header.repository} />
          </span>
          <CommitBy
            actor={header.actor}
            agent={header.agent}
            sha={header.sha}
            repository={header.repository}
          />
        </SheetDescription>
      </header>

      <Facts
        items={[
          ["Started", startedAt === null ? "—" : timeAgo(startedAt)],
          ["Trigger", [triggerText(header), header.branch].filter(Boolean).join(" on ") || "—"],
          ["Jobs", failedJobs ? `${jobs.length}, ${failedJobs} failed` : String(jobs.length)],
          [
            "Duration",
            <>
              {elapsed(wallMs)}
              {running && left !== null ? (
                <span className="block text-xs text-muted-foreground">
                  about {elapsed(left)} left
                </span>
              ) : run?.usualMs ? (
                <span className="block text-xs text-muted-foreground">
                  usual {elapsed(run.usualMs)}
                </span>
              ) : null}
            </>,
          ],
        ]}
      />

      <EndedEarly ids={ids} run={run} jobs={jobs} now={now} />

      {jobs.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {running ? "No jobs have been queued in this run yet." : "No jobs seen for this run."}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm tabular-nums">
            <thead className="bg-secondary/40">
              <tr className="text-xs text-muted-foreground">
                <th scope="col" className="py-2 pr-4 pl-3 text-left font-normal">
                  Job
                </th>
                <th scope="col" className="py-2 pr-4 text-left font-normal">
                  Runs on
                </th>
                <th scope="col" className="py-2 pr-4 text-right font-normal">
                  Wait
                </th>
                <th scope="col" className="py-2 pr-3 text-right font-normal">
                  Run
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {jobs.map((job) => {
                const wait = waitOf(job, now);
                const queued = job.status === "queued";
                const runner = job.environment ? runnerOf(job.environment) : null;

                return (
                  <tr key={job.id} className="hover:bg-secondary/30">
                    <th scope="row" className="py-2 pr-4 pl-3 text-left font-normal">
                      <RunLink
                        run={ids}
                        job={job.id}
                        className="group inline-flex items-start gap-2"
                      >
                        <JobStatus job={job} running={running} className="mt-0.5 size-4" />
                        <span className="underline-offset-4 group-hover:underline">{job.name}</span>
                      </RunLink>
                    </th>
                    <td className="py-2 pr-4">
                      {runner ? (
                        <RunnerLink
                          runner={runner}
                          className={cn(
                            "inline-flex items-center gap-2",
                            queued && "text-muted-foreground",
                          )}
                          markClassName={cn(queued && "opacity-50")}
                        >
                          {queued ? `Waiting for ${runner.label}` : runner.label}
                        </RunnerLink>
                      ) : (
                        <span className="text-muted-foreground">No runner took it</span>
                      )}
                    </td>
                    <td
                      className={cn(
                        "py-2 pr-4 text-right whitespace-nowrap",
                        isLongWait(wait) && "font-semibold text-run",
                      )}
                    >
                      {elapsed(wait)}
                    </td>
                    <td className="py-2 pr-3 text-right whitespace-nowrap">
                      <RanCell job={job} now={now} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      {walk && (
        <section className="grid gap-1">
          <h3 className="text-xs font-medium text-muted-foreground">Routing</h3>
          <WalkLines walk={walk} runner={null} />
        </section>
      )}
      <Links>
        <ExternalLink href={header.url}>Open on GitHub</ExternalLink>
        <Link to="/performance" className={LINK}>
          Usual times in Performance
          <ChevronRightIcon aria-hidden className="size-3.5" />
        </Link>
      </Links>
    </>
  );
}

function JobView({
  ids,
  header,
  job,
  now,
  running,
  runnerOf,
}: {
  ids: RunIds;
  header: RunHeader;
  job: RunJob;
  now: number;
  running: boolean;
  runnerOf: RunnerOf;
}) {
  const started = job.startedAt !== null;
  const done = job.status === "completed";

  // Read once the job has started, and again when it finishes, for its last steps. A finished
  // job's steps don't change, so they're kept.
  const stepsQuery = useQuery({
    queryKey: ["job-steps", job.id, done],
    queryFn: () => getJobSteps(job.id),
    enabled: started,
    staleTime: done ? Infinity : REFRESH_MS,
    placeholderData: keepPreviousData,
  });

  // Undefined while loading; null when GitHub has no steps for the job.
  const steps = stepsQuery.data;
  const failed = stepsQuery.isError && steps === undefined;
  useLiveRefresh(() => stepsQuery.refetch(), {
    intervalMs: REFRESH_MS,
    enabled: started && !done && !authDisabled,
  });

  const wait = waitOf(job, now);
  const logUrl = jobUrl({ ...header, runId: ids.runId, id: job.id });
  const workflow = header.workflow ?? "Unnamed workflow";

  const performance = {
    repo: ids.repositoryId,
    workflow: header.workflow ?? undefined,
    job: job.name,
  };

  return (
    <>
      <header className="grid gap-1 pr-8">
        <nav aria-label="Run" className="flex min-w-0 items-center gap-1 text-sm">
          <RunLink
            run={ids}
            className="truncate text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            {header.title ? `${workflow}: ${header.title}` : workflow}
          </RunLink>
        </nav>
        <SheetTitle className="flex items-start gap-2">
          <JobStatus job={job} running={running} className="mt-0.5 size-[18px]" />
          <span className="min-w-0 break-words">{job.name}</span>
        </SheetTitle>
        <SheetDescription className="flex flex-wrap items-center gap-x-2.5 pl-[26px]">
          <span>
            {header.repository}
            <PublicRepoMark repository={header.repository} />
          </span>
          <CommitBy
            actor={header.actor}
            agent={header.agent}
            sha={header.sha}
            repository={header.repository}
          />
        </SheetDescription>
      </header>

      <Facts
        items={[
          ["Started", job.startedAt === null ? "Not yet" : timeAgo(job.startedAt)],
          [
            "Runs on",
            job.environment ? (
              <RunnerLink
                runner={runnerOf(job.environment)}
                className="inline-flex min-w-0 items-center gap-2"
              >
                <span className="truncate">{runnerOf(job.environment).label}</span>
              </RunnerLink>
            ) : (
              "No runner took it"
            ),
          ],
          [
            "Waited",
            <span key="waited" className={cn(isLongWait(wait) && "font-semibold text-run")}>
              {elapsed(wait)}
            </span>,
          ],
          ["Ran", <RanCell key="ran" job={job} now={now} />],
        ]}
      />

      {job.conclusion === "timed_out" && <TimedOut job={job} now={now} />}
      {isFailure(job.conclusion) && (
        <JobFailureSection key={job.id} jobId={job.id} logUrl={logUrl} />
      )}

      <section className="grid gap-2">
        <h3 className="text-sm font-medium">Steps</h3>
        {failed ? (
          <p className="text-sm text-muted-foreground">Couldn't load the steps from GitHub.</p>
        ) : !started ? (
          <p className="text-sm text-muted-foreground">
            Steps show once a runner picks the job up.
          </p>
        ) : steps === undefined ? (
          <StepsPlaceholder />
        ) : steps === null || steps.length === 0 ? (
          <p className="text-sm text-muted-foreground">GitHub has no steps for this job.</p>
        ) : (
          <Steps steps={steps} job={job} now={now} />
        )}
      </section>

      <Links>
        <ExternalLink href={logUrl}>Open on GitHub</ExternalLink>
        <Link to="/performance" search={performance} className={LINK}>
          Usual times for this job
          <ChevronRightIcon aria-hidden className="size-3.5" />
        </Link>
      </Links>
    </>
  );
}

/**
 * Each step with a bar where it fell in the job: its start and length against the job's whole run,
 * so the slow steps stand out.
 */
function Steps({ steps, job, now }: { steps: JobStep[]; job: RunJob; now: number }) {
  const start = job.startedAt ?? steps[0]?.startedAt ?? now;
  const end = Math.max(job.completedAt ?? now, start + 1);
  const span = end - start;

  return (
    <ol className="divide-y rounded-lg border text-sm tabular-nums">
      {steps.map((step) => {
        const from = step.startedAt;
        const to = step.completedAt ?? (step.status === "in_progress" ? now : null);
        const ms = from === null || to === null ? null : to - from;
        const left = from === null ? 0 : Math.min(Math.max((from - start) / span, 0), 1);
        const width = ms === null ? 0 : Math.min(ms / span, 1 - left);

        return (
          <li
            key={step.number}
            className="grid grid-cols-[auto_minmax(0,1fr)_3.5rem] items-center gap-x-3 px-3 py-2 sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,35%)_3.5rem]"
          >
            <StatusIcon status={step.status} conclusion={step.conclusion} className="size-4" />
            <span className="truncate" title={step.name}>
              {step.name}
            </span>
            <span aria-hidden className="relative hidden h-1.5 rounded-full bg-secondary sm:block">
              {ms !== null && (
                <span
                  className={cn(
                    "absolute inset-y-0 min-w-0.5 rounded-full",
                    isFailure(step.conclusion) ? "bg-destructive" : "bg-muted-foreground/60",
                  )}
                  style={{ left: `${left * 100}%`, width: `${width * 100}%` }}
                />
              )}
            </span>
            <span className="text-right text-muted-foreground">
              {step.conclusion === "skipped" ? "" : elapsed(ms)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

const NOTE = "flex items-start gap-2 text-sm [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0";

/** Why a finished run ended early: a job ran out of time, or a newer run took its place. */
function EndedEarly({
  ids,
  run,
  jobs,
  now,
}: {
  ids: RunIds;
  run: Run | undefined;
  jobs: RunJob[];
  now: number;
}) {
  const timedOut = jobs.filter((job) => job.conclusion === "timed_out");

  if (timedOut[0]) return <TimedOut job={timedOut[0]} others={timedOut.length - 1} now={now} />;

  if (!run?.supersededBy) return null;

  return (
    <p className={NOTE}>
      <CircleSlashIcon aria-hidden className="text-muted-foreground" />
      <span>
        Cancelled when a newer run started{run.branch ? ` on ${run.branch}` : ""}.{" "}
        <RunLink
          run={{ ...ids, ...run.supersededBy }}
          className="underline underline-offset-4 hover:text-foreground"
        >
          Open the newer run
        </RunLink>
      </span>
    </p>
  );
}

/** A job that hit its `timeout-minutes`, and when: GitHub ends it as soon as time is up. */
function TimedOut({ job, others = 0, now }: { job: RunJob; others?: number; now: number }) {
  const minutes = Math.round((ranOf(job, now) ?? 0) / 60_000);

  return (
    <p className={NOTE}>
      <TimerOffIcon aria-hidden className="text-destructive" />
      <span>
        {others
          ? `${others + 1} jobs ran out of time, their timeout-minutes limit.`
          : `${job.name} ran out of time at ${minutes} min, its timeout-minutes limit.`}
      </span>
    </p>
  );
}

function JobStatus({
  job,
  running,
  className = "size-4",
}: {
  job: RunJob;
  running: boolean;
  className?: string;
}) {
  // A job left unfinished in a run that has ended never said how it went.
  const stale = job.status !== "completed" && !running;

  return (
    <StatusIcon
      status={stale ? "completed" : job.status}
      conclusion={stale ? "unknown" : job.conclusion}
      className={className}
    />
  );
}

// Four facts, each column as wide as its value, with the second (the long one) taking what's left.
// `className` sets other columns.
export function Facts({ items, className }: { items: [string, ReactNode][]; className?: string }) {
  return (
    <dl
      className={cn(
        "grid grid-cols-2 gap-x-6 gap-y-3 rounded-lg border px-4 py-3 text-sm sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]",
        className,
      )}
    >
      {items.map(([term, value]) => (
        <div key={term} className="grid min-w-0 gap-0.5">
          <dt className="text-xs text-muted-foreground">{term}</dt>
          <dd className="min-w-0 break-words tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export const LINK = "inline-flex items-center gap-1 font-medium text-foreground hover:underline";

export function Links({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">{children}</div>;
}

/** A link that opens in a new tab, in LINK's style with an arrow out. */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={LINK}>
      {children}
      <ExternalLinkIcon aria-hidden className="size-3.5" />
    </a>
  );
}

/** Holds the space of the jobs table while a run's jobs load. */
function JobsPlaceholder({ rows }: { rows: number }) {
  return (
    <div aria-busy aria-label="Loading jobs" className="grid gap-6">
      {UNTITLED}
      <div className="grid gap-2 pr-8">
        <span className="h-5 w-64 max-w-full rounded-sm bg-secondary" />
        <span className="h-3 w-40 rounded-sm bg-secondary" />
      </div>
      <div className="h-14 rounded-lg border" />
      <div className="grid rounded-lg border">
        {Array.from({ length: rows + 1 }, (_, index) => (
          <div key={index} className="flex h-10 items-center gap-4 px-3">
            <span className="h-3 w-40 max-w-[40%] rounded-sm bg-secondary" />
            <span className="h-3 w-32 max-w-[30%] rounded-sm bg-secondary" />
          </div>
        ))}
      </div>
    </div>
  );
}

function StepsPlaceholder() {
  return (
    <div aria-busy aria-label="Loading steps" className="grid rounded-lg border">
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="flex h-9 items-center gap-4 px-3">
          <span className="h-3 w-48 max-w-[50%] rounded-sm bg-secondary" />
        </div>
      ))}
    </div>
  );
}
