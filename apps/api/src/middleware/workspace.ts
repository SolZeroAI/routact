import { and, eq } from "drizzle-orm";
import type { RequestInput } from "../effect/request.ts";
import type { GuardContext, RequestContext } from "../request-context.ts";
import { AGENT_WORKSPACE_HEADER, agentWorkspaceId } from "../auth/agent-auth.ts";
import { createDb, schema, type Db } from "../db/index.ts";
import { recheckMemberships } from "../github/memberships.ts";
import { AppError } from "@kinhin-relay/errors";
import { annotate } from "../tracing.ts";

// Resolves the session's active workspace and the signed-in user's membership in it. Gateway
// routes that act on a workspace (installations, machines, repos) go behind this. Run it after
// requireUser.
// An agent token (agent-auth.ts) reads the granted workspace it asked for instead of an active one,
// and changes it only where it's allowed changes.
export const requireWorkspace = async (c: GuardContext, input: RequestInput) => {
  const { agent } = c.var;

  const workspaceId = agent
    ? agentWorkspaceId(agent, input.headers.get(AGENT_WORKSPACE_HEADER) ?? undefined, input.method)
    : c.var.session?.activeOrganizationId;

  if (!workspaceId) {
    throw new AppError(agent ? "WORKSPACE_REQUIRED" : "NO_ACTIVE_WORKSPACE");
  }

  annotate({ "kinhin-relay.workspace_id": workspaceId });

  const userId = c.var.user!.id;
  await requireCurrentMemberships(c, input, userId);

  // A workspace an install made a moment ago may not be on a replica yet, so a miss asks the primary.
  const row =
    (await membership(c.var.db, workspaceId, userId)) ??
    (await membership(createDb(c.env.DB), workspaceId, userId));

  // A stale active id (workspace deleted, or membership removed) reads as no workspace.
  if (!row) throw new AppError("NO_ACTIVE_WORKSPACE");

  c.set("workspace", row.workspace);
  c.set("role", row.role);
};

/** The workspace and the user's role in it, or null when they aren't a member (or it's gone). */
export async function membership(db: Db, workspaceId: string, userId: string) {
  const [row] = await db
    .select({ workspace: schema.workspace, role: schema.workspaceMember.role })
    .from(schema.workspaceMember)
    .innerJoin(schema.workspace, eq(schema.workspace.id, schema.workspaceMember.workspaceId))
    .where(
      and(
        eq(schema.workspaceMember.workspaceId, workspaceId),
        eq(schema.workspaceMember.userId, userId),
      ),
    )
    .limit(1);

  return row ?? null;
}

/**
 * Has GitHub confirm the user's memberships first once they're over an hour old, so access lost
 * on GitHub ends here too (src/github/memberships.ts). When GitHub can't vouch for them any more
 * (its token was revoked or lapsed), the session ends and they sign in again, which syncs.
 */
export async function requireCurrentMemberships(
  c: RequestContext,
  input: RequestInput,
  userId: string,
) {
  const recheck = await recheckMemberships(c.var.auth, c.var.db, userId);

  if (recheck !== "unverified") return;

  if (c.var.session) {
    // Sign out, clearing the cookies too, so the dashboard goes straight to its sign-in page.
    const response = await c.var.auth.api
      .signOut({ headers: input.headers, asResponse: true })
      .catch(() => null);

    for (const cookie of response?.headers.getSetCookie() ?? [])
      input.response.headers.append("set-cookie", cookie);
  }

  throw new AppError("GITHUB_ACCESS_UNVERIFIED");
}
