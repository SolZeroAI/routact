import { beforeAll, describe, expect, test, vi } from "vitest";
import { FLAG_KEYS, type FlagKey } from "@kinhin-relay/api-types";
import { AppError } from "@kinhin-relay/errors";
import type { Env } from "./env.ts";
import type { RequestContext } from "./request-context.ts";
import { isFlagOn, requireFlag } from "./flags.ts";
import * as testing from "./testing.ts";

// FLAG_KEYS starts empty, so these tests use a key of their own.
const BETA = "beta" as FlagKey;

// A stand-in for the Flagship binding: `on` lists the flags that are on, for everyone.
function stubFlags(on: string[] = [], fail = false) {
  return {
    getBooleanValue: vi.fn(async (key: string, fallback: boolean) => {
      if (fail) throw new Error("flagship is down");

      return on.includes(key) ? true : fallback;
    }),
  } as unknown as Flagship & { getBooleanValue: ReturnType<typeof vi.fn> };
}

let env: Env;
let cookie: string;
let workspace: { id: string; slug: string };
let userId: string;

beforeAll(async () => {
  env = await testing.createTestEnv();
  const signedIn = await testing.signIn(env);
  userId = signedIn.user.id;
  const created = await testing.createWorkspace(env, signedIn.cookie, "Acme", "acme");
  workspace = created.workspace;
  cookie = created.cookie;
});

// A request's context for the signed-in user in their workspace, with a fresh flag cache.
function contextFor(
  flags: Flagship | undefined,
  user: { id: string; role?: string | null } = { id: userId },
): RequestContext {
  const variables = { user, workspace, flags: {} };

  return {
    // SAFETY: flag targeting reads only the user's id and role and the workspace's id and slug.
    var: variables as unknown as RequestContext["var"],
    env: { ...env, FLAGS: flags },
    executionCtx: {} as ExecutionContext,
  };
}

const allowed = (c: RequestContext) =>
  requireFlag(BETA)(c).then(
    () => true,
    (error: unknown) => (error instanceof AppError && error.code === "NOT_FOUND" ? false : error),
  );

describe("requireFlag", () => {
  test("answers 404 while the flag is off", async () => {
    expect(await allowed(contextFor(stubFlags()))).toBe(false);
  });

  test("lets the request through once the flag is on, evaluating it once", async () => {
    const flags = stubFlags(["beta"]);
    const c = contextFor(flags);
    expect(await allowed(c)).toBe(true);
    // A second check reads the value the first one already evaluated.
    expect(await isFlagOn(c, BETA)).toBe(true);
    expect(flags.getBooleanValue).toHaveBeenCalledTimes(1);
  });

  test("sends the user and workspace for targeting, and nothing else", async () => {
    const flags = stubFlags(["beta"]);
    await allowed(contextFor(flags));
    expect(flags.getBooleanValue).toHaveBeenCalledWith("beta", false, {
      targetingKey: userId,
      userId,
      workspaceId: workspace.id,
      workspaceSlug: "acme",
    });
  });

  test("tells Flagship when the user is an operator", async () => {
    const operator = await testing.signInOperator(env);
    const flags = stubFlags(["beta"]);
    await allowed(contextFor(flags, { id: operator.user.id, role: "operator" }));
    expect(flags.getBooleanValue).toHaveBeenCalledWith(
      "beta",
      false,
      expect.objectContaining({ userId: operator.user.id, role: "operator" }),
    );
  });

  test("reads as off without a binding, or when evaluation fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await allowed(contextFor(undefined))).toBe(false);
    expect(await allowed(contextFor(stubFlags(["beta"], true)))).toBe(false);
  });
});

describe("GET /api/flags", () => {
  test("answers every flag in FLAG_KEYS for the signed-in user", async () => {
    const res = await testing.call({ ...env, FLAGS: stubFlags() }, "/flags", cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(Object.fromEntries(FLAG_KEYS.map((key) => [key, false])));
  });

  test("needs a signed-in user", async () => {
    const res = await testing.call(env, "/flags", "");
    expect(res.status).toBe(401);
  });
});
