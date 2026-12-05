// The integration pages (src/pages/integrations/): one per place a relay can send a job, built from
// @relayrunner/providers so they say what the dashboard says. The header, footer and llms.txt link
// them from this list.
import {
  BASE_BOOK,
  BILLING_PROVIDERS,
  HOSTED_PROVIDER_IDS,
  isBillingProvider,
  priceAt,
  PROVIDERS,
  rateName,
  ratePrices,
  rateText,
  type BillingProviderInfo,
  type ProviderId,
} from "@relayrunner/providers";

/** The runner clouds added on 2026-11-17, named here so their pages exist whichever list holds them. */
export const NEWER_CLOUD_IDS = [
  "starsling",
  "monkci",
  "runloft",
  "latchkey",
  "berrybox",
  "celesto",
  "instabox",
] as const satisfies readonly ProviderId[];

export const INTEGRATION_IDS = [
  ...new Set([...HOSTED_PROVIDER_IDS, ...NEWER_CLOUD_IDS, "github"] as const),
] as const satisfies readonly ProviderId[];

export type IntegrationId = (typeof INTEGRATION_IDS)[number];

export const integrationPath = (id: IntegrationId) => `/integrations/${id}`;

// The first line under each page's headline: who runs the job and where.
const INTROS: Record<IntegrationId, string> = {
  blacksmith:
    "Blacksmith runs GitHub Actions jobs on its own machines, under your Blacksmith account.",
  depot: "Depot runs GitHub Actions jobs on its own machines, under your Depot account.",
  namespace:
    "Namespace runs GitHub Actions jobs on runners sized by profile, under your Namespace account.",
  warpbuild:
    "WarpBuild runs GitHub Actions jobs on its own machines, under your WarpBuild account.",
  ubicloud: "Ubicloud runs GitHub Actions jobs on its own machines, under your Ubicloud account.",
  boat: "Boat runs each GitHub Actions job in a fresh Linux VM, under your Boat account.",
  "runs-on": "RunsOn starts a runner for each job in your own AWS account.",
  starsling:
    "StarSling runs GitHub Actions jobs on its own machines, under your StarSling account.",
  monkci: "Monk CI runs GitHub Actions jobs on its own machines, under your Monk CI account.",
  runloft: "Runloft runs GitHub Actions jobs on its own machines, under your Runloft account.",
  latchkey: "Latchkey runs GitHub Actions jobs on its own machines, under your Latchkey account.",
  berrybox: "BerryBox runs GitHub Actions jobs on its own machines, under your BerryBox account.",
  celesto: "Celesto runs GitHub Actions jobs on its own machines, under your Celesto account.",
  instabox: "InstaBox runs GitHub Actions jobs on its own machines, under your InstaBox account.",
  lizard:
    "Lizard runs each GitHub Actions job in its own Firecracker VM, under your Lizard account.",
  groundbox:
    "Groundbox runs each GitHub Actions job in a fresh single-use VM, under your Groundbox account.",
  checklane:
    "Checklane runs each GitHub Actions job in a fresh VM on its own bare-metal servers, under your Checklane account.",
  avrea:
    "Avrea runs each GitHub Actions job in a fresh VM on dedicated hardware, on Linux, Windows or macOS, under your Avrea account.",
  luxor:
    "Luxor runs each GitHub Actions job in a fresh VM on bare-metal AMD Ryzen or Apple silicon, under your Luxor account.",
  flamewill:
    "FlameWill runs each GitHub Actions job on its own fresh Arm machine with local NVMe, under your FlameWill account.",
  homemade:
    "Homemade runs each GitHub Actions job in a fresh VM that's deleted when the job ends, under your Homemade account.",
  github: "GitHub-hosted runners work in every repository with nothing to set up.",
};

// Where a provider works differently from the rest, in its own words on its page.
interface Quirks {
  /** Shown under its list prices. */
  priceNote?: string;
  /** The answer to "Do public repos run on it?", when it isn't "yes". */
  publicRepos?: string;
  /** Questions only this provider raises. */
  faqs?: { q: string; a: string }[];
}

/** A question for the runner clouds that only take jobs from GitHub organizations. */
const orgsOnly = (name: string) => ({
  q: `Can I use ${name} with a personal GitHub account?`,
  a: `No. ${name} only runs jobs for repositories owned by a GitHub organization. Jobs from a personal account's repos go to the next runner in your order.`,
});

const QUIRKS: Partial<Record<IntegrationId, Quirks>> = {
  starsling: { faqs: [orgsOnly("StarSling")] },
  monkci: { faqs: [orgsOnly("Monk CI")] },
  latchkey: { faqs: [orgsOnly("Latchkey")] },
  lizard: {
    faqs: [
      orgsOnly("Lizard"),
      {
        q: "What does Lizard's trial run?",
        a: "The 7-day trial includes $5 of usage and runs one small job at a time; medium and large start after your first payment. On Pro, usage past the plan's included amount is billed as you go, and jobs past its 40 vCPU at once (20 small) wait in Lizard's queue.",
      },
    ],
  },
  groundbox: {
    faqs: [
      {
        q: "What size does the groundbox label get?",
        a: "A job on the bare groundbox label gets a size Groundbox picks from the job's earlier runs, from 2 to 16 vCPU. A job with no history starts at 4 vCPU, and the default most is 8. It's billed at the size it ran at, so the dashboard can't price it from the label. To pin a size, use a label such as groundbox-4vcpu.",
      },
      {
        q: "What are Groundbox's flex runners?",
        a: "groundbox-flex and groundbox-flex-2vcpu through -16vcpu are the same sizes at half price. They only run in Groundbox's spare room, so a job on one may wait before it starts.",
      },
      {
        q: "Does Groundbox run Linux arm64 jobs?",
        a: "Yes: runs-on groundbox-2vcpu-arm, -4vcpu-arm, -8vcpu-arm or -16vcpu-arm (bare groundbox-arm is 4 vCPU) gets a fresh Ubuntu 24.04 arm64 VM per job on Google Axion, with 4 GB of memory a vCPU. It's $0.003, $0.006, $0.012 and $0.024 a minute, billed per second.",
      },
      {
        q: "Does Groundbox run Windows jobs?",
        a: "Yes: runs-on groundbox-windows-2vcpu, -4vcpu, -8vcpu or -16vcpu (bare groundbox-windows is 4 vCPU) gets a fresh Windows Server 2025 Datacenter VM per job, with 4 GB of memory a vCPU. It's $0.006, $0.012, $0.022 and $0.042 a minute, billed per second, and boot time isn't billed. On the free plan a Windows minute uses free minutes at 2x its size.",
      },
      {
        q: "Does Groundbox run macOS jobs?",
        a: "Yes: runs-on groundbox-macos gets a fresh macOS VM per job, 12 vCPU on Apple silicon M6 with 12 GB of memory, macOS 26 Tahoe and Xcode 27.2. It's $0.05 a minute, billed per second. On the free plan a macOS minute uses 15 free minutes.",
      },
    ],
  },
  avrea: {
    faqs: [
      {
        q: "What does Avrea cost?",
        a: "Avrea has no subscription. Each month comes with $12 of credit, and usage past it is billed per second: Linux x64 is $0.002 per vCPU-minute (4 vCPU with 16 GB is $0.008 a minute), Linux Arm on Apple M5 Max is $0.006, Windows $0.004, and macOS $0.08 a minute for 8 vCPU. The -4-vcpu-8gb and -8-vcpu-16gb sizes have half the memory for less.",
      },
      {
        q: "Which Ubuntu does RelayRunner ask Avrea for?",
        a: "24.04. Avrea's avrea-ubuntu-latest labels are moving to Ubuntu 26.04 one organization at a time, so RelayRunner's auto sizes pin avrea-ubuntu-24.04-<n>-vcpu to match GitHub's ubuntu-latest. Your own labels go through as you write them.",
      },
    ],
  },
  luxor: {
    faqs: [
      {
        q: "Do I need a paid Luxor plan?",
        a: "No. The Starter plan is free and comes with $100 of credit once you add a card. It runs up to 5 jobs at once and machines up to 4 vCPU and 8 GB, so RelayRunner's auto sizes stop at 4 vCPU. Team is $250 a month ($200 billed yearly) with $100 of credit a month, 100 jobs at once and up to 16 vCPU. Past the credit, Linux x64 is $0.002 and macOS $0.02 per vCPU-minute.",
      },
      {
        q: "Do my old Tenki labels still work?",
        a: "Yes. Luxor was called Tenki, and labels that start with tenki- keep running there. RelayRunner counts them as Luxor's.",
      },
    ],
  },
  flamewill: {
    faqs: [
      orgsOnly("FlameWill"),
      {
        q: "Is there a free tier?",
        a: "No. FlameWill has no subscription, but an organization only runs jobs once it has prepaid credit, from $10, which never expires. Jobs are billed per minute of their steps: $0.0009 a minute for 2 vCPU, $0.0022 for 4, $0.005 for 8 and $0.0096 for 16.",
      },
      {
        q: "Can FlameWill run x64 jobs?",
        a: "Not yet. Every FlameWill machine is Linux Arm (ARM64), so the Router only sends it jobs that ask for Arm. An x64-only binary or Docker image won't run there.",
      },
    ],
  },
  homemade: {
    faqs: [
      orgsOnly("Homemade"),
      {
        q: "Does the free plan work for CI?",
        a: "For small jobs. Hobby is free with 25 VM-hours a month, but it runs one VM at a time and only the nano and tiny (2 vCPU) sizes, so RelayRunner's auto sizes stop at tiny. Pro is $20 a month with $20 of usage included, every size up to 16 vCPU and no cap on VMs at once.",
      },
      {
        q: "What's on a Homemade runner?",
        a: "Ubuntu 24.04 with Docker, git and the basics. Unlike GitHub's image, Node, Python and Go aren't preinstalled, so add actions/setup-node and the like to jobs that need them.",
      },
    ],
  },
  checklane: {
    faqs: [
      {
        q: "How far do Checklane's free minutes go?",
        a: "Checklane gives 3,000 free minutes a month, counted on a 2 vCPU machine, so they're 1,500 minutes on 4 vCPU and 750 on 8. They reset on the 1st (UTC) and need no card. Past them, jobs run on credit you buy up front. With neither left, Checklane leaves new jobs queued until you buy credit.",
      },
      {
        q: "Which runners does Checklane have?",
        a: "Linux x64 only, on Ubuntu 26.04: checklane-2vcpu, -4vcpu, -8vcpu and -16vcpu, with 4 GB of memory a vCPU, at $0.001 per vCPU-minute. A bare checklane label is your organization's default size in Checklane, 4 vCPU until you change it, so RelayRunner always asks for a size. An organization runs up to 64 vCPUs at once, and jobs past that wait in Checklane's queue.",
      },
    ],
  },
  runloft: {
    faqs: [
      {
        q: "Which runners does Runloft have?",
        a: "Every account runs Linux x64 and Arm runners from 2 to 32 vCPU. Windows and macOS runners are turned on per account when you ask Runloft.",
      },
    ],
  },
  instabox: {
    faqs: [
      {
        q: "Which runners does InstaBox's free plan run?",
        a: "Only instabox-medium (4 vCPU). Other sizes need a paid plan, and InstaBox leaves jobs for them queued until you have one.",
      },
    ],
  },
  berrybox: {
    publicRepos:
      "No. BerryBox only runs jobs from private repositories, so a public repo's jobs go to the next runner in your order.",
    faqs: [orgsOnly("BerryBox")],
  },
  boat: {
    priceNote:
      "CI needs Boat's $20 plan or higher, which comes back as VM time. Starts past the plan's limits cost $0.03 to $0.07 each.",
    publicRepos:
      "Not by default. Boat refuses jobs from public repos until you allow them with boat ci public, and then runs only the people you list.",
    faqs: [
      {
        q: "What happens when I reach Boat's start limits?",
        a: "Each job is one start, and Boat caps starts per minute, hour and day: 12, 60 and 200 on the $20 plan. Past the hour or day limit a job shows Paused by plan limit on GitHub and waits until someone re-runs it. Putting your own machines first in the runner order keeps those starts for when you need them.",
      },
      {
        q: "Which runners does Boat have?",
        a: "Linux x64 only, on Ubuntu 24.04: boat-small (2 vCPU), boat (4 vCPU), boat-large (8 vCPU) and boat-xlarge (16 vCPU, on the $100 plan and up). For macOS, Windows or Arm, put another runner after Boat in your order.",
      },
    ],
  },
};

export interface Integration {
  id: IntegrationId;
  name: string;
  summary: string;
  intro: string;
  labels: string;
  example: string;
  setup: string;
  docsUrl?: string;
  dashboardUrl?: string;
  /** Each rate's list price on the day the site was built, such as { name: "Linux", price: "$0.004/min per vCPU" }. */
  prices: { name: string; price: string }[];
  /** How to connect its billing, for the providers whose real spend the dashboard can read. */
  billing?: BillingProviderInfo;
  quirks: Quirks;
}

export function integration(id: IntegrationId): Integration {
  const { name, summary, labels, example, setup, docsUrl, dashboardUrl } = PROVIDERS[id];
  const prices = ratePrices(BASE_BOOK, id).flatMap(({ rate, per, history }) => {
    // The price on the day the site was built; a dated row that hasn't started isn't shown.
    const today = priceAt(history);
    if (!today) return [];
    const price = rateText(today.usd);
    return [{ name: rateName(rate), price: per === "vcpu" ? `${price} per vCPU` : price }];
  });
  return {
    id,
    name,
    summary,
    intro: INTROS[id],
    labels,
    example: example!,
    setup: setup!,
    docsUrl,
    dashboardUrl,
    prices,
    billing: isBillingProvider(id) ? BILLING_PROVIDERS[id] : undefined,
    quirks: QUIRKS[id] ?? {},
  };
}

export const INTEGRATIONS = INTEGRATION_IDS.map(integration);

/** Where people suggest a provider we don't support yet: a GitHub issue, or email. */
export const SUGGEST_ISSUE_URL =
  "https://github.com/relayrunner/relayrunner/issues/new?title=Integration%20request%3A%20";
export const SUGGEST_EMAIL = "mailto:feedback@relayrunner.app?subject=Integration%20request";
