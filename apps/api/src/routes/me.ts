import { LEGAL_VERSIONS } from "@relayrunner/activity";
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { accountDeletionPlan, canDeleteAccount, deleteAccount } from "../account-deletion.ts";
import type { AppEnv } from "../app.ts";
import { agentMayChooseEmail } from "../auth/agent-auth.ts";
import { createDb, schema } from "../db/index.ts";
import { requireUser } from "../middleware/session.ts";
import {
  isNotificationType,
  managesWorkspace,
  NOTIFICATION_TYPES,
  notificationSettings,
  notificationTypesFor,
  setNotification,
  setWorkspaceNotification,
} from "../notifications.ts";
import { AppError } from "@relayrunner/errors";
import { log } from "../log.ts";

// With a workspace, the choice for that workspace only (emails about a workspace).
const NotificationBody = z.object({ enabled: z.boolean(), workspaceId: z.string().optional() });

// The versions the dashboard showed, so the record is what the person actually read.
const LegalBody = z.object({ terms: z.string(), privacy: z.string() });

// The dashboard's confirm step (Settings › Profile) sends this, so no stray DELETE removes an account.
// `deleteWorkspaces` names the last-member workspaces they chose to delete with it.
const DeleteBody = z.object({
  confirm: z.literal(true),
  deleteWorkspaces: z.array(z.string()).max(100).default([]),
});

// An IANA zone such as "Europe/Berlin", or null to follow the browser's.
const TimeZoneBody = z.object({ timeZone: z.string().max(64).nullable() });

// Whether they share usage analytics (Settings › Profile).
const AnalyticsBody = z.object({ enabled: z.boolean() });

/** Whether this runtime knows `zone` as a time zone. */
function isTimeZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });

    return true;
  } catch {
    return false;
  }
}

/**
 * Re-reads the session past its cookie cache (auth.ts) and passes on the fresh cookie, so the
 * dashboard sees a change to the user's fields right away instead of in up to five minutes.
 */
async function refreshSessionCookie(c: Context<AppEnv>) {
  const { headers } = await c.var.auth.api.getSession({
    headers: c.req.raw.headers,
    query: { disableCookieCache: true },
    returnHeaders: true,
  });

  for (const cookie of headers.getSetCookie()) c.header("set-cookie", cookie, { append: true });
}

export const meRoutes = new Hono<AppEnv>()
  // The signed-in user. For an agent token, also the workspace and scopes it was granted.
  .get("/", requireUser, (c) =>
    c.json({ user: c.var.user, ...(c.var.agent && { agent: c.var.agent }) }),
  )
  // The emails the user can turn on or off (src/notifications.ts), and whether each is on. An agent
  // sees only the workspaces its grant covers.
  .get("/notifications", requireUser, async (c) => {
    const notifications = await notificationSettings(createDb(c.env.DB), c.var.user!);
    const { agent } = c.var;

    if (!agent) return c.json({ notifications });
    const granted = new Set(agent.workspaces.map(({ id }) => id));

    return c.json({
      notifications: notifications.map((setting) =>
        setting.workspaces
          ? { ...setting, workspaces: setting.workspaces.filter(({ id }) => granted.has(id)) }
          : setting,
      ),
    });
  })
  .put("/notifications/:type", requireUser, async (c) => {
    const type = c.req.param("type");

    if (!isNotificationType(type) || !notificationTypesFor(c.var.user!).includes(type)) {
      throw new AppError("NOT_FOUND");
    }

    const body = NotificationBody.safeParse(await c.req.json().catch(() => null));

    if (!body.success) throw new AppError("INVALID_REQUEST");
    const db = createDb(c.env.DB);
    const { enabled, workspaceId } = body.data;

    if (c.var.agent) agentMayChooseEmail(c.var.agent, type, workspaceId);

    if (workspaceId === undefined) {
      await setNotification(db, c.var.user!.id, type, enabled);

      return c.json({ type, enabled });
    }

    if (
      !NOTIFICATION_TYPES[type].workspace ||
      !(await managesWorkspace(db, c.var.user!.id, workspaceId))
    ) {
      throw new AppError("NOT_FOUND");
    }

    await setWorkspaceNotification(db, c.var.user!.id, workspaceId, type, enabled);

    return c.json({ type, workspaceId, enabled });
  })
  // Agreeing to the Terms of Service and Privacy Policy (apps/web/src/routes/agree.tsx). Only the
  // current versions: a page left open across a change gets `outdated` and shows the new ones.
  .post("/legal", requireUser, async (c) => {
    const parsed = LegalBody.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) throw new AppError("INVALID_REQUEST");

    if (
      parsed.data.terms !== LEGAL_VERSIONS.terms ||
      parsed.data.privacy !== LEGAL_VERSIONS.privacy
    ) {
      throw new AppError("LEGAL_TERMS_OUTDATED");
    }

    const agreed = {
      termsVersion: LEGAL_VERSIONS.terms,
      privacyVersion: LEGAL_VERSIONS.privacy,
      legalAgreedAt: new Date(),
    };

    await createDb(c.env.DB)
      .update(schema.user)
      .set(agreed)
      .where(eq(schema.user.id, c.var.user!.id));
    await refreshSessionCookie(c);

    return c.json(agreed);
  })
  // The time zone the dashboard shows times and days in, or null for the browser's.
  .put("/time-zone", requireUser, async (c) => {
    const parsed = TimeZoneBody.safeParse(await c.req.json().catch(() => null));
    const timeZone = parsed.success ? parsed.data.timeZone : undefined;

    if (timeZone === undefined || (timeZone !== null && !isTimeZone(timeZone))) {
      throw new AppError("INVALID_REQUEST");
    }

    await createDb(c.env.DB)
      .update(schema.user)
      .set({ timeZone })
      .where(eq(schema.user.id, c.var.user!.id));
    await refreshSessionCookie(c);

    return c.json({ timeZone });
  })
  // Turns usage analytics on or off for this person: off, the dashboard stops loading PostHog and
  // the API's product events (src/operator/product-events.ts) leave their id out.
  .put("/analytics", requireUser, async (c) => {
    const parsed = AnalyticsBody.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const analyticsOffAt = parsed.data.enabled ? null : new Date();
    await createDb(c.env.DB)
      .update(schema.user)
      .set({ analyticsOffAt })
      .where(eq(schema.user.id, c.var.user!.id));
    await refreshSessionCookie(c);

    return c.json({ enabled: parsed.data.enabled });
  })
  // What deleting the account would delete and what it leaves (src/account-deletion.ts).
  .get("/deletion", requireUser, async (c) =>
    c.json(await accountDeletionPlan(createDb(c.env.DB), c.var.user!.id)),
  )
  // Deletes the signed-in user's account. Signs this browser out first, for the cookies that clear
  // the session and its cookie cache; every other session goes with the user row.
  .delete("/", requireUser, async (c) => {
    const parsed = DeleteBody.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const userId = c.var.user!.id;
    const db = createDb(c.env.DB);
    const ids = [...new Set(parsed.data.deleteWorkspaces)];
    const plan = await accountDeletionPlan(db, userId);

    if (!canDeleteAccount(plan, ids)) throw new AppError("ACCOUNT_LAST_MEMBER");

    const { headers } = await c.var.auth.api.signOut({
      headers: c.req.raw.headers,
      returnHeaders: true,
    });

    await deleteAccount(c.env, db, userId, plan, ids);
    log.info("account.deleted", "account deleted", {
      userId,
      deletedWorkspaces: plan.deleted.length + ids.length,
      orphanedWorkspaces: plan.lastMember.length - ids.length,
      keptWorkspaces: plan.kept.length,
      machines: plan.machines,
    });

    for (const cookie of headers.getSetCookie()) c.header("set-cookie", cookie, { append: true });

    return c.json(plan);
  });
