// Checklane's free minutes, for the Checklane step's minutes limit: like Blacksmith's
// (src/providers/minutes/blacksmith-minutes.ts), a step with `limit` takes a job only while there's room left
// in Checklane's free minutes this month. Checklane has no usage API, so the count comes from what
// Kinhin Relay sees itself: every finished Checklane job on the GitHub account, from the
// workflow_job webhooks, at list price (provider_spend_month, src/providers/prices/provider-spend.ts). That
// includes jobs that didn't go through a relay, in every repo the Kinhin Relay App is installed on.
// Jobs in repos without the App aren't seen, so the count can only fall behind.
//
// Checklane counts its 3,000 free minutes a month in 2-vCPU minutes and bills the same rate per
// vCPU at every size, so a month's list-price spend over the 2-vCPU minute price is the free minutes
// used. Its month is the UTC calendar month, the same one spend is kept by.
// https://checklane.sh/docs/billing/free-minutes
import { FREE_MINUTES } from "@kinhin-relay/runner-order";
import { listRate } from "@kinhin-relay/providers";
import type { Db } from "../../db/index.ts";
import type { MinutesUsage } from "../../routing/minutes-rule.ts";
import { loadPriceBook } from "../prices/prices.ts";
import { accountSpend, monthOf } from "../prices/provider-spend.ts";

/** The label whose minute is one of Checklane's free minutes. */
const FREE_MINUTE_LABEL = "checklane-2vcpu";

export interface ChecklaneMinutes extends MinutesUsage {
  // Always counted: there's no connection to miss. Matches the other providers' shape.
  reason: null;
  // The month the count is for (UTC midnight, ISO).
  cycleStart: string;
  syncedAt: null;
}

/** A GitHub account's Checklane free minutes this month, from its finished Checklane jobs. */
export async function checklaneMinutes(
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<ChecklaneMinutes> {
  const [{ account, spentUsd }, book] = await Promise.all([
    accountSpend(db, installationId, "checklane", now),
    loadPriceBook(db),
  ]);

  const perMinute = listRate(book, "checklane", FREE_MINUTE_LABEL, now);

  return {
    status: "ok",
    reason: null,
    accountLogin: account,
    quotaMinutes: FREE_MINUTES.checklane,
    usedMinutes: perMinute ? spentUsd / perMinute : 0,
    burnRatePerHour: null,
    cycleStart: monthOf(now).toISOString(),
    syncedAt: null,
  };
}
