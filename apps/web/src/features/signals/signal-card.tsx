// The Signals page as checks: a summary per area, the signals that turned something up (each
// opening into a table of where), and the ones that passed.
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowUpRightIcon, CheckIcon, ChevronRightIcon } from "lucide-react";
import { type MouseEvent, type ReactNode, useState } from "react";
import { Count } from "@/components/count";
import { ExternalLink, LINK } from "@/components/run-sheet";
import { toggleKey } from "@/components/group-summary";
import { RunnerLabels } from "@/components/runner-labels";
import { RunnerLink } from "@/components/runner-link";
import { PublicRepoMark } from "@/components/public-repo";
import { SECTION_HEADING } from "@/components/ui/data-table";
import {
  PHONE_HIDDEN,
  Table,
  TableBody,
  TableCell,
  TableFullCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  AREAS,
  type Signal,
  type SignalArea,
  type SignalId,
  type SignalRow,
  type SignalTrend,
  SIGNAL_COPY,
  type SignalsReport,
} from "@/lib/signals";
import { useSetSearch } from "@/lib/search-params";
import { money } from "@/lib/usage";
import { rangePhrase, resolveRange, type TimeRange, trendPhrase } from "@/lib/time-range";
import { shortDate } from "@/lib/time-zone";
import { cn, count, niceMax } from "@/lib/utils";
import { docsAnchor, type Search } from "@/features/signals/search";

/** Whether the page covers more than one repo; with one, rows leave the repo out. */
export function spansRepos(report: SignalsReport) {
  const repos = new Set([
    ...report.signals.flatMap((signal) => signal.rows.map((row) => row.repository)),
    ...report.breakdown.repository.rows.map((row) => row.name),
  ]);

  return repos.size > 1;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

// The filter's minutes per day, with the range before as a dashed line behind them.
export function Trend({ trend, range }: { trend: SignalTrend; range: TimeRange }) {
  const prior = trendPhrase(range);
  const now = sum(trend.minutes);
  const before = trend.previous ? sum(trend.previous) : null;
  let change: string;

  if (before === null) change = "Nothing earlier to compare with.";
  else if (before === 0) change = `None in ${prior}.`;
  else {
    const pct = Math.round(((now - before) / before) * 100);
    change =
      Math.abs(pct) < 5
        ? `About the same as ${prior}.`
        : `${Math.abs(pct)}% ${pct > 0 ? "more" : "less"} than ${prior}.`;
  }

  const width = 100;
  const height = 48;
  const top = niceMax(Math.max(...trend.minutes, ...(trend.previous ?? [])));

  const line = (values: number[]) =>
    values
      .map((value, index) => {
        const x = values.length > 1 ? (index / (values.length - 1)) * width : width / 2;

        return `${x.toFixed(2)},${(height - (value / top) * height).toFixed(2)}`;
      })
      .join(" ");

  const today = Date.now();
  const { from, to } = resolveRange(range, today);

  return (
    <div className="grid gap-2">
      <p className="text-sm">
        <span className="font-medium">{count(now)} minutes</span>{" "}
        <span className="text-muted-foreground">{change}</span>
      </p>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Minutes per day over ${rangePhrase(range)}`}
        className="h-14 w-full overflow-visible"
      >
        {trend.previous && (
          <polyline
            points={line(trend.previous)}
            fill="none"
            vectorEffect="non-scaling-stroke"
            strokeDasharray="3 3"
            className="stroke-muted-foreground/50"
            strokeWidth={1.25}
          />
        )}
        <polyline
          points={`0,${height} ${line(trend.minutes)} ${width},${height}`}
          className="fill-primary/10"
          stroke="none"
        />
        <polyline
          points={line(trend.minutes)}
          fill="none"
          vectorEffect="non-scaling-stroke"
          className="stroke-primary"
          strokeWidth={1.75}
          strokeLinejoin="round"
        />
      </svg>
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>{shortDate(from)}</span>
        {trend.previous && (
          <span className="inline-flex items-center gap-1.5">
            <svg aria-hidden viewBox="0 0 16 2" className="h-0.5 w-4 overflow-visible">
              <line
                x1="0"
                y1="1"
                x2="16"
                y2="1"
                strokeDasharray="3 3"
                className="stroke-muted-foreground"
              />
            </svg>
            {prior.charAt(0).toUpperCase() + prior.slice(1)}
          </span>
        )}
        <span>{to === today ? "Today" : shortDate(to - 1)}</span>
      </div>
    </div>
  );
}

// A section's heading, with a quiet note beside it and an aside on the right.
export function Section({
  title,
  note,
  aside,
  children,
}: {
  title: string;
  note?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-4 border-t pt-6">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex items-baseline gap-2.5">
          <h2 className="text-lg font-semibold">{title}</h2>
          {note && <span className="text-muted-foreground tabular-nums">{note}</span>}
        </div>
        {aside}
      </div>
      {children}
    </div>
  );
}

const ALL_SIGNALS = Object.keys(SIGNAL_COPY) as SignalId[];
const AREA_IDS = Object.keys(AREAS) as SignalArea[];

/** Each area's signals, the ones that turned something up first, and the ones that didn't. */
function checks(report: SignalsReport, area: SignalArea) {
  const found = report.signals.filter((signal) => signal.area === area);
  const shown = new Set(found.map((signal) => signal.id));
  const passed = ALL_SIGNALS.filter((id) => SIGNAL_COPY[id].area === area && !shown.has(id));

  return { found, passed };
}

// One tile per area: how many of its checks passed, with a bar segment per check.
export function SignalSummary({ report }: { report: SignalsReport }) {
  return (
    <div className="grid rounded-xl border bg-card max-sm:divide-y sm:grid-cols-3 sm:divide-x">
      {AREA_IDS.map((area) => {
        const { found, passed } = checks(report, area);
        const total = found.length + passed.length;

        return (
          <div key={area} className="grid gap-1 px-4 py-3.5">
            <div className="flex items-baseline justify-between gap-3">
              <h2 className="font-medium">{AREAS[area].title}</h2>
              {area === "cost" && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {money(report.totals.cost)} across {count(report.totals.minutes)} minutes
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              {passed.length} of {total} passed
              {found.length > 0 && ` · ${found.length} to look at`}
            </p>
            <div aria-hidden className="mt-2 flex gap-1">
              {Array.from({ length: total }, (_, index) => (
                <span
                  key={index}
                  className={cn(
                    "h-1 flex-1 rounded-full",
                    index < found.length ? "bg-run" : "bg-primary",
                  )}
                />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// The signals that turned something up, the most time first, each opening into its table. The
// first starts open.
export function FindingsSection({
  report,
  manyRepos,
}: {
  report: SignalsReport;
  manyRepos: boolean;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(report.signals.slice(0, 1).map((s) => s.id)),
  );

  if (report.signals.length === 0) return null;

  return (
    <Section title="To look at" note={report.signals.length}>
      <div className="divide-y">
        {report.signals.map((signal) => (
          <Finding
            key={signal.id}
            signal={signal}
            manyRepos={manyRepos}
            open={open.has(signal.id)}
            onToggle={() => setOpen((keys) => toggleKey(keys, signal.id))}
          />
        ))}
      </div>
    </Section>
  );
}

function Finding({
  signal,
  manyRepos,
  open,
  onToggle,
}: {
  signal: Signal;
  manyRepos: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const copy = SIGNAL_COPY[signal.id];
  // Runner signals name the runner or labels most of their jobs asked for.
  const top = signal.rows[0];
  const where = top?.runnerName ?? (top?.labels && <RunnerLabels labels={top.labels} />);

  return (
    <div className="grid gap-4 py-4 first:pt-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="group grid grid-cols-[auto_1fr] gap-x-3 text-left sm:grid-cols-[auto_1fr_auto]"
      >
        <span aria-hidden className="mt-2 size-2 rounded-full bg-run" />
        <span className="grid gap-0.5">
          <h3 className="text-[15px] font-medium group-hover:underline">{copy.title}</h3>
          <span className="text-sm text-muted-foreground">
            {copy.found(signal.count)}
            {where && (
              <>
                {" "}
                {signal.rows.length > 1 ? "Most on" : "All on"} {where}.
              </>
            )}
          </span>
        </span>
        <span className="col-start-2 mt-1 text-sm tabular-nums sm:col-start-3 sm:mt-0 sm:text-right">
          {count(signal.minutes)}{" "}
          <span className="text-muted-foreground">{copy.minutes.toLowerCase()}</span>
          {copy.spend !== false && signal.cost > 0 && ` · ${money(signal.cost)}`}
        </span>
      </button>
      {open && (
        <div className="grid gap-3 sm:pl-5">
          <p className="max-w-2xl text-sm text-muted-foreground">
            {copy.about}{" "}
            <ExternalLink href={docsAnchor(copy.title)}>How it's worked out</ExternalLink>
          </p>
          <SignalTable signal={signal} manyRepos={manyRepos} />
          <SignalLinks id={signal.id} />
        </div>
      )}
    </div>
  );
}

// The checks that turned nothing up, by area, each with what it looked for.
export function PassedSection({ report }: { report: SignalsReport }) {
  const byArea = AREA_IDS.map((area) => [area, checks(report, area).passed] as const);
  const passed = byArea.reduce((total, [, ids]) => total + ids.length, 0);

  if (passed === 0) return null;

  return (
    <Section title="Passed" note={`${passed} of ${ALL_SIGNALS.length}`}>
      <div className="grid gap-x-7 gap-y-5 sm:grid-cols-3">
        {byArea.map(([area, ids]) => (
          <div key={area}>
            <h3 className="border-b pb-1.5 text-sm text-muted-foreground">{AREAS[area].title}</h3>
            {ids.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">Every check turned something up.</p>
            ) : (
              <ul className="divide-y">
                {ids.map((id) => (
                  <li key={id} className="flex gap-2.5 py-2.5">
                    <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
                    <div>
                      <p className="text-sm">{SIGNAL_COPY[id].title}</p>
                      <p className="text-xs text-muted-foreground">{SIGNAL_COPY[id].passed}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    </Section>
  );
}

// Where to go next for a signal: the fix in Kinhin Relay first, GitHub's docs second.
export function SignalLinks({ id }: { id: SignalId }) {
  const { action, docs } = SIGNAL_COPY[id];

  if (!action && !docs) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
      {action &&
        (action.href.startsWith("/") ? (
          <Link to={action.href} className={LINK}>
            {action.label}
          </Link>
        ) : (
          <a href={action.href} className={LINK}>
            {action.label}
          </a>
        ))}
      {docs && (
        <a
          href={docs}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
        >
          Learn more in the GitHub docs
          <ArrowUpRightIcon aria-hidden className="size-3.5" />
        </a>
      )}
    </div>
  );
}

/** Rows split by repo, in the order each repo first shows up (the most time first). */
function byRepo(rows: SignalRow[]) {
  const groups = new Map<string, SignalRow[]>();

  for (const row of rows) groups.set(row.repository, [...(groups.get(row.repository) ?? []), row]);

  return [...groups];
}

// A signal's rows, each opening the runs behind it.
function SignalTable({ signal, manyRepos }: { signal: Signal; manyRepos: boolean }) {
  const copy = SIGNAL_COPY[signal.id];
  const navigate = useNavigate();
  const setSearch = useSetSearch<Search>();

  // A panel, so the back button closes it.
  const openRuns = (row: SignalRow) =>
    void navigate({
      to: ".",
      search: ((prev: Search) => ({
        ...prev,
        signal: signal.id,
        in: row.repository,
        subject: row.subject,
      })) as never,
      resetScroll: false,
    });

  // Signals that cost time but no money keep the column, empty, so columns line up down the page.
  const spend = copy.spend !== false;

  // Fixed columns, so every signal's numbers line up down the page. Phones leave out spend.
  return (
    <Table className="table-fixed">
      <TableHeader>
        <TableRow>
          <TableHead>{copy.subject}</TableHead>
          <TableHead className={cn(FIGURE_HEAD, "sm:w-36")}>{copy.count}</TableHead>
          <TableHead className={cn(FIGURE_HEAD, "sm:w-36")}>{copy.minutes}</TableHead>
          <TableHead className={cn(FIGURE_HEAD, PHONE_HIDDEN)}>{spend && "Spend"}</TableHead>
          <TableHead className="w-9">
            <span className="sr-only">Runs</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      {/* With more than one repo on the page, each repo heads its own rows; its name narrows
            the page to it. */}
      {byRepo(signal.rows).map(([repository, rows]) => (
        <TableBody key={repository}>
          {manyRepos && (
            <TableRow className="hover:bg-transparent">
              <TableFullCell span={SPAN} className={SECTION_HEADING}>
                <button
                  type="button"
                  onClick={() => setSearch({ repo: repository })}
                  className="max-w-full truncate text-left hover:text-foreground hover:underline"
                >
                  {repository}
                </button>
                <PublicRepoMark repository={repository} />
              </TableFullCell>
            </TableRow>
          )}
          {rows.map((row) => (
            <TableRow
              key={row.subject}
              onClick={(event) => unlessLink(event, () => openRuns(row))}
              className="cursor-pointer"
            >
              <TableCell className="break-words sm:truncate">
                <SubjectName row={row} />
              </TableCell>
              <TableCell className="text-right tabular-nums">
                <Count value={row.count} />
              </TableCell>
              <TableCell className="text-right font-medium tabular-nums">
                <Count value={row.minutes} />
              </TableCell>
              <TableCell className={cn("text-right tabular-nums", PHONE_HIDDEN)}>
                {spend && money(row.cost)}
              </TableCell>
              <TableCell className="text-right">
                <button
                  type="button"
                  aria-label={`Show the runs behind ${row.repository} / ${row.subject}`}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <ChevronRightIcon aria-hidden className="size-4" />
                </button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      ))}
    </Table>
  );
}

/** A signal table's columns: subject, count, minutes, spend (not on phones) and the chevron. */
const SPAN = { columns: 5, phoneHidden: 1 };

/** A figure column's header: narrow on phones, where a long label wraps. */
export const FIGURE_HEAD = "w-20 text-right";

export const workflowUrl = (repository: string, path: string) =>
  `https://github.com/${repository}/blob/HEAD/${path}`;

// A row's click, unless it was on a link inside it (a runner's name opens its own panel).
function unlessLink(event: MouseEvent, action: () => void) {
  if (!(event.target as Element).closest("a")) action();
}

// A runner row's name opens the runner's panel; the row opens its runs. The repo heads the rows.
// Runner rows name the labels the jobs asked for, as tags.
function SubjectName({ row }: { row: SignalRow }) {
  // A runner added from GitHub goes by its name, with any labels the jobs asked for beside it.
  const name = row.runnerName ? (
    <span className="inline-flex min-w-0 items-center gap-2">
      <span className="sm:truncate">
        {row.runnerName}
        <span className="text-muted-foreground">, routed by Kinhin Relay</span>
      </span>
      {row.labels && <RunnerLabels labels={row.labels} />}
    </span>
  ) : row.labels ? (
    <RunnerLabels labels={row.labels} />
  ) : (
    <span className="min-w-0 sm:truncate">{row.subject}</span>
  );

  if (!row.runnerKey) return name;

  return (
    <RunnerLink
      runner={{ key: row.runnerKey, label: row.subject }}
      className="inline-flex max-w-full items-center gap-2"
      markClassName="size-4"
    >
      {name}
    </RunnerLink>
  );
}

// "acme/web / CI", with the repo quieter.
export function SubjectText({ repository, name }: { repository: string; name: string }) {
  return (
    <>
      <span className="text-muted-foreground">{repository} / </span>
      {name}
    </>
  );
}

// "acme/web / CI", linking to the workflow file on GitHub when the run said which file it was.
export function WorkflowName({
  repository,
  name,
  path,
}: {
  repository: string;
  name: string;
  path: string | null;
}) {
  const text = <SubjectText repository={repository} name={name} />;

  if (!path) return text;

  return (
    <a
      href={workflowUrl(repository, path)}
      target="_blank"
      rel="noreferrer"
      className="hover:underline"
    >
      {text}
    </a>
  );
}
