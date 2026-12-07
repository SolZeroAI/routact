import { and, eq } from "drizzle-orm";
import { pollAccount } from "../providers/minutes/actions-billing.ts";
import type { RequestInput } from "../effect/request.ts";
import type { RequestContext } from "../request-context.ts";
import { clearCookie, passCookies, readCookie, redirect, writeCookie } from "../web-response.ts";
import { createDb, schema } from "../db/index.ts";
import { missingPermissions } from "../github/app-permissions.ts";
import { recordEnterpriseInstallation } from "../github/enterprise.ts";
import { appInstallationToken, rateLimits } from "../github/github-app.ts";
import { GitHubError } from "../github/github-api.ts";
import {
  dashboardPath,
  installUrl,
  installationSettingsUrl,
  listUserInstallations,
  signInstallState,
  verifyInstallState,
} from "../github/github.ts";
import { ensureWorkspace, upsertInstallation, userGitHubToken } from "../github/installations.ts";
import { syncMemberships } from "../github/memberships.ts";
import { AppError } from "@kinhin-relay/errors";
import { log } from "../log.ts";

// GitHub App installations, each of which is a workspace (#316).
//
// 1. "Connect GitHub account" links to GET /install, which sends the user to the App's install
//    page with a signed `state` naming who started it, an optional `?next=<dashboard path>` to land
//    on afterwards (the /device page while `kinhin-relay connect` onboards a new user), and the
//    origin /install ran on, so /setup can hand the request back there when GitHub's fixed Setup
//    URL is another host. GitHub may also sign the user in during the install ("Request user
//    authorization (OAuth) during installation"). Then it sends them to the App's first callback
//    URL instead, which is /setup too, with `code` and no `state`. So /install also leaves its
//    state in a cookie, and /setup falls back to it.
// 2. GitHub sends them back to the App's Setup URL, GET /setup, with `installation_id`. That id
//    comes from a query string, so it only counts if the user's own GitHub token can see it in
//    GET /user/installations. Then /setup records the installation, makes its workspace (unless
//    the installation webhook got there first), syncs the user's memberships from that same list
//    (src/github/memberships.ts), and makes the workspace active.
// 3. A brand-new user from `kinhin-relay connect` has no account yet. /device sends them to
//    GET /signup, which goes straight to the install with a signed `state` holding a random
//    value, and leaves that value and the page to come back to in cookies. /setup then finds them
//    signed out and signs them in with the code GitHub sent (install-sign-in.ts), but only when
//    the state came back and matches this browser's cookie. Otherwise it starts a normal GitHub
//    sign-in. Either way it comes back to /setup to finish step 2 as them.
// 4. Installs made straight on GitHub arrive by webhook, which makes the workspace and records
//    the installer as its owner. Everyone who can see the install joins on their next sign-in or
//    workspace list (src/github/memberships.ts).

// Where /setup sends the browser, with ?github=<outcome> for the dashboard to explain.
type SetupOutcome =
  | "connected"
  | "updated"
  | "requested"
  | "not_found"
  | "reauth"
  | "invalid"
  | "enterprise";

// Cookies that carry the install across GitHub when GitHub's redirect drops our `state`. Scoped
// to these routes, and only good for as long as the install might take.
const INSTALL_STATE_COOKIE = "rr_install_state";
const SIGNUP_NEXT_COOKIE = "rr_signup_next";
const SIGNUP_COOKIE = "rr_signup";

const cookieOptions = (url: URL) => ({
  path: "/api/github",
  httpOnly: true,
  secure: url.protocol === "https:",
  // GitHub's redirect back is a top-level GET, which Lax cookies ride along on.
  sameSite: "lax" as const,
  maxAge: "30 minutes" as const,
});

export const githubRoutes = {
  install: async (c: RequestContext, { query, url, response }: RequestInput) => {
    if (!c.env.GITHUB_APP_SLUG) throw new AppError("GITHUB_APP_NOT_CONFIGURED");

    const state = await signInstallState(c.env.BETTER_AUTH_SECRET, c.var.user!.id, {
      next: dashboardPath(query.next),
      origin: url.origin,
    });

    writeCookie(response, INSTALL_STATE_COOKIE, state, cookieOptions(url));

    return redirect(response, installUrl(c.env.GITHUB_APP_SLUG, state));
  },

  // Sign up and install in one trip, for someone with no account yet (see 3. above).
  signup: async (c: RequestContext, { query, url, response }: RequestInput) => {
    if (!c.env.GITHUB_APP_SLUG) throw new AppError("GITHUB_APP_NOT_CONFIGURED");
    // GitHub comes back to the production host, so the cookie has to be set there.
    const production = new URL(c.env.BETTER_AUTH_URL).origin;
    const here = url;

    if (here.origin !== production)
      return redirect(response, `${production}${here.pathname}${here.search}`);
    const next = dashboardPath(query.next);

    if (next) writeCookie(response, SIGNUP_NEXT_COOKIE, next, cookieOptions(url));
    else clearCookie(response, SIGNUP_NEXT_COOKIE, { path: "/api/github" });
    // A value only this browser holds, which has to come back in GitHub's state before /setup
    // will sign anyone in with the code that comes with it.
    const signup = crypto.randomUUID();
    writeCookie(response, SIGNUP_COOKIE, signup, cookieOptions(url));
    const state = await signInstallState(c.env.BETTER_AUTH_SECRET, null, { next, signup });

    return redirect(response, installUrl(c.env.GITHUB_APP_SLUG, state));
  },

  setup: async (c: RequestContext, input: RequestInput) => {
    const { query, headers, url, response } = input;
    // The state only says where to land; who may join the workspace is checked against GitHub.
    const stateParam = query.state ?? readCookie(headers, INSTALL_STATE_COOKIE);
    const signupNext = dashboardPath(readCookie(headers, SIGNUP_NEXT_COOKIE));
    const signupCookie = readCookie(headers, SIGNUP_COOKIE);

    const state = stateParam
      ? await verifyInstallState(c.env.BETTER_AUTH_SECRET, stateParam)
      : null;

    // GitHub's Setup URL is one fixed host, but the install may have started on another (the
    // workers.dev host `kinhin-relay connect` links to, a preview, or the custom domain), and the
    // session cookie only lives there. Hand the request back to that origin first, or this
    // host sees no session. The origin rides in the signed state, so this isn't an open redirect.
    const here = url;

    if (state?.origin && state.origin !== here.origin)
      return redirect(response, `${state.origin}${here.pathname}${here.search}`);
    // Used up either way.
    clearCookie(response, INSTALL_STATE_COOKIE, { path: "/api/github" });
    clearCookie(response, SIGNUP_NEXT_COOKIE, { path: "/api/github" });
    clearCookie(response, SIGNUP_COOKIE, { path: "/api/github" });
    // `next` in the query is how /setup comes back to itself after signing someone in (below).
    const next = state?.next ?? signupNext ?? dashboardPath(query.next);
    const done = (outcome: SetupOutcome) => redirect(response, setupLanding(next, outcome));
    const requested = query.setup_action === "request";
    // A fresh install, rather than coming back after changing one ("update").
    const installed = query.setup_action === "install";
    const installationId = Number(query.installation_id);
    const validId = Number.isSafeInteger(installationId) && installationId > 0;

    const user = c.var.user;

    // Signed out: a new user signing up through the install, or a session that expired on the
    // way. Sign them in with GitHub, then come back here to add them to the workspace.
    if (!user) {
      const after = landingAfterSignIn({
        next,
        requested,
        installed,
        installationId: validId ? installationId : null,
      });

      // GitHub signed them in during the install and sent a code: use it, so there's no second
      // trip to GitHub. Only when the signup's state came back with it and matches this
      // browser's cookie: a cookie alone can be set by any page that links to /signup, and then a
      // code in someone else's link would sign this browser in to their account.
      const code = query.code;
      const ownSignup = !!state?.signup && state.signup === signupCookie;

      if (code && ownSignup && (await signInFromInstall(c, input, code))) {
        return redirect(response, after);
      }

      return signInWithGitHub(c, input, after);
    }

    // An org member without admin asked an owner to approve the install. Nothing to join yet; the
    // installation webhook makes the workspace once approved.
    if (requested) return done("requested");

    if (!validId) return done("invalid");

    const db = createDb(c.env.DB);
    const visible = await visibleInstallations(c);

    if (visible === "reauth") return done("reauth");
    const verified = visible.find((installation) => installation.id === installationId);

    // An install on an enterprise isn't one a user's token lists. It only reads the enterprise's
    // billing for the orgs in it, so record it and go back to the workspace (src/github/enterprise.ts).
    if (!verified) {
      const enterprise = await recordEnterpriseInstallation(c.env, db, installationId);

      if (!enterprise?.account) return done("not_found");
      // Read its billing now, so the page they land on already shows the shared minutes instead
      // of asking for the install they just made. A failure is recorded for the page to explain.
      await pollAccount(
        c.env,
        {
          id: enterprise.id,
          accountId: enterprise.account.id,
          accountLogin: enterprise.account.login,
          accountType: "Enterprise",
          workspaceId: null,
        },
        new Date(),
      );

      return done("enterprise");
    }

    await upsertInstallation(db, verified);
    const workspaceId = await ensureWorkspace(db, installationId);

    if (!workspaceId) return done("not_found");
    // The list is fresh from GitHub anyway: sync every membership it implies (#317). Signing in
    // on the way here may have synced already, so a fresh install says connected either way.
    const { joined } = await syncMemberships(db, user.id, visible);
    await setActiveWorkspace(c, input, workspaceId);

    return done(installed || joined.includes(workspaceId) ? "connected" : "updated");
  },

  // How much of the installation's GitHub API quota the App has used this hour (#166). Read live
  // from GitHub on each call; nothing is stored. Any member of the owning workspace can see it.
  installationsRateLimit: async (c: RequestContext, { params }: RequestInput) => {
    const installationId = Number(params.id);

    if (!Number.isSafeInteger(installationId) || installationId <= 0)
      throw new AppError("NOT_FOUND");

    const [row] = await c.var.db
      .select({ id: schema.githubInstallation.id })
      .from(schema.githubInstallation)
      .where(
        and(
          eq(schema.githubInstallation.id, installationId),
          eq(schema.githubInstallation.id, c.var.workspace.installationId),
        ),
      )
      .limit(1);

    if (!row) throw new AppError("NOT_FOUND");

    try {
      const token = await appInstallationToken(c.env, installationId);

      return await rateLimits(token);
    } catch (error) {
      // A spent limit says so. Otherwise a suspended installation can't get a token, or GitHub is
      // down; either way the page just says it couldn't read the usage.
      if (error instanceof AppError) throw error;
      log.error("github.rate_limit_read_failed", "github rate limit read failed", {
        installationId,
        error,
      });
      throw new AppError("GITHUB_UNAVAILABLE");
    }
  },
};

function withParam(path: string, key: string, value: string) {
  const url = new URL(path, "https://dashboard.invalid");
  url.searchParams.set(key, value);

  return `${url.pathname}${url.search}`;
}

// Where /setup lands once it's done. An install that started somewhere with a page to come back
// to (`next`, like /device) goes back there. Otherwise a new connection opens Runners, where the
// workspace's first steps are (connect a machine), and anything else (a change made on GitHub,
// a request to an org's owners, or a problem) opens Settings > GitHub, which explains it.
export function setupLanding(next: string | null | undefined, outcome: SetupOutcome) {
  if (next) return withParam(next, "github", outcome);

  if (outcome === "connected") return "/runners";

  return withParam("/settings/github", "github", outcome);
}

// Where /setup sends someone it had to sign in first: back to /setup, now signed in, to add them
// to the installation's workspace. A request to an org's owners has nothing to join yet.
export function landingAfterSignIn({
  next,
  requested,
  installed = false,
  installationId,
}: {
  next: string | null | undefined;
  requested: boolean;
  installed?: boolean;
  installationId: number | null;
}) {
  if (requested) return withParam(next ?? "/settings/github", "github", "requested");

  if (!installationId) return next ?? "/settings/github?github=invalid";
  const setup = new URLSearchParams({ installation_id: String(installationId) });

  if (installed) setup.set("setup_action", "install");

  if (next) setup.set("next", next);

  return `/api/github/setup?${setup}`;
}

// Makes `workspaceId` the session's active workspace, so the dashboard opens on the one just
// installed. Better Auth refreshes its cached session cookie in the response; pass it on.
async function setActiveWorkspace(
  c: RequestContext,
  { headers, response: answer }: RequestInput,
  workspaceId: string,
) {
  const response = await c.var.auth.api
    .setActiveOrganization({
      body: { organizationId: workspaceId },
      headers,
      asResponse: true,
    })
    .catch(() => null);

  if (!response?.ok) return;

  passCookies(answer, response.headers);
}

// Creates the session from the code GitHub sent after the install (install-sign-in.ts). False
// if GitHub won't take the code, and the caller falls back to a normal sign-in.
async function signInFromInstall(
  c: RequestContext,
  { headers, response: answer }: RequestInput,
  code: string,
) {
  const response = await c.var.auth.api
    .signInFromInstall({ body: { code }, headers, asResponse: true })
    .catch(() => null);

  if (!response?.ok) return false;

  passCookies(answer, response.headers);

  return true;
}

// Starts Better Auth's GitHub sign-in, as the dashboard's sign-in button would, and lands on
// `callbackURL` (a dashboard path) once signed in.
async function signInWithGitHub(
  c: RequestContext,
  { headers, response: answer }: RequestInput,
  callbackURL: string,
) {
  const response = await c.var.auth.api.signInSocial({
    body: {
      provider: "github",
      callbackURL,
      // A failed sign-in shows on the sign-in page, which then returns here (auth.ts onAPIError).
      errorCallbackURL: `/login?redirect=${encodeURIComponent(callbackURL)}`,
      disableRedirect: true,
    },
    headers,
    asResponse: true,
  });

  const { url } = (await response.json()) as { url?: string };

  if (!url) return redirect(answer, `/login?redirect=${encodeURIComponent(callbackURL)}`);

  // Better Auth's state cookie, which its callback checks.
  passCookies(answer, response.headers);

  return redirect(answer, url);
}

// The installations GitHub shows this user, or 'reauth' if we have no usable token.
async function visibleInstallations(c: RequestContext) {
  const token = await userGitHubToken(c.var.auth, createDb(c.env.DB), c.var.user!.id);

  if (!token) return "reauth" as const;

  return listOrReauth(token);
}

async function listOrReauth(token: string) {
  try {
    return await listUserInstallations(token);
  } catch (error) {
    // A revoked or expired token. Anything else (GitHub down) should surface as a 500.
    if (error instanceof GitHubError && error.status === 401) return "reauth" as const;
    throw error;
  }
}

export function present(row: typeof schema.githubInstallation.$inferSelect) {
  return {
    id: row.id,
    accountLogin: row.accountLogin,
    accountType: row.accountType,
    repositorySelection: row.repositorySelection,
    suspendedAt: row.suspendedAt,
    settingsUrl: installationSettingsUrl(row),
    missingPermissions: missingPermissions(row),
  };
}
