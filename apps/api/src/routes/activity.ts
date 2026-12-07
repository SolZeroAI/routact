import { ACTIVITY_FILTERS, ACTIVITY_RESULTS, parseActivityCursor } from "@kinhin-relay/activity";
import type { RequestContext } from "../request-context.ts";
import type { RequestInput } from "../effect/request.ts";
import { z } from "zod";
import { activityOptions, listActivity } from "../reports/activity.ts";
import { AppError } from "@kinhin-relay/errors";

const ActivityQuery = z.object({
  // The nextBefore of the previous page.
  before: z
    .string()
    .transform(
      (value, ctx) => parseActivityCursor(value) ?? (ctx.addIssue("not a cursor"), z.NEVER),
    )
    .optional(),
  // Only one kind of event: 'job', 'check', 'machine' or 'member'.
  filter: z.enum(ACTIVITY_FILTERS).optional(),
  // ms since the epoch.
  since: z.coerce.number().int().nonnegative().max(8.64e15).optional(),
  repository: z.string().min(1).max(200).optional(),
  result: z.enum(ACTIVITY_RESULTS).optional(),
  machine: z.string().min(1).max(100).optional(),
});

// The Activity page: the active workspace's audit log, newest first. Page with
// ?before=<nextBefore from the previous page>, narrow with ?filter=job|check|machine|member,
// ?since, ?repository, ?result and ?machine. /options lists the repos and machines to pick from.
export const activityRoutes = {
  list: async (c: RequestContext, { query }: RequestInput) => {
    const parsed = ActivityQuery.safeParse(query);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");

    return await listActivity(c.var.db, c.var.workspace.id, parsed.data);
  },
  options: async (c: RequestContext) => await activityOptions(c.var.db, c.var.workspace.id),
};
