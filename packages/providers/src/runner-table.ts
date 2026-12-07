// The hosted runners table that the site's /integrations page and the dashboard's Providers page
// both show: each runner cloud's list price for one runner, by platform and size, with its
// cheapest plan for real CI. Runners come from runner-catalog.ts and plans from plans.ts.
import { type ProviderId, PROVIDERS } from "./index.ts";
import { providerPlans, startsAt } from "./plans.ts";
import { BASE_BOOK } from "./prices.ts";
import { CATALOG_PROVIDERS, runnerCatalog } from "./runner-catalog.ts";

export const TABLE_PLATFORMS = [
  { id: "linux", label: "Linux x64" },
  { id: "arm", label: "Linux Arm" },
  { id: "windows", label: "Windows" },
  { id: "macos", label: "macOS" },
] as const;

export type TablePlatform = (typeof TABLE_PLATFORMS)[number]["id"];

/** The sizes the table offers, in vCPUs. macOS runners come in one size each, so it has none. */
export const TABLE_SIZES = [2, 4, 8, 16] as const;

export type TableSize = (typeof TABLE_SIZES)[number];

// The macOS runner a row shows, where it isn't the first one the provider's catalog lists. Null
// leaves macOS out: Runloft turns it on per account on request.
const TABLE_MACOS: Partial<Record<ProviderId, string | null>> = {
  luxor: "luxor-macos-26-small",
  runloft: null,
};

/**
 * A plan's allowance as the table words it: Linux minutes when the plan is a dollar amount of
 * runner time (GitHub's "$12 a month, about 2,000 Linux min" is "2,000 min a month"), and a
 * pay-as-you-go credit in dollars ("$2.50 credit a month" is "$2.50 a month").
 */
export const includedText = (text: string) =>
  text
    .replace(/^\$[\d.,]+ a month, about ([\d,]+) Linux min$/, "$1 min a month")
    .replace(" credit", "");

/** A provider's cheapest plan for real CI, trials and one-machine free tiers left out. */
export function entryPlan(id: ProviderId) {
  const plans = providerPlans(id);

  if (!plans) return null;
  const plan = plans.plans.find((each) => !each.trial) ?? plans.plans[0]!;

  return {
    // GitHub's minutes come with a GitHub plan; you don't buy one for CI.
    plan: id === "github" ? "With your GitHub plan" : startsAt(plans),
    included: includedText(plan.included),
  };
}

export interface RunnerCell {
  label: string;
  vcpus: number;
  usd: number;
}

export interface RunnerTableRow {
  id: ProviderId;
  name: string;
  plan: string;
  included: string;
  /** The runner and its price for each platform and size, keyed `linux-2`, `macos`. */
  cells: Record<string, RunnerCell>;
}

/** The key a row's cell for one platform and size goes by. */
export const cellKey = (platform: TablePlatform, vcpus: TableSize) =>
  platform === "macos" ? "macos" : `${platform}-${vcpus}`;

// Each cell is the provider's catalog runner of that size on its main line for the platform, so a
// runner added to the catalog shows here too.
function tableRow(id: ProviderId): RunnerTableRow {
  const catalog = runnerCatalog(BASE_BOOK, id).filter((row) => row.variant === null);
  const cells: RunnerTableRow["cells"] = {};

  for (const { id: platform } of TABLE_PLATFORMS) {
    const runners = catalog
      .filter((row) => row.platform === platform)
      .flatMap((row) => row.runners)
      .filter((runner) => !runner.larger && runner.usd && runner.size);

    const pick = TABLE_MACOS[id];

    const chosen =
      platform === "macos"
        ? [
            [
              "macos",
              pick === undefined ? runners[0] : runners.find((r) => r.label === pick),
            ] as const,
          ]
        : TABLE_SIZES.map(
            (size) =>
              [cellKey(platform, size), runners.find((r) => r.size!.vcpus === size)] as const,
          );

    for (const [key, runner] of chosen)
      if (runner)
        cells[key] = {
          label: runner.name ?? runner.label,
          vcpus: runner.size!.vcpus,
          usd: runner.usd!,
        };
  }

  const entry = entryPlan(id);

  return {
    id,
    name: PROVIDERS[id].name,
    plan: entry?.plan ?? "—",
    included: entry?.included ?? "—",
    cells,
  };
}

/** Every priced provider, by name. */
export const RUNNER_TABLE_ROWS: RunnerTableRow[] = CATALOG_PROVIDERS.map(tableRow).sort((a, b) =>
  a.name.localeCompare(b.name),
);

/** Providers the table can't price per runner, and why. */
export const UNPRICED_TABLE_ROWS: { id: ProviderId; why: string }[] = [
  { id: "namespace", why: "Priced by runner profile" },
  { id: "runs-on", why: "Runs in your own AWS account" },
];

/** "$0.004", "$0.0003": a minute's price without trailing zeros. */
export const minuteText = (usd: number) => `$${Number(usd.toFixed(5))}`;

/** "$0.24": an hour's price, to the cent. */
export const hourText = (usd: number) => `$${(usd * 60).toFixed(2)}`;

/** The rows with a runner for a platform and size, by name or by that runner's price. */
export function rowsFor(
  rows: readonly RunnerTableRow[],
  platform: TablePlatform,
  size: TableSize,
  sort: "name" | "price",
): { row: RunnerTableRow; cell: RunnerCell }[] {
  const key = cellKey(platform, size);

  const shown = rows.flatMap((row) => {
    const cell = row.cells[key];

    return cell ? [{ row, cell }] : [];
  });

  return sort === "price" ? shown.sort((a, b) => a.cell.usd - b.cell.usd) : shown;
}
