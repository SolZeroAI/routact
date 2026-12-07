// What a provider's page at /integrations/<id> shows besides its copy: the price card, benchmarks
// against GitHub-hosted, plan cards, its machines and prices, and how it behaves on its own versus
// with your machines. Built from @kinhin-relay/providers, the RunnersBench snapshot in
// src/data/runnersbench.json and the strengths in ./strengths.ts.
import { providerPlans, type ProviderPlan } from "@kinhin-relay/providers";
import {
  cellKey,
  entryPlan,
  minuteText,
  RUNNER_TABLE_ROWS,
  TABLE_SIZES,
  type RunnerCell,
  type TablePlatform,
} from "@kinhin-relay/providers/runner-table";
import bench from "../data/runnersbench.json";
import type { IntegrationId } from "./integrations";

/** When the benchmark snapshot was taken, as the page says it. */
export const BENCH_AS_OF = "November 30, 2026";
export const BENCH_URL = bench.source;

type Metric = "apt_install" | "cache_restore" | "redis_build" | "docker_cold" | "seq_write";

type BenchRunner = (typeof bench.runners)[number];

const runnerOf = (provider: string, platform: "x64" | "macos"): BenchRunner | undefined =>
  bench.runners.find((runner) => runner.provider === provider && runner.platform === platform);

const value = (runner: BenchRunner | undefined, key: Metric | "redis_cost") =>
  (runner?.medians as Record<string, number | null> | undefined)?.[key] ?? null;

export interface BenchRow {
  label: string;
  /** The machines compared, such as "linux x64 · 4 vCPU". */
  tag: string;
  provider: number;
  github: number;
  unit: "s" | "MB/s";
  /** Higher is better (throughput) rather than lower (seconds). */
  higher: boolean;
  /** How many times better or worse, at least 1. */
  ratio: number;
  better: boolean;
  /** The words under a better ratio. */
  caption: string;
}

const TIME_ROWS: { key: Metric; label: string }[] = [
  { key: "apt_install", label: "apt-get install" },
  { key: "cache_restore", label: "Restore actions/cache" },
  { key: "redis_build", label: "Compile Redis" },
  { key: "docker_cold", label: "Docker build, cold cache" },
];

/** Providers whose page also shows sequential writes, because it's what they're known for. */
const WRITE_ROWS = new Set<IntegrationId>(["ubicloud"]);

function benchRow(
  label: string,
  tag: string,
  provider: number,
  github: number,
  unit: BenchRow["unit"],
  caption?: string,
): BenchRow {
  const higher = unit !== "s";
  const better = higher ? provider > github : provider < github;
  const ratio = higher ? provider / github : github / provider;

  return {
    label,
    tag,
    provider,
    github,
    unit,
    higher,
    ratio: better ? ratio : 1 / ratio,
    better,
    caption: caption ?? (higher ? "more MB/s" : "faster"),
  };
}

/** The provider's RunnersBench results next to GitHub-hosted's, best first. Empty when it wasn't benched. */
export function benchRows(id: IntegrationId): {
  time: BenchRow[];
  throughput: BenchRow[];
} {
  const empty = { time: [], throughput: [] };

  if (id === "github") return empty;
  const ours = runnerOf(id, "x64");
  const github = runnerOf("github", "x64")!;
  const time: BenchRow[] = [];

  if (ours) {
    const tag = `linux x64 · ${ours.vcpus} vCPU`;

    for (const { key, label } of TIME_ROWS) {
      const a = value(ours, key);
      const b = value(github, key);

      if (a !== null && b !== null) time.push(benchRow(label, tag, a, b, "s"));
    }
  }

  const mac = runnerOf(id, "macos");
  const githubMac = runnerOf("github", "macos")!;
  const macA = value(mac, "redis_build");
  const macB = value(githubMac, "redis_build");

  if (mac && macA !== null && macB !== null) {
    const larger = mac.vcpus > githubMac.vcpus;
    time.push(
      benchRow(
        "Compile Redis · macOS",
        `macos · ${mac.vcpus} vs ${githubMac.vcpus} vCPU`,
        macA,
        macB,
        "s",
        larger ? "faster, larger machine" : undefined,
      ),
    );
  }

  time.sort(
    (a, b) =>
      Number(b.better) - Number(a.better) || (b.better ? b.ratio - a.ratio : a.ratio - b.ratio),
  );
  const throughput: BenchRow[] = [];
  const writeA = value(ours, "seq_write");
  const writeB = value(github, "seq_write");

  if (ours && WRITE_ROWS.has(id) && writeA !== null && writeB !== null) {
    throughput.push(
      benchRow("Sequential write", `linux x64 · ${ours.vcpus} vCPU`, writeA, writeB, "MB/s"),
    );
  }

  return { time, throughput };
}

export interface StatCard {
  stat: string;
  title: string;
  line: string;
}

const usd = (n: number) => `$${Number(n.toPrecision(2))}`;
const times = (n: number) => (n >= 10 ? `${Math.round(n)}×` : `${n.toFixed(1)}×`);

/** Up to three cards for what the benchmarks and price list say in the provider's favor. */
export function statCards(id: IntegrationId): StatCard[] {
  if (id === "github") return [];
  const cards: StatCard[] = [];
  const ours = runnerOf(id, "x64");
  const github = runnerOf("github", "x64")!;
  const cost = value(ours, "redis_cost");
  const githubCost = value(github, "redis_cost")!;

  if (cost !== null && cost < githubCost) {
    cards.push({
      stat: times(githubCost / cost),
      title: "Cost per build",
      line: `${usd(cost)} vs ${usd(githubCost)} for one Redis compile`,
    });
  }

  const mac = runnerOf(id, "macos");
  const githubMac = runnerOf("github", "macos")!;
  const macTime = value(mac, "redis_build");
  const macGithub = value(githubMac, "redis_build")!;

  if (mac && macTime !== null && macTime < macGithub) {
    cards.push({
      stat: times(macGithub / macTime),
      title: "Faster Mac builds",
      line: `Redis compile, ${mac.vcpus} vs ${githubMac.vcpus} vCPU`,
    });
    const macCost = value(mac, "redis_cost");
    const macGithubCost = value(githubMac, "redis_cost")!;

    if (macCost !== null && macCost < macGithubCost) {
      cards.push({
        stat: times(macGithubCost / macCost),
        title: "Cheaper per Mac build",
        line: `${usd(macCost)} vs ${usd(macGithubCost)} per Redis compile`,
      });
    }
  }

  const windows = cellOf(id, "windows", 2);
  const githubWindows = cellOf("github", "windows", 2);

  if (windows && githubWindows && windows.usd < githubWindows.usd) {
    cards.push({
      stat: minuteText(windows.usd),
      title: "Windows minute",
      line: `vs GitHub’s ${minuteText(githubWindows.usd)}, 2 vCPU`,
    });
  }

  const four = cellOf(id, "linux", 4);
  const githubFour = 0.012;

  if (four && four.usd < githubFour) {
    cards.push({
      stat: minuteText(four.usd),
      title: "4 vCPU Linux minute",
      line: `vs GitHub’s ${minuteText(githubFour)}`,
    });
  }

  return cards.slice(0, 3);
}

const rowOf = (id: string) => RUNNER_TABLE_ROWS.find((row) => row.id === id);

function cellOf(
  id: string,
  platform: TablePlatform,
  vcpus: 2 | 4 | 8 | 16,
): RunnerCell | undefined {
  return rowOf(id)?.cells[cellKey(platform, vcpus)];
}

const PLATFORM_WORDS: Record<TablePlatform, string> = {
  linux: "Linux x64",
  arm: "Linux Arm",
  windows: "Windows",
  macos: "macOS",
};

/** The hero's price card: the cheapest runner's minute, that runner, and the plan it needs. */
export function priceCard(id: IntegrationId) {
  const row = rowOf(id);
  const order: TablePlatform[] = ["linux", "arm", "windows", "macos"];
  let cheapest: { cell: RunnerCell; platform: TablePlatform } | undefined;

  for (const platform of order) {
    for (const size of platform === "macos" ? ([2] as const) : TABLE_SIZES) {
      const cell = row?.cells[cellKey(platform, size)];

      if (cell && (!cheapest || cell.usd < cheapest.cell.usd)) cheapest = { cell, platform };
    }

    if (cheapest) break;
  }

  const entry = entryPlan(id);
  const perMinute = providerPlans(id)?.perMinute;

  return {
    price: cheapest ? minuteText(cheapest.cell.usd) : perMinute ? minuteText(perMinute) : null,
    // "2 vCPU Linux x64 · Pay as you go": the label and allowance are in the sections below.
    line: [
      cheapest
        ? `${cheapest.cell.vcpus} vCPU ${PLATFORM_WORDS[cheapest.platform]}`
        : perMinute
          ? "2 vCPU Linux x64"
          : null,
      entry?.plan,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

export interface MachineRow {
  platform: string;
  /** One cell per size in TABLE_SIZES, or a single runner for macOS. */
  cells: (RunnerCell | null)[] | RunnerCell;
}

/** Every runner the price list has for the provider, by platform and size. */
export function machineRows(id: IntegrationId): MachineRow[] {
  const row = rowOf(id);

  if (!row) return [];
  const rows: MachineRow[] = [];

  for (const platform of ["linux", "arm", "windows"] as const) {
    const cells = TABLE_SIZES.map((size) => row.cells[cellKey(platform, size)] ?? null);

    if (cells.some(Boolean)) rows.push({ platform: PLATFORM_WORDS[platform], cells });
  }

  const mac = row.cells[cellKey("macos", 2)];

  if (mac) rows.push({ platform: PLATFORM_WORDS.macos, cells: mac });

  return rows;
}

export interface PlanCard {
  name?: string;
  fee: string;
  per?: string;
  included: string;
  bullets: string[];
  tag?: string;
}

const feeOf = (plan: ProviderPlan) =>
  plan.feeUsd === null
    ? { fee: "Custom", per: "contact sales" }
    : plan.feeUsd
      ? { fee: `$${plan.feeUsd.toLocaleString("en-US")}`, per: "a month" }
      : plan.feeUsd === 0
        ? { fee: "$0", per: "a month" }
        : { fee: "Included", per: undefined };

/** The provider's plans as cards, or none when it sells only one. */
export function planCards(id: IntegrationId): {
  cards: PlanCard[];
  note?: string;
} {
  const plans = providerPlans(id);

  if (!plans || plans.plans.length < 2 || id === "github") return { cards: [] };
  const entry = plans.plans.find((plan) => !plan.trial) ?? plans.plans[0]!;
  const tagEntry = (entry.feeUsd ?? 0) > 0 || plans.plans[0] !== entry;

  const cards = plans.plans.map((plan) => {
    const { fee, per } = feeOf(plan);

    const bullets = plan.limits
      ? [plans.limitsLabel ? `${plans.limitsLabel}: ${plan.limits}` : plan.limits]
      : [];

    return {
      // "$20 plan" says no more than its price does.
      name: plan.name.startsWith("$") ? undefined : plan.name,
      fee,
      per,
      included: plan.included,
      bullets,
      tag: plan === entry && tagEntry ? "Minimum for CI" : plan.trial ? "Trial" : undefined,
    };
  });

  return { cards, note: plans.note };
}

/** What the YAML diff asks the relay for, and which of the provider's runners that gets. */
export function shapeExample(id: IntegrationId) {
  const linux = cellOf(id, "linux", 4) ?? cellOf(id, "linux", 2);

  if (linux)
    return {
      inputs: ["os: linux", `cpus: ${linux.vcpus}`],
      label: linux.label,
    };
  const arm = cellOf(id, "arm", 4) ?? cellOf(id, "arm", 2);

  if (arm) return { inputs: ["arch: arm64", `cpus: ${arm.vcpus}`], label: arm.label };

  return { inputs: ["os: linux", "cpus: 4"], label: null };
}

/**
 * Where the provider stops taking jobs on its own, in its own words, and what the Router does
 * there. `routed` is only set where the Router already passes jobs on at that limit.
 */
export const LIMITS: Partial<Record<IntegrationId, { alone: string; routed?: string }>> = {
  boat: {
    alone:
      "Past 60 starts an hour or 200 a day on the $20 plan, jobs pause until someone re-runs them.",
    routed:
      "When Boat's starts for the hour or day run out, jobs go to GitHub‑hosted instead of pausing.",
  },
  groundbox: {
    alone: "The Free plan runs 20 jobs at once, and the rest wait their turn.",
  },
  luxor: {
    alone: "The free Starter plan runs 5 jobs at once, and the rest wait their turn.",
  },
  checklane: {
    alone: "An organization runs up to 64 vCPUs at once, and the rest wait their turn.",
  },
};

/** What the provider needs before it runs a job, at the foot of the price card. */
export const NEEDS_FIRST: Partial<Record<IntegrationId, string>> = {
  boat: "Needs Boat's $20 plan or higher",
  ubicloud: "Needs a card on file with Ubicloud",
  flamewill: "Needs a GitHub organization and $10 of credit",
  starsling: "Needs a GitHub organization",
  monkci: "Needs a GitHub organization",
  latchkey: "Needs a GitHub organization",
  lizard: "Needs a GitHub organization",
  homemade: "Needs a GitHub organization",
  berrybox: "Needs a GitHub organization and a private repo",
};
