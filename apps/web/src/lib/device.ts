// A connected machine's device as its CLI reported it (#165), and how the dashboard names it.
import type { DeviceKind } from "@kinhin-relay/api-types";
import { sizeText } from "@kinhin-relay/providers";

export type { DeviceKind };

/** Each part is null when the CLI couldn't read it. */
export type MachineDevice = {
  kind: DeviceKind;
  /** A display name, such as "MacBook Pro". */
  model: string | null;
  /** The raw identifier it came from, such as "Mac15,9". */
  modelId: string | null;
  chip: string | null;
  cpuCores: number | null;
  memoryMb: number | null;
  /** Such as "macOS 15.1" or "Ubuntu 24.04.1 LTS". */
  osVersion: string | null;
  reportedAt: string | null;
};

const KIND_NAMES: Record<DeviceKind, string | null> = {
  laptop: "Laptop",
  desktop: "Desktop",
  server: "Server",
  vm: "Virtual machine",
  unknown: null,
};

/** The badge's text: the model name, else the kind ("Laptop"), else null for no badge. */
export function deviceName(device: MachineDevice) {
  return device.model ?? KIND_NAMES[device.kind];
}

/** 36864 → "36 GB", 1536 → "1.5 GB"; under a gigabyte stays in MB. */
export function formatMemory(mb: number) {
  if (mb < 1024) return `${mb} MB`;
  const gb = mb / 1024;

  return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
}

/** "Lisbon, Portugal", "Portugal", or the city alone. */
export function describePlace(country: string | null, city: string | null) {
  let countryName = country;

  if (country) {
    try {
      countryName = new Intl.DisplayNames(["en"], { type: "region" }).of(country) ?? country;
    } catch {}
  }

  return [city, countryName].filter(Boolean).join(", ") || null;
}

/** The size of each job's VM, and how much of its caches it keeps between jobs (0 = off). */
export type MachineVm = {
  cpus: number;
  memoryGb: number;
  /** Null or missing from CLIs that don't report it. */
  cacheGb?: number | null;
  dockerCacheGb?: number | null;
};

type JobPlaceMachine = {
  os: string | null;
  isolatedLabels?: string[];
  device?: Pick<MachineDevice, "osVersion"> | null;
  vm?: MachineVm | null;
};

/**
 * Where a connected machine's jobs run: in a Linux VM per job, on the machine itself, or both (a
 * Mac with VM labels). A Mac that reports Linux runs each job in a VM. Null when the machine hasn't
 * said what it is, or what it runs on.
 */
function jobPlaceKind(machine: JobPlaceMachine): "vm" | "native" | "both" | null {
  if (machine.isolatedLabels) return "both";
  const runsOn = machine.device?.osVersion;

  if (!machine.os || !runsOn) return null;

  return machine.os === "linux" && runsOn.startsWith("macOS") ? "vm" : "native";
}

/** Where a connected machine's jobs run, for its card. Null so the card never claims more than it knows. */
export function describeJobPlace(machine: JobPlaceMachine) {
  switch (jobPlaceKind(machine)) {
    case "both":
      return "Linux in a VM · macOS on the Mac";
    case "native":
      return "On the machine itself";
    case "vm": {
      const vm = machine.vm;
      const size = sizeText(vm && { vcpus: vm.cpus, memoryGb: vm.memoryGb });

      return size ? `Each in a Linux VM · ${size}` : "Each in a Linux VM";
    }

    default:
      return null;
  }
}

/**
 * What a connected machine keeps between jobs, for its card: a VM job's tool caches and Docker
 * images are kept per repo unless turned off, and a job on the machine itself leaves its tool
 * caches in the home folder. These are the machine's settings, not whether a job used them. Null
 * when the machine hasn't said, so the card never claims a cache it can't vouch for.
 */
export function describeCaches(machine: JobPlaceMachine) {
  const kind = jobPlaceKind(machine);

  if (kind === "native") return "On the machine";
  const cacheGb = machine.vm?.cacheGb;

  if (kind === null || cacheGb == null) return null;

  if (kind === "both") return cacheGb ? "Per repo · on the Mac" : "On the Mac";

  if (!cacheGb) return "None";

  return machine.vm?.dockerCacheGb ? "Per repo" : "Per repo, no Docker";
}
