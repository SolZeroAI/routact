import { isFreeMinutesProvider, RUNNER_LABELS, type RunnerStep } from "@kinhin-relay/runner-order";
import { hasQuota, type AccountUsage } from "./actions-usage";
import { counted, type FreeMinutesByProvider } from "./free-minutes";

// What the Router's steps say about their spend caps: what hands a job on to the next step,
// whether a step can be reached, and whether its cap is used up this month.

/**
 * What sends a job on from `prev` to the next step, said from how `prev` is set up: "Once $50 is
 * spent on Boat", "When every runner is busy or offline".
 */
export function handoffText(prev: RunnerStep): string {
  if (prev.skipped) return "It's turned off, so jobs go on";

  if (prev.key === "machine") return "When every runner is busy or offline";
  const label = RUNNER_LABELS[prev.key];

  if ("limit" in prev && prev.limit) {
    const kind = isFreeMinutesProvider(prev.key) ? "free" : "included";

    return prev.limit.percent >= 100
      ? `Once ${label}'s ${kind} minutes are used`
      : `Once ${prev.limit.percent}% of ${label}'s ${kind} minutes are used`;
  }

  if ("spendLimit" in prev && prev.spendLimit)
    return `Once $${prev.spendLimit.usd.toLocaleString("en-US")} is spent on ${label}`;

  return `When ${label} can't start the job`;
}

/**
 * Why a step can never take a job, or null when it can: the same provider earlier in the order
 * with the same kind of cap set at least as high has already passed on every job this one would
 * see ("Blacksmith to 90%, then Blacksmith to 50%"). A step turned off above doesn't
 * count.
 */
export function unreachableText(steps: RunnerStep[], index: number) {
  const step = steps[index]!;

  if (step.key === "machine" || step.skipped) return null;
  const cap = capOf(step);

  if (!cap) return null;

  const above = steps.slice(0, index).some((prev) => {
    const prevCap = prev.key === step.key && !prev.skipped ? capOf(prev) : null;

    return prevCap?.kind === cap.kind && prevCap.value >= cap.value;
  });

  return above
    ? `Never reached: the ${RUNNER_LABELS[step.key]} step above has the same or a higher cap.`
    : null;
}

function capOf(step: RunnerStep) {
  if ("limit" in step && step.limit) return { kind: "minutes", value: step.limit.percent };

  if ("spendLimit" in step && step.spendLimit) return { kind: "spend", value: step.spendLimit.usd };

  return null;
}

/**
 * A step's spend limit when this month's spend has reached it, with that spend: GitHub's bill past
 * included minutes across connected accounts, or a usage-billed provider's list-price spend. Null
 * under the limit, without one, or when the spend couldn't be read.
 */
export function spendCapReached(
  step: RunnerStep,
  accounts: AccountUsage[],
  spend: Partial<Record<string, number>> | null,
) {
  if (!("spendLimit" in step) || !step.spendLimit) return null;

  const spentUsd =
    step.key !== "github"
      ? spend?.[step.key]
      : accounts.length
        ? accounts.reduce((sum, account) => sum + account.netAmount, 0)
        : undefined;

  const limitUsd = step.spendLimit.usd;

  return spentUsd !== undefined && spentUsd >= limitUsd ? { spentUsd, limitUsd } : null;
}

/**
 * Whether a step's own cap is used up this month, so the Router passes every job on until the
 * month resets, whatever the steps above it do. GitHub's minutes limit counts the account furthest
 * along, like the Router. A step with both a minutes limit and a spend limit closes at either.
 */
export function capReached(
  step: RunnerStep,
  accounts: AccountUsage[],
  free: FreeMinutesByProvider,
  spend: Partial<Record<string, number>> | null,
) {
  if ("limit" in step && step.limit) {
    const percent = step.limit.percent / 100;

    if (step.key === "github") {
      const past = (account: AccountUsage) =>
        account.usedMinutes >= account.quotaMinutes! * percent;

      if (accounts.filter(hasQuota).some(past)) return true;
    } else {
      const count = isFreeMinutesProvider(step.key) ? free[step.key] : null;

      if (counted(count) && count.usedMinutes >= count.quotaMinutes * percent) return true;
    }
  }

  return spendCapReached(step, accounts, spend) !== null;
}
