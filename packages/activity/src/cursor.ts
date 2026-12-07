import type { ActivityItem } from "./feed.ts";

/**
 * Where a page of the log stops: the entry's time (ms since the epoch) and id. The log is newest
 * first, by time and then by id, so the next page starts just after this one.
 */
export interface ActivityCursor {
  at: number;
  id: number;
}

/** A page's nextBefore: the cursor of its last entry, as text. */
export function activityCursor(item: Pick<ActivityItem, "id" | "occurredAt">): string {
  return `${Date.parse(item.occurredAt)}_${item.id}`;
}

/** A nextBefore read back, or null when it isn't one. */
export function parseActivityCursor(cursor: string): ActivityCursor | null {
  const match = /^(\d{1,16})_(-?\d{1,16})$/.exec(cursor);

  if (!match) return null;
  const at = Number(match[1]);
  const id = Number(match[2]);

  return Number.isSafeInteger(at) && Number.isSafeInteger(id) ? { at, id } : null;
}

// Routed jobs' ids in the log sit this far below their GitHub job ids: under every logged event's
// (positive) id, so the two never clash, and a later job still sorts first.
const ROUTED_JOB_OFFSET = Number.MIN_SAFE_INTEGER;

/** A routed job's id in the log, from its GitHub job id. */
export function routedJobItemId(jobId: number): number {
  return ROUTED_JOB_OFFSET + jobId;
}

/** A routed job's GitHub job id, from its id in the log. */
export function routedJobId(itemId: number): number {
  return itemId - ROUTED_JOB_OFFSET;
}
