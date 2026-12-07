import { recordChange } from "../auth/changes.ts";
import { and, count, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { pendingGrant } from "../auth/agent-auth.ts";
import { approveDeviceCode, claimDeviceCode } from "../auth/device-codes.ts";
import { normalizeUserCode } from "../machines/machines.ts";
import type { AppEnv } from "../app.ts";
import { createDb, schema, type Db } from "../db/index.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { AppError } from "@relayrunner/errors";

const WorkspaceIds = z.array(z.string().min(1)).min(1).max(100);
const GrantBody = z.object({ workspaceIds: WorkspaceIds });

const DeviceApproveBody = z.object({
  userCode: z.string().min(1).max(64),
  workspaceIds: WorkspaceIds,
});

const ChangesBody = z.object({ enabled: z.boolean() });

// The signed-in user's connected agents (MCP clients, agent-auth.ts). POST /grants is the
// workspace picker's step in agent sign-in, and GET /grants/pending what the consent page names. The list, Allow changes and disconnect are Settings →
// Agents in the active workspace: disconnecting takes this workspace out of the agent's grant, at once. When that
// was its last workspace, it also deletes the consent and revokes the client's refresh tokens.
export const agentRoutes = new Hono<AppEnv>()
  .post("/grants", requireUser, async (c) => {
    const session = c.var.session;

    if (!session) throw new AppError("UNAUTHENTICATED");
    const parsed = GrantBody.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const db = createDb(c.env.DB);
    const workspaceIds = await memberOfAll(db, c.var.user!.id, parsed.data.workspaceIds);
    const id = crypto.randomUUID();
    await db.batch([
      db.insert(schema.agentGrant).values({ id, userId: c.var.user!.id, sessionId: session.id }),
      grantWorkspaces(db, id, workspaceIds),
    ]);

    return c.json({ id }, 201);
  })
  // An agent signing in with the OAuth device grant (a CLI, auth.ts): /device shows its code and
  // the workspace picker, and approving writes the grant with a consent that names it, which its
  // tokens find (agent-auth.ts agentGrantClaim). It then shows in Settings → Agents like any other.
  // Signing in again with the same client replaces its grant. Deny is POST /api/machines/deny.
  .post("/device/approve", requireUser, async (c) => {
    const parsed = DeviceApproveBody.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const userId = c.var.user!.id;
    const userCode = normalizeUserCode(parsed.data.userCode);
    const db = createDb(c.env.DB);

    const [code, workspaceIds] = await Promise.all([
      claimDeviceCode(c, userCode, "agent"),
      memberOfAll(db, userId, parsed.data.workspaceIds),
    ]);

    const clientId = code.oauthClientId!;

    const mine = and(
      eq(schema.oauthConsent.clientId, clientId),
      eq(schema.oauthConsent.userId, userId),
    );

    const grantId = crypto.randomUUID();
    const now = new Date();
    await db.batch([
      // The client's previous grant goes, consent and tokens included.
      db
        .delete(schema.agentGrant)
        .where(
          and(
            eq(schema.agentGrant.userId, userId),
            inArray(
              schema.agentGrant.id,
              db
                .select({ id: schema.oauthConsent.referenceId })
                .from(schema.oauthConsent)
                .where(mine),
            ),
          ),
        ),
      db.delete(schema.oauthConsent).where(mine),
      revokeRefreshTokens(db, userId, clientId),
      db.insert(schema.agentGrant).values({ id: grantId, userId }),
      grantWorkspaces(db, grantId, workspaceIds),
      db.insert(schema.oauthConsent).values({
        id: crypto.randomUUID(),
        clientId,
        userId,
        referenceId: grantId,
        scopes: code.scope?.split(" ").filter(Boolean) ?? [],
        createdAt: now,
        updatedAt: now,
      }),
    ]);

    try {
      await approveDeviceCode(c, userCode);
    } catch (error) {
      await db.batch([
        db.delete(schema.oauthConsent).where(eq(schema.oauthConsent.referenceId, grantId)),
        db.delete(schema.agentGrant).where(eq(schema.agentGrant.id, grantId)),
      ]);
      throw error;
    }

    return c.json({ ok: true });
  })
  .get("/grants/pending", requireUser, async (c) => {
    const db = createDb(c.env.DB);
    const grantId = await pendingGrant(db, c.var.session?.id, c.var.user!.id);

    if (!grantId) throw new AppError("NOT_FOUND");

    const workspaces = await db
      .select({ id: schema.workspace.id, name: schema.workspace.name })
      .from(schema.agentGrantWorkspace)
      .innerJoin(schema.workspace, eq(schema.workspace.id, schema.agentGrantWorkspace.workspaceId))
      .where(eq(schema.agentGrantWorkspace.grantId, grantId))
      .orderBy(schema.workspace.name);

    return c.json({ workspaces });
  })
  .get("/", requireUser, requireWorkspace, async (c) => {
    const rows = await c.var.db
      .select({
        id: schema.oauthConsent.id,
        clientName: schema.oauthClient.name,
        clientUri: schema.oauthClient.uri,
        connectedAt: schema.oauthConsent.createdAt,
        canWrite: schema.agentGrantWorkspace.canWrite,
      })
      .from(schema.oauthConsent)
      .innerJoin(schema.oauthClient, eq(schema.oauthClient.clientId, schema.oauthConsent.clientId))
      .innerJoin(
        schema.agentGrantWorkspace,
        and(
          eq(schema.agentGrantWorkspace.grantId, schema.oauthConsent.referenceId),
          eq(schema.agentGrantWorkspace.workspaceId, c.var.workspace.id),
        ),
      )
      .where(eq(schema.oauthConsent.userId, c.var.user!.id))
      .orderBy(desc(schema.oauthConsent.createdAt));

    return c.json({ mcpUrl: c.env.AGENTS_MCP_URL, agents: rows });
  })
  // Allow changes: whether the agent may change settings in this workspace (agent-auth.ts
  // AGENT_WRITE_ROUTES). Anyone may allow their own agent: it can only change what they could
  // change in the dashboard, and the routes check that. Takes effect on its next request.
  .put("/:id/changes", requireUser, requireWorkspace, async (c) => {
    const parsed = ChangesBody.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const { enabled } = parsed.data;

    const [consent] = await c.var.db
      .select({ grantId: schema.oauthConsent.referenceId, client: schema.oauthClient.name })
      .from(schema.oauthConsent)
      .leftJoin(schema.oauthClient, eq(schema.oauthClient.clientId, schema.oauthConsent.clientId))
      .where(
        and(
          eq(schema.oauthConsent.id, c.req.param("id")),
          eq(schema.oauthConsent.userId, c.var.user!.id),
        ),
      )
      .limit(1);

    if (!consent?.grantId) throw new AppError("NOT_FOUND");

    const updated = await c.var.db
      .update(schema.agentGrantWorkspace)
      .set({ canWrite: enabled })
      .where(
        and(
          eq(schema.agentGrantWorkspace.grantId, consent.grantId),
          eq(schema.agentGrantWorkspace.workspaceId, c.var.workspace.id),
        ),
      )
      .returning({ canWrite: schema.agentGrantWorkspace.canWrite });

    if (updated.length === 0) throw new AppError("NOT_FOUND");
    await recordChange(c, c.var.workspace.id, {
      type: "settings.agent_writes",
      data: { client: consent.client || "An agent", enabled },
    });

    return c.json({ canWrite: enabled });
  })
  .delete("/:id", requireUser, requireWorkspace, async (c) => {
    const { db, workspace } = c.var;
    const userId = c.var.user!.id;

    const mine = and(
      eq(schema.oauthConsent.id, c.req.param("id")),
      eq(schema.oauthConsent.userId, userId),
    );

    const [consent] = await db
      .select({ clientId: schema.oauthConsent.clientId, grantId: schema.oauthConsent.referenceId })
      .from(schema.oauthConsent)
      .innerJoin(
        schema.agentGrantWorkspace,
        and(
          eq(schema.agentGrantWorkspace.grantId, schema.oauthConsent.referenceId),
          eq(schema.agentGrantWorkspace.workspaceId, workspace.id),
        ),
      )
      .where(mine)
      .limit(1);

    if (!consent?.grantId) throw new AppError("NOT_FOUND");
    const { grantId } = consent;

    const [[{ left }]] = await db.batch([
      db
        .select({ left: count() })
        .from(schema.agentGrantWorkspace)
        .where(eq(schema.agentGrantWorkspace.grantId, grantId)),
      db
        .delete(schema.agentGrantWorkspace)
        .where(
          and(
            eq(schema.agentGrantWorkspace.grantId, grantId),
            eq(schema.agentGrantWorkspace.workspaceId, workspace.id),
          ),
        ),
    ]);

    if (left <= 1) {
      await db.batch([
        revokeRefreshTokens(db, userId, consent.clientId, grantId),
        db.delete(schema.oauthConsent).where(mine),
        db.delete(schema.agentGrant).where(eq(schema.agentGrant.id, grantId)),
      ]);
    }

    return c.json({ ok: true });
  });

/** The workspaces, without repeats, once the user is a member of every one of them. */
async function memberOfAll(db: Db, userId: string, ids: string[]) {
  const workspaceIds = [...new Set(ids)];

  const memberships = await db
    .select({ id: schema.workspaceMember.workspaceId })
    .from(schema.workspaceMember)
    .where(
      and(
        eq(schema.workspaceMember.userId, userId),
        inArray(schema.workspaceMember.workspaceId, workspaceIds),
      ),
    );

  if (memberships.length !== workspaceIds.length) throw new AppError("NOT_FOUND");

  return workspaceIds;
}

function grantWorkspaces(db: Db, grantId: string, workspaceIds: string[]) {
  return db
    .insert(schema.agentGrantWorkspace)
    .values(workspaceIds.map((workspaceId) => ({ grantId, workspaceId })));
}

/**
 * Revokes a client's refresh tokens for this user: all of them, or with `grantId`, that grant's
 * and the device grant's, which carry no grant (agent-auth.ts agentGrantClaim).
 */
function revokeRefreshTokens(db: Db, userId: string, clientId: string, grantId?: string) {
  const { referenceId } = schema.oauthRefreshToken;

  return db
    .update(schema.oauthRefreshToken)
    .set({ revoked: new Date() })
    .where(
      and(
        eq(schema.oauthRefreshToken.userId, userId),
        eq(schema.oauthRefreshToken.clientId, clientId),
        grantId ? or(eq(referenceId, grantId), isNull(referenceId)) : undefined,
        isNull(schema.oauthRefreshToken.revoked),
      ),
    );
}
