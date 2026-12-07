import { escapeHtml, renderEmailCard, type RenderedEmail, withUnsubscribe } from "./card.ts";

/**
 * Something in a workspace that needs one of its owners or admins (apps/api/src/alerts): an
 * integration that stopped working (including a provider's own price file that can't be read), a runner that's offline, low on disk, removed on GitHub or
 * failing jobs in setup, or jobs that couldn't be routed.
 */
export type WorkspaceProblem =
  | { kind: "app-suspended"; account: string; settingsUrl: string }
  | { kind: "provider-token"; providerName: string }
  | { kind: "price-file"; providerName: string; error: string }
  | { kind: "telemetry-paused" }
  | { kind: "log-bucket-paused" }
  | ({ kind: "github-minutes-unread" } & UnreadGitHubMinutes)
  | ({ kind: "machine-unhealthy" } & UnhealthyMachineProblem)
  | { kind: "runner-offline"; machine: string; machineId: string; since: Date }
  | { kind: "runner-low-disk"; machine: string; machineId: string; freeGb: number }
  | { kind: "runner-removed"; machine: string; machineId: string }
  | { kind: "jobs-unroutable"; count: number };

/**
 * A machine the Router stopped sending jobs to because they kept failing before they got going.
 * `skipping` is false when the workspace turned off skipping runners that aren't working.
 */
export type UnhealthyMachineProblem = {
  machine: string;
  machineId: string;
  cause: "disk_full" | "setup_failed";
  failures: number;
  skipping: boolean;
};

/**
 * A GitHub account whose minutes can't be read for a reason someone has to fix, while a GitHub
 * step has a minutes limit: the Router can't judge the limit, so it lets jobs through.
 */
export type UnreadGitHubMinutes = {
  account: string;
  accountType: string;
  reason: UnreadReason;
};

/**
 * Why an account's minutes can't be read that someone has to fix. The billing poll backs these
 * off too (REFUSALS in apps/api/src/providers/minutes/actions-billing.ts). The dashboard words the same
 * three in apps/web/src/lib/actions-usage.ts (unavailableText).
 */
export const UNREAD_REASONS = [
  "sign_in_needed",
  "missing_permission",
  "enterprise_permission",
] as const;

export type UnreadReason = (typeof UNREAD_REASONS)[number];

export const isUnreadReason = (reason: string | null | undefined): reason is UnreadReason =>
  (UNREAD_REASONS as readonly (string | null | undefined)[]).includes(reason);

/** What fixes an account's unreadable GitHub minutes, as one sentence. */
export function githubMinutesFix({ account, accountType, reason }: UnreadGitHubMinutes) {
  switch (reason) {
    case "sign_in_needed":
      return `GitHub only shows a personal account's minutes to its owner, so ${account} needs to sign in to Kinhin Relay again.`;
    case "missing_permission":
      return accountType === "Organization"
        ? `Install the Kinhin Relay Spend App on ${account} to share its billing.`
        : `${account} needs to sign out of Kinhin Relay and sign in again to approve the App's Plan permission.`;
    case "enterprise_permission":
      return "An enterprise owner needs to accept Kinhin Relay's enterprise billing permission.";
  }
}

export type WorkspaceProblemEmailInput = {
  workspace: string;
  /** Opens the links in this workspace, whichever one the reader had open last. */
  slug?: string;
  /** One email holds every problem of one kind of email that's due for the workspace at once. */
  problems: WorkspaceProblem[];
  /** Every problem in it was told before. */
  reminder?: boolean;
  dashboardUrl: string;
  settingsUrl?: string;
  /** Turns this kind of email off for this workspace. */
  unsubscribeUrl?: string;
};

/** To a workspace's owners and admins when something in it needs one of them. */
export function renderWorkspaceProblemEmail(input: WorkspaceProblemEmailInput): RenderedEmail {
  const items = input.problems.map((problem) => copy({ ...input, ...problem }));
  const [first] = items;

  if (!first) throw new Error("no problems to tell");
  const linkStyle = 'style="color:inherit;text-decoration:underline;"';

  const listed =
    items.length === 1
      ? {
          title: first.title,
          preheader: first.body,
          bodyHtml: escapeHtml(first.body),
          text: [first.body, "", `${first.label}: ${first.url}`],
          cta: { url: first.url, label: `${first.label} →` },
        }
      : {
          title: `${items.length} things need a look`,
          preheader: items.map((item) => item.title).join(" · "),
          bodyHtml: items
            .map(
              (item) =>
                `<p style="margin:0 0 16px;"><strong>${escapeHtml(item.title)}</strong><br>${escapeHtml(item.body)} <a href="${escapeHtml(item.url)}" ${linkStyle}>${escapeHtml(item.label)}</a></p>`,
            )
            .join(""),
          text: items.flatMap((item) => [item.title, item.body, `${item.label}: ${item.url}`, ""]),
          cta: { url: page(input, "/runners"), label: "Open Kinhin Relay →" },
        };

  const settings = input.settingsUrl ?? `${input.dashboardUrl}/settings/notifications`;
  const unsubscribe = input.unsubscribeUrl;

  const email = renderEmailCard({
    ...listed,
    subject: `${input.reminder ? "Reminder: " : ""}${listed.title} (${input.workspace})`,
    eyebrow: input.workspace,
    text: [
      ...listed.text,
      ...(unsubscribe ? ["", `Unsubscribe from these for this workspace: ${unsubscribe}`] : []),
    ].join("\n"),
    footNoteHtml: `You're an owner or admin of ${escapeHtml(input.workspace)} on Kinhin Relay. While a problem lasts we remind you at most twice. ${
      unsubscribe
        ? `<a href="${escapeHtml(unsubscribe)}" ${linkStyle}>Unsubscribe from these for this workspace</a> · `
        : ""
    }<a href="${escapeHtml(settings)}" ${linkStyle}>Email settings</a>`,
  });

  return withUnsubscribe(email, unsubscribe);
}

// A dashboard page, opened in the email's workspace.
function page(input: { dashboardUrl: string; slug?: string }, path: string, query = "") {
  const params = [query, input.slug ? `workspace=${encodeURIComponent(input.slug)}` : ""]
    .filter(Boolean)
    .join("&");

  return `${input.dashboardUrl}${path}${params ? `?${params}` : ""}`;
}

// The link to a runner's panel on the Runners page.
const runnerLink = (input: { dashboardUrl: string; slug?: string; machineId: string }) => ({
  url: page(input, "/runners", `runner=${encodeURIComponent(`machine:${input.machineId}`)}`),
  label: "Open the runner",
});

/** "20 minutes", "3 hours", "2 days": how long something has been going on, roughly. */
function sinceText(since: Date, now = new Date()) {
  const minutes = Math.max(1, Math.round((now.getTime() - since.getTime()) / 60_000));
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;

  if (minutes < 120) return unit(minutes, "minute");
  const hours = Math.round(minutes / 60);

  return hours < 48 ? unit(hours, "hour") : unit(Math.round(hours / 24), "day");
}

function copy(ctx: WorkspaceProblem & { workspace: string; dashboardUrl: string; slug?: string }): {
  title: string;
  body: string;
  url: string;
  label: string;
} {
  switch (ctx.kind) {
    case "app-suspended":
      return {
        title: "Kinhin Relay is paused on GitHub",
        body: `Someone with access to ${ctx.account} paused the Kinhin Relay app in its GitHub settings (GitHub calls this "suspend"). Until it's turned back on, jobs aren't routed and CI history stops updating.`,
        url: ctx.settingsUrl,
        label: "Turn it back on in GitHub",
      };
    case "provider-token":
      return {
        title: `${ctx.providerName} rejected its API token`,
        body: `${ctx.providerName} refused the API token saved for this workspace, so its usage stopped syncing. Add a new token to pick up where it left off.`,
        url: page(ctx, "/settings/providers"),
        label: "Update the token",
      };
    case "price-file":
      return {
        title: `${ctx.providerName}'s price file can't be read`,
        body: `The daily price check couldn't read ${ctx.providerName}'s price file: ${ctx.error}. Prices stay as they were until it reads again. Fix the file, then press Check now on the Provider page.`,
        url: page(ctx, "/provider"),
        label: "Open the Provider page",
      };
    case "telemetry-paused":
      return {
        title: "Your telemetry export paused",
        body: "Your OpenTelemetry endpoint refused every send for days, so Kinhin Relay paused the export. Fix the endpoint or its headers, then turn the export back on.",
        url: page(ctx, "/settings/telemetry"),
        label: "Open Telemetry settings",
      };
    case "github-minutes-unread":
      return {
        title: "Your GitHub minutes limit isn't being applied",
        body: `${ctx.account}'s GitHub minutes can't be read, so the GitHub step's minutes limit is off for now and its jobs keep going to GitHub-hosted runners however many included minutes are left. ${githubMinutesFix(ctx)}`,
        url: page(ctx, "/settings/github"),
        label: "Open GitHub settings",
      };
    case "machine-unhealthy": {
      const { title, failing, fix } =
        ctx.cause === "disk_full"
          ? {
              title: `${ctx.machine}'s disk is full`,
              failing: `Jobs on ${ctx.machine} are failing because its disk is full.`,
              fix: "Free up space on it",
            }
          : {
              title: `Jobs keep failing in setup on ${ctx.machine}`,
              failing: `${ctx.machine}'s last ${ctx.failures} jobs failed before they got going, in GitHub's "Set up job" step.`,
              fix: "Check the runner on that machine",
            };

      const next = ctx.skipping
        ? "Kinhin Relay is sending its jobs to the next runner in your order until one gets past setup there."
        : "Skipping runners that aren't working is turned off, so jobs keep going to it.";

      return {
        title,
        body: `${failing} ${next} ${fix}, then press Try again now on the Runners page.`,
        ...runnerLink(ctx),
      };
    }

    case "runner-offline":
      return {
        title: `${ctx.machine} is offline`,
        body: `${ctx.machine} has been offline for ${sinceText(ctx.since)}, so Kinhin Relay isn't sending it jobs. Start it again, or remove it if it's gone for good.`,
        ...runnerLink(ctx),
      };
    case "runner-low-disk":
      return {
        title: `${ctx.machine} is low on disk`,
        body: `${ctx.machine} has ${ctx.freeGb} GB of disk left, and jobs start failing when it fills up. Free up space on it.`,
        ...runnerLink(ctx),
      };
    case "runner-removed":
      return {
        title: `${ctx.machine} was removed on GitHub`,
        body: `GitHub no longer lists ${ctx.machine}, so Kinhin Relay can't send it jobs. Add it again, or remove it from Kinhin Relay.`,
        ...runnerLink(ctx),
      };
    case "jobs-unroutable":
      return {
        title: `${ctx.count} jobs couldn't be routed`,
        body: `In the last hour, ${ctx.count} jobs found no runner in your order they could use. The Router page shows why.`,
        url: page(ctx, "/router"),
        label: "Open the Router",
      };
    case "log-bucket-paused":
      return {
        title: "Your log archive paused",
        body: "Your log bucket refused every upload for days, so Kinhin Relay paused the archive. Check the bucket and its keys, then turn it back on.",
        url: page(ctx, "/settings/telemetry"),
        label: "Open Telemetry settings",
      };
  }
}
