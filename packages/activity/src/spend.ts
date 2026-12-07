import type {
  MachineUnhealthy,
  ProviderAccess,
  ProviderHeld,
  SpendUsage,
  StartLimit,
} from "./events.ts";

/** "$1,250": whole dollars, as spend limits are set. */
export const dollars = (usd: number) => `$${Math.round(usd).toLocaleString("en-US")}`;

/** "acme has spent $212 on Depot this month, past its $200 limit", for a spend_limit skip. */
export function spendText(provider: string, spend: SpendUsage | undefined): string {
  if (!spend) return `${provider} is past its spend limit`;
  const { account, spentUsd, limitUsd } = spend;

  return `${account} has spent ${dollars(spentUsd)} on ${provider} this month, past its ${dollars(limitUsd)} limit`;
}

const PER_WINDOW = { minute: "a minute", hour: "an hour", day: "a day" } as const;

/** "60 an hour": a plan's start limit for a window. */
export const startsPerWindow = ({ window, limit }: StartLimit) =>
  limit === null ? `its ${window} limit` : `${limit.toLocaleString("en-US")} ${PER_WINDOW[window]}`;

/** "Boat has used all the job starts its plan allows (60 an hour)", for a start_limit skip. */
export function startLimitText(provider: string, starts: StartLimit | undefined): string {
  if (!starts) return `${provider} has used all the job starts its plan allows`;

  return `${provider} has used all the job starts its plan allows (${startsPerWindow(starts)})`;
}

const HELD = {
  account_held: "is holding this account's jobs",
  account_suspended: "has suspended this account",
  spend_cap: "is at the spend cap set in its dashboard",
  out_of_credit: "is out of free minutes and credit",
} as const;

/** "Groundbox is at the spend cap set in its dashboard", for a provider_held skip. */
export function heldText(provider: string, held: ProviderHeld | undefined): string {
  return held ? `${provider} ${HELD[held.reason]}` : `${provider} would hold the job`;
}

/**
 * "Groundbox's GitHub App isn't installed on this account", or "Groundbox didn't pick up this
 * repo's last job, so its GitHub App may not have access to the repo", for a provider_no_access skip.
 */
export function accessText(provider: string, access: ProviderAccess | undefined): string {
  if (access?.cause === "not_installed")
    return `${provider}'s GitHub App isn't installed on this account`;

  return `${provider} didn't pick up this repo's last job, so its GitHub App may not have access to the repo`;
}

/** "Depot is turned off in the runner order", for a turned_off skip. */
export const turnedOffText = (provider: string) => `${provider} is turned off in the runner order`;

/** "its disk is full" or "its last 3 jobs failed in setup", for one machine_unhealthy machine. */
export const unhealthyCauseText = ({
  cause,
  failures,
}: Pick<MachineUnhealthy, "cause" | "failures">) =>
  cause === "disk_full" ? "its disk is full" : `its last ${failures} jobs failed in setup`;

/**
 * "mac-mini is skipped because its disk is full", or "every machine that fits keeps failing jobs
 * in setup (a, b)", for a machine_unhealthy skip. `short` leaves out why and the names.
 */
export function unhealthyMachinesText(machines: MachineUnhealthy[], short = false): string {
  const [only] = machines;

  if (machines.length === 1 && only)
    return short
      ? `${only.machine} skipped`
      : `${only.machine} is skipped because ${unhealthyCauseText(only)}`;

  if (short || machines.length === 0) return "machines keep failing jobs in setup";
  const names = machines.map((m) => m.machine).join(", ");

  return `every machine that fits keeps failing jobs in setup (${names})`;
}
