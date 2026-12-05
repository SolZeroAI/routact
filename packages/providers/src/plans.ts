// The plans each provider sells for GitHub Actions: what a month costs, what it includes and how
// the plans differ. The dashboard lists runner clouds by their cheapest plan for real CI and shows every plan
// on the provider's page, next to its machine prices. Nothing tells RelayRunner which plan a
// workspace is on, so nothing here is used to price jobs: costs still come from the price list
// (prices.ts), and the per-minute price shown beside a plan is read from it too.
//
// These live in code only as a small starting point. They will move to the database, so plans can
// be edited without a deploy and a workspace's own plan can be saved against them.
import { BASE_BOOK, listRate } from "./prices.ts";
import type { ProviderId } from "./index.ts";

export const PLATFORMS = ["x64", "arm", "mac", "win"] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface ProviderPlan {
  /** The plan's name, as the provider calls it. */
  name: string;
  /**
   * USD a month before any usage. Null when the provider prices it on request; left out where the
   * plan isn't bought for CI (GitHub's).
   */
  feeUsd?: number | null;
  /** What it includes for CI each month, in the provider's terms ("3,000 min", "$10 credit"). */
  included: string;
  /** What sets it apart from the provider's other plans (job-start limits, sizes), when anything. */
  limits?: string;
  /**
   * A free trial, or a free tier too small for real CI (one machine at a time), so the list's
   * Starts at skips it and shows the plan people need.
   */
  trial?: boolean;
}

export interface ProviderPlans {
  /** Cheapest first. The first is the one the list shows. */
  plans: readonly ProviderPlan[];
  /** What the limits column means for this provider, such as "Job starts". */
  limitsLabel?: string;
  /** A line under the plans: what's true of all of them. */
  note?: string;
  platforms: readonly Platform[];
  /** Where to sign up and connect the provider's GitHub App. */
  connectUrl?: string;
  /** USD for a 2 vCPU Linux minute, for providers the price list doesn't have. */
  perMinute?: number;
  /** The page these were read from, and when. */
  source: string;
  checked: string;
}

/**
 * Plans for the third-party runner clouds you add by connecting their GitHub App and using their
 * label, plus GitHub's own. Read from each provider's pricing page on `checked`.
 */
export const PLANS: Partial<Record<ProviderId, ProviderPlans>> = {
  blacksmith: {
    plans: [
      { name: "Pay as you go", feeUsd: 0, included: "3,000 min a month" },
      { name: "Enterprise", feeUsd: null, included: "Custom" },
    ],
    note: "No concurrency limits on any plan.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://app.blacksmith.sh",
    source: "https://www.blacksmith.sh/pricing",
    checked: "2026-11-29",
  },
  depot: {
    plans: [
      { name: "Developer", feeUsd: 20, included: "2,000 min a month" },
      { name: "Startup", feeUsd: 200, included: "20,000 min a month" },
      { name: "Business", feeUsd: null, included: "Custom" },
    ],
    note: "Paid plans start with a 7-day trial. Concurrency is unlimited on every plan.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://depot.dev/sign-up",
    source: "https://depot.dev/pricing",
    checked: "2026-11-29",
  },
  namespace: {
    plans: [
      { name: "Developer", feeUsd: 0, included: "None", limits: "32 vCPU" },
      { name: "Team", feeUsd: 100, included: "100,000 unit min a month", limits: "64 vCPU" },
      { name: "Business", feeUsd: 250, included: "250,000 unit min a month", limits: "160 vCPU" },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    limitsLabel: "Linux at once",
    note: "A unit minute is 1 vCPU and 2 GB for a minute, so a 2 vCPU Linux runner uses 2 a minute. Windows counts double and macOS ten times, and Windows runners need Team or higher. New accounts get a 30-day trial with no card.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://cloud.namespace.so",
    // 2 vCPU, 8 GB on the pay-as-you-go Developer plan; minutes inside a paid plan cost a third less.
    perMinute: 0.006,
    source: "https://namespace.so/pricing",
    checked: "2026-11-29",
  },
  warpbuild: {
    plans: [
      { name: "Pay as you go", feeUsd: 0, included: "$10 credit at sign-up" },
      { name: "Enterprise", feeUsd: null, included: "Custom" },
    ],
    note: "Job concurrency is unlimited.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://app.warpbuild.com",
    source: "https://www.warpbuild.com/pricing",
    checked: "2026-11-29",
  },
  ubicloud: {
    plans: [{ name: "Pay as you go", feeUsd: 0, included: "$2.50 credit a month" }],
    note: "Needs a card on file before it runs anything. New accounts get premium x64 runners by default, at $0.002 per 2 vCPU minute against standard's $0.00125, so RelayRunner prices x64 at premium. Premium can be turned off in Ubicloud's settings.",
    platforms: ["x64", "arm"],
    connectUrl: "https://console.ubicloud.com/?setup=github_actions",
    source: "https://www.ubicloud.com/docs/about/pricing",
    checked: "2026-11-29",
  },
  boat: {
    plans: [
      {
        name: "$20 plan",
        feeUsd: 20,
        included: "$20 of VM time",
        limits: "12/min · 60/hr · 200/day",
      },
      {
        name: "$100 plan",
        feeUsd: 100,
        included: "$100 of VM time",
        limits: "30/min · 210/hr · 840/day",
      },
      {
        name: "$500 plan",
        feeUsd: 500,
        included: "$500 of VM time",
        limits: "65/min · 420/hr · 1,680/day",
      },
      {
        name: "$2,000 plan",
        feeUsd: 2000,
        included: "$2,000 of VM time",
        limits: "90/min · 600/hr · 2,400/day",
      },
    ],
    limitsLabel: "Job starts",
    note: "CI needs the $20 plan or higher. The first plan starts with a 7-day trial that needs a card (25 hours, 2 at once, no large sizes). Each plan's fee comes back as VM time at machine prices, and unused time ends with the month. Starts past the plan's cost $0.03 to $0.07 each. boat-xlarge needs $100 or more.",
    platforms: ["x64"],
    connectUrl: "https://boat.dev/dashboard?tab=ci",
    source: "https://docs.boat.dev/pricing",
    checked: "2026-11-29",
  },
  // Listed runner clouds, read from their own pages on 2026-11-17.
  starsling: {
    plans: [{ name: "Pay as you go", feeUsd: 0, included: "2,000 min in the first month" }],
    note: "Concurrency is unlimited. GPU runners are available on request.",
    platforms: ["x64"],
    connectUrl: "https://runners.starsling.dev/login",
    source: "https://starsling.dev/pricing",
    checked: "2026-11-29",
  },
  monkci: {
    plans: [
      { name: "Free trial", feeUsd: 0, included: "5,000 min for 14 days", trial: true },
      { name: "Pro", feeUsd: 20, included: "5,000 min a month" },
      { name: "Max", feeUsd: 100, included: "20,000 min a month" },
      { name: "Custom", feeUsd: null, included: "Custom" },
    ],
    note: "Builds stop when the trial ends. Users are unlimited. GitHub organizations only.",
    platforms: ["x64"],
    connectUrl: "https://app.monkci.com",
    source: "https://monkci.com/pricing",
    checked: "2026-11-29",
  },
  runloft: {
    plans: [{ name: "Pay as you go", feeUsd: 0, included: "3,000 Linux min a month" }],
    note: "Credit is prepaid from $5. Linux x64 and Arm run up to 32 vCPU on every account, up to 200 jobs at once. Windows and macOS are turned on per account on request, and free minutes don't cover them.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://runloft.dev/app/",
    source: "https://runloft.dev/pricing/",
    checked: "2026-11-29",
  },
  latchkey: {
    plans: [
      {
        name: "Developer",
        feeUsd: 5,
        included: "2,000 min a month",
        limits: "20 jobs, 1 repo, 1 seat",
      },
      {
        name: "Launch",
        feeUsd: 19,
        included: "4,000 min a month",
        limits: "40 jobs, 10 repos, 3 seats",
      },
      {
        name: "Scale",
        feeUsd: 49,
        included: "6,000 min a month",
        limits: "80 jobs, 40 repos, 5 seats",
      },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    limitsLabel: "Jobs at once, repos, seats",
    note: "Launch has a 30-day trial. Minutes count as latchkey-small minutes. Extra seats are $5 each. GitHub organizations only.",
    platforms: ["x64"],
    connectUrl: "https://github.com/apps/latchkey-app",
    source: "https://latchkey.dev/pricing",
    checked: "2026-11-29",
  },
  berrybox: {
    plans: [
      { name: "Pay as you go", feeUsd: 0, included: "None", limits: "16 vCPU" },
      { name: "Build", feeUsd: 100, included: "$100 credit a month", limits: "64 vCPU" },
    ],
    limitsLabel: "At once",
    note: "Credit is prepaid, $20 at a time. Private repositories in GitHub organizations only.",
    platforms: ["x64"],
    connectUrl: "https://berrybox.io/login",
    source: "https://docs.berrybox.io/docs/teams-and-billing/billing",
    checked: "2026-11-29",
  },
  celesto: {
    plans: [
      { name: "Pay as you go", feeUsd: 0, included: "$5 trial credit, up to Standard (2 vCPU)" },
    ],
    note: "Credit is prepaid from $2.01. The trial credit lasts 30 days.",
    platforms: ["x64"],
    connectUrl: "https://celesto.ai/sign-up",
    source: "https://celesto.ai/pricing",
    checked: "2026-11-29",
  },
  instabox: {
    plans: [
      {
        name: "Free",
        feeUsd: 0,
        included: "None",
        limits: "1 machine, instabox-medium only",
        trial: true,
      },
      {
        name: "Pro",
        feeUsd: 20,
        included: "$20 credit a month",
        limits: "100 machines, up to 8 vCPU",
      },
      {
        name: "Builder",
        feeUsd: 100,
        included: "$100 credit a month",
        limits: "200 machines, up to 16 vCPU",
      },
      {
        name: "Team",
        feeUsd: 500,
        included: "$500 credit a month",
        limits: "500 machines, up to 32 vCPU",
      },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    limitsLabel: "At once",
    note: "Usage is $0.004 per vCPU-hour plus $0.00225 per GiB-hour, billed per second, on top of the plan. Paid plans include a number of machine starts, and each CI job is one: Pro 30 a minute, 200 an hour and 500 a day (Builder 50, 700, 2,500; Team 100, 1,200, 6,000). Past the hour's or day's, jobs are blocked unless an admin allows extra starts at $0.05 each.",
    platforms: ["x64"],
    connectUrl: "https://instabox.sh",
    source: "https://instabox.sh/docs/account/pricing",
    checked: "2026-11-29",
  },
  lizard: {
    plans: [
      {
        name: "Trial",
        feeUsd: 0,
        included: "$5 usage for 7 days",
        limits: "1 small",
        trial: true,
      },
      { name: "Pro", feeUsd: 19, included: "$19 usage a month", limits: "40 vCPU" },
      { name: "Pro 5x", feeUsd: 99, included: "$99 usage a month", limits: "220 vCPU" },
      { name: "Pro 20x", feeUsd: 499, included: "$499 usage a month", limits: "1,200 vCPU" },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    limitsLabel: "Running at once",
    note: "Plans cover all of Lizard (apps, databases, Sandboxes), and usage past the plan's is pay as you go, per second. The trial needs a card and runs one small at a time; medium and large start after the first payment. GitHub organizations only.",
    platforms: ["x64"],
    connectUrl: "https://lizard.build/ci",
    source: "https://lizard.build/pricing",
    checked: "2026-11-29",
  },
  groundbox: {
    plans: [
      {
        name: "Free",
        feeUsd: 0,
        included: "3,000 min a month, and up to $20 usage to start",
        limits: "20 jobs at once, up to 1 hour, no card",
      },
      { name: "Pro", feeUsd: 20, included: "$20 usage a month", limits: "Jobs up to 6 hours" },
    ],
    note: "Minutes count in 2 vCPU minutes, so a 4 vCPU minute uses 2. Usage past the plan's is pay as you go, billed per second, and Pro is also $200 a year. The Free plan's usage is one-time: $5 to start, $5 more for connecting GitHub and $10 more for the first CI job. Linux x64, Linux arm64, Windows and macOS, in public and private repos, for organizations and personal accounts. Linux arm64 is $0.003 to $0.024 a minute (2 to 16 vCPU). Windows is $0.007 to $0.049 a minute (2 to 16 vCPU) from December 1, 2026, $0.006 to $0.042 before; on the Free plan a Windows minute uses free minutes at 2x its size, so a 4 vCPU minute uses 4. macOS is $0.05 a minute; on the Free plan a macOS minute uses 15 free minutes.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://app.groundbox.dev",
    source: "https://groundbox.dev/pricing",
    checked: "2026-11-29",
  },
  checklane: {
    plans: [
      {
        name: "Pay as you go",
        feeUsd: 0,
        included: "3,000 min a month",
        limits: "64 vCPUs at once",
      },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    note: "Minutes count in 2 vCPU minutes, so a 4 vCPU minute uses 2, and they need no card. Past them, jobs run on prepaid credit (from $50, it doesn't expire); with neither left, new jobs wait in the queue. Linux x64 only, for organizations and personal accounts.",
    platforms: ["x64"],
    connectUrl: "https://checklane.sh/docs",
    source: "https://checklane.sh/docs/billing",
    checked: "2026-11-29",
  },
  avrea: {
    plans: [
      { name: "Pay as you go", feeUsd: 0, included: "$12 credit a month" },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    note: "Billed per second, with no per-seat fees. Concurrency caps start lower on the free credit and rise with paid usage. For organizations and personal accounts.",
    platforms: ["x64", "arm", "mac", "win"],
    connectUrl: "https://console.avrea.com",
    source: "https://avrea.com/pricing",
    checked: "2026-11-29",
  },
  luxor: {
    plans: [
      {
        name: "Starter",
        feeUsd: 0,
        included: "$100 credit once, with a card",
        limits: "5 jobs at once, up to 4 vCPU",
      },
      {
        name: "Team",
        feeUsd: 250,
        included: "$100 credit a month",
        limits: "100 jobs at once, up to 16 vCPU",
      },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    note: "Billed per second. Team is $200 a month billed yearly. Linux x64 and macOS, no Arm.",
    platforms: ["x64", "mac"],
    connectUrl: "https://luxor.ai/docs/runners/quickstart",
    source: "https://luxor.ai/docs/pricing",
    checked: "2026-11-29",
  },
  flamewill: {
    plans: [
      {
        name: "Prepaid",
        feeUsd: 0,
        included: "Credit from $10, it doesn't expire",
        limits: "20 jobs at once",
      },
      { name: "Pro", feeUsd: null, included: "On request", limits: "More jobs at once" },
    ],
    note: "No subscription and no free tier: an organization runs jobs once it has credit. Billed per minute of the job's steps. Linux Arm only, for organizations.",
    platforms: ["arm"],
    connectUrl: "https://flamewill.com/docs/",
    source: "https://flamewill.com/pricing/",
    checked: "2026-11-29",
  },
  homemade: {
    plans: [
      {
        name: "Hobby",
        feeUsd: 0,
        included: "25 VM-hours a month",
        limits: "1 VM at once, nano and tiny only",
        trial: true,
      },
      { name: "Pro", feeUsd: 20, included: "$20 credit a month", limits: "No cap, every size" },
      { name: "Enterprise", feeUsd: null, included: "Custom", limits: "Custom" },
    ],
    note: "Runners count toward the plan's VM limits, and a job over a limit waits in the queue. Billed per second. Linux x64 only, for organizations.",
    platforms: ["x64"],
    connectUrl: "https://docs.homemade.dev/ci-runners",
    source: "https://docs.homemade.dev/pricing",
    checked: "2026-11-29",
  },
  github: {
    plans: [
      { name: "Free", included: "$12 a month, about 2,000 Linux min" },
      { name: "Pro", included: "$18 a month, about 3,000 Linux min" },
      { name: "Team", included: "$18 a month, about 3,000 Linux min" },
      { name: "Enterprise Cloud", included: "$300 a month, about 50,000 Linux min" },
    ],
    note: "Each plan includes a dollar amount of runner time in private repositories, reset every billing cycle. Standard runners are free in public repositories.",
    platforms: ["x64", "arm", "mac", "win"],
    source: "https://docs.github.com/en/billing/concepts/product-billing/github-actions",
    checked: "2026-11-29",
  },
};

/** The runner clouds the Providers page offers to add: GitHub's own runners need no adding. */
export const RUNNER_CLOUD_IDS = (Object.keys(PLANS) as ProviderId[]).filter(
  (id) => id !== "github",
);

export const providerPlans = (provider: string): ProviderPlans | undefined =>
  Object.hasOwn(PLANS, provider) ? PLANS[provider as ProviderId] : undefined;

// The 2 vCPU Linux runner each provider's per-minute price is quoted for.
const TWO_VCPU_LABEL: Partial<Record<ProviderId, string>> = {
  blacksmith: "blacksmith-2vcpu-ubuntu-2404",
  depot: "depot-ubuntu-24.04",
  warpbuild: "warp-ubuntu-latest-x64-2x",
  ubicloud: "ubicloud-standard-2",
  boat: "boat-small",
  starsling: "starsling-ubuntu-24.04-2",
  monkci: "monkci-ubuntu-24.04-2",
  runloft: "runloft-ubuntu-24.04",
  latchkey: "latchkey-small",
  berrybox: "berrybox-2vcpu-ubuntu-2404",
  celesto: "celesto-standard",
  instabox: "instabox-small",
  lizard: "lizard-small-ubuntu-2404",
  groundbox: "groundbox-2vcpu",
  checklane: "checklane-2vcpu",
  avrea: "avrea-ubuntu-24.04-2-vcpu",
  luxor: "luxor-ubuntu-small-2c-4g",
  // FlameWill has no x64, so its 2 vCPU Arm runner stands in.
  flamewill: "flamewill-2vcpu-8gb-ubuntu-2404",
  homemade: "homemade-tiny",
};

/** USD for a 2 vCPU Linux minute at list price, or null when unknown. */
export function twoVcpuMinute(provider: string): number | null {
  const label = TWO_VCPU_LABEL[provider as ProviderId];
  if (label) return listRate(BASE_BOOK, provider as ProviderId, label);
  return providerPlans(provider)?.perMinute ?? null;
}

/**
 * What the cheapest plan you can run real CI on costs a month: "$20/mo", or "Pay as you go" when
 * usage is all you pay. Trials and one-machine free tiers don't count.
 */
export function startsAt({ plans }: ProviderPlans): string {
  const fee = (plans.find((plan) => !plan.trial) ?? plans[0]!).feeUsd;
  return fee ? `$${fee.toLocaleString("en-US")}/mo` : "Pay as you go";
}
