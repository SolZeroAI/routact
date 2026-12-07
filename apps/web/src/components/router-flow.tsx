// Usage › Overview's "Where jobs went": each repo's jobs, through how the router placed them, to the
// provider or runner size that ran them, sized by jobs, billed minutes or estimated spend.
import { useEffect, useMemo, useState } from "react";
import { RAW_RETENTION_DAYS, type RunFilters } from "@kinhin-relay/api-types";
import {
  ChartTip,
  countStat,
  HatchPattern,
  TipHead,
  TipNote,
  TipRow,
  TipStats,
  useWidth,
} from "@/components/chart-parts";
import { ProviderMark, providerStyle } from "@/components/providers";
import { OptionPicker } from "@/components/range-picker";
import { seriesColor } from "@/components/stacked-bars";
import {
  type FlowColumn,
  type FlowLayout,
  flowLayout,
  type FlowMeasure,
  type FlowNode,
  type FlowRibbon,
  type FlowRoute,
  FLOW_MEASURES,
  FLOW_RAN_ON,
  type FlowRanOn,
  getRouterFlow,
  ROUTE_LABELS,
  type RouterFlow,
  sizeKey,
  spreadLabels,
  sumOf,
  UNKNOWN_SIZE,
} from "@/lib/router-flow";
import { rangeDays, type TimeRange } from "@/lib/time-range";
import { money } from "@/lib/usage";
import { cn, count, percent } from "@/lib/utils";
import { ChartCard } from "@/components/chart-card";

const MEASURES: Record<FlowMeasure, { label: string; noun: string }> = {
  jobs: { label: "Jobs", noun: "jobs" },
  minutes: { label: "Minutes", noun: "minutes" },
  cost: { label: "Spend", noun: "spend" },
};

const MEASURE_OPTIONS = FLOW_MEASURES.map((value) => ({ value, label: MEASURES[value].label }));
const RAN_ON: Record<FlowRanOn, string> = { provider: "Provider", size: "Size" };
const RAN_ON_OPTIONS = FLOW_RAN_ON.map((value) => ({ value, label: RAN_ON[value] }));

const HEIGHT = 340;

// Room above the nodes for the column heads.
const TOP = 24;
const NODE = 8;

// A label's two lines, with a little air.
const LABEL = 30;
const GAP = 14;

// Room for the repo names on the left and the providers or sizes on the right.
const LEFT = 132;
const RIGHT = 168;

// Below this width the repo column goes and the chart starts at the router.
const NARROW = 600;
const HATCH = "router-flow-hatch";

const HEADS: Record<FlowColumn, string> = {
  repository: "Repo",
  route: "Router",
  provider: "Ran on",
  size: "Ran on",
};

/** A size key as people read it: "4 vCPU", or "Size unknown". */
const sizeName = (key: string) => (key === UNKNOWN_SIZE ? "Size unknown" : `${key} vCPU`);

/** A value with its unit: "1.2K jobs", "380 min", "$4.10". */
function format(value: number, measure: FlowMeasure) {
  if (measure === "cost") return money(value);

  if (measure === "minutes") return `${count(value)} min`;
  const { value: n, unit } = countStat(value, "job");

  return `${n} ${unit}`;
}

/** A node's name; repos without their owner, which the hover card shows. */
const nodeName = (column: FlowColumn, key: string) =>
  column === "route"
    ? ROUTE_LABELS[key as FlowRoute]
    : column === "provider"
      ? providerStyle(key).name
      : column === "size"
        ? sizeName(key)
        : key.slice(key.indexOf("/") + 1);

/** What the pointer is over: a ribbon, or a node and every ribbon through it. */
type Hover = { ribbon?: FlowRibbon; node?: FlowNode; x: number; y: number };

export function RouterFlowChart({
  range,
  filters,
  measure,
  onMeasure,
  ranOn,
  onRanOn,
}: {
  range: TimeRange;
  filters: RunFilters;
  measure: FlowMeasure;
  onMeasure: (measure: FlowMeasure) => void;
  ranOn: FlowRanOn;
  onRanOn: (ranOn: FlowRanOn) => void;
}) {
  const [flow, setFlow] = useState<RouterFlow | null>(null);
  // By value, so a new filters object with the same filters (the page's search changing for
  // something else, such as the measure) doesn't read the flow again.
  const filterKey = JSON.stringify(filters);
  useEffect(() => {
    let live = true;
    getRouterFlow(range, JSON.parse(filterKey) as RunFilters).then(
      (result) => live && setFlow(result),
      // The page works without it.
      () => live && setFlow(null),
    );

    return () => {
      live = false;
    };
  }, [range, filterKey]);

  // Only once the router placed a job: a workspace that hasn't routed any has nothing to compare.
  if (!flow || !flow.links.some((link) => link.route !== "direct")) return null;

  return (
    <FlowCard
      flow={flow}
      measure={measure}
      onMeasure={onMeasure}
      ranOn={ranOn}
      onRanOn={onRanOn}
      longRange={rangeDays(range) > RAW_RETENTION_DAYS}
    />
  );
}

function FlowCard({
  flow,
  measure,
  onMeasure,
  ranOn,
  onRanOn,
  longRange,
}: {
  flow: RouterFlow;
  measure: FlowMeasure;
  onMeasure: (measure: FlowMeasure) => void;
  ranOn: FlowRanOn;
  onRanOn: (ranOn: FlowRanOn) => void;
  /** The range reaches past the days the API keeps each job. */
  longRange: boolean;
}) {
  const { links } = flow;
  const all = sumOf(links, measure, () => true);
  const first = sumOf(links, measure, (link) => link.route === "first");
  const direct = sumOf(links, measure, (link) => link.route === "direct");
  const routed = all - direct;

  return (
    <ChartCard
      title="Where jobs went"
      note={
        all === 0
          ? "Every job in this range ran on a runner that costs nothing."
          : `${percent(routed ? first / routed : 0)} of routed ${MEASURES[measure].noun} went to the first choice. ${format(direct, measure)} skipped the router.`
      }
      name="where-jobs-went"
      actions={
        <>
          <OptionPicker label="Ran on" options={RAN_ON_OPTIONS} value={ranOn} onChange={onRanOn} />
          <span aria-hidden className="h-5 w-px bg-border" />
          <OptionPicker
            label="Size by"
            options={MEASURE_OPTIONS}
            value={measure}
            onChange={onMeasure}
          />
        </>
      }
    >
      {all > 0 && <FlowPlot links={links} measure={measure} ranOn={ranOn} />}
      <p className="text-xs text-muted-foreground">
        {measure === "cost"
          ? `Estimated at list price. Self-hosted runners and GitHub's runners in public repos cost nothing, so they drop out.${flow.unpricedJobs ? ` ${count(flow.unpricedJobs)} jobs on runners without a known price aren't counted.` : ""}`
          : "Hatched jobs named their runner in runs-on, so the router and its limits never saw them."}
        {longRange && ` Covers the last ${RAW_RETENTION_DAYS} days.`}
      </p>
    </ChartCard>
  );
}

function FlowPlot({
  links,
  measure,
  ranOn,
}: {
  links: RouterFlow["links"];
  measure: FlowMeasure;
  ranOn: FlowRanOn;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<Hover | null>(null);
  const narrow = width < NARROW;

  const { columns, xs, layout } = useMemo(() => {
    const columns: FlowColumn[] = narrow ? ["route", ranOn] : ["repository", "route", ranOn];
    const left = narrow ? 0 : LEFT;

    const xs = columns.map(
      (_, i) => left + ((width - left - RIGHT - NODE) * i) / (columns.length - 1),
    );

    const layout: FlowLayout = width
      ? flowLayout({ links, measure, columns, xs, height: HEIGHT - TOP, nodeWidth: NODE, gap: GAP })
      : { total: 0, providers: [], sizes: [], nodes: [], ribbons: [] };

    return { columns, xs, layout };
  }, [links, measure, width, narrow, ranOn]);

  // Each node's label beside its middle, moved apart where small nodes crowd together.
  const labelY = useMemo(() => {
    const at = new Map<FlowNode, number>();

    for (const column of columns) {
      const nodes = layout.nodes.filter((node) => node.column === column);

      const ys = spreadLabels(
        nodes.map((node) => node.y + node.height / 2),
        LABEL,
        0,
        HEIGHT - TOP,
      );

      nodes.forEach((node, i) => at.set(node, ys[i]!));
    }

    return at;
  }, [columns, layout]);

  // Ribbons take the colour of where they end: a provider, or a size from smallest up.
  const colorOf = (key: string) =>
    key === "other" || key === UNKNOWN_SIZE
      ? "var(--job-none)"
      : seriesColor((ranOn === "size" ? layout.sizes : layout.providers).indexOf(key));

  const through = (node: FlowNode) => layout.ribbons.filter((r) => r[node.column] === node.key);
  const lit = hover && new Set(hover.ribbon ? [hover.ribbon] : through(hover.node!));

  const show = (target: Omit<Hover, "x" | "y">) => (event: React.PointerEvent) => {
    const box = event.currentTarget.closest("[data-flow]")!.getBoundingClientRect();
    setHover({ ...target, x: event.clientX - box.left, y: event.clientY - box.top });
  };

  const ribbonTip = (ribbon: FlowRibbon) => {
    const [jobs, minutes, cost] = FLOW_MEASURES.map((m) =>
      ribbon.links.reduce((total, link) => total + link[m], 0),
    );

    return (
      <>
        <TipHead
          mark={<ProviderMark provider={ribbon.provider} className={SMALL_MARK} />}
          title={`${nodeName("repository", ribbon.repository)} on ${nodeName("provider", ribbon.provider)}`}
        />
        <TipNote>
          {ROUTE_LABELS[ribbon.route]}
          {ribbon.size !== UNKNOWN_SIZE && ` · ${sizeName(ribbon.size)}`}
        </TipNote>
        <TipStats
          stats={[
            countStat(jobs!, "job"),
            { value: count(minutes!), unit: "min" },
            { value: money(cost!) },
          ]}
        />
      </>
    );
  };

  const nodeTip = (node: FlowNode) => {
    // A route splits by the last column, a size by provider, and a repo or a provider by route.
    const by: FlowColumn =
      node.column === "route" ? ranOn : node.column === "size" ? "provider" : "route";

    const parts = new Map<string, number>();

    for (const ribbon of through(node))
      parts.set(ribbon[by], (parts.get(ribbon[by]) ?? 0) + ribbon.value);

    return (
      <>
        <TipHead
          title={node.column === "repository" ? node.key : nodeName(node.column, node.key)}
          aside={`${format(node.value, measure)} · ${percent(node.value / layout.total)}`}
        />
        {[...parts]
          .sort(([, a], [, b]) => b - a)
          .map(([part, v]) => (
            <TipRow key={part} label={nodeName(by, part)} value={format(v, measure)} />
          ))}
      </>
    );
  };

  return (
    <div
      ref={ref}
      data-flow
      className="relative"
      style={{ height: HEIGHT }}
      onPointerLeave={() => setHover(null)}
    >
      {width > 0 && (
        <>
          <svg
            width={width}
            height={HEIGHT}
            role="img"
            aria-label={`${MEASURES[measure].label} by repo, how the router placed them and the ${ranOn === "size" ? "runner size" : "provider"} that ran them`}
            className="absolute inset-0 overflow-visible"
          >
            <defs>
              <HatchPattern id={HATCH} className="fill-card" opacity={0.7} />
            </defs>
            <g transform={`translate(0 ${TOP})`}>
              {layout.ribbons.map((ribbon, i) => {
                return (
                  <g
                    key={i}
                    className="transition-opacity"
                    opacity={!lit || lit.has(ribbon) ? 1 : 0.15}
                    onPointerMove={show({ ribbon })}
                  >
                    {ribbon.paths.map((d, j) => (
                      <g key={j}>
                        <path d={d} fill={colorOf(ribbon[ranOn])} fillOpacity={0.5} />
                        {ribbon.route === "direct" && <path d={d} fill={`url(#${HATCH})`} />}
                      </g>
                    ))}
                  </g>
                );
              })}
              {layout.nodes.map((node) => {
                const bar = { x: node.x, y: node.y, width: NODE, height: node.height, rx: 2 };

                return (
                  <g key={`${node.column}${node.key}`} onPointerMove={show({ node })}>
                    <rect
                      {...bar}
                      fill={node.column === ranOn ? colorOf(node.key) : "var(--muted-foreground)"}
                    />
                    {node.column === "route" && node.key === "direct" && (
                      <rect {...bar} fill={`url(#${HATCH})`} />
                    )}
                    {/* A wider target than the bar. */}
                    <rect
                      x={node.x - 6}
                      y={node.y}
                      width={NODE + 12}
                      height={node.height}
                      fill="transparent"
                    />
                  </g>
                );
              })}
            </g>
          </svg>
          {columns.map((column, i) => (
            <span
              key={column}
              className={cn(
                "absolute top-0 text-xs text-muted-foreground",
                i === 0 && !narrow && "-translate-x-full text-right",
              )}
              style={{ left: i === 0 && !narrow ? xs[i]! + NODE : xs[i] }}
            >
              {HEADS[column]}
            </span>
          ))}
          {layout.nodes.map((node) => (
            <NodeLabel
              key={`${node.column}${node.key}`}
              text={nodeName(node.column, node.key)}
              value={
                format(node.value, measure) +
                (node.column === ranOn ? ` · ${percent(node.value / layout.total)}` : "")
              }
              provider={node.column === "provider" ? node.key : null}
              side={node.column === columns[0] && !narrow ? "left" : "right"}
              x={node.x}
              y={TOP + labelY.get(node)!}
              over={node.column === "route"}
            />
          ))}
          {hover && (
            <ChartTip x={hover.x} y={hover.y} width={width}>
              {hover.ribbon ? ribbonTip(hover.ribbon) : nodeTip(hover.node!)}
            </ChartTip>
          )}
        </>
      )}
      <FlowTable links={links} measure={measure} />
    </div>
  );
}

const SMALL_MARK = "size-4 [&_svg]:max-h-2.5 [&_svg]:max-w-2.5";

/** A node's name and value beside it, with the provider's mark for providers. */
function NodeLabel({
  text,
  value,
  provider,
  side,
  x,
  y,
  over,
}: {
  text: string;
  value: string;
  provider: string | null;
  side: "left" | "right";
  x: number;
  y: number;
  /** Sits over ribbons, so it gets a backing to stay readable. */
  over: boolean;
}) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute flex max-w-52 -translate-y-1/2 items-center gap-1.5 text-xs leading-tight",
        side === "left" ? "-translate-x-full justify-end text-right" : "",
        over && "rounded bg-card/85 px-1 py-0.5",
      )}
      style={{ left: side === "left" ? x - 8 : x + NODE + (over ? 4 : 8), top: y }}
    >
      {provider && <ProviderMark provider={provider} className={SMALL_MARK} />}
      <span className="min-w-0">
        <span className="block truncate font-medium">{text}</span>
        <span className="block text-muted-foreground tabular-nums">{value}</span>
      </span>
    </div>
  );
}

/** The same numbers as a table, for screen readers. */
function FlowTable({ links, measure }: { links: RouterFlow["links"]; measure: FlowMeasure }) {
  return (
    // sr-only on the table itself doesn't shrink it: a table is as wide as its contents, which
    // widened the page on phones.
    <div className="sr-only">
      <table>
        <caption>Where jobs went</caption>
        <thead>
          <tr>
            <th>Repo</th>
            <th>Router</th>
            <th>Provider</th>
            <th>Size</th>
            <th>{MEASURES[measure].label}</th>
          </tr>
        </thead>
        <tbody>
          {links
            .filter((link) => link[measure] > 0)
            .map((link) => (
              <tr key={`${link.repository}${link.route}${link.provider}${link.vcpus}`}>
                <td>{link.repository}</td>
                <td>{ROUTE_LABELS[link.route]}</td>
                <td>{providerStyle(link.provider).name}</td>
                <td>{sizeName(sizeKey(link))}</td>
                <td>{format(link[measure], measure)}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}
