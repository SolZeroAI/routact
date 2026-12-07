import { LOW_DISK_MB } from "@kinhin-relay/api-types";
import type { Machine } from "./machines.ts";

/** Free disk in GB, rounded down to one decimal, when an online machine is running low; else null. */
export function lowDisk(machine: Machine): number | null {
  const disk = machine.status?.online ? machine.status.disk : undefined;

  return disk && disk.freeMb < LOW_DISK_MB ? Math.floor((disk.freeMb / 1024) * 10) / 10 : null;
}
