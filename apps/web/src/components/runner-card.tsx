import { Link, useRouter } from "@tanstack/react-router";
import {
  BanIcon,
  CircleArrowUpIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  LogOutIcon,
  PauseIcon,
  PlayIcon,
  TriangleAlertIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { repoRunnerSettingsUrl, runnerSettingsUrl } from "@/components/add-runner";
import { GithubIcon } from "@/components/provider-logos";
import { SHARING_ICONS, SharingDialog, sharingLabel } from "@/components/machine-sharing";
import { UserAvatar } from "@/components/workspace-menu";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { describeCaches, describeJobPlace, deviceName, formatMemory } from "@/lib/device";
import { deviceIcon, SelfHostedIcon } from "@/components/device-icon";
import { medianText, p90Text, plural, type Stat } from "@/lib/job-times";
import { TONE_LABELS } from "@/lib/runner-filters";
import {
  canRetryNow,
  clearMachineHealth,
  machineAccess,
  pauseMachine,
  removeMachineFromWorkspace,
  resumeMachine,
  revokeMachine,
  timeAgo,
  type AddableRunner,
  type Machine,
  type MachineJob,
} from "@/lib/machines";
import { lowDisk } from "@/lib/machine-disk";
import { capacity } from "@/lib/capacity";
import { runnerUpdate } from "@/lib/runner-update";
import { formatTime, shortDate } from "@/lib/time-zone";
import { unhealthyCauseText } from "@kinhin-relay/activity";
import { RunnerPanelLink } from "@/components/runner-panel-link";
import { cn, elapsed } from "@/lib/utils";

const OS_NAMES = { linux: "Linux", macos: "macOS", windows: "Windows" } as const;
const ARCH_NAMES = { x64: "x64", arm64: "ARM64", arm: "ARM" } as const;

// The card's bottom band is about jobs. Online states share one neutral band; only offline and
// missing change it, since those are the ones that need noticing.
const BANDS = {
  running: { band: "bg-raised-2", label: "text-foreground", dot: "hidden" },
  idle: { band: "bg-raised-2", label: "text-muted-foreground", dot: "hidden" },
  paused: { band: "bg-raised-2", label: "text-run", dot: "hidden" },
  offline: {
    band: "bg-well",
    label: "text-muted-foreground",
    dot: "border-2 border-idle bg-transparent",
  },
  missing: { band: "bg-destructive/10", label: "text-destructive", dot: "bg-destructive" },
} as const satisfies Record<keyof typeof TONE_LABELS, unknown>;

// Connection status, as a dot on the icon.
const CONNECTION = {
  online: { dot: "bg-go", label: "Online" },
  offline: { dot: "border-2 border-idle bg-transparent", label: "Offline" },
  paused: { dot: "bg-run", label: "Paused" },
  missing: { dot: "bg-destructive", label: TONE_LABELS.missing },
} as const;

/**
 * A square chip with an icon, named by a tooltip. `session` marks a `kinhin-relay connect` machine,
 * which comes and goes with its terminal: a bolt stands in for the dot, filled while connected.
 */
function IconChip({
  icon,
  label,
  status,
  session = false,
}: {
  icon: ReactNode;
  label: string;
  status?: { dot: string; label: string };
  session?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="flex size-6 shrink-0 cursor-default items-center justify-center rounded-md bg-raised-2 text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span className="relative flex">
            {icon}
            {status?.label === "Paused" ? (
              <span
                role="img"
                aria-label={status.label}
                className="absolute -right-1.5 -bottom-1.5 flex size-3 items-center justify-center rounded-full bg-raised-2 text-run"
              >
                <PauseIcon aria-hidden className="size-2.5 fill-current" strokeWidth={0} />
              </span>
            ) : session && status ? (
              <span
                role="img"
                aria-label={status.label}
                className={cn(
                  "absolute -right-[7px] -bottom-[7px] flex size-3.5 items-center justify-center rounded-full bg-raised-2",
                  status.label === "Online" ? "text-go" : "text-idle",
                )}
              >
                <ZapIcon
                  aria-hidden
                  className={cn("size-2.5", status.label === "Online" && "fill-current")}
                  strokeWidth={status.label === "Online" ? 1 : 2.25}
                />
              </span>
            ) : (
              status && (
                <span
                  role="img"
                  aria-label={status.label}
                  className={cn(
                    "absolute -right-1 -bottom-1 size-2 rounded-full ring-2 ring-raised-2",
                    status.dot,
                    status.label === "Offline" && "bg-raised-2",
                  )}
                />
              )
            )}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="start">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function Card({
  children,
  dim,
  className,
  label,
}: {
  children: ReactNode;
  dim?: boolean;
  className?: string;
  label: string;
}) {
  return (
    <article
      aria-label={label}
      className={cn(
        "group/card flex min-w-0 flex-col overflow-hidden rounded-xl border",
        dim ? "bg-dormant" : "bg-card",
        className,
      )}
    >
      {children}
    </article>
  );
}

function Band({ tone, children }: { tone: keyof typeof BANDS; children: ReactNode }) {
  return (
    <div
      className={cn(
        "mt-auto flex min-h-10 min-w-0 items-center justify-between gap-3 px-4 py-2 text-xs",
        BANDS[tone].band,
      )}
    >
      {children}
    </div>
  );
}

/** One job slot on a machine: running a job, free for one, or unknown while it's offline. */
export type Slot = { state: "running" | "free" | "offline"; job: MachineJob | null };

const SLOT_COLORS: Record<Slot["state"], string> = {
  running: "bg-run",
  free: "bg-go",
  offline: "bg-idle/70",
};

// "acme/app › CI / test (macos) · 4m 59s": what a busy slot is running, for its hover.
function slotJobText(job: MachineJob) {
  const name = job.workflow ? `${job.workflow} / ${job.name}` : job.name;
  const took = job.startedAt ? ` · ${elapsed(Date.now() - Date.parse(job.startedAt))}` : "";

  return `${job.repository} › ${name}${took}`;
}

/**
 * A machine's job slots as small squares, one each: amber running a job, green free, grey offline.
 * No label beside them; hovering a square names the machine, the slot and its job.
 */
export function SlotSquares({ name, slots }: { name: string; slots: Slot[] }) {
  // The squares shrink as slots grow, so a big machine's still fit on one line.
  const size =
    slots.length <= 6
      ? "size-3 rounded-[3px]"
      : slots.length <= 12
        ? "size-2 rounded-[2px]"
        : "size-1.5 rounded-[1px]";

  return (
    <span className="flex items-center gap-0.5">
      {slots.map((slot, i) => {
        const where = slots.length > 1 ? `${name} · slot ${i + 1}` : name;

        const what =
          slot.state === "offline"
            ? "Offline"
            : slot.state === "free"
              ? "Free"
              : slot.job
                ? slotJobText(slot.job)
                : "Running a job";

        const square = cn(
          "block shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-ring",
          size,
          SLOT_COLORS[slot.state],
        );

        return (
          <Tooltip key={i}>
            <TooltipTrigger asChild>
              {slot.job ? (
                <a
                  href={slot.job.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`${where}: ${what}`}
                  className={square}
                />
              ) : (
                <button type="button" aria-label={`${where}: ${what}`} className={square} />
              )}
            </TooltipTrigger>
            <TooltipContent className="grid max-w-80 gap-0.5 py-1.5">
              <span className="font-medium">{where}</span>
              <span className="truncate opacity-80">{what}</span>
            </TooltipContent>
          </Tooltip>
        );
      })}
    </span>
  );
}

/**
 * A status's label after its dot. While the machine reports its slots, the slot squares stand in
 * for both, with the label kept for screen readers.
 */
export function BandLabel({
  tone,
  name,
  slots,
  children,
}: {
  tone: keyof typeof BANDS;
  name?: string;
  slots?: Slot[] | null;
  children: ReactNode;
}) {
  if (slots && name)
    return (
      <span className="flex shrink-0 items-center">
        <SlotSquares name={name} slots={slots} />
        <span className="sr-only">{children}</span>
      </span>
    );

  return (
    <span className={cn("flex shrink-0 items-center gap-2 font-semibold", BANDS[tone].label)}>
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", BANDS[tone].dot)} />
      {children}
    </span>
  );
}

/** A status's dot on its own, for a line of text such as a hover card's. */
export function StatusDot({ connection }: { connection: keyof typeof CONNECTION }) {
  return (
    <span aria-hidden className={cn("size-2 shrink-0 rounded-full", CONNECTION[connection].dot)} />
  );
}

// One labeled fact in the card's grid.
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-1">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 text-ink-2 tabular-nums">{children}</dd>
    </div>
  );
}

function Value({ children }: { children: ReactNode }) {
  return <span className="truncate">{children}</span>;
}

// A spec the machine didn't report, such as a runner added from GitHub's CPU and memory.
export function NotReported() {
  return (
    <span className="text-idle">
      <span aria-hidden>—</span>
      <span className="sr-only">Not reported</span>
    </span>
  );
}

// Past this many slots even the smallest squares would crowd the band, so it keeps the plain label.
const MAX_SLOT_SQUARES = 32;

/** What a machine is doing and what it is, worked out once for its card and its list row. */
export function machineView(machine: Machine) {
  // A self-hosted runner added from GitHub: no connection of its own, removed rather than revoked.
  const isGithub = machine.source === "github";
  const github = isGithub ? (machine.github ?? null) : null;
  // Previews talk to the production API, which may not send status yet: read that as offline.
  const status = machine.status ?? { online: false, state: null, connectedAt: null };
  const paused = machine.paused ?? null;
  const missing = github?.missing ?? false;
  const busy = status.online && status.state === "busy";
  // Every job it's running, newest first (#179). An older API sends only the newest.
  const jobs = busy ? (machine.jobs ?? (machine.job ? [machine.job] : [])) : [];
  const { slots, running } = capacity(status);

  const tone: keyof typeof BANDS = missing
    ? "missing"
    : paused
      ? "paused"
      : !status.online
        ? "offline"
        : busy
          ? "running"
          : "idle";

  // A machine with several runners counts them; a 1-runner machine reads as before.
  const label =
    tone === "running" && slots > 1
      ? `${Math.min(running, slots)} of ${slots} running`
      : TONE_LABELS[tone];

  const connection: keyof typeof CONNECTION = missing
    ? "missing"
    : !status.online
      ? "offline"
      : paused
        ? "paused"
        : "online";

  const device = machine.device ?? null;
  const model = device ? deviceName(device) : null;
  // A runner added from GitHub is a server someone keeps running; a connected machine shows its
  // device, with a bolt for its session (IconChip).
  const Icon = isGithub ? SelfHostedIcon : deviceIcon(device);

  const chip = {
    icon: <Icon className="size-3.5" aria-hidden />,
    label: isGithub ? "Runner added from GitHub" : (model ?? "Self-hosted machine"),
  };

  const platform = [
    device?.osVersion ?? (machine.os ? OS_NAMES[machine.os] : null),
    machine.arch ? ARCH_NAMES[machine.arch] : null,
  ]
    .filter(Boolean)
    .join(" · ");

  // A runner added from GitHub runs jobs wherever its own setup does.
  const jobPlace = isGithub ? "On the runner itself" : describeJobPlace(machine);
  // What it keeps between jobs. A runner added from GitHub doesn't say.
  const caches = isGithub ? null : describeCaches(machine);

  const hardware = [
    device?.cpuCores != null ? `${device.cpuCores} cores` : null,
    device?.memoryMb != null ? formatMemory(device.memoryMb) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  // How many jobs it runs at once, set by `connect --concurrency`. A runner added from GitHub runs
  // one. The gateway forgets the count once a machine disconnects (#346), so offline reads as not
  // reported.
  const runners = isGithub ? 1 : status.online ? slots : null;
  // Its slots, busy first with the newest job first, for the squares in its band. Offline, the
  // gateway has forgotten the count (#346), so it shows one grey square. Paused and missing keep
  // their label: they need a word, not a color.
  const busySlots = Math.min(running, slots);

  const slotSquares: Slot[] | null =
    tone === "offline"
      ? [{ state: "offline", job: null }]
      : (tone === "running" || tone === "idle") && slots <= MAX_SLOT_SQUARES
        ? Array.from({ length: slots }, (_, i) =>
            i < busySlots
              ? { state: "running", job: jobs[i] ?? null }
              : { state: "free", job: null },
          )
        : null;

  // Whose machine it is and whose jobs it takes (#243). Only the owner of a connect machine
  // changes it; a runner added from GitHub belongs to its org and takes any job.
  const sharing = machine.sharing ?? "anyone";
  const mine = machine.mine ?? false;
  const canShare = mine && !isGithub;
  const ownerName = mine && !isGithub ? "You" : (machine.owner ?? null);

  // Where a GitHub runner is registered: its repo, or its org.
  const place = github?.repo ?? github?.org;

  // What it's doing, or why it isn't.
  const detail = missing
    ? "Removed or re-registered on GitHub"
    : paused
      ? `${paused.by ? `Paused by ${paused.by}` : "Paused from its CLI"} ${timeAgo(paused.at)}`
      : status.online
        ? // A connect machine's session: how long its terminal has been connected.
          !isGithub && status.connectedAt
          ? `Connected ${timeAgo(status.connectedAt)}`
          : null
        : isGithub
          ? github?.unreachable
            ? "Couldn't reach GitHub"
            : place
              ? `In ${place}`
              : "Not reported by GitHub"
          : machine.lastSeenAt
            ? `Session ended ${timeAgo(machine.lastSeenAt)}`
            : "Never connected";

  return {
    isGithub,
    github,
    status,
    paused,
    missing,
    busy,
    jobs,
    tone,
    label,
    connection,
    chip,
    platform,
    hardware,
    jobPlace,
    caches,
    runners,
    slotSquares,
    sharing,
    mine,
    canShare,
    ownerName,
    detail,
  };
}

export type MachineView = ReturnType<typeof machineView>;

type MachineAction = "revoke" | "remove" | "pause" | "resume";

/** Pause, unpause, remove and revoke, with the state a card or a row needs to show them. */
export function useMachineActions(machine: Machine, onRemovedFromWorkspace?: () => void) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [sharingOpen, setSharingOpen] = useState(false);
  const [pending, setPending] = useState<MachineAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isGithub = machine.source === "github";

  async function act(action: MachineAction) {
    setPending(action);
    setError(null);

    try {
      if (action === "revoke") await revokeMachine(machine.id);
      else if (action === "remove") await removeMachineFromWorkspace(machine.id);
      else if (action === "pause") await pauseMachine(machine.id);
      else await resumeMachine(machine.id);

      if (action === "remove") onRemovedFromWorkspace?.();
      await router.invalidate();

      if (action !== "revoke" && action !== "remove") setPending(null);
    } catch {
      setError(
        action === "revoke" && isGithub
          ? "Couldn't remove the runner. Try again."
          : action === "remove"
            ? "Couldn't remove the machine from this workspace. Try again."
            : `Couldn't ${action} the machine. Try again.`,
      );
      setPending(null);
    }
  }

  return { act, pending, error, confirming, setConfirming, sharingOpen, setSharingOpen };
}

type MachineActions = ReturnType<typeof useMachineActions>;

/** The machine's icon, with its connection as a dot. */
export function MachineChip({ view }: { view: MachineView }) {
  return (
    <IconChip
      icon={view.chip.icon}
      label={view.chip.label}
      status={CONNECTION[view.connection]}
      session={!view.isGithub}
    />
  );
}

/**
 * Whose it is. A runner added from GitHub lives in its org, or on one repo (owner/name), not with a
 * person. The GitHub mark keeps the org's name from reading as the app's (an org can be named
 * "kinhin-relay").
 */
export function MachineOwner({ machine, view }: { machine: Machine; view: MachineView }) {
  if (view.isGithub)
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <GithubIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{machine.github?.repo ?? machine.owner ?? "GitHub"}</span>
      </span>
    );

  if (!view.ownerName) return <NotReported />;

  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <UserAvatar
        user={{
          name: view.ownerName === "You" ? (machine.owner ?? "You") : view.ownerName,
          image: machine.ownerImage,
        }}
        className="size-4 border-0 text-[9px]"
      />
      <span className="truncate">{view.ownerName}</span>
    </span>
  );
}

/** Whose jobs it takes. Its owner can click it to change that. */
export function MachineRuns({ view, onChange }: { view: MachineView; onChange: () => void }) {
  const SharingIcon = SHARING_ICONS[view.sharing];

  return view.canShare ? (
    <button
      type="button"
      onClick={onChange}
      aria-label={`Who can run jobs here: ${sharingLabel(view.sharing, true)}. Change`}
      className="-mx-1 -my-0.5 flex min-w-0 items-center gap-1 rounded px-1 py-0.5 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <SharingIcon aria-hidden className="size-3.5 shrink-0 text-idle" />
      <span className="truncate">{sharingLabel(view.sharing, true)}</span>
    </button>
  ) : (
    <span className="flex min-w-0 items-center gap-1">
      <SharingIcon aria-hidden className="size-3.5 shrink-0 text-idle" />
      <span className="truncate">{sharingLabel(view.sharing, view.mine)}</span>
    </span>
  );
}

/** What runs the machine: the Mac app or the CLI on its own. */
export function clientLabel(machine: Machine) {
  return machine.macApp ? "Mac app" : "CLI";
}

/**
 * The machine's CLI version, with an arrow when a newer release is out. When the Mac app runs the
 * CLI, the app's version leads and there's no arrow: the app updates itself, CLI included.
 */
export function CliVersion({ machine, prefix = false }: { machine: Machine; prefix?: boolean }) {
  const { cli, macApp } = machine;

  if (!cli) return <NotReported />;
  const update = !macApp && cli.update;

  return (
    <span
      className="flex min-w-0 items-center gap-1.5"
      title={update ? `kinhin-relay ${update} is out` : undefined}
    >
      <span className="truncate">
        {prefix && `${clientLabel(machine)} `}
        {macApp ? `${macApp.version} · CLI ${cli.version}` : cli.version}
      </span>
      {update && (
        <>
          <CircleArrowUpIcon aria-hidden className="size-3.5 shrink-0 text-run" />
          <span className="sr-only">, update to {update}</span>
        </>
      )}
    </span>
  );
}

/**
 * A note when the machine's runner is behind GitHub's latest release: quiet at first, then a
 * warning a week before GitHub's cutoff, when it may stop sending the machine jobs.
 */
export function RunnerUpdateNote({ machine, className }: { machine: Machine; className?: string }) {
  const update = runnerUpdate(machine);

  if (!update) return null;

  const text = update.overdue
    ? "Runner update overdue"
    : update.updateBy !== null && update.urgent
      ? `Update runner by ${shortDate(update.updateBy)}`
      : "Runner update available";

  const Icon = update.urgent ? TriangleAlertIcon : CircleArrowUpIcon;

  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1.5",
        update.urgent ? "text-run" : "text-muted-foreground",
        className,
      )}
      title={[
        `actions/runner ${update.latest} is out. This machine runs ${update.version}.`,
        update.overdue && "GitHub may stop sending it jobs.",
        "Restart kinhin-relay connect, or turn the Mac app off and on, to update.",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{text}</span>
    </span>
  );
}

/**
 * A warning while the Router skips the machine because its jobs keep failing before they get going,
 * with "Try again now" for whoever may pause it.
 */
export function MachineHealthNote({
  machine,
  className,
}: {
  machine: Machine;
  className?: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const { unhealthy } = machine;
  const low = lowDisk(machine);

  if (!unhealthy)
    return low === null ? null : (
      <span
        className={cn("flex min-w-0 items-center gap-1.5 text-run", className)}
        title="Jobs fail once it fills up. Free up space on it."
      >
        <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">Disk almost full, {low} GB free</span>
      </span>
    );

  const retry = async () => {
    setPending(true);
    setFailed(false);

    try {
      await clearMachineHealth(machine.id);
      await router.invalidate();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };

  const cause = unhealthyCauseText(unhealthy);

  return (
    <span className={cn("flex min-w-0 items-center gap-1.5 text-run", className)}>
      <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      <span
        className="truncate"
        title={[
          `Skipped because ${cause}.`,
          "Jobs go to the next runner in your order until one gets past setup here.",
          unhealthy.retryAt > Date.now()
            ? `The Router tries it again at ${formatTime(unhealthy.retryAt, { hour: "numeric", minute: "2-digit" })}.`
            : "The Router sends it the next job to see if it's back.",
        ].join(" ")}
      >
        {unhealthy.cause === "disk_full" ? "Disk full" : "Jobs failing in setup"}, jobs skip it
      </span>
      {machine.canRevoke && canRetryNow(machine) && (
        <Button
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          disabled={pending}
          onClick={retry}
        >
          {failed ? "Couldn't. Try again" : "Try again now"}
        </Button>
      )}
    </span>
  );
}

/** The machine's typical job over 14 days, linked to Performance. */
export function TypicalJob({ jobTime }: { jobTime?: Stat }) {
  return jobTime && jobTime.samples > 0 ? (
    <Link
      to="/performance"
      search={{ view: "runners" }}
      title={`Typical job · ${p90Text(jobTime)} · ${plural(jobTime.samples, "run")} in 14 days`}
      className="truncate hover:text-foreground"
    >
      {medianText(jobTime)}
    </Link>
  ) : (
    <NotReported />
  );
}

/** The ⋯ menu: pause, sharing, labels, GitHub, remove and revoke. */
export function MachineMenu({
  machine,
  view,
  actions,
  className,
}: {
  machine: Machine;
  view: MachineView;
  actions: MachineActions;
  className?: string;
}) {
  const { isGithub, github, paused, canShare, sharing } = view;
  const SharingIcon = SHARING_ICONS[sharing];
  // The runner's group access, read from GitHub the first time its menu opens (several calls).
  // undefined: not asked yet.
  const [access, setAccess] = useState<string | null | undefined>(undefined);

  function onMenuOpen(open: boolean) {
    if (!open || !isGithub || access !== undefined) return;
    setAccess(null);
    machineAccess(machine.id).then(setAccess, () => setAccess(null));
  }

  async function copyLabels(labels: string[] = machine.labels ?? []) {
    try {
      await navigator.clipboard.writeText(labels.join(", "));
    } catch {
      // Clipboard can be blocked; the labels are also on GitHub and in relay.yml.
    }
  }

  const githubUrl = githubRunnerUrl(github);

  return (
    <DropdownMenu onOpenChange={onMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          className={cn("shrink-0 text-muted-foreground", className)}
          aria-label={`More actions for ${machine.name}`}
          disabled={actions.pending !== null}
        >
          <EllipsisIcon aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        {(machine.owner || access) && (
          <>
            <DropdownMenuLabel className="grid font-normal text-muted-foreground">
              {machine.owner && (
                <span className="truncate">
                  {isGithub ? `In ${machine.owner}` : `Connected by ${machine.owner}`}
                </span>
              )}
              {access && <span className="truncate text-xs">{access}</span>}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>
        )}
        {/* Only a machine's owner pauses it (#318); the API says who can. */}
        {machine.canRevoke === false ? null : paused ? (
          <DropdownMenuItem onSelect={() => void actions.act("resume")}>
            <PlayIcon aria-hidden />
            Unpause
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={() => void actions.act("pause")}>
            <PauseIcon aria-hidden />
            <span className="grid">
              <span>Pause</span>
              <span className="text-xs text-muted-foreground">Stay connected, skip new jobs</span>
            </span>
          </DropdownMenuItem>
        )}
        {canShare && (
          <DropdownMenuItem onSelect={() => actions.setSharingOpen(true)}>
            <SharingIcon aria-hidden />
            <span className="grid">
              <span>Sharing…</span>
              <span className="text-xs text-muted-foreground">{sharingLabel(sharing, true)}</span>
            </span>
          </DropdownMenuItem>
        )}
        {machine.labels && machine.labels.length > 0 && (
          <DropdownMenuItem onSelect={() => void copyLabels()}>
            <CopyIcon aria-hidden />
            <span className="grid min-w-0">
              <span>Copy labels</span>
              <span className="truncate font-mono text-xs text-muted-foreground">
                {machine.labels.join(", ")}
              </span>
            </span>
          </DropdownMenuItem>
        )}
        {machine.isolatedLabels && (
          <DropdownMenuItem onSelect={() => void copyLabels(machine.isolatedLabels)}>
            <CopyIcon aria-hidden />
            <span className="grid min-w-0">
              <span>Copy labels for its Linux VM</span>
              <span className="truncate font-mono text-xs text-muted-foreground">
                {machine.isolatedLabels.join(", ")}
              </span>
            </span>
          </DropdownMenuItem>
        )}
        {githubUrl && (
          <DropdownMenuItem asChild>
            <a href={githubUrl} target="_blank" rel="noreferrer">
              <ExternalLinkIcon aria-hidden />
              View on GitHub
            </a>
          </DropdownMenuItem>
        )}
        {/* The owner can take their machine out of just this workspace (#365); it can be
            added back from Add runner, so there's no confirm step. */}
        {canShare && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void actions.act("remove")}>
              <LogOutIcon aria-hidden />
              <span className="grid">
                <span>Remove from this workspace</span>
                <span className="text-xs text-muted-foreground">
                  Keeps running jobs in your other workspaces
                </span>
              </span>
            </DropdownMenuItem>
          </>
        )}
        {/* Only a machine's owner revokes it (#318); the API says which. */}
        {machine.canRevoke !== false && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => actions.setConfirming(true)}>
              <BanIcon aria-hidden />
              {isGithub ? (
                <span className="grid">
                  <span>Remove from Kinhin Relay…</span>
                  <span className="text-xs text-muted-foreground">Stays registered on GitHub</span>
                </span>
              ) : (
                "Revoke…"
              )}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The sharing dialog, for the machine's owner. */
export function MachineSharingDialog({
  machine,
  view,
  actions,
}: {
  machine: Machine;
  view: MachineView;
  actions: MachineActions;
}) {
  if (!view.canShare) return null;

  return (
    <SharingDialog
      machineId={machine.id}
      machineName={machine.name}
      sharing={view.sharing}
      open={actions.sharingOpen}
      onOpenChange={actions.setSharingOpen}
    />
  );
}

/** A runner added from GitHub's settings page on GitHub, or its org's or repo's runners. */
export function githubRunnerUrl(github: Machine["github"] | null | undefined) {
  const settingsUrl = github?.repo
    ? repoRunnerSettingsUrl(github.repo)
    : github?.org
      ? runnerSettingsUrl(github.org)
      : null;

  return settingsUrl && github?.runnerId ? `${settingsUrl}/${github.runnerId}` : settingsUrl;
}

/** "Revoke" or "Remove", and its pending form. */
export function revokeVerb(view: MachineView, pending: boolean) {
  if (view.isGithub) return pending ? "Removing…" : "Remove";

  return pending ? "Revoking…" : "Revoke";
}

export function MachineCard({
  machine,
  view = machineView(machine),
  jobTime,
  specs = false,
  onRemovedFromWorkspace,
}: {
  machine: Machine;
  /** Worked out by the caller when it already has it. */
  view?: MachineView;
  jobTime?: Stat;
  /** Show the hardware and typical job. Off by default to keep the cards simple. */
  specs?: boolean;
  /** Called after the user takes their own machine out of this workspace. */
  onRemovedFromWorkspace?: () => void;
}) {
  const actions = useMachineActions(machine, onRemovedFromWorkspace);

  const { tone, label, detail, isGithub, missing, platform, hardware, jobPlace, caches, runners } =
    view;

  const { pending, error } = actions;
  const owner = <MachineOwner machine={machine} view={view} />;
  const runs = <MachineRuns view={view} onChange={() => actions.setSharingOpen(true)} />;

  return (
    <Card
      label={machine.name}
      dim={tone === "offline"}
      className={cn(missing && "border-destructive/50")}
    >
      <div className="grid min-w-0 gap-4 px-4 pt-3.5 pb-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <MachineChip view={view} />
          <h3
            title={machine.name}
            className={cn(
              "min-w-0 flex-1 truncate font-mono text-sm font-medium",
              tone === "offline" && "text-ink-2",
            )}
          >
            <RunnerPanelLink
              runner={`machine:${machine.id}`}
              className="rounded-sm outline-none hover:underline hover:underline-offset-2 focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              {machine.name}
            </RunnerPanelLink>
          </h3>
          <MachineMenu
            machine={machine}
            view={view}
            actions={actions}
            className="-my-1 -mr-2 opacity-100 group-focus-within/card:opacity-100 group-hover/card:opacity-100 data-[state=open]:opacity-100 [@media(hover:hover)]:opacity-0"
          />
        </div>

        {specs ? (
          <>
            {/* Every card fills the same specs, so each sits in the same place down the grid. */}
            <dl className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-3 text-xs">
              <Field label="Platform">
                {platform ? <Value>{platform}</Value> : <NotReported />}
              </Field>
              <Field label="Hardware">
                {hardware ? <Value>{hardware}</Value> : <NotReported />}
              </Field>
              <Field label="Runners">
                {runners != null ? <Value>{runners}</Value> : <NotReported />}
              </Field>
              <Field label={clientLabel(machine)}>
                <CliVersion machine={machine} />
              </Field>
              <Field label="Typical job">
                <TypicalJob jobTime={jobTime} />
              </Field>
              <Field label="Jobs run">
                {jobPlace ? <Value>{jobPlace}</Value> : <NotReported />}
              </Field>
              <Field label="Caches">{caches ? <Value>{caches}</Value> : <NotReported />}</Field>
            </dl>
            {/* Whose it is and whose jobs it takes (#243), apart from the hardware. */}
            <dl className="grid min-w-0 grid-cols-2 gap-x-4 border-t pt-3.5 text-xs">
              <Field label={isGithub ? "Registered in" : "Owner"}>{owner}</Field>
              <Field label="Runs">{runs}</Field>
            </dl>
          </>
        ) : (
          // Simple by default: whose it is and whose jobs it takes, on one line.
          <div className="flex min-w-0 items-center justify-between gap-4 text-xs text-ink-2">
            {owner}
            {runs}
          </div>
        )}
        <RunnerUpdateNote machine={machine} className="text-xs" />
        <MachineHealthNote machine={machine} className="text-xs" />
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
      <MachineSharingDialog machine={machine} view={view} actions={actions} />

      {actions.confirming ? (
        <Band tone="missing">
          <span className="min-w-0 truncate text-foreground">
            {isGithub ? "Remove from Kinhin Relay?" : "Revoke this machine?"}
          </span>
          <span className="flex shrink-0 gap-1">
            <Button
              size="xs"
              variant="ghost"
              disabled={pending !== null}
              onClick={() => actions.setConfirming(false)}
            >
              Cancel
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={pending !== null}
              onClick={() => void actions.act("revoke")}
            >
              {revokeVerb(view, pending === "revoke")}
            </Button>
          </span>
        </Band>
      ) : (
        <Band tone={tone}>
          {tone === "paused" ? (
            <Button
              size="xs"
              variant="outline"
              className="-ml-1 shrink-0"
              disabled={pending !== null}
              onClick={() => void actions.act("resume")}
            >
              {pending === "resume" ? "Unpausing…" : "Unpause"}
            </Button>
          ) : (
            <BandLabel tone={tone} name={machine.name} slots={view.slotSquares}>
              {label}
            </BandLabel>
          )}
          {/* Its jobs are in the squares' hovers; the band keeps how long it's been connected. */}
          <span className="min-w-0 truncate text-muted-foreground" title={detail ?? undefined}>
            {detail}
          </span>
        </Band>
      )}
    </Card>
  );
}

// Runners already on GitHub that Kinhin Relay isn't using: a stub card with the same rows.
/** How many found runners the page lists inline; the dialog has the rest. */
export const FOUND_PREVIEW = 3;

/**
 * Runners already on GitHub that could be added, one row each with its own Add button, so adding
 * one takes a click instead of a dialog.
 */
export function FoundRunnerRows({
  runners,
  onAdd,
}: {
  runners: AddableRunner[];
  onAdd: (runner: AddableRunner) => Promise<void>;
}) {
  const [adding, setAdding] = useState<number | null>(null);

  async function add(runner: AddableRunner) {
    setAdding(runner.id);

    try {
      await onAdd(runner);
    } finally {
      setAdding(null);
    }
  }

  return (
    <ul className="grid min-w-0 divide-y divide-dashed">
      {runners.slice(0, FOUND_PREVIEW).map((runner) => (
        <li key={runner.id} className="flex min-w-0 items-center gap-3 py-1.5">
          <span className="grid min-w-0 flex-1">
            <span className="truncate font-mono text-sm">{runner.name}</span>
            <span className="truncate text-xs text-muted-foreground">
              {[
                runner.repo?.fullName,
                runner.lastJobAt
                  ? `Last job ${timeAgo(runner.lastJobAt)}`
                  : runner.status === "online"
                    ? "Online"
                    : "Offline",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={adding !== null}
            onClick={() => void add(runner)}
          >
            {adding === runner.id ? "Adding…" : "Add"}
          </Button>
        </li>
      ))}
    </ul>
  );
}

export function FoundCard({
  runners,
  onAdd,
  onReview,
  onDismiss,
}: {
  runners: AddableRunner[];
  onAdd: (runner: AddableRunner) => Promise<void>;
  onReview: () => void;
  onDismiss: () => void;
}) {
  const count = runners.length;

  return (
    <article
      aria-label="Runners found on GitHub"
      className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-dashed"
    >
      <div className="grid min-w-0 gap-2 px-4 pt-3 pb-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-dashed text-muted-foreground">
            <GithubIcon className="size-3.5" />
          </span>
          <h3 className="min-w-0 flex-1 truncate text-sm font-medium">
            {count} {count === 1 ? "runner" : "runners"} already on GitHub
          </h3>
          <Button
            size="icon-sm"
            variant="ghost"
            className="-my-1 -mr-2 shrink-0 text-muted-foreground"
            aria-label="Dismiss"
            onClick={onDismiss}
          >
            <XIcon aria-hidden />
          </Button>
        </div>
        <FoundRunnerRows runners={runners} onAdd={onAdd} />
      </div>
      <div className="mt-auto flex min-h-10 items-center border-t border-dashed px-4 py-2 text-xs">
        <button
          type="button"
          className="-mx-1 rounded-sm px-1 font-semibold text-go outline-none hover:text-go-hover focus-visible:ring-[3px] focus-visible:ring-ring/50"
          onClick={onReview}
        >
          {count > FOUND_PREVIEW ? `See all ${count}` : "See details"}
        </button>
      </div>
    </article>
  );
}
