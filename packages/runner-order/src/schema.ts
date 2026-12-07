import { HOSTED_PROVIDER_IDS, type HostedProviderId } from "@kinhin-relay/providers";
import { z } from "zod";
import {
  DEFAULT_RETRY_SETTINGS,
  DEFAULT_RUNNER_ORDER,
  FREE_MINUTES_PROVIDERS,
  type FreeMinutesProvider,
  MACHINE_RUNNER_LABELS,
  MACHINE_RUNNERS,
  stepMachineRunners,
  hasSpendLimit,
  isFreeMinutesProvider,
  RETRY_RUNNERS,
  RUNNER_LABELS,
} from "./core.ts";

// The Zod schemas for a runner order and retry settings, and the readers for their stored
// columns. Kept apart from core.ts so code that only needs the constants doesn't load Zod.

/**
 * "While under a limit": the GitHub step passes a job on once the job's GitHub account has used
 * `percent` of its included minutes this month (#117), and the Blacksmith and Groundbox steps once
 * the workspace has used `percent` of that provider's free minutes (counted only with the provider
 * connected in Settings › Providers). A step without one always takes the job.
 */
export const minutesLimitSchema = z.object({
  percent: z
    .number()
    .int()
    .min(1, "Pick a limit from 1 to 100%.")
    .max(100, "Pick a limit from 1 to 100%."),
});

export type MinutesLimit = z.infer<typeof minutesLimitSchema>;

/**
 * A spend cap: a hosted provider step passes a job on once the job's GitHub account has spent
 * `usd` on that provider this calendar month (UTC), at list prices. Only providers with list
 * prices (SPEND_LIMIT_PROVIDERS) can count spend. On GitHub-hosted it's what GitHub billed the
 * account for Actions this month, as its billing reports it.
 */
export const spendLimitSchema = z.object({
  usd: z
    .number()
    .int("Use whole dollars.")
    .min(1, "Pick a limit from $1 to $100,000.")
    .max(100_000, "Pick a limit from $1 to $100,000."),
});

export type SpendLimit = z.infer<typeof spendLimitSchema>;

type OtherHostedId = Exclude<HostedProviderId, FreeMinutesProvider>;

const OTHER_HOSTED_IDS = HOSTED_PROVIDER_IDS.filter(
  (id): id is OtherHostedId => !isFreeMinutesProvider(id),
) as [OtherHostedId, ...OtherHostedId[]];

/**
 * Turned off for now: the step keeps its place and caps in the order, and the Router passes every
 * job over it until it's turned back on.
 */
const skipped = z.literal(true).optional();

export const runnerStepSchema = z.discriminatedUnion("key", [
  // Self-hosted: personal runners and shared runners, or only one kind (`runners`).
  z.object({ key: z.literal("machine"), runners: z.enum(MACHINE_RUNNERS).optional(), skipped }),
  // GitHub: its included minutes, or what it bills past them (read from GitHub billing).
  z.object({
    key: z.literal("github"),
    limit: minutesLimitSchema.optional(),
    spendLimit: spendLimitSchema.optional(),
    skipped,
  }),
  // Blacksmith and Groundbox: hosted providers whose free minutes Kinhin Relay can count, once
  // connected.
  z.object({
    key: z.enum(FREE_MINUTES_PROVIDERS),
    limit: minutesLimitSchema.optional(),
    spendLimit: spendLimitSchema.optional(),
    skipped,
  }),
  // A hosted provider: it takes any job whose relay names one of its labels.
  z.object({
    key: z.enum(OTHER_HOSTED_IDS),
    spendLimit: spendLimitSchema.optional(),
    skipped,
  }),
]);

export type RunnerStep = z.infer<typeof runnerStepSchema>;

export const runnerOrderSchema = z.object({
  steps: z
    .array(runnerStepSchema)
    .min(1, "Add at least one provider.")
    .superRefine((steps, ctx) => {
      if (steps.length > 0 && steps.every((step) => step.skipped))
        ctx.addIssue({ code: "custom", message: "Keep at least one step turned on." });
      // A provider may come back any number of times with any cap (Blacksmith to 50%, GitHub to
      // 80%, Blacksmith to 90%, then GitHub). Self-hosted machines come once each: personal and
      // shared runners in one step, or one step for each, since two steps would see the same
      // machines.
      const machines = new Set<string>();
      steps.forEach((step, index) => {
        if (step.key === "machine") {
          const kinds = stepMachineRunners(step);
          const repeated = kinds.filter((kind) => machines.has(kind));

          if (repeated.length > 0)
            ctx.addIssue({
              code: "custom",
              path: [index, "key"],
              message:
                repeated.length === kinds.length && !step.runners
                  ? `${RUNNER_LABELS.machine} is already in the order.`
                  : `${MACHINE_RUNNER_LABELS[repeated[0]!]} are already in the order.`,
            });

          for (const kind of kinds) machines.add(kind);
        }

        if ("limit" in step && step.limit && "spendLimit" in step && step.spendLimit)
          ctx.addIssue({
            code: "custom",
            path: [index, "spendLimit"],
            message: "Pick a minutes limit or a spend limit, not both.",
          });

        // GitHub's spend comes from its own billing; other providers' from list prices.
        if (
          "spendLimit" in step &&
          step.spendLimit &&
          step.key !== "github" &&
          !hasSpendLimit(step.key)
        )
          ctx.addIssue({
            code: "custom",
            path: [index, "spendLimit"],
            message: `${RUNNER_LABELS[step.key]} has no list prices, so its spend can't be counted.`,
          });
      });
    }),
});

export type RunnerOrder = z.infer<typeof runnerOrderSchema>;

/**
 * The stored column's value as an order. A missing or unreadable value reads as the default,
 * so routing never stalls on a bad row.
 */
export function readRunnerOrder(stored: string | null | undefined): RunnerOrder {
  if (!stored) return DEFAULT_RUNNER_ORDER;

  try {
    const parsed = runnerOrderSchema.safeParse(JSON.parse(stored));

    return parsed.success ? parsed.data : DEFAULT_RUNNER_ORDER;
  } catch {
    return DEFAULT_RUNNER_ORDER;
  }
}

/** A workspace's automatic retries: off unless turned on, at most `max` retries per run. */
export const retrySettingsSchema = z.object({
  enabled: z.boolean(),
  runner: z.enum(RETRY_RUNNERS),
  max: z.number().int().min(1).max(2),
});

export type RetrySettings = z.infer<typeof retrySettingsSchema>;

/** The stored column's value as settings. Missing or unreadable reads as off. */
export function readRetrySettings(stored: string | null | undefined): RetrySettings {
  if (!stored) return DEFAULT_RETRY_SETTINGS;

  try {
    const parsed = retrySettingsSchema.safeParse(JSON.parse(stored));

    return parsed.success ? parsed.data : DEFAULT_RETRY_SETTINGS;
  } catch {
    return DEFAULT_RETRY_SETTINGS;
  }
}
