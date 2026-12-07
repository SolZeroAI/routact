import { accessText, heldText, spendText, turnedOffText } from "@kinhin-relay/activity";
import type { HostedProviderId } from "@kinhin-relay/providers";
import {
  isFreeMinutesProvider,
  MACHINE_RUNNER_NOUNS,
  machineRunnersOf,
  machineStepLabel,
  type MachineRunners,
  type RunnerStep,
} from "@kinhin-relay/runner-order";
import { hasQuota, type AccountUsage } from "./actions-usage.ts";
import { counted, type FreeMinutesByProvider } from "./free-minutes.ts";
import { capacity } from "./capacity.ts";
import type { Machine } from "./machines.ts";
import { fullText } from "./route-walk.ts";
import { capReached, spendCapReached } from "./spend-caps.ts";
import { monthReset } from "./time-zone.ts";

/**
 * Where a private-repo job that names every provider would go right now, worked out in the
 * browser from the order, the machines' live status and this month's Actions minutes. The Router
 * (apps/api routing.ts) decides for real; this only explains the order on the Router page.
 */
export type StepVerdict = {
  /**
   * next: this step takes the job. skipped: it would pass the job on. unreached: an earlier step
   * takes it. unknown: it depends on the machines' status, which hasn't loaded.
   */
  state: "next" | "skipped" | "unreached" | "unknown";
  reason: string;
  /**
   * Why jobs pass the step, in a few words beside its name: "Skipped until Dec 1", "Skipped · all
   * busy". Set on a skipped step, and on an unreached one whose own cap or missing app would skip it.
   */
  skip?: string;
};

export type RoutePreview = {
  steps: StepVerdict[];
  /** Null when no step would take the job. */
  next: { title: string; why: string } | null;
};

/** The account whose minutes are furthest along, as a share of its quota. */
export function mostUsed(accounts: AccountUsage[]) {
  let worst: { account: AccountUsage; percent: number } | null = null;

  for (const account of accounts.filter(hasQuota)) {
    const percent = Math.floor((account.usedMinutes / account.quotaMinutes!) * 100);

    if (!worst || percent > worst.percent) worst = { account, percent };
  }

  return worst;
}

function machineVerdict(
  machines: Machine[],
  runners?: MachineRunners,
): {
  takes: boolean;
  reason: string;
  skip?: string;
  name?: string;
} {
  // A step narrowed to personal or shared runners sees only those.
  const active = machines.filter(
    (machine) => !machine.revokedAt && (!runners || machineRunnersOf(machine) === runners),
  );

  const noun = runners ? MACHINE_RUNNER_NOUNS[runners] : "self-hosted runner";
  const online = active.filter((machine) => machine.status?.online);
  const ready = online.filter((machine) => !machine.paused);
  // Like the Router's chooseMachine: any online, unpaused machine with a free slot takes it.
  const open = ready.find((machine) => capacity(machine.status).free);

  if (open) {
    const { slots, running } = capacity(open.status);

    const reason =
      running === 0
        ? `${open.name} is idle`
        : `${open.name} has a free runner (${running} of ${slots} running)`;

    return { takes: true, reason, name: open.name };
  }

  if (active.length === 0)
    return {
      takes: false,
      reason: `No ${noun} is connected`,
      skip: "Skipped · none connected",
    };

  if (online.length === 0)
    return active.length === 1
      ? { takes: false, reason: `${active[0]!.name} is offline`, skip: "Skipped · offline" }
      : { takes: false, reason: `No ${noun} is online`, skip: "Skipped · all offline" };

  if (ready.length === 0)
    return online.length === 1
      ? { takes: false, reason: `${online[0]!.name} is paused`, skip: "Skipped · paused" }
      : { takes: false, reason: "Every online runner is paused", skip: "Skipped · all paused" };

  // Every ready machine is full: the gateway's machine_full wording.
  const full = ready.map((machine) => {
    const { slots, running } = capacity(machine.status);

    return { machine: machine.name, running: Math.min(running, slots), slots };
  });

  return {
    takes: false,
    reason: fullText(full, full.length > 3),
    skip: full.length === 1 ? "Skipped · busy" : "Skipped · all busy",
  };
}

/**
 * The Router's minutesCheck (apps/api minutes-rule.ts): past the limit, or fewer minutes left than
 * two hours of recent burn.
 */
function minutesVerdict(
  usage: { usedMinutes: number; quotaMinutes: number; burnRatePerHour: number | null },
  limit: number,
  until: string,
) {
  const { usedMinutes, quotaMinutes, burnRatePerHour } = usage;
  const percent = Math.floor((usedMinutes / quotaMinutes) * 100);
  const past = usedMinutes >= (quotaMinutes * limit) / 100;
  const runwayShort = !!burnRatePerHour && quotaMinutes - usedMinutes < burnRatePerHour * 2;
  const skip = past ? until : runwayShort ? "Skipped · under 2 hours left" : undefined;

  return { percent, past, runwayShort, takes: !skip, skip };
}

const APP_MISSING = "Skipped · app not installed";
const TURNED_OFF = "Skipped · turned off";

/** The rest of what the Router page knows about the workspace, for the steps that use it. */
export type PreviewContext = {
  /** This month's spend per usage-billed provider at list prices, or null when unread. */
  spend?: Partial<Record<string, number>> | null;
  /** The providers whose GitHub App the org has installed, or null when we can't tell. */
  installedApps?: HostedProviderId[] | null;
  now?: Date;
};

export function previewRoute(
  steps: RunnerStep[],
  machines: Machine[] | null,
  accounts: AccountUsage[],
  free: FreeMinutesByProvider = {},
  { spend = null, installedApps = null, now = new Date() }: PreviewContext = {},
): RoutePreview {
  const worst = mostUsed(accounts);
  const many = accounts.filter(hasQuota).length > 1;
  const until = `Skipped until ${monthReset(now)}`;

  const appMissing = (step: RunnerStep) =>
    step.key !== "machine" &&
    step.key !== "github" &&
    !!installedApps &&
    !installedApps.includes(step.key);

  // What sends jobs past a step whether or not one above takes them: turned off, its GitHub App
  // missing, or its own cap used up until the month resets.
  const standingSkip = (step: RunnerStep) =>
    step.skipped
      ? TURNED_OFF
      : appMissing(step)
        ? APP_MISSING
        : capReached(step, accounts, free, spend)
          ? until
          : undefined;

  const verdicts: StepVerdict[] = [];
  const skipped: string[] = [];
  let next: RoutePreview["next"] = null;

  let unknown = false;

  for (const step of steps) {
    if (next) {
      verdicts.push({ state: "unreached", reason: "", skip: standingSkip(step) });
      continue;
    }

    // Past a machine step whose status hasn't loaded, whether a step is reached isn't known yet.
    if (unknown || (step.key === "machine" && !step.skipped && !machines)) {
      unknown = true;
      verdicts.push({ state: "unknown", reason: "", skip: standingSkip(step) });
      continue;
    }

    const label = machineStepLabel(step);
    let takes = true;
    let reason = `${label} takes every job`;
    let skip: string | undefined;
    let title: string = label;

    if (step.skipped) {
      takes = false;
      reason = turnedOffText(label);
      skip = TURNED_OFF;
    } else if (step.key === "machine") {
      const verdict = machineVerdict(machines!, step.runners);
      takes = verdict.takes;
      reason = verdict.reason;
      skip = verdict.skip;

      if (verdict.name) title = `${label} · ${verdict.name}`;
    } else if (appMissing(step)) {
      // The Router skips a provider whose GitHub App can't see the job's account (provider_no_access).
      takes = false;
      reason = accessText(label, { cause: "not_installed" });
      skip = APP_MISSING;
    } else if (step.key === "github" && step.limit) {
      if (!worst) reason = "No minutes quota to check against, so GitHub takes it";
      else {
        const who = many ? `${worst.account.accountLogin} has used` : "Used";
        const quota = worst.account.quotaMinutes!;

        const check = minutesVerdict(
          { ...worst.account, quotaMinutes: quota },
          step.limit.percent,
          until,
        );

        takes = check.takes;
        skip = check.skip;
        reason = check.past
          ? `${who} ${check.percent}% of included minutes, past the ${step.limit.percent}% limit`
          : check.runwayShort
            ? `${who} ${check.percent}% of included minutes, under 2 hours of use left`
            : `${who} ${check.percent}% of included minutes, under the ${step.limit.percent}% limit`;
      }
    } else if (step.key === "github" && worst && worst.percent >= 100) {
      reason = "Past the included minutes, so GitHub bills overage";
    } else if (isFreeMinutesProvider(step.key) && "limit" in step && step.limit) {
      const count = free[step.key];

      if (!counted(count))
        reason = `${label}'s free minutes aren't counted yet, so ${label} takes it`;
      else {
        const check = minutesVerdict(count, step.limit.percent, until);
        takes = check.takes;
        skip = check.skip;
        reason = check.past
          ? `Used ${check.percent}% of the free minutes, past the ${step.limit.percent}% limit`
          : check.runwayShort
            ? `Used ${check.percent}% of the free minutes, under 2 hours of use left`
            : `Used ${check.percent}% of the free minutes, under the ${step.limit.percent}% limit`;
      }
    } else if (
      step.key === "blacksmith" &&
      counted(free.blacksmith) &&
      free.blacksmith.usedMinutes >= free.blacksmith.quotaMinutes
    ) {
      reason = "Past the free minutes, so Blacksmith bills each minute";
    }

    // A spend limit that's used up passes every job on until the month resets, like the Router's
    // spend_limit skip.
    const over = takes ? spendCapReached(step, accounts, spend) : null;

    if (over) {
      takes = false;
      reason = spendText(label, { account: "This workspace", ...over });
      skip = until;
    }

    // Groundbox would hold the job: the Router passes it on (apps/api/src/providers/connections/groundbox-account.ts).
    if (takes && step.key === "groundbox" && free.groundbox?.held) {
      takes = false;
      reason = heldText("Groundbox", { reason: free.groundbox.held });
      skip = "Skipped · account on hold";
    }

    if (takes) {
      next = { title, why: skipped.length ? skipped.join(" · ") : reason };
      verdicts.push({ state: "next", reason });
    } else {
      skipped.push(reason);
      verdicts.push({ state: "skipped", reason, skip: skip ?? "Skipped" });
    }
  }

  return { steps: verdicts, next };
}
