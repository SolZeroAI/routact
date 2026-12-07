import { dayMs, priceAt, providerPlans, type RatePrices } from "@kinhin-relay/providers";
import { isFreeMinutesProvider } from "@kinhin-relay/runner-order";
import { Count } from "@/components/count";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeftIcon, ArrowUpRightIcon, FlaskConicalIcon } from "lucide-react";
import { useState } from "react";
import { IncludedMinutes } from "@/components/actions-minutes";
import { ProviderFreeMinutes } from "@/components/free-minutes-meter";
import { CodeBlock } from "@/components/code-block";
import { MachinePrices } from "@/components/machine-prices";
import { ProviderPlans } from "@/components/provider-plans";
import { ProviderTrendsCard } from "@/components/provider-trends";
import { loadPage, pageQuery, usePageReport } from "@/lib/query";
import {
  type Percentile,
  PERCENTILE_OPTIONS,
  TREND_METRICS,
  type TrendMetric,
} from "@/lib/provider-trends";
import { providerStyle, runnerName, runnerSpec, TILE } from "@/components/providers";
import { TimeRangePicker } from "@/components/range-picker";
import { RunnerLink } from "@/components/runner-link";
import { StatTile } from "@/components/stat-tile";
import { RecentEvaluations, useRecentEvaluations } from "@/components/recent-evaluations";
import { SectionBoundary } from "@/components/error-boundary";
import { PageNotFound } from "@/components/page-message";
import { Button } from "@/components/ui/button";
import { createCellContext, DataTable, dataTableColumns, NUM } from "@/components/ui/data-table";
import { type ExportColumn, seconds } from "@/lib/table-export";
import { WorkflowLink } from "@/components/workflow-link";
import { clock, medianText, p90Text, plural } from "@/lib/job-times";
import { isKnownProvider, providerInfo } from "@/lib/provider-catalog";
import {
  costText,
  getProviderReport,
  PRICE_VIEWS,
  type PriceView,
  type ProviderCounts,
  quickShare,
  PROVIDER_DEFAULT_RANGE,
  PROVIDER_RANGES,
  type ProviderReport,
  type ProviderRunner,
  rateName,
  rateText,
  reportCatalog,
} from "@/lib/providers";
import { evaluationSizes } from "@/lib/evaluations";
import { cn } from "@/lib/utils";
import {
  optionParam,
  type RangeSearch,
  unlessDefault,
  rangeSearch,
  useSetSearch,
} from "@/lib/search-params";
import { rangePhrase, type TimeRange } from "@/lib/time-range";
import { usePageTitle } from "@/lib/page-title";

const rangeParams = rangeSearch(PROVIDER_RANGES, PROVIDER_DEFAULT_RANGE);
const { rangeOf, toSearch } = rangeParams;

type ProviderSearch = RangeSearch & { prices?: PriceView; chart?: TrendMetric; p?: Percentile };

// The range, `?prices=chart` when Machine prices shows its chart, and the trend chart's metric and
// percentile when they aren't queue wait at P50.
const validateSearch = (search: Record<string, unknown>): ProviderSearch => ({
  ...rangeParams.validateSearch(search),
  prices: optionParam(
    search.prices,
    PRICE_VIEWS.map((view) => view.value),
  ),
  chart: optionParam(
    search.chart,
    TREND_METRICS.map((metric) => metric.value),
  ),
  p: PERCENTILE_OPTIONS.slice(1).find((option) => option.value === Number(search.p))?.value,
});

// The widest range the page offers, to tell a provider nobody has used from a quiet month.
const WIDEST: TimeRange = "30d";

const providerQuery = (provider: string, range: TimeRange) =>
  pageQuery(["provider", provider, range], () => getProviderReport(provider, range));

export const Route = createFileRoute("/_authed/_workspace/providers/$provider")({
  validateSearch,
  loader: async ({ params, location }) => {
    // An unknown provider says so inside the app (ProviderPage). Throwing notFound() would show
    // it in place of the whole app, sidebar included.
    if (!isKnownProvider(params.provider)) return null;
    const search = validateSearch(location.search);
    const report = await loadPage(providerQuery(params.provider, rangeOf(search)));

    // Nothing ran here this month: look back further before leading with how to start.
    const unused =
      report.jobs === 0 &&
      !search.range &&
      (await loadPage(providerQuery(params.provider, WIDEST))).jobs === 0;

    return { report, unused };
  },
  // A new range loads in the page, keeping the last one up meanwhile.
  shouldReload: ({ cause }) => cause !== "stay",
  component: ProviderPage,
});

// Keyed by provider, so moving to another provider's page starts from its own loaded report.
function ProviderPage() {
  const loaded = Route.useLoaderData();

  if (!loaded) return <PageNotFound />;
  const { report, unused } = loaded;

  return <ProviderView key={report.provider} first={report} unused={unused} />;
}

function ProviderView({ first, unused }: { first: ProviderReport; unused: boolean }) {
  const { provider } = first;
  const search = Route.useSearch();
  const range = rangeOf(search);
  const setSearch = useSetSearch<ProviderSearch>();
  const { report } = usePageReport(providerQuery(provider, range), first);
  const info = providerInfo(provider);
  usePageTitle(info.name);
  const catalog = reportCatalog(report);
  // Nothing ran here in the widest range: lead with how to start instead of empty numbers.
  const [notSetUp] = useState(unused && !!info.example);
  const { icon, tile } = providerStyle(provider);
  const connectUrl = providerPlans(provider)?.connectUrl;
  // Hosted providers with a label per size can run a workflow as an evaluation.
  const evaluable = provider !== "github" && evaluationSizes(provider).length > 0;

  function chooseRange(next: TimeRange) {
    setSearch(toSearch(next));
  }

  return (
    <section className="grid max-w-5xl gap-8">
      <Link
        to="/providers"
        className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon aria-hidden className="size-4" />
        Providers
      </Link>

      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3.5">
          <span className={cn(TILE, "size-12 rounded-[10px] [&_svg]:scale-150", tile)}>{icon}</span>
          <div className="grid min-w-0 gap-1">
            <h1 className="text-2xl leading-tight font-bold tracking-[-0.01em]">{info.name}</h1>
            <p className="text-muted-foreground">{info.summary}</p>
            {info.cache && (
              <p className="text-sm text-muted-foreground">
                Cache:{" "}
                <a
                  href={info.cache.url}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  {info.cache.text}
                </a>
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {evaluable && (
            <Button asChild>
              <Link to="/providers/$provider/evaluate" params={{ provider }}>
                <FlaskConicalIcon />
                Evaluate
              </Link>
            </Button>
          )}
          {/* Before its first job here, the way in is connecting it; after, its dashboard. */}
          {notSetUp && connectUrl ? (
            <ExternalLink href={connectUrl}>Connect</ExternalLink>
          ) : (
            info.dashboardUrl && (
              <ExternalLink href={info.dashboardUrl}>Open dashboard</ExternalLink>
            )
          )}
          {info.docsUrl && <ExternalLink href={info.docsUrl}>Docs</ExternalLink>}
        </div>
      </header>

      <SectionBoundary>{evaluable && <ProviderEvaluations provider={provider} />}</SectionBoundary>

      {notSetUp ? (
        <SetUp provider={provider} />
      ) : (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-semibold">Your usage</h2>
            <TimeRangePicker {...PROVIDER_RANGES} value={range} onChange={chooseRange} />
          </div>
          {report.jobs === 0 ? (
            <p className="rounded-xl border border-dashed bg-card px-4 py-6 text-sm text-muted-foreground">
              No jobs in this workspace ran on {info.name} in {rangePhrase(range)}. Once one does,
              its numbers show up here.
            </p>
          ) : (
            <>
              <SectionBoundary>
                <Totals report={report} />
              </SectionBoundary>
              <SectionBoundary>
                <ProviderTrendsCard
                  provider={provider}
                  range={range}
                  metric={search.chart ?? "wait"}
                  percentile={search.p ?? 50}
                  onMetric={(chart) => setSearch({ chart: unlessDefault(chart, "wait") })}
                  onPercentile={(p) => setSearch({ p: unlessDefault(p, 50) })}
                />
              </SectionBoundary>
              <SectionBoundary>
                <Runners report={report} />
              </SectionBoundary>
              <SectionBoundary>
                <Workflows report={report} />
              </SectionBoundary>
              <p className="text-xs text-muted-foreground">
                {costNote(report)} Kinhin Relay reads job timings from GitHub and never sees your
                bill, so costs are estimates at list prices (checked {report.pricesChecked}), before
                any plan allowance or discount.
              </p>
            </>
          )}
        </div>
      )}

      <SectionBoundary>{provider === "github" && <IncludedMinutes />}</SectionBoundary>
      <SectionBoundary>
        {isFreeMinutesProvider(provider) && <ProviderFreeMinutes provider={provider} />}
      </SectionBoundary>

      <SectionBoundary>
        <ProviderPlans provider={provider} />
      </SectionBoundary>

      <SectionBoundary>
        {catalog.length ? (
          <MachinePrices
            provider={provider}
            catalog={catalog}
            runners={report.runners}
            view={search.prices ?? "grid"}
            onView={(view) => setSearch({ prices: unlessDefault(view, "grid") })}
          />
        ) : (
          // Providers operators added have one price and no catalog.
          <Prices prices={report.prices} />
        )}
      </SectionBoundary>

      {!notSetUp && info.example && (
        <div className="grid max-w-3xl gap-3">
          <h2 className="font-semibold">Use it</h2>
          <p className="text-sm text-muted-foreground">
            Jobs ask for {info.name} with{" "}
            <code className="font-mono text-[13px]">{info.labels}</code> labels. Point a job's{" "}
            <code className="font-mono text-[13px]">runs-on</code> at one, and it shows up here a
            minute after it finishes.
          </p>
          <RunsOn example={info.example} />
        </div>
      )}

      <SectionBoundary>
        <PriceChanges prices={report.prices} />
      </SectionBoundary>
    </section>
  );
}

function RunsOn({ example }: { example: string }) {
  return (
    <CodeBlock
      code={`jobs:\n  test:\n    runs-on: ${example}`}
      lang="yaml"
      className="rounded-lg"
    />
  );
}

/** For a provider no job has used yet: the steps to send it a first job. */
function SetUp({ provider }: { provider: string }) {
  const { name, labels, example, setup } = providerInfo(provider);

  if (!example) return null;

  return (
    <div className="grid max-w-3xl gap-3">
      <h2 className="font-semibold">Set up</h2>
      <p className="text-sm text-muted-foreground">
        No jobs in this workspace have run on {name} yet. To send it one:
      </p>
      <ol className="grid list-decimal gap-3 pl-5 text-sm marker:text-muted-foreground">
        {setup && <li>{setup}</li>}
        <li>
          <div className="grid gap-2.5">
            <span>
              Point a job's <code className="font-mono text-[13px]">runs-on</code> at one of its
              labels (<code className="font-mono text-[13px]">{labels}</code>).
            </span>
            <RunsOn example={example} />
          </div>
        </li>
        <li>Its jobs show up here, with their cost, a minute after they finish.</li>
      </ol>
    </div>
  );
}

function ExternalLink({ href, children }: { href: string; children: string }) {
  return (
    <Button asChild variant="outline">
      <a href={href} target="_blank" rel="noreferrer">
        {children}
        <ArrowUpRightIcon aria-hidden className="size-3.5" />
      </a>
    </Button>
  );
}

const percent = (part: number, whole: number) =>
  whole ? `${((part / whole) * 100).toFixed(1)}%` : "—";

function costNote({ provider, unpricedJobs }: ProviderReport) {
  if (provider === "github") return "GitHub's standard runners are free in public repos.";

  if (unpricedJobs > 0)
    return `${plural(unpricedJobs, "job")} ran on runner types without a known price and are left out of the cost.`;

  return "";
}

const quickText = (counts: ProviderCounts) => {
  const share = quickShare(counts);

  return share === null ? null : `${Math.floor(share * 100)}% within a minute`;
};

function waitDetail(report: ProviderReport) {
  const quick = quickText(report);

  return quick ? `Median · ${quick}` : "Median, queued to started";
}

// Failed jobs, and how many of them the runner failed before any step ran.
function failedDetail({ failures, runnerFailures }: ProviderCounts) {
  const jobs = plural(failures, "job");

  return runnerFailures > 0 ? `${jobs} · ${runnerFailures} before a step ran` : jobs;
}

/** A table cell's value with a muted line under it, when there is one. */
function TwoLines({ value, detail }: { value: string; detail: string | null }) {
  return (
    <span className="grid">
      <span>{value}</span>
      {detail && <span className="text-xs text-muted-foreground">{detail}</span>}
    </span>
  );
}

function Totals({ report }: { report: ProviderReport }) {
  const { jobs, failures, billedMinutes, stat } = report;

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
      <StatTile label="Jobs" value={<Count value={jobs} />} />
      <StatTile
        label="Billed minutes"
        value={billedMinutes.toLocaleString()}
        detail="Rounded up per job"
      />
      <StatTile label="Estimated cost" value={costText(report)} detail="At list prices" />
      <StatTile
        label="Typical job"
        value={medianText(stat)}
        detail={stat.p90Ms === null ? "Median of successful jobs" : `Median · ${p90Text(stat)}`}
      />
      <StatTile label="Queue wait" value={clock(stat.waitMs)} detail={waitDetail(report)} />
      <StatTile label="Failed" value={percent(failures, jobs)} detail={failedDetail(report)} />
    </div>
  );
}

const [RunnerReport, useRunnerReport] = createCellContext<ProviderReport>("Runner types");

// A runner type's export: its jobs, times in seconds, rate and cost in USD.
const RUNNER_EXPORT_COLUMNS: ExportColumn<ProviderRunner>[] = [
  { header: "Runner", value: (runner) => runner.label },
  { header: "Jobs", value: (runner) => runner.jobs },
  { header: "Failed", value: (runner) => runner.failures },
  { header: "Typical job (s)", value: (runner) => seconds(runner.stat.medianMs) },
  { header: "p90 job (s)", value: (runner) => seconds(runner.stat.p90Ms) },
  { header: "Queue wait (s)", value: (runner) => seconds(runner.stat.waitMs) },
  { header: "Billed minutes", value: (runner) => runner.billedMinutes },
  { header: "Rate (USD/min)", value: (runner) => runner.perMinute },
  { header: "Est. cost (USD)", value: (runner) => runner.cost },
];

const runnerColumn = dataTableColumns<ProviderRunner>();

const runnerColumns = runnerColumn.columns([
  runnerColumn.accessor((runner) => runner.label, {
    id: "runner",
    header: "Runner",
    sortFn: "text",
    cell: ({ row }) => <RunnerCell runner={row.original} />,
  }),
  runnerColumn.accessor("jobs", {
    header: "Jobs",
    sortFn: "basic",
    sortDescFirst: true,
    meta: NUM,
    cell: ({ getValue }) => <Count value={getValue()} />,
  }),
  runnerColumn.accessor((runner) => runner.stat.medianMs ?? undefined, {
    id: "typical",
    header: "Typical",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) => (
      <span title={p90Text(row.original.stat)}>{medianText(row.original.stat)}</span>
    ),
  }),
  runnerColumn.accessor((runner) => runner.stat.waitMs ?? undefined, {
    id: "wait",
    header: "Queue wait",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) => (
      <TwoLines value={clock(row.original.stat.waitMs)} detail={quickText(row.original)} />
    ),
  }),
  runnerColumn.accessor((runner) => runner.perMinute ?? undefined, {
    id: "rate",
    header: "Rate",
    sortFn: "basic",
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row }) => rateText(row.original.perMinute),
  }),
  runnerColumn.accessor("cost", {
    header: "Est. cost",
    sortFn: "basic",
    sortDescFirst: true,
    meta: NUM,
    cell: ({ row }) => costText(row.original),
  }),
  runnerColumn.accessor((runner) => (runner.jobs ? runner.failures / runner.jobs : undefined), {
    id: "failed",
    header: "Failed",
    sortFn: "basic",
    sortDescFirst: true,
    meta: { ...NUM, hideOnPhone: true },
    cell: ({ row: { original: runner } }) => (
      <TwoLines
        value={percent(runner.failures, runner.jobs)}
        detail={runner.runnerFailures > 0 ? `${runner.runnerFailures} before a step ran` : null}
      />
    ),
  }),
]);

function RunnerCell({ runner }: { runner: ProviderRunner }) {
  const { provider, runners, jobs } = useRunnerReport();
  const { mono, bar } = providerStyle(provider);
  const spec = runnerSpec(provider, runner);

  return (
    <div className="grid min-w-36 gap-1.5 sm:min-w-48">
      <span title={runner.label} className="truncate">
        <RunnerLink
          runner={runner}
          mark={false}
          specsShown
          className={cn(mono && "font-mono text-[13px]")}
        >
          {runnerName(provider, runner.label)}
        </RunnerLink>
        {spec && <span className="text-xs text-muted-foreground"> · {spec}</span>}
      </span>
      {runners.length > 1 && (
        <span aria-hidden className="h-[3px] overflow-hidden rounded-full bg-raised-2">
          <span
            className={cn("block h-full rounded-full", bar)}
            style={{ width: `${Math.max((runner.jobs / jobs) * 100, 2)}%` }}
          />
        </span>
      )}
    </div>
  );
}

/** Each runner type the jobs asked for, busiest first, with its share of the jobs. */
function Runners({ report }: { report: ProviderReport }) {
  return (
    <RunnerReport value={report}>
      <DataTable
        caption="Runner types"
        columns={runnerColumns}
        data={report.runners}
        getRowId={(runner) => runner.key}
        exportAs={{ name: `${report.provider}-runners`, columns: RUNNER_EXPORT_COLUMNS }}
      />
    </RunnerReport>
  );
}

/** The workflows that sent the most jobs here. */
function ProviderEvaluations({ provider }: { provider: string }) {
  const recent = useRecentEvaluations(provider);

  return recent ? <RecentEvaluations provider={provider} evaluations={recent} /> : null;
}

function Workflows({ report }: { report: ProviderReport }) {
  if (report.workflows.length === 0) return null;

  return (
    <div className="rounded-xl border bg-card">
      <h3 className="px-4 pt-3 pb-2 font-semibold">Busiest workflows</h3>
      <ul>
        {report.workflows.map((w) => (
          <li
            key={`${w.repository}/${w.workflow}`}
            className="flex items-baseline justify-between gap-4 border-t px-4 py-2.5 text-sm"
          >
            <span className="min-w-0 truncate">
              <WorkflowLink repository={w.repository} workflow={w.workflow} />{" "}
              <span className="text-xs text-muted-foreground">{w.repository}</span>
            </span>
            <span className="whitespace-nowrap text-muted-foreground tabular-nums">
              {plural(w.jobs, "job")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const dayText = (day: string) =>
  new Date(dayMs(day)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

/** The provider's list prices today, one row per runner type. */
function Prices({ prices }: { prices: RatePrices[] }) {
  if (prices.length === 0) return null;
  const now = Date.now();

  return (
    <div className="grid max-w-3xl gap-3">
      <h2 className="font-semibold">Machine prices</h2>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-sm">
          <tbody>
            {prices.map(({ rate, per, history }) => {
              const today = priceAt(history, now);

              return (
                <tr key={rate} className="border-b last:border-0">
                  <td className="px-3 py-2.5 sm:px-4">{rateName(rate)}</td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums sm:px-4">
                    {rateText(today?.usd ?? null)}
                    {per === "vcpu" && " per vCPU"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Every time one of the provider's prices changed, newest first, as a footnote. Jobs are priced
 * at the rate on the day they ran.
 */
function PriceChanges({ prices }: { prices: RatePrices[] }) {
  if (prices.length === 0) return null;
  const now = Date.now();

  const changes = prices
    .flatMap(({ rate, history }) =>
      history.slice(1).map((row, i) => ({
        key: `${rate}:${row.from}`,
        from: row.from,
        text: `${rateName(rate)}: ${rateText(history[i]!.usd)} to ${rateText(row.usd)}`,
      })),
    )
    // A change shows from the day it takes effect, not before.
    .filter((change) => dayMs(change.from) <= now)
    .sort((a, b) => b.from.localeCompare(a.from));

  return (
    <div className="grid max-w-3xl gap-2 text-sm text-muted-foreground">
      <h2 className="font-semibold text-foreground">Price changes</h2>
      {changes.length === 0 ? (
        <p>There haven't been any price changes since tracking started.</p>
      ) : (
        <>
          <ul className="grid gap-1 tabular-nums">
            {changes.map((change) => (
              <li key={change.key}>
                {dayText(change.from)}. {change.text}
              </li>
            ))}
          </ul>
          <p className="text-xs">A job is priced at the rate on the day it ran.</p>
        </>
      )}
    </div>
  );
}
