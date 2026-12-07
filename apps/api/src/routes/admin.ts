/**
 * Operator admin over D1: every user and workspace, and who is an operator. Needs Cloudflare Access
 * (app.ts) and an operator session. Grant the first operator with SQL
 * (docs/cloudflare-access.md); after that, operators grant each other here. The deletes are for
 * repeating new-user signup and onboarding tests (src/operator/admin-delete.ts).
 */
import { count, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { machineMilestones, workspaceJobs } from "../operator/admin-adoption.ts";
import { ROUTING_RANGES, type RoutingRange, routingHealth } from "../operator/admin-routing.ts";
import { deleteUser, deleteWorkspaces } from "../operator/admin-delete.ts";
import type { AppEnv } from "../app.ts";
import { createDb, schema } from "../db/index.ts";
import { internalWorkspaceIds } from "../operator/internal-workspaces.ts";
import { workspaceStickiness } from "../routing/stickiness.ts";
import { JOB_COUNT_RANGES, jobCountReport } from "../ingest/job-counts.ts";
import { parseGithubIds } from "../operator/operator-pings.ts";
import { requireOperator, who } from "../middleware/admin.ts";
import { requireUser } from "../middleware/session.ts";
import { adminAiRoutes } from "./admin-ai.ts";
import { adminPriceRoutes } from "./admin-prices.ts";
import { adminProviderRoutes } from "../providers/routes/admin-providers.ts";
import { adminStripeRoutes } from "./admin-stripe.ts";
import { USER_ROLES } from "../auth/roles.ts";
import { AppError } from "@relayrunner/errors";
import { log } from "../log.ts";

const RoleBody = z.object({ role: z.enum(USER_ROLES).nullable() });
const DeleteBody = z.object({ uninstallGitHubApp: z.boolean().default(false) });

const JobsQuery = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((days) => (JOB_COUNT_RANGES as readonly number[]).includes(days))
    .default(7),
  // "1" counts our own workspaces too.
  internal: z.enum(["0", "1"]).default("0"),
});

async function deleteOptions(request: Request) {
  // A body is optional; without one nothing is uninstalled.
  const text = await request.text();

  return DeleteBody.safeParse(text ? JSON.parse(text) : {});
}

export const adminRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireOperator)
  .route("/ai", adminAiRoutes)
  .route("/prices", adminPriceRoutes)
  .route("/providers", adminProviderRoutes)
  .route("/stripe", adminStripeRoutes)
  // Routing health across workspaces (src/operator/admin-routing.ts), over the last 24 hours or 7 days.
  .get("/routing", async (c) => {
    const range = (c.req.query("range") ?? "24h") as RoutingRange;

    if (!Object.hasOwn(ROUTING_RANGES, range)) throw new AppError("INVALID_REQUEST");

    return c.json(
      await routingHealth(createDb(c.env.DB), range, {
        ignoredGithubIds: parseGithubIds(c.env.OPERATOR_PINGS_IGNORE_GITHUB_IDS),
      }),
    );
  })
  .get("/users", async (c) => {
    const db = createDb(c.env.DB);

    const users = await db
      .select({
        id: schema.user.id,
        name: schema.user.name,
        email: schema.user.email,
        image: schema.user.image,
        role: schema.user.role,
        createdAt: schema.user.createdAt,
        legalAgreedAt: schema.user.legalAgreedAt,
        workspaces: count(schema.workspaceMember.id),
      })
      .from(schema.user)
      .leftJoin(schema.workspaceMember, eq(schema.workspaceMember.userId, schema.user.id))
      .groupBy(schema.user.id)
      .orderBy(desc(schema.user.createdAt));

    return c.json({ users });
  })
  .patch("/users/:id", async (c) => {
    const parsed = RoleBody.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const id = c.req.param("id");

    // Keeps at least the caller an operator, so nobody locks the last one out by accident.
    if (id === c.var.user!.id && parsed.data.role !== "operator") {
      throw new AppError("CANNOT_DEMOTE_SELF");
    }

    const [updated] = await createDb(c.env.DB)
      .update(schema.user)
      .set({ role: parsed.data.role })
      .where(eq(schema.user.id, id))
      .returning({ id: schema.user.id, role: schema.user.role });

    if (!updated) throw new AppError("NOT_FOUND");
    log.info("admin.user_role_changed", "user role changed", {
      byUserId: c.var.user!.id,
      accessId: who(c.var.accessIdentity),
      userId: id,
      role: updated.role,
    });

    return c.json({ user: updated });
  })
  .delete("/users/:id", async (c) => {
    const options = await deleteOptions(c.req.raw).catch(() => null);

    if (!options?.success) throw new AppError("INVALID_REQUEST");
    const id = c.req.param("id");

    if (id === c.var.user!.id) throw new AppError("CANNOT_DELETE_SELF");
    const result = await deleteUser(c.env, createDb(c.env.DB), id, options.data);

    if (!result.ok) {
      if (result.error === "not_found") throw new AppError("NOT_FOUND");
      throw new AppError("USER_HAS_SHARED_WORKSPACES", {
        details: { workspaces: result.workspaces },
      });
    }

    log.info("admin.user_deleted", "user deleted", {
      byUserId: c.var.user!.id,
      accessId: who(c.var.accessIdentity),
      userId: id,
      workspaces: result.workspaces,
    });

    return c.json({ workspaces: result.workspaces });
  })
  .delete("/workspaces/:id", async (c) => {
    const options = await deleteOptions(c.req.raw).catch(() => null);

    if (!options?.success) throw new AppError("INVALID_REQUEST");
    const id = c.req.param("id");
    const [deleted] = await deleteWorkspaces(c.env, createDb(c.env.DB), [id], options.data);

    if (!deleted) throw new AppError("NOT_FOUND");
    log.info("admin.workspace_deleted", "workspace deleted", {
      byUserId: c.var.user!.id,
      accessId: who(c.var.accessIdentity),
      workspace: deleted,
    });

    return c.json({ workspace: deleted });
  })
  .get("/jobs", async (c) => {
    const query = JobsQuery.safeParse(c.req.query());

    if (!query.success) throw new AppError("INVALID_REQUEST");
    const { days, internal } = query.data;
    const db = createDb(c.env.DB);

    const [installations, ours] = await Promise.all([
      db
        .select({
          installationId: schema.githubInstallation.id,
          accountLogin: schema.githubInstallation.accountLogin,
          workspaceId: schema.workspace.id,
          name: schema.workspace.name,
          logo: schema.workspace.logo,
        })
        .from(schema.githubInstallation)
        .leftJoin(
          schema.workspace,
          eq(schema.workspace.installationId, schema.githubInstallation.id),
        ),
      internalWorkspaceIds(db),
    ]);

    const byId = new Map(
      installations.map((row) => [
        row.installationId,
        { ...row, internal: row.workspaceId !== null && ours.has(row.workspaceId) },
      ]),
    );

    const ourInstallations = [...byId.values()].filter((row) => row.internal);

    const report = await jobCountReport(db, {
      days,
      exclude: internal === "1" ? [] : ourInstallations.map((row) => row.installationId),
    });

    return c.json({
      ...report,
      days,
      internalWorkspaces: ourInstallations.length,
      installations: report.installations.map((counts) => {
        // Always found: job_count rows go with their installation.
        const { accountLogin, workspaceId, name, logo, internal } = byId.get(
          counts.installationId,
        )!;

        return { ...counts, accountLogin, workspaceId, name: name ?? accountLogin, logo, internal };
      }),
    });
  })
  .get("/workspaces", async (c) => {
    const db = createDb(c.env.DB);

    const [workspaces, members, installations, milestones, jobs, internal, stickiness] =
      await Promise.all([
        db.select().from(schema.workspace).orderBy(desc(schema.workspace.createdAt)),
        db
          .select({
            workspaceId: schema.workspaceMember.workspaceId,
            userId: schema.user.id,
            name: schema.user.name,
            email: schema.user.email,
            role: schema.workspaceMember.role,
            signedUpAt: schema.user.createdAt,
          })
          .from(schema.workspaceMember)
          .innerJoin(schema.user, eq(schema.user.id, schema.workspaceMember.userId)),
        db
          .select({
            workspaceId: schema.workspace.id,
            accountLogin: schema.githubInstallation.accountLogin,
            installedAt: schema.githubInstallation.createdAt,
          })
          .from(schema.githubInstallation)
          .innerJoin(
            schema.workspace,
            eq(schema.workspace.installationId, schema.githubInstallation.id),
          ),
        machineMilestones(db),
        workspaceJobs(db),
        internalWorkspaceIds(db),
        workspaceStickiness(db),
      ]);

    const membersOf = Map.groupBy(members, (member) => member.workspaceId);
    const accountsOf = Map.groupBy(installations, (installation) => installation.workspaceId);

    const earliest = (dates: Date[]) =>
      dates.length ? new Date(Math.min(...dates.map((d) => d.getTime()))).toISOString() : null;

    return c.json({
      workspaces: workspaces.map((workspace) => {
        const workspaceMembers = membersOf.get(workspace.id) ?? [];
        const accounts = accountsOf.get(workspace.id) ?? [];

        return {
          id: workspace.id,
          name: workspace.name,
          slug: workspace.slug,
          logo: workspace.logo,
          createdAt: workspace.createdAt,
          members: workspaceMembers.map(({ workspaceId, userId, name, email, role }) => ({
            workspaceId,
            userId,
            name,
            email,
            role,
          })),
          githubAccounts: accounts.map((i) => i.accountLogin),
          internal: internal.has(workspace.id),
          setup: {
            signedUpAt: earliest(workspaceMembers.map((m) => m.signedUpAt)),
            installedAt: earliest(accounts.map((i) => i.installedAt)),
            machineAt: milestones.machineAt.get(workspace.id) ?? null,
            firstMachineJobAt: milestones.firstMachineJobAt.get(workspace.id) ?? null,
          },
          ...(jobs.get(workspace.id) ?? { jobs7d: 0, machineJobs7d: 0, lastJobAt: null }),
          stickiness: stickiness.get(workspace.id) ?? null,
        };
      }),
    });
  });
