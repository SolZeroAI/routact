import { api } from "@/lib/api";
import type { ReasonKey } from "@/lib/unroutable";

/** Routing health across workspaces, for Admin › Routing (apps/api/src/operator/admin-routing.ts). */
export type RoutingRange = "24h" | "7d";

export const ROUTING_RANGES: RoutingRange[] = ["24h", "7d"];

export type ReasonCount = ReasonKey & { count: number };

export type RoutingBucket = {
  start: string;
  routed: number;
  queued: number;
  unroutable: number;
  peakWaiting: number;
  p95WaitMs: number | null;
};

export type RoutingWorkspace = {
  id: string;
  name: string;
  slug: string;
  relays: number;
  queued: number;
  unroutable: number;
  p95WaitMs: number | null;
  topReason: ReasonKey | null;
};

export type RoutingHealth = {
  range: RoutingRange;
  from: string;
  to: string;
  bucketMs: number;
  totals: {
    relays: number;
    routed: number;
    queued: number;
    unroutable: number;
    unroutableWorkspaces: number;
    p95WaitMs: number | null;
    waitingNow: number;
    oldestWaitingMs: number | null;
  };
  buckets: RoutingBucket[];
  reasons: ReasonCount[];
  workspaces: RoutingWorkspace[];
};

export function getRoutingHealth(range: RoutingRange) {
  return api<RoutingHealth>(`/admin/routing?range=${range}`);
}

// A wait at or above this is worth a look, the same line the Slack ping would use.
export const LONG_WAIT_MS = 15 * 60 * 1000;
