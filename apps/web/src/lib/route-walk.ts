import {
  dollars,
  accessText,
  heldText,
  spendText,
  startLimitText,
  startsPerWindow,
  turnedOffText,
  unhealthyMachinesText,
  type FullMachine,
  type MinutesUsage,
  type NotSharedMachine,
  type RouteWalk,
} from "@kinhin-relay/activity";
import {
  noSizeText,
  notProviderLabelText,
  personalAccountText,
  publicRepoText,
  RUNNER_LABELS,
  type RunnerKey,
} from "@kinhin-relay/runner-order";

// How the Activity page explains where a job went: a short reason after the runner, and one line
// per step when the reason is opened. Worded here from the stored walk, so the copy can change
// without touching stored data.

export type { RouteWalk } from "@kinhin-relay/activity";

const ANY_MACHINE = "self-hosted";

// `machine: self-hosted` asks for any machine, so its labels add nothing to the sentence.
function machineLabels(walk: RouteWalk) {
  const labels = walk.machine.filter((label) => label.toLowerCase() !== ANY_MACHINE);

  return labels.length ? labels.join(", ") : null;
}

// "atticus-mbp is paused", "a and b are paused", "3 machines are paused".
function pausedText(paused: string[] = []) {
  if (paused.length === 1) return `${paused[0]} is paused`;

  if (paused.length === 2) return `${paused[0]} and ${paused[1]} are paused`;

  return paused.length ? `${paused.length} machines are paused` : "machines are paused";
}

// "atticus-mbp only runs Atticus's jobs"; for several, the short form counts them.
function notSharedText(notShared: NotSharedMachine[] = [], short = false) {
  const [only] = notShared;

  if (notShared.length === 1 && only) {
    const { machine, owner } = only;

    return `${machine} only runs ${owner ? `${owner}'s` : "its owner's"} jobs`;
  }

  if (notShared.length === 0) return "no machine takes this job";

  if (short || notShared.length > 3)
    return `${notShared.length} machines only run their owners' jobs`;
  const names = notShared.map((m) => m.machine);

  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} only run their owners' jobs`;
}

// "atticus-mbp is full (2 of 2 running)"; for several, the short form counts them.
export function fullText(full: FullMachine[] = [], short = false) {
  const [only] = full;

  if (full.length === 1 && only)
    return `${only.machine} is full (${only.running} of ${only.slots} running)`;

  if (full.length === 0) return "machines are full";

  if (short) return `${full.length} machines are full`;
  const each = full.map((m) => `${m.machine} ${m.running} of ${m.slots}`).join(", ");

  return `every machine that fits is full (${each} running)`;
}

type SkippedStep = RouteWalk["skipped"][number];

// The label the relay asked a provider for, or the provider's name.
const runnerOf = (walk: RouteWalk, key: RunnerKey) => walk[key][0] ?? RUNNER_LABELS[key];

const count = (n: number) => Math.round(n).toLocaleString("en-US");
const usedPercent = (m: MinutesUsage) => Math.floor((m.usedMinutes / m.quotaMinutes) * 100);

function shortSkip(walk: RouteWalk, step: SkippedStep): string | null {
  const { key, reason, paused, minutes, notShared, full } = step;

  switch (reason) {
    case "minutes_limit": {
      const kind = key === "github" ? "GitHub minutes" : `free ${RUNNER_LABELS[key]} minutes`;

      return minutes
        ? `${minutes.account || "this workspace"} at ${usedPercent(minutes)}% of ${kind}`
        : `past the ${kind} limit`;
    }

    case "minutes_runway": {
      const kind = key === "github" ? "GitHub minutes" : `free ${RUNNER_LABELS[key]} minutes`;

      return minutes
        ? `${minutes.account || "this workspace"} near its ${kind} limit`
        : `near the ${kind} limit`;
    }

    case "machine_paused":
      return pausedText(paused);
    case "machine_not_shared":
      return notSharedText(notShared, true);
    case "machine_full":
      return fullText(full, true);
    case "machine_unhealthy":
      return unhealthyMachinesText(step.unhealthyMachines ?? [], true);
    case "github_rate_limited":
      return "GitHub API limit reached";
    case "no_machine": {
      const labels = machineLabels(walk);

      return labels ? `no idle machine with ${labels}` : "no idle machine";
    }

    case "public_repo":
      return "public repo";
    case "personal_account":
      return "personal account";
    case "too_many_labels":
      return `${key} takes one label`;
    case "not_provider_label":
      return `not a ${RUNNER_LABELS[key]} label`;
    case "provider_unhealthy":
      return `${runnerOf(walk, key)} isn't picking up jobs`;
    case "spend_limit":
      return step.spend
        ? `${step.spend.account} past its ${dollars(step.spend.limitUsd)} ${RUNNER_LABELS[key]} limit`
        : `past the ${RUNNER_LABELS[key]} spend limit`;
    case "start_limit":
      return step.starts
        ? `out of ${RUNNER_LABELS[key]} job starts (${startsPerWindow(step.starts)})`
        : `out of ${RUNNER_LABELS[key]} job starts`;
    case "provider_held":
      return `${RUNNER_LABELS[key]} would hold it`;
    case "provider_no_access":
      return step.access?.cause === "not_installed"
        ? `${RUNNER_LABELS[key]}'s app isn't installed`
        : `${RUNNER_LABELS[key]} can't see this repo`;
    case "no_size":
      return noSizeText(key, step.vcpus, step.platform);
    case "turned_off":
      return `${RUNNER_LABELS[key]} turned off`;
    case "not_configured":
      // Leaving a provider out of the relay is a choice, not news.
      return null;
  }
}

function longSkip(walk: RouteWalk, step: SkippedStep): string {
  const { key, reason, paused = [], minutes, notShared, full } = step;

  switch (reason) {
    case "minutes_limit":
    case "minutes_runway": {
      if (!minutes) return "past its minutes limit";
      const kind = key === "github" ? "included minutes" : `free ${RUNNER_LABELS[key]} minutes`;
      const used = `${minutes.account || "This workspace"} has used ${count(minutes.usedMinutes)} of ${count(minutes.quotaMinutes)} ${kind} (${usedPercent(minutes)}%)`;

      return reason === "minutes_limit"
        ? `${used}, past the ${minutes.percent}% limit`
        : `${used}; at ${count(minutes.burnRatePerHour ?? 0)} min/hour it could run out before billing catches up`;
    }

    case "machine_paused": {
      const labels = machineLabels(walk);
      const fits = labels ? `with ${labels}` : "that fits";

      return paused.length === 1
        ? `the only machine ${fits}, ${paused[0]}, is paused`
        : `every machine ${fits} is paused (${paused.join(", ")})`;
    }

    case "machine_not_shared":
      return notSharedText(notShared);
    case "machine_full":
      return fullText(full);
    case "machine_unhealthy":
      return `${unhealthyMachinesText(step.unhealthyMachines ?? [])}, until a job gets past setup there`;
    case "github_rate_limited":
      return "GitHub's API limit for this org was reached, so no machine could be checked";
    case "no_machine": {
      const labels = machineLabels(walk);

      return labels
        ? `no machine with ${labels} was online and idle`
        : "no machine was online and idle";
    }

    case "public_repo":
      return publicRepoText(key);
    case "personal_account":
      return personalAccountText(key);
    case "too_many_labels":
      return `${key} takes one label, not ${walk[key].join(", ")}`;
    case "not_provider_label":
      return `${key} ${notProviderLabelText(key, walk[key])}`;
    case "provider_unhealthy": {
      const jobs = step.unhealthy ? `the last ${step.unhealthy.misses} jobs` : "recent jobs";

      return `${jobs} on ${runnerOf(walk, key)} weren't picked up, so the Router is skipping it for now`;
    }

    case "spend_limit":
      return spendText(RUNNER_LABELS[key], step.spend);
    case "start_limit":
      return startLimitText(RUNNER_LABELS[key], step.starts);
    case "provider_held":
      return heldText(RUNNER_LABELS[key], step.held);
    case "provider_no_access":
      return accessText(RUNNER_LABELS[key], step.access);
    case "no_size":
      return noSizeText(key, step.vcpus, step.platform);
    case "turned_off":
      return turnedOffText(RUNNER_LABELS[key]);
    case "not_configured":
      return `the relay doesn't set ${key}`;
  }
}

export type WalkTone = "fallback" | "info";

/**
 * The short reason shown after a routed job's runner, or null when there's nothing to say (the
 * first step the relay set took it, and nothing it set was ignored). `fallback` when a step the
 * relay asked for couldn't take the job.
 */
export function walkSummary(walk: RouteWalk): { text: string; tone: WalkTone } | null {
  const parts: string[] = [];
  let tone: WalkTone = "info";

  for (const step of walk.skipped) {
    const text = shortSkip(walk, step);

    if (text) parts.push(text);

    if (!["not_configured", "public_repo", "personal_account", "turned_off"].includes(step.reason))
      tone = "fallback";
  }

  for (const key of walk.notInOrder) parts.push(`${key} is set but not in ${orderName(walk)}`);

  return parts.length ? { text: parts.join("; "), tone } : null;
}

export interface WalkLine {
  // The step's place in the runner order, or null for a provider outside it.
  position: number | null;
  key: RunnerKey;
  // A Self-hosted step narrowed to personal or shared runners.
  runners?: SkippedStep["runners"];
  state: "skipped" | "ran" | "not_tried";
  text: string;
}

/**
 * One line per step the pick looked at, in order, then the providers the order leaves out.
 * `runner` names where the answering step sent the job: its line reads "on <runner>".
 */
export function walkLines(walk: RouteWalk, runner: string | null): WalkLine[] {
  const lines: WalkLine[] = walk.skipped.map((step, index) => ({
    position: index + 1,
    key: step.key,
    runners: step.runners,
    state: "skipped",
    text: longSkip(walk, step),
  }));

  if (walk.step)
    lines.push({
      position: lines.length + 1,
      key: walk.step,
      state: "ran",
      text: runner ? `on ${runner}` : "",
    });

  // Once a runner took the job, the providers its labels name but the order leaves out are noise:
  // a relay often lists every provider. They only help explain a job nothing could take.
  if (!walk.step)
    for (const key of walk.notInOrder)
      lines.push({
        position: null,
        key,
        state: "not_tried",
        text: `not in ${orderName(walk, false)}`,
      });

  return lines;
}

/** The order the pick walked: the repo's own (#709), or the workspace's. */
export function orderName(walk: RouteWalk, short = true) {
  if (walk.ownOrder) return short ? "this repo's order" : "this repo's own runner order";

  return short ? "your order" : "your runner order";
}

export const NO_RUNNER_PREFIX = "No runner available: ";

/** A failed relay's message without the "No runner available:" GitHub shows it with. */
export function failureText(reason: string) {
  const text = reason.startsWith(NO_RUNNER_PREFIX) ? reason.slice(NO_RUNNER_PREFIX.length) : reason;

  return text.replace(/`/g, "").replace(/\.$/, "");
}

/**
 * Job names as a phrase: "build", "build and test", "build, test and deploy", or "build, test and 3
 * more" past three. Null for none.
 */
export function jobNames(names: string[]): string | null {
  if (names.length === 0) return null;

  if (names.length === 1) return names[0] ?? null;

  if (names.length <= 3) return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}
