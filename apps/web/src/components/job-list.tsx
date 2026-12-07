import { getRouteApi } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { memo, useMemo } from "react";
import {
  GroupingSelect,
  GroupSummary,
  useGrouped,
  useOpenGroups,
} from "@/components/group-summary";
import { DurationChart, jobPoints } from "@/components/duration-chart";
import { SectionBoundary } from "@/components/error-boundary";
import { TimeRangePicker } from "@/components/range-picker";
import { CommitBy } from "@/components/commit";
import { RunFilterBar } from "@/components/run-filters";
import { parseRunFilters } from "@kinhin-relay/api-types";
import { RunLink } from "@/components/run-sheet";
import { RunnerLink, type RunnerRef } from "@/components/runner-link";
import {
  createCellContext,
  DataTable,
  dataTableColumns,
  type DataTableRow,
} from "@/components/ui/data-table";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { usePageReport } from "@/lib/query";
import { timeAgo } from "@/lib/activity";
import { dayHeading } from "@/lib/time-zone";
import { formatMemory } from "@/lib/device";
import { type BranchGroup, groupByBranch, pinDefaultBranch } from "@/lib/branch-groups";
import {
  HISTORY_DEFAULT_RANGE,
  HISTORY_RANGES,
  type HistoryJob,
  isFailure,
  type JobsReport,
  isLongWait,
  jobsQuery,
  jobUrl,
  priorJobsQuery,
  type Result,
  resultOf,
} from "@/lib/runs";
import { type ExportColumn, isoTime, seconds } from "@/lib/table-export";
import { rangeSearch, unlessDefault, useSetSearch } from "@/lib/search-params";
import { rangePhrase, trendPhrase } from "@/lib/time-range";
import { cn, elapsed, percent } from "@/lib/utils";
import type { HistorySearch } from "@/routes/_authed/_workspace/history";
import { PublicRepoMark } from "@/components/public-repo";

const ranges = rangeSearch(HISTORY_RANGES, HISTORY_DEFAULT_RANGE);

// The range and filters live in the History page's URL.
const history = getRouteApi("/_authed/_workspace/history");

type ResultFilter = "all" | Result;

/**
 * A job with what its row shows worked out once. With `group`, a pull request or branch's summary
 * holding its runs; with `runHead`, a run's line holding its jobs. Either takes its newest job's
 * fields, so it sorts by them.
 */
type Row = HistoryJob & {
  env: RunnerRef;
  runner: string;
  waitMs: number | null;
  runMs: number;
  group?: BranchGroup<Row>;
  runHead?: true;
  /** On a run line: someone other than the group's newest author started it. */
  byline?: boolean;
  subRows?: Row[];
};

/**
 * A summary row per pull request or branch, main first, holding a line per run that holds its
 * jobs, so a run's workflow and commit show once. A branch with one job lists it on its own.
 */
function groupRows(rows: Row[]): Row[] {
  return pinDefaultBranch(groupByBranch(rows)).map((group) => {
    if (group.items.length === 1) return group.items[0]!;
    const runs = new Map<string, Row[]>();

    for (const job of group.items) {
      const key = `${job.runId}:${job.runAttempt}`;
      const jobs = runs.get(key);

      if (jobs) jobs.push(job);
      else runs.set(key, [job]);
    }

    // A PR's runs nearly all come from one person, so a run line names only someone else.
    const author = group.items[0]!.actor;

    const subRows = [...runs.values()].map((jobs): Row => ({
      ...jobs[0]!,
      runHead: true,
      byline: jobs[0]!.actor !== author,
      subRows: jobs,
    }));

    return { ...group.items[0]!, group, subRows };
  });
}

function groupedRowClass(
  row: DataTableRow<Row>,
  around: { previous?: DataTableRow<Row>; next?: DataTableRow<Row> },
) {
  if (row.original.group) return "[&>td]:py-3";

  if (row.depth === 0) return undefined;
  // A group's rows run together; a border only closes the group.
  const endsGroup = !around.next || around.next.depth === 0;

  return cn(
    "bg-secondary/20 hover:bg-secondary/30",
    row.original.runHead
      ? "[&>td]:pt-2.5 [&>td]:pb-0.5 [&>td]:pl-12 hover:bg-secondary/20"
      : "[&>td:first-child]:pl-16",
    !endsGroup && "border-b-0",
  );
}

// Day headings go by when a job finished, as the list is ordered.
const daySection = (row: Row) => dayHeading(row.completedAt);

function rowId(row: Row) {
  if (row.group) return `group:${row.group.key}`;

  if (row.runHead) return `run:${row.runId}:${row.runAttempt}`;

  return String(row.id);
}

const [ListContext, useListContext] = createCellContext<{ showRepository: boolean }>("Jobs");

// A job's export: what ran where, how long it waited and ran in seconds, and where it came from.
const EXPORT_COLUMNS: ExportColumn<Row>[] = [
  { header: "Repo", value: (job) => job.repository },
  { header: "Workflow", value: (job) => job.workflow },
  { header: "Job", value: (job) => job.name },
  { header: "Ran on", value: (job) => job.runner },
  { header: "Result", value: (job) => job.conclusion },
  { header: "Wait (s)", value: (job) => seconds(job.waitMs) },
  { header: "Run (s)", value: (job) => seconds(job.runMs) },
  { header: "Finished", value: (job) => isoTime(job.completedAt) },
  { header: "Branch", value: (job) => job.branch },
  { header: "Pull request", value: (job) => job.pullRequest },
  { header: "Commit", value: (job) => job.sha },
  { header: "Started by", value: (job) => job.actor },
  { header: "CPU p95", value: (job) => job.usage?.cpuP95 },
  { header: "Memory p95 (MB)", value: (job) => job.usage?.memoryP95Mb },
  { header: "URL", value: jobUrl },
];

const column = dataTableColumns<Row>();

const columns = column.columns([
  // Job and workflow together, so search finds either.
  column.accessor((job) => `${job.name} ${job.workflow ?? ""}`, {
    id: "job",
    header: "Job",
    sortFn: "text",
    meta: { className: "max-w-80" },
    cell: ({ row }) => <JobCell job={row.original} inRun={row.depth > 1} />,
  }),
  column.accessor("runner", {
    header: "Ran on",
    sortFn: "text",
    // Phones show the runner under the job's name instead.
    meta: { className: "whitespace-nowrap", hideOnPhone: true },
    cell: ({ row: { original: job } }) => (
      <RunnerLink runner={job.env} className="inline-flex items-center gap-2" />
    ),
  }),
  column.accessor((job) => job.waitMs ?? undefined, {
    id: "wait",
    header: "Wait",
    sortFn: "basic",
    sortDescFirst: true,
    enableGlobalFilter: false,
    meta: {
      align: "end",
      hideOnPhone: true,
      info: <p>How long the job waited from queued until a runner picked it up.</p>,
    },
    cell: ({ row: { original: job } }) => (
      <span className={cn(isLongWait(job.waitMs) && "font-semibold text-run")}>
        {elapsed(job.waitMs)}
      </span>
    ),
  }),
  column.accessor("runMs", {
    header: "Run",
    sortFn: "basic",
    sortDescFirst: true,
    enableGlobalFilter: false,
    meta: { align: "end", className: "font-semibold whitespace-nowrap" },
    cell: ({ getValue }) => elapsed(getValue()),
  }),
  column.accessor((job) => job.conclusion ?? "", {
    id: "result",
    header: "Result",
    sortFn: "text",
    enableGlobalFilter: false,
    meta: { hideOnPhone: true },
    cell: ({ row }) => <ConclusionText conclusion={row.original.conclusion} />,
  }),
  column.accessor("completedAt", {
    header: "Finished",
    sortFn: "basic",
    sortDescFirst: true,
    enableGlobalFilter: false,
    meta: { align: "end", hideOnPhone: true, className: "whitespace-nowrap text-muted-foreground" },
    cell: ({ getValue }) => timeAgo(getValue()),
  }),
]);

// Shown when some job in the list reported what it used.
const usageColumn = (
  id: string,
  header: string,
  info: string,
  field: "cpuP95" | "memoryP95Mb",
  format: (value: number) => string,
) =>
  column.accessor((job) => job.usage?.[field], {
    id,
    header,
    sortFn: "basic",
    sortDescFirst: true,
    enableGlobalFilter: false,
    meta: { align: "end", hideOnPhone: true, info: <p>{info}</p> },
    cell: ({ getValue }) => {
      const value = getValue();

      return value === undefined ? "—" : format(value);
    },
  });

const usageColumns = column.columns([
  usageColumn(
    "cpu",
    "CPU",
    "The p95 of the job's CPU use, as a share of its runner's cores.",
    "cpuP95",
    percent,
  ),
  usageColumn("memory", "Memory", "The p95 of the job's memory use.", "memoryP95Mb", formatMemory),
]);

// Between Run and Result.
const result = columns.findIndex((def) => def.id === "result");
const columnsWithUsage = [...columns.slice(0, result), ...usageColumns, ...columns.slice(result)];

/** A job's name over its workflow and commit; under its run's line, the name alone. */
function JobCell({ job, inRun }: { job: Row; inRun: boolean }) {
  const { showRepository } = useListContext();

  return (
    <>
      <RunLink
        run={job}
        job={job.id}
        className="font-medium break-words underline-offset-4 hover:underline"
      >
        {job.name}
      </RunLink>
      {!inRun && (
        <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 text-xs text-muted-foreground sm:flex-nowrap">
          <span className="truncate">
            <RunLink run={job} className="underline-offset-4 hover:text-foreground hover:underline">
              {job.workflow ?? "Unnamed workflow"}
            </RunLink>
            {showRepository && (
              <>
                {` · ${job.repository}`}
                <PublicRepoMark repository={job.repository} />
              </>
            )}
          </span>
          <CommitBy actor={job.actor} agent={job.agent} sha={job.sha} repository={job.repository} />
        </span>
      )}
      {/* Phones leave out the Ran on and Result columns, so the runner and any result that
          isn't success go here. */}
      <span className="mt-0.5 flex flex-wrap items-center gap-x-2.5 text-xs sm:hidden">
        <RunnerLink
          runner={job.env}
          className="inline-flex items-center gap-1.5"
          markClassName="size-3.5"
        />
        {job.conclusion !== "success" && <ConclusionText conclusion={job.conclusion} />}
      </span>
    </>
  );
}

/** A run's line inside its group: its workflow, commit, who started it if not the usual, and when. */
function RunHeading({ job }: { job: Row }) {
  return (
    <span className="flex min-w-0 items-center gap-x-2.5 text-xs text-muted-foreground">
      <RunLink
        run={job}
        className="shrink-0 font-medium text-foreground underline-offset-4 hover:underline"
      >
        {job.workflow ?? "Unnamed workflow"}
      </RunLink>
      <CommitBy
        actor={job.byline ? job.actor : null}
        agent={job.agent}
        sha={job.sha}
        repository={job.repository}
      />
      <span className="shrink-0">{timeAgo(job.completedAt)}</span>
    </span>
  );
}

/** A finished job's result, colored: green success, red failure, grey anything else. */
function ConclusionText({ conclusion }: { conclusion: string | null }) {
  return (
    <span
      className={cn(
        "capitalize",
        conclusion === "success"
          ? "text-go"
          : isFailure(conclusion)
            ? "text-destructive"
            : "text-muted-foreground",
      )}
    >
      {(conclusion ?? "done").replace("_", " ")}
    </span>
  );
}

/**
 * Every job a runner finished, newest first: the History page's Jobs view. Memoized, so opening a
 * job's panel doesn't re-render the table.
 */
export const JobList = memo(function JobList({ report: first }: { report: JobsReport }) {
  const range = history.useSearch({ select: ranges.rangeOf });
  const repository = history.useSearch({ select: (search) => search.repo ?? "all" });

  const result = history.useSearch({
    select: (search): ResultFilter =>
      search.result === undefined || search.result === "running" ? "all" : search.result,
  });

  const query = history.useSearch({ select: (search) => search.q ?? "" });
  const chart = history.useSearch({ select: (search) => search.chart });
  const [grouping, setGrouping] = useGrouped();
  const [opened, toggleGroup] = useOpenGroups();
  const setSearch = useSetSearch<HistorySearch>();
  const search = history.useSearch();
  const filters = useMemo(() => parseRunFilters(search), [search]);
  const { report } = usePageReport(jobsQuery(range, filters), first);

  const repositories = useMemo(
    () => [...new Set(report.jobs.map((job) => job.repository))].sort(),
    [report],
  );

  const rows = useMemo(() => {
    const environments = new Map(report.environments.map((env) => [env.key, env]));

    return report.jobs.map((job): Row => {
      const env = environments.get(job.environment) ?? {
        key: job.environment,
        label: job.environment,
      };

      return {
        ...job,
        env,
        runner: env.label,
        waitMs: job.queuedAt === null ? null : job.startedAt - job.queuedAt,
        runMs: job.completedAt - job.startedAt,
      };
    });
  }, [report]);

  const inRepo = useMemo(
    () => rows.filter((job) => repository === "all" || job.repository === repository),
    [rows, repository],
  );

  const shown = useMemo(
    () => (result === "all" ? inRepo : inRepo.filter((job) => resultOf(job.conclusion) === result)),
    [inRepo, result],
  );

  const setResult = (next: ResultFilter) => setSearch({ result: unlessDefault(next, "all") });
  // The prior stretch's jobs, for the chart's change, in the same repo. A capped list isn't the
  // whole stretch, so it has none.
  const prior = useQuery({ ...priorJobsQuery(range, filters), enabled: !report.truncated }).data;

  const priorPoints = useMemo(
    () =>
      prior?.jobs &&
      jobPoints(prior.jobs.filter((job) => repository === "all" || job.repository === repository)),
    [prior, repository],
  );

  // A search looks for jobs, so it lists them on their own.
  const grouped = grouping && !query.trim();
  const tableRows = useMemo(() => (grouped ? groupRows(shown) : shown), [grouped, shown]);

  const expanded = useMemo(
    () =>
      Object.fromEntries(
        // Open groups, and every run line in them: a run's jobs show whenever its group does.
        tableRows.flatMap((row) =>
          row.group && opened.has(row.group.key)
            ? [[rowId(row), true], ...(row.subRows ?? []).map((run) => [rowId(run), true])]
            : [],
        ),
      ),
    [tableRows, opened],
  );

  const chartPoints = useMemo(() => jobPoints(inRepo), [inRepo]);
  const hasUsage = useMemo(() => shown.some((job) => job.usage), [shown]);
  const showRepository = repository === "all" && repositories.length > 1;
  const context = useMemo(() => ({ showRepository }), [showRepository]);

  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <TimeRangePicker
          {...HISTORY_RANGES}
          value={range}
          onChange={(next) => setSearch(ranges.toSearch(next))}
        />
        {repositories.length > 1 && (
          <Select
            value={repository}
            onValueChange={(next) => setSearch({ repo: unlessDefault(next, "all") })}
          >
            <SelectTrigger size="sm" aria-label="Repo">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All repos</SelectItem>
              {repositories.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <RunFilterBar range={range} value={filters} onChange={setSearch} />
        <Select value={result} onValueChange={(next) => setResult(next as ResultFilter)}>
          <SelectTrigger size="sm" aria-label="Result">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any result</SelectItem>
            <SelectItem value="success">Succeeded</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
            <SelectItem value="cancelled">Cancelled</SelectItem>
          </SelectContent>
        </Select>
        <Input
          type="search"
          value={query}
          onChange={(event) => setSearch({ q: event.target.value || undefined })}
          placeholder="Search jobs"
          aria-label="Search jobs"
          className="h-8 w-48"
        />
        <GroupingSelect
          grouped={grouping}
          onChange={setGrouping}
          noun="job"
          className="sm:ml-auto"
        />
      </div>
      {report.jobs.length === 0 ? (
        <p className="rounded-xl border bg-card px-4 py-6 text-sm text-muted-foreground">
          No finished jobs in {rangePhrase(range)}. Jobs show up here once the GitHub App sees them
          run in a connected repo.
        </p>
      ) : (
        <>
          <SectionBoundary>
            <DurationChart
              points={chartPoints}
              range={range}
              noun="job"
              group={chart}
              onGroup={(next) => setSearch({ chart: next })}
              groupLabel="Job"
              result={result === "all" ? undefined : result}
              onResult={(next) => setResult(next ?? "all")}
              prior={
                prior !== null && !prior?.truncated
                  ? { points: priorPoints, phrase: trendPhrase(range) }
                  : null
              }
              capped={report.truncated ? report.jobs.length : undefined}
            />
          </SectionBoundary>
          <SectionBoundary>
            <ListContext value={context}>
              <DataTable
                columns={hasUsage ? columnsWithUsage : columns}
                data={tableRows}
                getRowId={rowId}
                getSubRows={(row) => row.subRows}
                exportAs={{ name: "jobs", columns: EXPORT_COLUMNS }}
                expanded={grouped ? expanded : undefined}
                rowClassName={groupedRowClass}
                fullRow={(row) => {
                  if (row.runHead) return <RunHeading job={row} />;
                  const group = row.group;

                  if (!group) return null;

                  return (
                    <GroupSummary
                      group={group}
                      noun="job"
                      showRepository={showRepository}
                      updatedAt={group.items[0]!.completedAt}
                      ciMs={group.items.reduce((sum, job) => sum + job.runMs, 0)}
                      open={opened.has(group.key)}
                      onToggle={toggleGroup}
                    />
                  );
                }}
                sectionOf={grouped ? undefined : daySection}
                search={query.trim()}
                rowHeight={53}
                empty="No jobs match these filters."
              />
            </ListContext>
          </SectionBoundary>
        </>
      )}
      {report.truncated && (
        <p className="text-xs text-muted-foreground">
          Only the newest {report.jobs.length} jobs are shown.
        </p>
      )}
    </div>
  );
});
