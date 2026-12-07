import type { FlagKey } from "@kinhin-relay/api-types";
import { AppError } from "@kinhin-relay/errors";
import type { AppEnv } from "./app.ts";
import type { Env } from "./env.ts";
import type { GuardContext, RequestContext } from "./request-context.ts";
import { isOperator } from "./auth/roles.ts";
import { log } from "./log.ts";

// Feature flags from Cloudflare Flagship, through the FLAGS binding (wrangler.jsonc). The keys
// live in @kinhin-relay/api-types (FLAG_KEYS), and docs/feature-flags.md covers adding and retiring
// one. Every check goes through this file, so the dashboard and the API agree on a flag's value.
//
// A flag is off unless Flagship says it's on: with no binding (tests, or an env without one), for
// a key the app doesn't have yet, or when evaluation fails. Each flag is evaluated once per
// request and the value kept on the context, as Flagship's best practices advise.

/**
 * Who's asking, for Flagship's targeting rules. `targetingKey` is the user's id, so a percentage
 * rollout puts each person in the same bucket every time. `role` is "operator" for operators
 * (user.role, the people who see Admin), so a rule `role equals "operator"` turns a flag on for
 * them alone, and is left out for everyone else. The workspace attributes let a rule turn a flag on
 * for one workspace, by id or by its GitHub account's login (the slug). Nothing sensitive goes
 * here: no email or names.
 */
export function flagContext(c: RequestContext) {
  return flagTargeting(c.var);
}

/** The targeting attributes for a user and workspace, wherever they were resolved. */
export function flagTargeting({
  user,
  workspace,
}: Partial<Pick<AppEnv["Variables"], "user" | "workspace">>) {
  const context: Record<string, string> = {};

  if (user) {
    context.targetingKey = user.id;
    context.userId = user.id;

    if (isOperator(user)) context.role = "operator";
  }

  if (workspace) {
    context.workspaceId = workspace.id;
    context.workspaceSlug = workspace.slug;
  }

  return context;
}

/** A handler's or guard's context; a guard's keeps each value for the rest of the request. */
type FlagCheckContext = RequestContext & Partial<Pick<GuardContext, "set">>;

/** Whether `key` is on for this request's user and workspace. */
export async function isFlagOn(c: FlagCheckContext, key: FlagKey): Promise<boolean> {
  const cached = c.var.flags?.[key];

  if (cached !== undefined) return cached;
  const value = await evaluate(c, key);
  c.set?.("flags", { ...c.var.flags, [key]: value });

  return value;
}

/**
 * Answers 404 unless `key` is on, so a flagged route looks like it doesn't exist. Call it first in
 * a handler (`await requireFlag(key)(c)`) on an endpoint behind UserMiddleware, and
 * WorkspaceMiddleware when workspace rules should apply.
 */
export function requireFlag(key: FlagKey) {
  return async (c: FlagCheckContext) => {
    if (!(await isFlagOn(c, key))) throw new AppError("NOT_FOUND");
  };
}

function evaluate(c: RequestContext, key: string) {
  return evaluateFlag(c.env.FLAGS, key, flagContext(c));
}

/** One flag's value from the binding, off when there's no binding or evaluation fails. */
export async function evaluateFlag(
  flags: Env["FLAGS"],
  key: string,
  context: Record<string, string>,
): Promise<boolean> {
  if (!flags) return false;

  try {
    return await flags.getBooleanValue(key, false, context);
  } catch (error) {
    // The binding returns the default for known failures; anything else stays off too.
    log.warn("flags.evaluation_failed", "flag evaluation failed", { flag: key, error });

    return false;
  }
}
