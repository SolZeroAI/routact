import type { RequestContext } from "../../request-context.ts";
import type { RequestInput } from "../../effect/request.ts";
import { redirect, readCookie, writeCookie, clearCookie } from "../../web-response.ts";
import { isBillingProvider } from "@kinhin-relay/providers";
import { z } from "zod";
import { blacksmithDirectMinutes, blacksmithMinutes } from "../minutes/blacksmith-minutes.ts";
import { checklaneMinutes } from "../minutes/checklane-minutes.ts";
import { createDb, schema } from "../../db/index.ts";
import { groundboxMinutesView, readGroundboxAccount } from "../connections/groundbox-account.ts";
import { isCatalogProvider, loadCatalog } from "../catalog/provider-catalog.ts";
import {
  connectProvider,
  disconnectProvider,
  listConnections,
  parseOptions,
  testConnection,
} from "../connections/provider-connections.ts";
import { providerReport, providersOverview } from "../../reports/provider-report.ts";
import { workspaceSpend } from "../prices/provider-spend.ts";
import { providerTrends } from "../../reports/provider-trends.ts";
import { chartBuckets, requireWindow } from "../../reports/report-window.ts";
import { RAW_RETENTION_DAYS } from "../../time.ts";
import { DEFAULT_DAYS } from "../../reports/job-times.ts";
import { dashboardPath } from "../../github/github.ts";
import { log } from "../../log.ts";
import {
  authorizeUrl,
  boatOAuthConfigured,
  exchangeCode,
  pkce,
} from "../connections/boat-oauth.ts";
import { boatReadiness, saveBoatGrant } from "../connections/boat-connect.ts";
import {
  GROUNDBOX_SIGN_IN_HINT,
  authorizeUrl as groundboxAuthorizeUrl,
  exchangeCode as groundboxExchangeCode,
  groundboxOAuthConfigured,
  revokeKey,
  revokeSignInKey,
  signInKey,
} from "../connections/groundbox-oauth.ts";
import { and, eq } from "drizzle-orm";
import { AppError } from "@kinhin-relay/errors";

const ConnectBody = z.object({
  token: z.string().trim().min(8).max(4096),
  options: z.record(z.string(), z.string()).optional(),
});

// The Providers page and each provider's page: the workspace's jobs over ?from=&to= or the last
// ?days=N days (default 14), as far back as job_timing keeps each job.
const RANGE = { maxDays: RAW_RETENTION_DAYS, defaultDays: DEFAULT_DAYS };

// "Connect Boat" (src/providers/connections/boat-oauth.ts): the PKCE verifier and state ride in a cookie scoped
// to these routes for the trip to Boat and back, so neither shows up in a URL.
const BOAT_OAUTH_COOKIE = "rr_boat_oauth";
const BOAT_OAUTH_PATH = "/api/providers/boat";
const BOAT_LANDING = "/providers/boat/evaluate";

const BoatOAuthCookie = z.object({
  state: z.string(),
  verifier: z.string(),
  workspaceId: z.string(),
  next: z.string(),
});

// "Connect with Groundbox" (src/providers/connections/groundbox-oauth.ts): the same trip as Boat's, with its own
// cookie, landing on Settings › Providers by default.
const GROUNDBOX_OAUTH_COOKIE = "rr_groundbox_oauth";
const GROUNDBOX_OAUTH_PATH = "/api/providers/groundbox";
const GROUNDBOX_LANDING = "/settings/providers";

/** `next` with ?<provider>=<outcome> added, for the page to say what happened. */
function landing(
  next: string,
  outcome: "connected" | "cancelled" | "failed",
  provider: "boat" | "groundbox" = "boat",
) {
  const url = new URL(next, "https://dashboard.invalid");
  url.searchParams.set(provider, outcome);

  return `${url.pathname}${url.search}`;
}

/** The OAuth trip's cookie, or null when it's missing or not ours. */
function readTripCookie(raw: string | undefined) {
  try {
    const parsed = BoatOAuthCookie.safeParse(JSON.parse(raw ?? ""));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const providerRoutes = {
  // Every provider, with the ones operators changed or added in the admin. Signed-in users only;
  // the docs site reads the code list.
  catalog: async (c: RequestContext) => ({ providers: await loadCatalog(createDb(c.env.DB)) }),
  // Settings → Providers: each provider a workspace can connect, and what it has synced. Any member
  // can look; only owners and admins change them. Tokens never come back.
  connections: async (c: RequestContext) => ({
    connections: await listConnections(c.var.db, c.var.workspace.id),
    // Providers that connect in one trip through their own sign-in here, besides a pasted token.
    signIn: [
      ...(boatOAuthConfigured(c.env) ? (["boat"] as const) : []),
      ...(groundboxOAuthConfigured(c.env) ? (["groundbox"] as const) : []),
    ],
  }),
  // The Router's Blacksmith step: the workspace's free Blacksmith minutes this month, counted from
  // its Blacksmith connection, or why they can't be, with the share from jobs that skipped the router.
  blacksmithMinutes: async (c: RequestContext) => {
    const [minutes, direct] = await Promise.all([
      blacksmithMinutes(c.var.db, c.var.workspace.id),
      blacksmithDirectMinutes(c.var.db, c.var.workspace.id),
    ]);

    // The daily totals and the job list sync separately, so the jobs can run a little ahead.
    return {
      ...minutes,
      direct: { ...direct, minutes: Math.min(direct.minutes, minutes.usedMinutes) },
    };
  },
  // The Router's Checklane step: the workspace's GitHub account's free Checklane minutes this
  // month, counted from the Checklane jobs Kinhin Relay has seen finish. Nothing to connect.
  checklaneMinutes: async (c: RequestContext) =>
    await checklaneMinutes(c.var.db, c.var.workspace.installationId),
  // The Router's Groundbox step: its free minutes this month and whether it's holding jobs, read
  // live from the workspace's Groundbox connection, or why they can't be.
  groundboxMinutes: async (c: RequestContext) =>
    groundboxMinutesView(await readGroundboxAccount(c.env, c.var.db, c.var.workspace.id)),
  // The Router's spend bars: what the workspace's GitHub account has spent on each priced
  // provider this month, at list prices, in dollars. GitHub-hosted's comes from its own billing
  // (GET /api/usage/actions netAmount), not from here.
  spend: async (c: RequestContext) => ({
    spend: await workspaceSpend(c.var.db, c.var.workspace.installationId),
  }),
  // Evaluate's Boat Connect step: whether Boat can run the workspace's jobs yet, read live.
  boatReadiness: async (c: RequestContext) =>
    await boatReadiness(c.env, c.var.db, c.var.workspace.id),
  // Send the browser to Boat's sign-in, to come back to /boat/callback and then ?next=.
  boatConnect: async (c: RequestContext, input: RequestInput) => {
    if (!boatOAuthConfigured(c.env)) throw new AppError("PROVIDER_SIGN_IN_UNAVAILABLE");
    // Boat comes back to the one registered host, so the cookie has to be set there.
    const production = new URL(c.env.BETTER_AUTH_URL).origin;
    const here = new URL(input.url.href);

    if (here.origin !== production)
      return redirect(input.response, `${production}${here.pathname}${here.search}`);
    const { verifier, challenge, state } = await pkce();

    const cookie = {
      state,
      verifier,
      workspaceId: c.var.workspace.id,
      next: dashboardPath(input.query.next) ?? BOAT_LANDING,
    } satisfies z.infer<typeof BoatOAuthCookie>;

    writeCookie(input.response, BOAT_OAUTH_COOKIE, JSON.stringify(cookie), {
      path: BOAT_OAUTH_PATH,
      httpOnly: true,
      secure: here.protocol === "https:",
      // Boat's redirect back is a top-level GET, which Lax cookies ride along on.
      sameSite: "lax",
      maxAge: "15 minutes",
    });

    return redirect(input.response, authorizeUrl(c.env, { challenge, state }));
  },
  boatCallback: async (c: RequestContext, input: RequestInput) => {
    const raw = readCookie(input.headers, BOAT_OAUTH_COOKIE);
    clearCookie(input.response, BOAT_OAUTH_COOKIE, { path: BOAT_OAUTH_PATH });

    const saved = BoatOAuthCookie.safeParse(
      (() => {
        try {
          return JSON.parse(raw ?? "");
        } catch {
          return null;
        }
      })(),
    );

    if (!saved.success) return redirect(input.response, landing(BOAT_LANDING, "failed"));
    const { state, verifier, workspaceId, next } = saved.data;

    if (input.query.error === "access_denied")
      return redirect(input.response, landing(next, "cancelled"));
    const code = input.query.code;

    // The state proves this browser started the trip; the workspace must still be the one it was
    // for, so a switch meanwhile can't connect Boat to another.
    if (!code || input.query.state !== state || workspaceId !== c.var.workspace.id)
      return redirect(input.response, landing(next, "failed"));

    try {
      const grant = await exchangeCode(c.env, { code, verifier });
      await saveBoatGrant(c.env, c.var.db, { workspaceId, userId: c.var.user!.id, grant });
    } catch (error) {
      log.warn("provider.boat_connect_failed", "boat oauth connect failed", { workspaceId, error });

      return redirect(input.response, landing(next, "failed"));
    }

    return redirect(input.response, landing(next, "connected"));
  },
  // Send the browser to Groundbox's sign-in, to come back to /groundbox/callback and then ?next=.
  groundboxConnect: async (c: RequestContext, input: RequestInput) => {
    if (!groundboxOAuthConfigured(c.env)) throw new AppError("PROVIDER_SIGN_IN_UNAVAILABLE");
    // Groundbox comes back to the one registered host, so the cookie has to be set there.
    const production = new URL(c.env.BETTER_AUTH_URL).origin;
    const here = new URL(input.url.href);

    if (here.origin !== production)
      return redirect(input.response, `${production}${here.pathname}${here.search}`);
    const { verifier, challenge, state } = await pkce();

    const cookie = {
      state,
      verifier,
      workspaceId: c.var.workspace.id,
      next: dashboardPath(input.query.next) ?? GROUNDBOX_LANDING,
    } satisfies z.infer<typeof BoatOAuthCookie>;

    writeCookie(input.response, GROUNDBOX_OAUTH_COOKIE, JSON.stringify(cookie), {
      path: GROUNDBOX_OAUTH_PATH,
      httpOnly: true,
      secure: here.protocol === "https:",
      // Groundbox's redirect back is a top-level GET, which Lax cookies ride along on.
      sameSite: "lax",
      maxAge: "15 minutes",
    });

    return redirect(input.response, groundboxAuthorizeUrl(c.env, { challenge, state }));
  },
  groundboxCallback: async (c: RequestContext, input: RequestInput) => {
    const saved = readTripCookie(readCookie(input.headers, GROUNDBOX_OAUTH_COOKIE));
    clearCookie(input.response, GROUNDBOX_OAUTH_COOKIE, { path: GROUNDBOX_OAUTH_PATH });

    if (!saved) return redirect(input.response, landing(GROUNDBOX_LANDING, "failed", "groundbox"));
    const { state, verifier, workspaceId, next } = saved;

    if (input.query.error === "access_denied")
      return redirect(input.response, landing(next, "cancelled", "groundbox"));
    const code = input.query.code;

    // The state proves this browser started the trip; the workspace must still be the one it was
    // for, so a switch meanwhile can't connect Groundbox to another.
    if (!code || input.query.state !== state || workspaceId !== c.var.workspace.id)
      return redirect(input.response, landing(next, "failed", "groundbox"));

    try {
      const key = await groundboxExchangeCode(c.env, { code, verifier });
      // A key an earlier "Connect with Groundbox" made, to end once the new one is saved.
      const previous = await signInKey(c.env, c.var.db, workspaceId);

      // Saved as a pasted key would be: one read proves it works, then the first sync is queued.
      const result = await connectProvider(c.env, c.var.db, {
        workspaceId,
        provider: "groundbox",
        token: key,
        options: {},
        userId: c.var.user!.id,
      });

      if (!result.ok) throw new Error(result.message);
      await c.var.db
        .update(schema.providerConnection)
        .set({ tokenHint: GROUNDBOX_SIGN_IN_HINT })
        .where(
          and(
            eq(schema.providerConnection.workspaceId, workspaceId),
            eq(schema.providerConnection.provider, "groundbox"),
          ),
        );

      if (previous && previous !== key) await revokeKey(previous);
    } catch (error) {
      log.warn("provider.groundbox_connect_failed", "groundbox oauth connect failed", {
        workspaceId,
        error,
      });

      return redirect(input.response, landing(next, "failed", "groundbox"));
    }

    return redirect(input.response, landing(next, "connected", "groundbox"));
  },
  // Save (or replace) a token, after one read proves it works. Then sync right away.
  putByProviderConnection: async (c: RequestContext, input: RequestInput) => {
    const provider = input.params.provider ?? "";

    if (!isBillingProvider(provider)) throw new AppError("NOT_FOUND");
    const parsed = ConnectBody.safeParse(input.body);

    if (!parsed.success)
      throw new AppError("INVALID_REQUEST", { message: "Paste the whole token." });
    const options = parseOptions(provider, parsed.data.options);

    if (!options)
      throw new AppError("INVALID_REQUEST", { message: "Choose one of the listed options." });

    const result = await connectProvider(c.env, c.var.db, {
      workspaceId: c.var.workspace.id,
      provider,
      token: parsed.data.token,
      options,
      userId: c.var.user!.id,
    });

    // The provider's own words go in details; the message says what to do.
    if (!result.ok) throw new AppError(result.error, { details: { reason: result.message } });

    return result.connection;
  },
  // Check the saved token still works.
  postByProviderConnectionTest: async (c: RequestContext, input: RequestInput) => {
    const provider = input.params.provider ?? "";

    if (!isBillingProvider(provider)) throw new AppError("NOT_FOUND");
    const result = await testConnection(c.env, c.var.db, c.var.workspace.id, provider);

    if (!result) throw new AppError("PROVIDER_NOT_CONNECTED");

    return result;
  },
  // Forget the token and everything synced with it.
  deleteByProviderConnection: async (c: RequestContext, input: RequestInput) => {
    const provider = input.params.provider ?? "";

    if (!isBillingProvider(provider)) throw new AppError("NOT_FOUND");

    // A key "Connect with Groundbox" made ends at Groundbox too; a pasted one is left alone.
    if (provider === "groundbox") await revokeSignInKey(c.env, c.var.db, c.var.workspace.id);

    return await disconnectProvider(c.var.db, c.var.workspace.id, provider);
  },
  list: async (c: RequestContext, input: RequestInput) => {
    const query = input.query;
    const window = requireWindow(query, RANGE);

    // The Providers page's minutes chart sends ?origin= (and ?per=hour or ?per=week for hourly or weekly bars); the
    // Runners page only reads the totals.
    const buckets =
      query.origin === undefined ? null : chartBuckets(window, query.origin, query.per);

    return await providersOverview(c.var.db, c.var.workspace.id, window, buckets);
  },
  // A provider page's charts (src/reports/provider-trends.ts), a bar a day from ?origin= (the reader's
  // midnight), or a week past a month.
  byProviderTrends: async (c: RequestContext, input: RequestInput) => {
    const provider = input.params.provider ?? "";

    if (!isCatalogProvider(provider)) throw new AppError("NOT_FOUND");
    const query = input.query;
    const window = requireWindow(query, RANGE);
    const buckets = chartBuckets(window, query.origin);

    return await providerTrends(c.var.db, c.var.workspace.id, provider, window, buckets);
  },
  byProvider: async (c: RequestContext, input: RequestInput) => {
    const provider = input.params.provider ?? "";

    if (!isCatalogProvider(provider)) throw new AppError("NOT_FOUND");
    const window = requireWindow(input.query, RANGE);

    return await providerReport(c.var.db, c.var.workspace.id, provider, window);
  },
};
