import { and, eq, gt, sql } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";
import { agentClientName, agentWorkspaceId } from "../auth/agent-auth.ts";
import type { AppEnv } from "../app.ts";
import { createDb, type Db, schema } from "../db/index.ts";
import { emailOperators } from "../email.ts";
import { FEEDBACK_CATEGORIES, FEEDBACK_LIMITS } from "@kinhin-relay/activity";
import { FEEDBACK_RATE, sanitizeFeedback, sanitizeMessage } from "../operator/feedback.ts";
import { inBackground } from "../middleware/session.ts";
import type { RequestContext } from "../request-context.ts";
import type { RequestInput } from "../effect/request.ts";
import { membership } from "../middleware/workspace.ts";
import { AppError } from "@kinhin-relay/errors";

// Raw input may run a little over the stored limits (whitespace, invisible characters) before
// cleaning trims it; anything far over is refused rather than silently cut.
const slack = (max: number) => Math.ceil(max * 1.25);

const AgentBody = z.object({
  category: z.enum(FEEDBACK_CATEGORIES),
  summary: z.string().min(1).max(slack(FEEDBACK_LIMITS.summary)),
  details: z.string().max(slack(FEEDBACK_LIMITS.details)).optional(),
  tool: z.string().max(FEEDBACK_LIMITS.tool).optional(),
});

const DashboardBody = z.object({
  message: z.string().min(1).max(slack(FEEDBACK_LIMITS.details)),
  page: z.string().max(slack(FEEDBACK_LIMITS.page)).optional(),
});

/** `kinhin-relay feedback`, and Kinhin Relay for Mac's crash reports through it. */
export const MachineFeedbackBody = z.object({
  message: z.string().min(1).max(slack(FEEDBACK_LIMITS.details)),
  category: z.enum(FEEDBACK_CATEGORIES).default("other"),
  // False sends it without the owner's name or email: stored with only the machine, for the rate limit.
  contact: z.boolean().default(true),
});

/** Feedback bodies are small; anything bigger is refused before it's read. */
const FEEDBACK_MAX_BYTES = 16 * 1024;

export const feedbackBodyLimit = async (_c: RequestContext, input: RequestInput) => {
  const declared = Number(input.headers.get("content-length") ?? 0);
  const size = Math.max(declared, new TextEncoder().encode(input.text).byteLength);

  if (size > FEEDBACK_MAX_BYTES) throw new AppError("PAYLOAD_TOO_LARGE");
};

const HOUR_MS = 60 * 60 * 1000;

type Workspace = { id: string; name: string };

/**
 * Who sent it: a person, whose name and email go with it so the team can reply, or only a machine,
 * for an anonymous report. The rate limit counts whichever it names.
 */
export type Sender =
  | { user: { id: string; name: string; email: string }; machineId?: string }
  | { user: null; machineId: string };

/** Feedback ready to store, from any source, and how many secret-like values were redacted. */
export type Entry = {
  source: "agent" | "dashboard" | "machine";
  category: string;
  summary: string;
  details: string | null;
  tool?: string | null;
  page?: string | null;
  grantId?: string;
  clientId?: string;
  /** The machine that sent it, for the email only. */
  machine?: { name: string; macAppVersion: string | null };
  redacted: number;
};

// Feedback from a person in the dashboard (the feedback popover) or from an agent (the MCP server's
// send_feedback tool). Either way it's stored for the signed-in user, with the workspace it's
// about, and emailed to FEEDBACK_EMAIL (and operators who opted in) with a reply-to of the person.
// An agent's records which agent sent it, and its workspace is the one the request names (the
// agent workspace header); a person's records the page and their active workspace. The answer
// never repeats what was sent, so a secret the redaction missed isn't echoed back.
export async function sendFeedback(
  c: RequestContext,
  requestedWorkspace: string | undefined,
  body: unknown,
) {
  const { agent, user } = c.var;
  const db = createDb(c.env.DB);

  let workspace: () => Promise<Workspace | null>;
  let entry: Entry;

  if (!user) throw new AppError("UNAUTHENTICATED");

  if (agent) {
    const workspaceId = agentWorkspaceId(agent, requestedWorkspace);

    if (requestedWorkspace && !workspaceId) throw new AppError("NOT_FOUND");
    const parsed = AgentBody.safeParse(body);

    if (!parsed.success) throw invalid(parsed.error);
    entry = {
      ...sanitizeFeedback(parsed.data),
      source: "agent",
      grantId: agent.grantId,
      clientId: agent.clientId,
    };
    workspace = async () => agent.workspaces.find((w) => w.id === workspaceId) ?? null;
  } else {
    const parsed = DashboardBody.safeParse(body);

    if (!parsed.success) throw invalid(parsed.error);
    entry = {
      ...sanitizeMessage(parsed.data.message, parsed.data.page),
      source: "dashboard",
      // Kept for the agents' categories; the source tells a person's message apart.
      category: "other",
    };
    const activeId = c.var.session?.activeOrganizationId;
    workspace = async () =>
      activeId ? ((await membership(db, activeId, user.id))?.workspace ?? null) : null;
  }

  // The workspace lookup (a person's active workspace) runs alongside the rate-limit count.
  const id = await saveFeedback(c, db, { user }, entry, workspace());

  return { id, redacted: entry.redacted };
}

/**
 * Stores feedback and emails it to the team, once its sender is under the rate limit. Returns its
 * id. Shared with the machine route (`kinhin-relay feedback`, Kinhin Relay for Mac's crash reports),
 * which has no workspace.
 */
export async function saveFeedback(
  c: Pick<Context<AppEnv>, "env" | "executionCtx">,
  db: Db,
  { user, machineId }: Sender,
  entry: Entry,
  workspace: Promise<Workspace | null> | null,
) {
  if (!entry.summary) throw new AppError("INVALID_REQUEST", { details: { fields: ["summary"] } });
  const now = Date.now();

  const recentQuery = db
    .select({
      day: sql<number>`count(*)`,
      hour: sql<number>`coalesce(sum(${schema.feedback.createdAt} > ${now - HOUR_MS}), 0)`,
    })
    .from(schema.feedback)
    .where(
      and(
        user ? eq(schema.feedback.userId, user.id) : eq(schema.feedback.machineId, machineId),
        gt(schema.feedback.createdAt, new Date(now - 24 * HOUR_MS)),
      ),
    );

  const [[recent], about] = await Promise.all([recentQuery, workspace]);
  const hourly = recent.hour >= FEEDBACK_RATE.hour;

  if (hourly || recent.day >= FEEDBACK_RATE.day) {
    throw new AppError("RATE_LIMITED", {
      message: "You've sent a lot of feedback today. Try again later, or email us.",
      retryAfter: hourly ? 3600 : 86400,
    });
  }

  const id = crypto.randomUUID();
  const sentAt = new Date(now);
  const { redacted: _, machine, ...fields } = entry;
  await db.insert(schema.feedback).values({
    id,
    userId: user?.id ?? null,
    workspaceId: about?.id ?? null,
    // Left out when there's none, so dashboard and agent feedback still save in the minutes before
    // the machine_id migration runs after a deploy.
    ...(machineId && { machineId }),
    createdAt: sentAt,
    ...fields,
  });

  // emailOperators never throws; only the client lookup can, and then the email goes without a name.
  const emailFeedback = async () => {
    const { clientId } = entry;
    const clientName = clientId ? await agentClientName(db, clientId).catch(() => null) : null;
    await emailOperators(c.env, {
      replyTo: user?.email,
      template: "feedback",
      context: {
        id,
        ...entry,
        // Only agents and machines pick a category; a person's message has none.
        category: entry.source === "dashboard" ? null : entry.category,
        agent: clientId ? { name: clientName } : null,
        machine: machine ?? null,
        user: user && { name: user.name, email: user.email },
        workspaceName: about?.name ?? null,
        sentAt,
      },
    });
  };

  await inBackground(c, emailFeedback());

  return id;
}

export function invalid(error: z.ZodError) {
  const fields = [...new Set(error.issues.map((issue) => issue.path.join(".")))];

  return new AppError("INVALID_REQUEST", { details: { fields } });
}
