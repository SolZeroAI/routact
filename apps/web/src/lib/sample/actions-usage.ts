// The GitHub account's minutes for the dev preview (lib/sample/answers.ts), like GET /api/usage/actions.
import type { ActionsUsage } from "../actions-usage.ts";
import { sampleParam } from "./param.ts";
import { sampleRouterAccounts } from "./router-setup.ts";

/**
 * The workspace's GitHub account's minutes: one installation, so one account. The Router page's
 * `?sample=enterprise` and `?sample=personal` show an account of that kind instead, and
 * `?sample=default` none.
 */
export function sampleActionsUsage(): ActionsUsage {
  const sample = sampleParam();

  if (sample === "default") return { accounts: [] };

  if (sample === "enterprise" || sample === "personal")
    return { accounts: sampleRouterAccounts(sample) };
  const now = new Date();
  const cycleStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const readAt = new Date(now.getTime() - 6 * 60_000).toISOString();
  const resetsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  const inDays = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString();

  const base = {
    accountType: "Organization",
    grossAmount: 0,
    budget: { amountUsd: 0, preventFurtherUsage: true },
    cycleStart,
    readAt,
    spendApp: true,
    enterprise: null,
  };

  return {
    accounts: [
      {
        ...base,
        installationId: 1,
        accountLogin: "kinhin-relay",
        status: "ok",
        reason: null,
        plan: "free",
        quotaMinutes: 2000,
        usedMinutes: 1640,
        netAmount: 0,
        burnRatePerHour: 38,
        projection: {
          outlook: "runs_out",
          minutesPerDay: 140,
          projectedMinutes: 2480,
          runsOutAt: inDays(2.6),
          resetsAt,
        },
      },
    ],
  };
}
