// Usage › Overview's flow chart (GET /api/usage/flow): each repo's jobs, by how the router placed
// them and the provider or runner size that ran them, laid out as three columns of nodes joined by
// ribbons.
import type { FlowLink, FlowRoute, RouterFlow, RunFilters } from "@kinhin-relay/api-types";
import { FLOW_ROUTES } from "@kinhin-relay/api-types";
import { api } from "./api";
import { rangeQuery, type TimeRange } from "./time-range";

export type { FlowLink, FlowRoute, RouterFlow };

export function getRouterFlow(range: TimeRange, filters: RunFilters) {
  return api<RouterFlow>(`/usage/flow?${rangeQuery(range, { ...filters })}`);
}

/** What the chart sizes its ribbons by. */
export const FLOW_MEASURES = ["jobs", "minutes", "cost"] as const;

export type FlowMeasure = (typeof FLOW_MEASURES)[number];

/** What the last column groups by. */
export const FLOW_RAN_ON = ["provider", "size"] as const;

export type FlowRanOn = (typeof FLOW_RAN_ON)[number];

/** A size node's key: the vCPUs, or UNKNOWN_SIZE when nothing says. */
export const UNKNOWN_SIZE = "unknown";

export const sizeKey = (link: FlowLink) =>
  link.vcpus === null ? UNKNOWN_SIZE : String(link.vcpus);

export const ROUTE_LABELS: Record<FlowRoute, string> = {
  first: "First choice",
  machines: "Moved down: machines busy",
  limit: "Moved down: limit reached",
  unhealthy: "Moved down: provider not picking up",
  waited: "Waited for a machine",
  direct: "Skipped the router",
};

/** Repos past this many, fewest jobs first, share one node. */
const REPO_LIMIT = 5;
export const OTHER_REPOS = "Other repos";

export type FlowColumn = "repository" | "route" | FlowRanOn;

export interface FlowNode {
  column: FlowColumn;
  /** A repo's full name, a route, a provider id, a size key, or OTHER_REPOS. */
  key: string;
  value: number;
  x: number;
  y: number;
  height: number;
}

export interface FlowRibbon {
  /** The links it carries: one, unless repos were folded into OTHER_REPOS. */
  links: FlowLink[];
  repository: string;
  route: FlowRoute;
  provider: string;
  size: string;
  value: number;
  /** One SVG path per gap between columns. */
  paths: string[];
}

export interface FlowLayout {
  total: number;
  /** Provider ids in providerOrder, for their colours. */
  providers: string[];
  /** Size keys, smallest first and unknown last, for their colours. */
  sizes: string[];
  nodes: FlowNode[];
  ribbons: FlowRibbon[];
}

/**
 * Providers busiest first by jobs, whatever the measure, so a provider keeps its colour when the
 * measure changes. Unrecognized labels go last.
 */
export function providerOrder(links: FlowLink[]) {
  const jobs = new Map<string, number>();

  for (const link of links) jobs.set(link.provider, (jobs.get(link.provider) ?? 0) + link.jobs);

  return [...jobs]
    .sort(([a, x], [b, y]) => Number(a === "other") - Number(b === "other") || y - x)
    .map(([provider]) => provider);
}

/** Size keys smallest first, unknown last. */
export function sizeOrder(links: FlowLink[]) {
  const sizes = new Set(links.map(sizeKey));

  return [...sizes].sort((a, b) => sizeRank(a) - sizeRank(b));
}

const sizeRank = (key: string) => (key === UNKNOWN_SIZE ? Infinity : Number(key));

/** The repos with the most jobs, the rest to fold into OTHER_REPOS (unless it's just one). */
function shownRepos(links: FlowLink[]) {
  const jobs = new Map<string, number>();

  for (const link of links) jobs.set(link.repository, (jobs.get(link.repository) ?? 0) + link.jobs);
  const sorted = [...jobs].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));

  return new Set(
    (sorted.length > REPO_LIMIT + 1 ? sorted.slice(0, REPO_LIMIT) : sorted).map(([repo]) => repo),
  );
}

/** A ribbon from (x0, y0) to (x1, y1), `height` thick, bending halfway across. */
function ribbonPath(x0: number, y0: number, x1: number, y1: number, height: number) {
  const mid = (x0 + x1) / 2;

  return [
    `M${x0} ${y0}`,
    `C${mid} ${y0} ${mid} ${y1} ${x1} ${y1}`,
    `V${y1 + height}`,
    `C${mid} ${y1 + height} ${mid} ${y0 + height} ${x0} ${y0 + height}`,
    "Z",
  ].join("");
}

/**
 * The chart's geometry: `columns` from left to right at `xs` (each node `nodeWidth` wide), nodes
 * stacked with `gap` between them over `height`, ribbons sized by `measure`. Links worth nothing in
 * the measure (free jobs, for cost) are left out.
 */
export function flowLayout({
  links,
  measure,
  columns,
  xs,
  height,
  nodeWidth,
  gap,
}: {
  links: FlowLink[];
  measure: FlowMeasure;
  columns: FlowColumn[];
  xs: number[];
  height: number;
  nodeWidth: number;
  gap: number;
}): FlowLayout {
  const providers = providerOrder(links);
  const sizes = sizeOrder(links);
  const repos = shownRepos(links);
  const repoOf = (link: FlowLink) => (repos.has(link.repository) ? link.repository : OTHER_REPOS);

  // One ribbon per shown repo, route, provider and size.
  const byKey = new Map<string, FlowRibbon>();

  for (const link of links) {
    const value = link[measure];

    if (value <= 0) continue;
    const repository = repoOf(link);
    const size = sizeKey(link);
    const key = `${repository}\0${link.route}\0${link.provider}\0${size}`;

    const ribbon = byKey.get(key) ?? {
      links: [],
      repository,
      route: link.route,
      provider: link.provider,
      size,
      value: 0,
      paths: [],
    };

    ribbon.links.push(link);
    ribbon.value += value;
    byKey.set(key, ribbon);
  }

  const ribbons = [...byKey.values()];
  const total = ribbons.reduce((sum, ribbon) => sum + ribbon.value, 0);

  if (!total) return { total, providers, sizes, nodes: [], ribbons: [] };

  // Each column's nodes in a fixed order: repos busiest first with the rest last, routes as listed,
  // providers by providerOrder, sizes smallest first.
  const rank: Record<FlowColumn, (key: string) => number> = {
    repository: (repo) => (repo === OTHER_REPOS ? Infinity : 0),
    route: (key) => FLOW_ROUTES.indexOf(key as FlowRoute),
    provider: (key) => providers.indexOf(key),
    size: sizeRank,
  };

  const nodesIn = columns.map((column) => {
    const values = new Map<string, number>();

    for (const ribbon of ribbons) {
      const key = ribbon[column];
      values.set(key, (values.get(key) ?? 0) + ribbon.value);
    }

    return [...values]
      .sort(([a, x], [b, y]) => rank[column](a) - rank[column](b) || y - x || a.localeCompare(b))
      .map(([key, value]) => ({ column, key, value }));
  });

  const most = Math.max(...nodesIn.map((nodes) => nodes.length));
  const scale = (height - gap * (most - 1)) / total;
  const nodes: FlowNode[] = [];
  // Each node, with where its next ribbon enters and leaves.
  const at = new Map<string, FlowNode & { inY: number; outY: number }>();
  const nodeOf = (column: FlowColumn, key: string) => at.get(`${column}\0${key}`)!;
  nodesIn.forEach((list, i) => {
    const heights = list.map((node) => Math.max(node.value * scale, 2));
    const used = heights.reduce((sum, h) => sum + h, 0) + gap * (list.length - 1);
    let y = (height - used) / 2;
    list.forEach((node, j) => {
      const placed = { ...node, x: xs[i]!, y, height: heights[j]! };
      nodes.push(placed);
      at.set(`${node.column}\0${node.key}`, { ...placed, inY: y, outY: y });
      y += heights[j]! + gap;
    });
  });

  // Ribbons leave and enter each node in the order of the node they come from or go to, so they
  // cross as little as they can.
  const order = (by: FlowColumn[]) => (a: FlowRibbon, b: FlowRibbon) => {
    for (const column of by) {
      const diff =
        rank[column](a[column]) - rank[column](b[column]) ||
        nodeOf(column, a[column]).y - nodeOf(column, b[column]).y;

      if (diff) return diff;
    }

    return 0;
  };

  for (let i = 0; i < columns.length - 1; i++) {
    const from = columns[i]!;
    const to = columns[i + 1]!;
    const rest = columns.filter((c) => c !== from && c !== to);
    const starts = new Map<FlowRibbon, number>();

    for (const ribbon of ribbons.toSorted(order([to, ...rest]))) {
      const node = nodeOf(from, ribbon[from]);
      starts.set(ribbon, node.outY);
      node.outY += ribbon.value * scale;
    }

    for (const ribbon of ribbons.toSorted(order([from, ...rest]))) {
      const node = nodeOf(to, ribbon[to]);
      ribbon.paths.push(
        ribbonPath(
          xs[i]! + nodeWidth,
          starts.get(ribbon)!,
          xs[i + 1]!,
          node.inY,
          ribbon.value * scale,
        ),
      );
      node.inY += ribbon.value * scale;
    }
  }

  return {
    total,
    providers,
    sizes,
    nodes,
    ribbons: ribbons.toSorted((a, b) => b.value - a.value),
  };
}

/** A measure's total of the links that match `where`. */
export function sumOf(links: FlowLink[], measure: FlowMeasure, where: (link: FlowLink) => boolean) {
  return links.reduce((sum, link) => (where(link) ? sum + link[measure] : sum), 0);
}

/**
 * Label centres for nodes at `centers` (top to bottom), moved apart so labels `size` tall don't
 * overlap, kept between `min` and `max`.
 */
export function spreadLabels(centers: number[], size: number, min: number, max: number) {
  const placed = centers.map((y) => Math.max(min + size / 2, y));

  for (let i = 1; i < placed.length; i++) placed[i] = Math.max(placed[i]!, placed[i - 1]! + size);
  // Past the bottom: push back up from the end.
  placed[placed.length - 1] = Math.min(placed.at(-1) ?? 0, max - size / 2);

  for (let i = placed.length - 2; i >= 0; i--)
    placed[i] = Math.min(placed[i]!, placed[i + 1]! - size);

  return placed;
}
