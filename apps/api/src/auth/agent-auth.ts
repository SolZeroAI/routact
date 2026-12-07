// Agent sign-in for the MCP server (apps/agents). An MCP client signs in with OAuth against this
// Worker's Better Auth (the mcp plugin): the person signs in to the dashboard, picks the workspaces
// the agent may read (/agents/workspace, which writes an agent_grant) and approves the client
// (/agents/consent). The client gets a short-lived access token: a JWT for AGENTS_MCP_URL that names
// the grant and carries the scopes the person approved. The agents Worker forwards it here, with
// the workspace it's asking about in AGENT_WORKSPACE_HEADER, and attachSession
// (middleware/session.ts) turns it into a request for that user, limited to AGENT_ROUTES and to the
// grant's workspaces the user still belongs to.
//
// Agents read by default: the only scope is workspace:read. They may also change a few settings
// (AGENT_WRITE_ROUTES) in a workspace where the user turned on Allow changes for them in
// Settings → Agents (agent_grant_workspace.can_write, read live on every request). The routes
// themselves still check the user's access, as they do for the dashboard. POST /api/feedback
// (feedback/store.ts) changes no workspace state, only records what the agent reports,
// rate-limited per user.

import { bearerToken } from "./bearer.ts";
import { mcp } from "@better-auth/mcp";
import { extendOAuthProvider } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth";
import { AppError } from "@kinhin-relay/errors";
import { APIError } from "better-auth/api";
import { verifyJwsAccessToken } from "better-auth/oauth2";
import { decodeProtectedHeader } from "jose";
import type { Auth, Session } from "./auth.ts";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { NOTIFICATION_TYPES, type NotificationType } from "../notifications.ts";
import { and, desc, eq, gt } from "drizzle-orm";

const AGENT_READ_SCOPE = "workspace:read";

// The grant a token is for: the consent's reference id, copied into the access token.
const GRANT_CLAIM = "grant_id";

// Which of its workspaces an agent request reads. Optional when the grant has only one.
export const AGENT_WORKSPACE_HEADER = "x-kinhin-relay-workspace";

// How long after the picker consent may still pick up its grant.
const PENDING_GRANT_MS = 30 * 60 * 1000;

// Dashboard pages in the sign-in flow (apps/web/src/routes/agents.*.tsx, login.tsx).
export const AGENT_WORKSPACE_PAGE = "/agents/workspace";
export const AGENT_CONSENT_PAGE = "/agents/consent";

/**
 * The OAuth provider for agents. Clients register themselves (dynamic client registration, which
 * MCP clients use), and every authorization runs through the workspace picker before consent, so
 * consent and tokens are always tied to a grant of workspaces the person belongs to.
 */
export function agentOAuth(env: Env) {
  const db = () => createDb(env.DB);

  return mcp({
    resource: env.AGENTS_MCP_URL,
    loginPage: "/login",
    consentPage: AGENT_CONSENT_PAGE,
    scopes: ["openid", "profile", "email", "offline_access", AGENT_READ_SCOPE],
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    // Access tokens can't be revoked once issued, so keep them short; refresh re-checks membership.
    accessTokenExpiresIn: 15 * 60,
    postLogin: {
      page: AGENT_WORKSPACE_PAGE,
      // Always ask which workspaces on the way in; on the way back, only continue once the picker
      // has written a grant for this session.
      shouldRedirect: async ({ session, user, isContinuation }) =>
        !isContinuation || !(await pendingGrant(db(), session.id, user.id)),
      consentReferenceId: async ({ session, user }) => {
        const grantId = await pendingGrant(db(), session.id, user.id);

        if (!grantId) throw new APIError("BAD_REQUEST", { error: "no_agent_grant" });

        return grantId;
      },
    },
    // Each token names its grant: agentGrantClaim below.
  });
}

/**
 * Names the grant in every agent access token, on each issue and refresh, so someone removed from
 * every granted workspace (or disconnected from all of them) stops getting tokens. The redirect
 * flow's tokens carry the grant as their reference id (consentReferenceId above). The device grant
 * (`oauthDeviceAuthorization` in auth.ts, for a CLI a browser redirect can't reach) issues tokens
 * without one, so those find it from the client's consent, which approving the code at /device
 * writes (routes/agents.ts POST /device/approve). A plugin of its own because only an extension's
 * claims hook is told the client.
 */
export function agentGrantClaim(env: Env) {
  const db = () => createDb(env.DB);

  return {
    id: "agent-grant-claim",
    init(ctx) {
      extendOAuthProvider(ctx, {
        claims: {
          accessToken: async ({ user, client, referenceId }) => {
            if (!user) return {};
            const grantId = referenceId ?? (await consentGrant(db(), client.clientId, user.id));

            if (!grantId) throw new APIError("FORBIDDEN", { error: "no_agent_grant" });

            if ((await grantedWorkspaces(db(), grantId, user.id)).length === 0) {
              throw new APIError("FORBIDDEN", { error: "not_a_member" });
            }

            return { [GRANT_CLAIM]: grantId };
          },
        },
      });
    },
  } satisfies BetterAuthPlugin;
}

/** The grant a client's consent names for this user: how a device-grant token finds its grant. */
async function consentGrant(db: Db, clientId: string, userId: string) {
  const [consent] = await db
    .select({ grantId: schema.oauthConsent.referenceId })
    .from(schema.oauthConsent)
    .where(and(eq(schema.oauthConsent.clientId, clientId), eq(schema.oauthConsent.userId, userId)))
    .orderBy(desc(schema.oauthConsent.createdAt))
    .limit(1);

  return consent?.grantId ?? null;
}

/** An agent's app name as it registered itself, such as "Claude", or null when it gave none. */
export async function agentClientName(db: Db, clientId: string) {
  const [client] = await db
    .select({ name: schema.oauthClient.name })
    .from(schema.oauthClient)
    .where(eq(schema.oauthClient.clientId, clientId))
    .limit(1);

  return client?.name ?? null;
}

/** The grant the workspace picker last wrote for this session, while consent may still use it. */
export async function pendingGrant(db: Db, sessionId: unknown, userId: string) {
  if (typeof sessionId !== "string") return null;

  const [grant] = await db
    .select({ id: schema.agentGrant.id })
    .from(schema.agentGrant)
    .where(
      and(
        eq(schema.agentGrant.sessionId, sessionId),
        eq(schema.agentGrant.userId, userId),
        gt(schema.agentGrant.createdAt, new Date(Date.now() - PENDING_GRANT_MS)),
      ),
    )
    .orderBy(desc(schema.agentGrant.createdAt))
    .limit(1);

  return grant?.id ?? null;
}

/** The workspaces a grant still covers that its user still belongs to. */
async function grantedWorkspaces(db: Db, grantId: string, userId: string) {
  return db
    .select({
      id: schema.workspace.id,
      name: schema.workspace.name,
      canWrite: schema.agentGrantWorkspace.canWrite,
    })
    .from(schema.agentGrantWorkspace)
    .innerJoin(schema.workspace, eq(schema.workspace.id, schema.agentGrantWorkspace.workspaceId))
    .innerJoin(schema.agentGrant, eq(schema.agentGrant.id, schema.agentGrantWorkspace.grantId))
    .innerJoin(
      schema.workspaceMember,
      and(
        eq(schema.workspaceMember.workspaceId, schema.agentGrantWorkspace.workspaceId),
        eq(schema.workspaceMember.userId, userId),
      ),
    )
    .where(and(eq(schema.agentGrant.id, grantId), eq(schema.agentGrant.userId, userId)))
    .orderBy(schema.workspace.name);
}

/** Who an agent request acts for, from its verified access token: its grant and the workspaces it may read. */
export interface AgentPrincipal {
  grantId: string;
  // The OAuth client (the agent app) the token was issued to.
  clientId: string;
  // canWrite: whether it may change settings there (AGENT_WRITE_ROUTES).
  workspaces: { id: string; name: string; canWrite: boolean }[];
}

/**
 * The workspace an agent request reads: the one AGENT_WORKSPACE_HEADER names if the grant covers
 * it, else the grant's only one. Null when it names another or has several and names none. A
 * request by `method` other than GET or HEAD changes it (agentMayCall only lets those through to
 * AGENT_WRITE_ROUTES), so it throws AGENT_CHANGES_OFF where the agent isn't allowed changes.
 * Feedback, which changes no workspace, leaves `method` out.
 */
export function agentWorkspaceId(
  agent: AgentPrincipal,
  requested: string | undefined,
  method = "GET",
) {
  const id = requested ?? (agent.workspaces.length === 1 ? agent.workspaces[0].id : undefined);
  const granted = agent.workspaces.find((workspace) => workspace.id === id);

  if (!granted) return null;

  if (method !== "GET" && method !== "HEAD" && !granted.canWrite) {
    throw new AppError("AGENT_CHANGES_OFF");
  }

  return granted.id;
}

/**
 * An agent changes its person's emails only within its grant: an email about a workspace one
 * workspace at a time, in a workspace where it may make changes, since the person's choice for
 * every workspace would reach workspaces it can't see; any other email where it may make changes
 * in at least one of its workspaces.
 */
export function agentMayChooseEmail(
  agent: AgentPrincipal,
  type: NotificationType,
  workspaceId: string | undefined,
) {
  if (workspaceId !== undefined) {
    if (agentWorkspaceId(agent, workspaceId, "PUT") === null) throw new AppError("NOT_FOUND");

    return;
  }

  if (NOTIFICATION_TYPES[type].workspace) {
    throw new AppError("INVALID_REQUEST", {
      message: "Agents choose emails about a workspace one workspace at a time. Pass workspaceId.",
    });
  }

  if (!agent.workspaces.some(({ canWrite }) => canWrite)) throw new AppError("AGENT_CHANGES_OFF");
}

// Keeps verified signing keys per isolate (5 minutes, refetched on an unknown key id) instead of
// reading the jwks table on every agent request.
const JWKS_CACHE_KEY = {};

// An OAuth access token, as opposed to a Better Auth session token (bearer plugin), which is opaque.
export function agentBearer(headers: Headers) {
  const token = bearerToken(headers);

  if (!token) return null;

  try {
    return decodeProtectedHeader(token).typ === "at+jwt" ? token : null;
  } catch {
    return null;
  }
}

/**
 * Verifies an agent access token and loads its user and workspaces. Null when the token is bad,
 * expired, for another audience, lacks the read scope, or leaves no workspace the user still
 * belongs to. requireWorkspace picks the request's workspace from these (agentWorkspaceId).
 */
export async function agentSession(env: Env, auth: Auth, token: string) {
  let claims;

  try {
    claims = await verifyJwsAccessToken(token, {
      jwksFetch: () => auth.api.getJwks(),
      jwksCacheKey: JWKS_CACHE_KEY,
      verifyOptions: {
        issuer: agentIssuer(env),
        audience: env.AGENTS_MCP_URL,
        typ: "at+jwt",
        requiredClaims: ["azp", "sub"],
      },
    });
  } catch {
    return null;
  }

  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];

  if (!scopes.includes(AGENT_READ_SCOPE)) return null;
  const db = createDb(env.DB);
  const grantId = claims[GRANT_CLAIM];

  if (typeof grantId !== "string") return null;

  // Read live, so disconnecting a workspace in Settings takes effect on the next request.
  const [workspaces, [user]] = await Promise.all([
    grantedWorkspaces(db, grantId, claims.sub!),
    db.select().from(schema.user).where(eq(schema.user.id, claims.sub!)).limit(1),
  ]);

  if (workspaces.length === 0 || !user) return null;

  return {
    user: user as Session["user"],
    agent: { grantId, clientId: String(claims.azp), workspaces } satisfies AgentPrincipal,
  };
}

// The issuer Better Auth stamps on access tokens: its auth base URL.
export function agentIssuer(env: Env) {
  return new URL("/api/auth", env.BETTER_AUTH_URL).toString();
}

// What an agent token may read: read-only views of its own workspace, D1 reads apart from a run's
// failures, which read a few failed jobs' logs from GitHub (bounded by MAX_JOBS in
// job-failures.ts). Nothing takes the Router's lock or changes anything. Routes with a workspace
// id in the path only accept the token's workspaces (requireMember in routes/workspaces.ts).
const AGENT_ROUTES: RegExp[] = [
  /^\/api\/me$/,
  // The person's own email choices, limited to the grant's workspaces (routes/me.ts).
  /^\/api\/me\/notifications$/,
  /^\/api\/workspaces\/current$/,
  /^\/api\/workspaces\/[^/]+\/(runner-order|router-setup|auto-jobs|retry-settings|ai|provider-health|route-outcomes|unroutable)$/,
  /^\/api\/machines$/,
  /^\/api\/runs$/,
  /^\/api\/runs\/\d+\/\d+\/\d+\/(jobs|failures)$/,
  /^\/api\/activity$/,
  /^\/api\/usage$/,
  /^\/api\/usage\/(checks|actions|breakdown|pull-requests)$/,
  // The Providers pages: the overview, one provider's report and its charts. Not the connections,
  // catalog or spend routes that share the prefix.
  /^\/api\/providers$/,
  /^\/api\/providers\/(?!catalog$|connections$|spend$)[a-z0-9-]+(\/trends)?$/,
  /^\/api\/job-times$/,
  /^\/api\/signals(\/runs)?$/,
];

// The settings an agent may change, by method, in a workspace that allows it changes
// (agentWorkspaceId). Each is a dashboard route that checks the user's role itself, and logs the
// change in Activity, apart from the person's own emails (agentMayChooseEmail), which belong to no
// workspace's log. None deletes data or touches members, installs, credentials or billing: the one
// DELETE puts a repo back on the workspace's runner order.
const AGENT_WRITE_ROUTES: Record<string, RegExp[]> = {
  PUT: [
    /^\/api\/workspaces\/[^/]+\/(runner-order|auto-size|auto-jobs\/\d+|retry-settings|ai|provider-health)$/,
    /^\/api\/machines\/[^/]+\/sharing$/,
    /^\/api\/me\/notifications\/[^/]+$/,
  ],
  POST: [/^\/api\/machines\/[^/]+\/(pause|resume)$/],
  DELETE: [/^\/api\/workspaces\/[^/]+\/runner-order$/],
};

// Routes an agent may call by method: the reads, agent feedback (which only adds a row for its own
// user, feedback/store.ts), and the writes.
export const AGENT_ROUTES_BY_METHOD: Record<string, RegExp[]> = {
  GET: AGENT_ROUTES,
  HEAD: AGENT_ROUTES,
  POST: [/^\/api\/feedback$/, ...AGENT_WRITE_ROUTES.POST],
  PUT: AGENT_WRITE_ROUTES.PUT,
  DELETE: AGENT_WRITE_ROUTES.DELETE,
};

export function agentMayCall(method: string, pathname: string) {
  return (AGENT_ROUTES_BY_METHOD[method] ?? []).some((route) => route.test(pathname));
}
