import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  DEFAULT_LIMIT_PERCENT,
  FREE_MINUTES,
  type FreeMinutesProvider,
  hasMinutesLimit,
  hasSpendLimit,
  isFreeMinutesProvider,
  MACHINE_RUNNER_LABELS,
  MACHINE_RUNNERS,
  type MachineRunners,
  machineRunnersOf,
  machineStepLabel,
  RUNNER_LABELS,
  stepMachineRunners,
  type RunnerKey,
  type RunnerStep,
} from "@kinhin-relay/runner-order";
import { HOSTED_PROVIDER_IDS, type HostedProviderId } from "@kinhin-relay/providers";
import { Link, useRouter } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ChevronDownIcon,
  GripVerticalIcon,
  MoreHorizontalIcon,
  PlusIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { ProviderMark } from "@/components/providers";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TipHead, TipNote, TipRow } from "@/components/chart-parts";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { hasQuota, unavailableText, type AccountUsage } from "@/lib/actions-usage";
import { capacity } from "@/lib/capacity";
import { handoffText, unreachableText } from "@/lib/spend-caps";
import {
  counted,
  type DirectMinutes,
  type FreeMinutes,
  type FreeMinutesByProvider,
  noFreeMinutes,
} from "@/lib/free-minutes";
import { AppError } from "@kinhin-relay/errors";
import type { Machine } from "@/lib/machines";
import { providerInfo } from "@/lib/provider-catalog";
import { previewRoute, type StepVerdict } from "@/lib/route-preview";
import { saveRunnerOrder } from "@/lib/runner-order";
import { cn } from "@/lib/utils";

type SaveStatus =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "error"; message: string };

/**
 * The runner order as a chain: each step hands a job to the next when it can't take it. Each step
 * says whether the next job would stop there; beside it, `aside`.
 */
export function RunnerOrderEditor({
  workspaceId,
  repo,
  order,
  isDefault,
  editable,
  machines,
  accounts,
  freeMinutes = {},
  installedApps = null,
  spend = null,
  above = null,
  below = null,
  aside = null,
}: {
  workspaceId: string;
  /** The repo whose own order this is, or none for the workspace's. */
  repo?: string;
  order: { steps: RunnerStep[] };
  isDefault: boolean;
  /** Owners and admins change the order (#134); members read it. The API refuses a member's save. */
  editable: boolean;
  /** The machines' live status, or null while it loads (the Self-hosted step shows no badge). */
  machines: Machine[] | null;
  /** This month's Actions minutes per connected GitHub account (#116). */
  accounts: AccountUsage[];
  /**
   * This month's free minutes on Blacksmith and Groundbox, from their connections; a provider's is
   * null when it couldn't be read.
   */
  freeMinutes?: FreeMinutesByProvider;
  /** The providers whose GitHub App the org has installed, or null when we can't tell. */
  installedApps?: HostedProviderId[] | null;
  /**
   * What the workspace spent on each usage-billed provider this UTC month, in dollars at list
   * prices, or null when it couldn't be read (those steps then show no spend).
   */
  spend?: Partial<Record<HostedProviderId, number>> | null;
  /** Over the order and the aside: which order it is. */
  above?: ReactNode;
  /** Under the order, in its column: the page's jobs. */
  below?: ReactNode;
  /** Beside the order: the page's setup card. */
  aside?: ReactNode;
}) {
  const router = useRouter();
  const [saved, setSaved] = useState({ steps: order.steps, isDefault });
  // Each step gets its own id: a provider can appear any number of times, so its key can't be one.
  const [items, setItems] = useState(() => withIds(order.steps));
  const steps = items.map((item) => item.step);
  const [status, setStatus] = useState<SaveStatus>({ kind: "idle" });
  const dirty = JSON.stringify(steps) !== JSON.stringify(saved.steps);

  const preview = previewRoute(steps, machines, accounts, freeMinutes, {
    spend,
    installedApps,
  });

  const limits = limitAvailability(accounts);

  function change(next: StepItem[]) {
    setItems(next);
    setStatus({ kind: "idle" });
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    const from = items.findIndex((item) => item.id === active.id);
    const to = items.findIndex((item) => item.id === over.id);
    change(arrayMove(items, from, to));
  }

  async function save() {
    setStatus({ kind: "saving" });

    try {
      const result = await saveRunnerOrder(workspaceId, { steps }, repo);
      setSaved({ steps: result.order.steps, isDefault: result.isDefault });
      setStatus({ kind: "saved" });
      // Cached loader data (this page's, the Runners page's) still holds the old order.
      void router.invalidate();
    } catch (error) {
      const message =
        error instanceof AppError && error.code === "RUNNER_ORDER_INVALID"
          ? error.message
          : "Couldn't save the order. Try again.";

      setStatus({ kind: "error", message });
    }
  }

  const missingRunners = MACHINE_RUNNERS.filter(
    (kind) => !steps.some((step) => stepMachineRunners(step).includes(kind)),
  );

  // The one kind of machine the order doesn't take yet, which "Add runner" adds as its own step.
  const only = missingRunners.length === 1 ? missingRunners[0] : undefined;
  const onCount = steps.filter((step) => !step.skipped).length;

  function addStep(key: RunnerKey) {
    // A provider already in the order comes back capped, ready to be the next tier.
    const again = steps.some((step) => step.key === key);

    const step: RunnerStep =
      again && hasMinutesLimit(key) ? { key, limit: { percent: DEFAULT_LIMIT_PERCENT } } : { key };

    add(step);
  }

  const add = (step: RunnerStep) => change([...items, ...withIds([step])]);

  return (
    <div className="grid gap-5">
      {/* Which order this is sits over both columns, so the order and the aside start level. */}
      {above && <div className="-mb-2">{above}</div>}
      <div className="flex flex-wrap items-start gap-6">
        <div className="grid min-w-0 flex-[1_1_480px] gap-1.5">
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
            <SortableContext
              items={items.map((item) => item.id)}
              strategy={verticalListSortingStrategy}
            >
              <div className="overflow-hidden rounded-lg border bg-card">
                <StepHeader />
                <ol className="divide-y" aria-label="Runner order">
                  {items.map(({ id, step }, index) => (
                    <StepRow
                      key={id}
                      id={id}
                      step={step}
                      unreachable={unreachableText(steps, index)}
                      handoff={index > 0 ? handoffText(steps[index - 1]!) : null}
                      index={index}
                      count={steps.length}
                      lastOn={!step.skipped && onCount === 1}
                      takenRunners={steps.flatMap((other, i) =>
                        i === index ? [] : stepMachineRunners(other),
                      )}
                      verdict={preview.steps[index]}
                      editable={editable}
                      accounts={accounts}
                      limits={limits}
                      machines={machines}
                      freeMinutes={freeMinutes}
                      spend={spend}
                      appMissing={appMissing(step.key, installedApps)}
                      onChange={(next) =>
                        change(
                          items.map((item, i) =>
                            i === index ? { id: item.id, step: next } : item,
                          ),
                        )
                      }
                      onMove={(by) => change(arrayMove(items, index, index + by))}
                      onRemove={() => change(items.filter((_, i) => i !== index))}
                    />
                  ))}
                </ol>
              </div>
            </SortableContext>
          </DndContext>

          {editable && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-1 justify-self-start text-muted-foreground"
                >
                  <PlusIcon aria-hidden />
                  Add runner
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64">
                {/* Self-hosted machines come once each: one step for both kinds, or one for the
                    kind the order doesn't have yet. */}
                <AddItem
                  runner="machine"
                  label={only ? MACHINE_RUNNER_LABELS[only] : undefined}
                  note={
                    only
                      ? MACHINE_NOTES[only]
                      : missingRunners.length === 0
                        ? "Already in the order"
                        : SELF_HOSTED_NOTE
                  }
                  disabled={missingRunners.length === 0}
                  onSelect={() =>
                    add(only ? { key: "machine", runners: only } : { key: "machine" })
                  }
                />
                <AddItem
                  runner="github"
                  note="GitHub's own runners"
                  disabled={false}
                  onSelect={() => addStep("github")}
                />
                <DropdownMenuSeparator />
                {/* Only providers operators made Live (Admin › Providers); a Hidden one already
                    in the order keeps its step. */}
                {HOSTED_PROVIDER_IDS.filter(
                  (id) =>
                    providerInfo(id).status === "live" || steps.some((step) => step.key === id),
                ).map((id) => (
                  <AddItem
                    key={id}
                    runner={id}
                    note={
                      installedApps?.includes(id)
                        ? "App installed"
                        : `Needs ${RUNNER_LABELS[id]}'s GitHub app`
                    }
                    disabled={false}
                    onSelect={() => addStep(id)}
                  />
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {below && <div className="mt-4 grid">{below}</div>}
        </div>

        {aside}
      </div>

      {(dirty || status.kind !== "idle") && (
        <div
          className={cn(
            "sticky bottom-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-secondary px-4 py-2.5 shadow-lg",
            dirty ? "border-go-edge" : "border-border",
          )}
        >
          <span role="status" className="text-sm">
            {status.kind === "error" ? (
              <span className="text-destructive">{status.message}</span>
            ) : status.kind === "saved" && !dirty ? (
              <span className="text-muted-foreground">Order saved.</span>
            ) : (
              <span className="text-muted-foreground">You changed the runner order.</span>
            )}
          </span>
          {dirty && (
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => change(withIds(saved.steps))}>
                Discard
              </Button>
              <Button size="sm" disabled={status.kind === "saving"} onClick={() => void save()}>
                {status.kind === "saving" ? "Saving…" : "Save order"}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type StepItem = { id: string; step: RunnerStep };

let nextStepId = 0;

const withIds = (steps: RunnerStep[]): StepItem[] =>
  steps.map((step) => ({ id: `step-${nextStepId++}`, step }));

/** What the Self-hosted step covers: runners added from GitHub and machines connected with the CLI. */
const SELF_HOSTED_NOTE = "Your personal runners and shared runners";

/** What a Self-hosted step narrowed to one kind covers. */
const MACHINE_NOTES: Record<MachineRunners, string> = {
  personal: "Mac app and CLI machines, for their owner's jobs",
  shared: "Shared machines and runners from GitHub",
};

function AddItem({
  runner,
  label = RUNNER_LABELS[runner],
  note,
  disabled,
  onSelect,
}: {
  runner: RunnerKey;
  label?: string;
  note: string;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem
      disabled={disabled}
      onSelect={onSelect}
      className="grid grid-cols-[auto_1fr] items-start gap-x-2.5 gap-y-0.5"
    >
      <ProviderMark provider={runner} className="row-span-2 mt-0.5" />
      <span>{label}</span>
      <span className="text-xs text-muted-foreground">{note}</span>
    </DropdownMenuItem>
  );
}

/**
 * Whether a GitHub step can use a minutes limit: only when some connected account has a quota
 * we know. When none does, `blocked` is the one line saying why, and `fixable` whether the
 * GitHub settings page has a way to fix it.
 */
type LimitAvailability = { allowed: true } | { allowed: false; blocked: string; fixable: boolean };

function limitAvailability(accounts: AccountUsage[]): LimitAvailability {
  if (accounts.some(hasQuota)) return { allowed: true };

  const blocked = (text: string, fixable = true) => ({
    allowed: false as const,
    blocked: text,
    fixable,
  });

  if (accounts.length === 0) return blocked("Connect a GitHub account first.");
  const reasons = new Set(accounts.map((account) => account.reason));

  if (reasons.has("missing_permission"))
    return blocked("Install Kinhin Relay Spend to share your org's billing.");

  if (reasons.has("sign_in_needed"))
    return blocked("Sign in again to share your account's minutes.");

  if (reasons.has("enterprise")) return blocked("Needs Kinhin Relay on your enterprise.");

  if (reasons.has("enterprise_permission"))
    return blocked("Your enterprise needs to accept Kinhin Relay's billing permission.");

  if (reasons.has("not_read_yet")) return blocked("Waiting for the first minutes reading.", false);

  return blocked("Your GitHub plan's minutes aren't known.");
}

/** The order's columns: drag grip, runner, usage this month, spend cap, options. */
const GRID = "grid-cols-[1.25rem_minmax(9rem,1fr)_minmax(9rem,14rem)_6.5rem_1.5rem]";

/** The order's column headings, once over the rows. */
function StepHeader() {
  return (
    <div
      aria-hidden
      className={cn(
        "grid items-center gap-3 border-b px-3 py-2 text-xs text-muted-foreground",
        GRID,
      )}
    >
      <span />
      <span>Runner</span>
      <span>Usage</span>
      <span>Spend cap</span>
      <span />
    </div>
  );
}

function StepRow({
  id,
  step,
  unreachable,
  handoff,
  index,
  count,
  lastOn,
  takenRunners,
  verdict,
  editable,
  accounts,
  limits,
  machines,
  freeMinutes,
  spend,
  appMissing,
  onChange,
  onMove,
  onRemove,
}: {
  id: string;
  step: RunnerStep;
  /** Why no job can reach this step, or null. */
  unreachable: string | null;
  /** Above the row: what sends a job here from the step before, or null for the first step. */
  handoff: string | null;
  index: number;
  count: number;
  /** The only step turned on: turning it off too would leave nothing to take a job. */
  lastOn: boolean;
  /** The kinds of machine other Self-hosted steps already take, so this one can't take them too. */
  takenRunners: MachineRunners[];
  verdict: StepVerdict | undefined;
  editable: boolean;
  accounts: AccountUsage[];
  limits: LimitAvailability;
  machines: Machine[] | null;
  freeMinutes: FreeMinutesByProvider;
  spend: Partial<Record<HostedProviderId, number>> | null;
  /** A hosted provider whose GitHub App the org doesn't have, so its runners never start. */
  appMissing: boolean;
  onChange: (step: RunnerStep) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: !editable });

  const label = machineStepLabel(step);
  const free = isFreeMinutesProvider(step.key) ? (freeMinutes[step.key] ?? null) : null;
  const skip = verdict?.skip ?? null;
  const limited = "limit" in step && !!step.limit;

  const warning =
    limited && isFreeMinutesProvider(step.key) ? freeMinutesWarning(step.key, free) : null;

  const account = githubAccount(accounts);

  const unapplied =
    limited &&
    step.key === "github" &&
    account &&
    account.status !== "ok" &&
    account.reason !== "not_read_yet"
      ? `The cap isn't applied right now. ${unavailableText(account)}`
      : null;

  const notes = [
    step.key === "machine" && step.runners ? MACHINE_NOTES[step.runners] : null,
    unreachable,
    appMissing ? "Install its GitHub app so the Router can send jobs here." : null,
  ].filter((note) => note !== null);

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("relative grid bg-card", isDragging && "z-10 shadow-lg ring-1 ring-ring/40")}
    >
      {handoff && (
        <div className="flex items-center gap-1.5 border-b bg-muted/40 py-1 pl-[3.25rem] text-[11.5px] text-muted-foreground">
          <ArrowDownIcon aria-hidden className="size-3" />
          {handoff}
        </div>
      )}
      <div className={cn("grid items-center gap-3 px-3 py-2.5", GRID)}>
        {editable ? (
          <button
            ref={setActivatorNodeRef}
            type="button"
            aria-label={`Drag ${label} to reorder`}
            className="flex size-5 cursor-grab touch-none items-center justify-center rounded text-[var(--rr-idle)] hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none active:cursor-grabbing"
            {...attributes}
            {...listeners}
          >
            <GripVerticalIcon aria-hidden className="size-4" />
          </button>
        ) : (
          <span className="text-center font-mono text-xs text-muted-foreground">{index + 1}</span>
        )}
        <div className={cn("flex min-w-0 items-center gap-2.5", step.skipped && "opacity-60")}>
          <ProviderMark provider={step.key} />
          <div className="grid min-w-0">
            <h2 className="truncate text-sm font-medium">{label}</h2>
            {verdict?.state === "next" ? (
              <span className="text-[11.5px] whitespace-nowrap text-go">Next job</span>
            ) : skip !== null ? (
              <span
                title={verdict?.reason || undefined}
                className="truncate text-[11.5px] text-[var(--rr-run)]"
              >
                {skip}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <UsageCell step={step} account={account} machines={machines} free={free} spend={spend} />
        </div>
        <div className="min-w-0">
          <CapCell
            step={step}
            editable={editable}
            account={account}
            limits={limits}
            free={free}
            onChange={onChange}
          />
        </div>
        {editable ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-xs" variant="ghost" aria-label={`${label} options`}>
                <MoreHorizontalIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {step.key === "machine" && (
                <>
                  <MachineRunnersItems step={step} taken={takenRunners} onChange={onChange} />
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem disabled={index === 0} onSelect={() => onMove(-1)}>
                Move up
              </DropdownMenuItem>
              <DropdownMenuItem disabled={index === count - 1} onSelect={() => onMove(1)}>
                Move down
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {step.skipped ? (
                <DropdownMenuItem onSelect={() => onChange(withoutSkipped(step))}>
                  Use again
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  disabled={lastOn}
                  onSelect={() => onChange({ ...step, skipped: true })}
                >
                  Skip for now
                </DropdownMenuItem>
              )}
              <DropdownMenuItem variant="destructive" disabled={count === 1} onSelect={onRemove}>
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span />
        )}
      </div>
      {(notes.length > 0 || warning || unapplied) && (
        <div className="grid gap-1 pr-3 pb-2.5 pl-[4.5rem] text-xs text-muted-foreground">
          {notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
          {(warning || unapplied) && (
            <p className="flex items-start gap-1.5">
              <TriangleAlertIcon
                aria-hidden
                className="mt-px size-3.5 shrink-0 text-[var(--rr-run)]"
              />
              <span>
                {warning?.text ?? unapplied}
                {warning?.setUp && (
                  <>
                    {" "}
                    <Link to="/settings/providers" className="text-go hover:text-go-hover">
                      {warning.setUp}
                    </Link>
                  </>
                )}
              </span>
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/** The workspace's GitHub account: one installation, so one account. */
function githubAccount(accounts: AccountUsage[]) {
  return accounts.find(hasQuota) ?? accounts[0] ?? null;
}

/** Which machines a Self-hosted step takes, as radio items in its options menu. */
function MachineRunnersItems({
  step,
  taken,
  onChange,
}: {
  step: Extract<RunnerStep, { key: "machine" }>;
  taken: MachineRunners[];
  onChange: (step: RunnerStep) => void;
}) {
  const { runners: _, ...rest } = step;

  return (
    <>
      <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
        Takes jobs on
      </DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={step.runners ?? BOTH_RUNNERS}
        onValueChange={(next) =>
          onChange(next === BOTH_RUNNERS ? rest : { ...rest, runners: next as MachineRunners })
        }
      >
        <DropdownMenuRadioItem value={BOTH_RUNNERS} disabled={taken.length > 0}>
          Personal and shared
        </DropdownMenuRadioItem>
        {MACHINE_RUNNERS.map((kind) => (
          <DropdownMenuRadioItem key={kind} value={kind} disabled={taken.includes(kind)}>
            {MACHINE_RUNNER_LABELS[kind]} only
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  );
}

const BOTH_RUNNERS = "both";

/** The step turned back on, with no `skipped` key left in the saved order. */
function withoutSkipped(step: RunnerStep): RunnerStep {
  const { skipped: _, ...rest } = step;

  return rest;
}

/** Whether a step is a hosted provider the org hasn't installed. False when we can't tell. */
function appMissing(key: RunnerKey, installed: HostedProviderId[] | null) {
  if (!installed || key === "machine" || key === "github") return false;

  return !installed.includes(key);
}

const n = (x: number) => Math.round(x).toLocaleString("en-US");

const usd = (x: number) =>
  x.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });

const MONO = "font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums";

/** A bar turns amber once usage reaches this share of what bounds it. */
const WARN_AT = 0.8;

/** A thin bar of usage against what bounds it: included minutes, or a dollar cap. */
function Track({
  used,
  of,
  label,
  tone = "usage",
}: {
  used: number;
  of: number;
  label: string;
  /** "go" for busy job slots, which are good news rather than a cap closing in. */
  tone?: "usage" | "go";
}) {
  const share = of > 0 ? used / of : 1;

  return (
    <div
      role="img"
      aria-label={label}
      className="relative h-1 min-w-8 flex-1 overflow-hidden rounded-full bg-border"
    >
      <div
        className={cn(
          "absolute inset-y-0 left-0 rounded-full",
          tone === "go"
            ? "bg-go"
            : share >= WARN_AT
              ? "bg-[var(--rr-run)]"
              : "bg-muted-foreground/70",
        )}
        style={{ width: `${Math.min(100, share * 100)}%` }}
      />
    </div>
  );
}

function MinutesBar({
  used,
  quota,
  direct,
}: {
  used: number;
  quota: number;
  /** Minutes from jobs that skipped the router, named on hover. */
  direct?: DirectMinutes | null;
}) {
  const text = `${n(used)} / ${n(quota)} min`;

  return (
    <>
      <Track used={used} of={quota} label={`${n(used)} of ${n(quota)} included minutes used`} />
      <span className={MONO}>
        {direct && direct.minutes >= 0.5 ? <DirectHover direct={direct}>{text}</DirectHover> : text}
      </span>
    </>
  );
}

function DollarBar({ spent, cap }: { spent: number; cap: number }) {
  return (
    <>
      <Track used={spent} of={cap} label={`${usd(spent)} of the ${usd(cap)} cap spent`} />
      <span className={MONO}>
        {usd(spent)} / ${cap.toLocaleString("en-US")}
      </span>
    </>
  );
}

/** Spend nothing bounds, as a number: a bar would have no end to fill toward. */
function Spent({ spent, included }: { spent: number | null; included?: number | null }) {
  if (spent === null) return <span className={MONO}>—</span>;

  return (
    <span className={MONO}>
      {usd(spent)} spent
      {included ? <span className="opacity-60"> · after {n(included)} incl. min</span> : null}
    </span>
  );
}

/**
 * A step's usage this month. A bar only where something bounds it: included minutes, or a dollar
 * cap. Spend with no cap reads as a number. Self-hosted shows its machines' job slots.
 */
function UsageCell({
  step,
  account,
  machines,
  free,
  spend,
}: {
  step: RunnerStep;
  account: AccountUsage | null;
  machines: Machine[] | null;
  free: FreeMinutes | null;
  spend: Partial<Record<HostedProviderId, number>> | null;
}) {
  if (step.key === "machine") return <Slots machines={machines} runners={step.runners} />;
  const cap = capOf(step);

  if (step.key === "github") {
    if (!account) return <span className={MONO}>—</span>;
    const quota = hasQuota(account) ? account.quotaMinutes! : null;
    const billed = account.netAmount;

    if (cap.kind === "usd") return <DollarBar spent={billed} cap={cap.usd} />;

    if (quota !== null && (cap.kind === "zero" || cap.kind === "percent" || billed === 0))
      return <MinutesBar used={account.usedMinutes} quota={quota} />;

    return <Spent spent={billed} included={quota} />;
  }

  const spent = spend ? (spend[step.key] ?? 0) : null;

  if (isFreeMinutesProvider(step.key)) {
    const reason = free?.reason;

    if (cap.kind === "usd")
      return spent === null ? <Spent spent={null} /> : <DollarBar spent={spent} cap={cap.usd} />;

    if (counted(free)) {
      if (cap.kind !== "none" || free.usedMinutes < free.quotaMinutes)
        return (
          <MinutesBar used={free.usedMinutes} quota={free.quotaMinutes} direct={free.direct} />
        );

      return <Spent spent={spent} included={free.quotaMinutes} />;
    }

    if (reason === "not_connected")
      return (
        <Link
          to="/settings/providers"
          className="text-xs whitespace-nowrap text-go hover:text-go-hover"
        >
          Connect to count minutes
        </Link>
      );

    return <Spent spent={spent} />;
  }

  if (cap.kind === "usd" && spent !== null) return <DollarBar spent={spent} cap={cap.usd} />;

  return <Spent spent={hasSpendLimit(step.key) ? spent : null} />;
}

/**
 * Self-hosted capacity: one square per job slot, grouped by machine, filled while it runs a job.
 * Only online, unpaused machines count; a step narrowed to one kind counts only that kind.
 */
function Slots({ machines, runners }: { machines: Machine[] | null; runners?: MachineRunners }) {
  if (!machines) return <span className={MONO}>—</span>;

  const ready = machines.filter(
    (machine) =>
      !machine.revokedAt &&
      !machine.paused &&
      machine.status?.online &&
      (!runners || machineRunnersOf(machine) === runners),
  );

  if (ready.length === 0) return <span className={MONO}>None online</span>;
  const each = ready.map((machine) => ({ machine, ...capacity(machine.status) }));
  const total = each.reduce((sum, m) => sum + m.slots, 0);
  const busy = each.reduce((sum, m) => sum + Math.min(m.running, m.slots), 0);

  return (
    <>
      <div
        role="img"
        aria-label={`${busy} of ${total} job slots running`}
        className="flex min-w-0 items-center gap-1.5"
      >
        {each.map(({ machine, slots, running }) => (
          // Two rows of slots per machine, so a big machine grows sideways at half the width.
          <div
            key={machine.id}
            title={machine.name}
            className="grid grid-flow-col grid-rows-2 gap-[2px]"
          >
            {Array.from({ length: slots }, (_, i) => (
              <span
                key={i}
                className={cn(
                  "size-2 rounded-[2px]",
                  i < running ? "bg-go" : "border border-muted-foreground/50",
                )}
              />
            ))}
          </div>
        ))}
      </div>
      <span className={MONO}>
        {total - busy} of {total} free
      </span>
    </>
  );
}

/**
 * A step's spend cap in one shape. `zero` stops at the included or free minutes (a minutes limit
 * at 100%); `percent` is a saved minutes limit under 100%, from before caps were in dollars.
 */
type Cap =
  | { kind: "free" }
  | { kind: "zero" }
  | { kind: "percent"; percent: number }
  | { kind: "usd"; usd: number }
  | { kind: "none" };

function capOf(step: RunnerStep): Cap {
  if (step.key === "machine") return { kind: "free" };

  if ("limit" in step && step.limit)
    return step.limit.percent >= 100
      ? { kind: "zero" }
      : { kind: "percent", percent: step.limit.percent };

  if ("spendLimit" in step && step.spendLimit) return { kind: "usd", usd: step.spendLimit.usd };

  return { kind: "none" };
}

/** The step with `cap` in place of its own, keeping whether it's turned off. */
function withCap(step: HostedStep | Extract<RunnerStep, { key: "github" }>, cap: Cap): RunnerStep {
  const base = { key: step.key, ...(step.skipped ? { skipped: true as const } : {}) };

  if (cap.kind === "zero") return { ...base, limit: { percent: 100 } } as RunnerStep;

  if (cap.kind === "percent") return { ...base, limit: { percent: cap.percent } } as RunnerStep;

  if (cap.kind === "usd") return { ...base, spendLimit: { usd: cap.usd } } as RunnerStep;

  return base as RunnerStep;
}

type HostedStep = Exclude<RunnerStep, { key: "machine" | "github" }>;

/** A cap as its cell reads: "$0", "$10", "80% of min", or "Free" for Self-hosted. */
function capLabel(cap: Cap) {
  if (cap.kind === "free") return "Free";

  if (cap.kind === "zero") return "$0";

  if (cap.kind === "percent") return `${cap.percent}% of min`;

  if (cap.kind === "usd") return `$${cap.usd.toLocaleString("en-US")}`;

  return "Unlimited";
}

function CapCell({
  step,
  editable,
  account,
  limits,
  free,
  onChange,
}: {
  step: RunnerStep;
  editable: boolean;
  account: AccountUsage | null;
  limits: LimitAvailability;
  free: FreeMinutes | null;
  onChange: (step: RunnerStep) => void;
}) {
  const cap = capOf(step);
  const text = <span className="px-1.5 text-[13px] text-muted-foreground">{capLabel(cap)}</span>;

  if (step.key === "machine") return text;
  const options = capOptions(step, account, limits, free);

  if (!editable || (!options.zero.allowed && !options.usd)) return text;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[13px] whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {capLabel(cap)}
          <ChevronDownIcon aria-hidden className="size-3.5 opacity-60" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className={options.soon ? "w-auto p-3" : "w-72 p-3"}>
        <CapMenu
          step={step}
          cap={cap}
          options={options}
          onPick={(next) => onChange(withCap(step, next))}
        />
      </PopoverContent>
    </Popover>
  );
}

type CapOptions = {
  /** Whether $0, stopping at the included or free minutes, can be set, or why not. */
  zero: { allowed: true } | { allowed: false; blocked: string | null; setUp: SetUp | null };
  /** Whether a dollar amount can be set. */
  usd: boolean;
  /** A dollar amount past the free minutes, which the Router can't count yet: shown, not offered. */
  soon: boolean;
  /** The minutes $0 stops at, when known. */
  included: number | null;
  /** "included" for GitHub's plan minutes, "free" for a provider's free tier. */
  noun: "included" | "free" | null;
};

type SetUp = "/settings/github" | "/settings/providers";

function capOptions(
  step: HostedStep | Extract<RunnerStep, { key: "github" }>,
  account: AccountUsage | null,
  limits: LimitAvailability,
  free: FreeMinutes | null,
): CapOptions {
  if (step.key === "github")
    return {
      zero: limits.allowed
        ? { allowed: true }
        : {
            allowed: false,
            blocked: limits.blocked,
            setUp: limits.fixable ? "/settings/github" : null,
          },
      usd: true,
      soon: false,
      included: account && hasQuota(account) ? account.quotaMinutes! : null,
      noun: "included",
    };

  if (isFreeMinutesProvider(step.key)) {
    const label = RUNNER_LABELS[step.key];
    const none = noFreeMinutes(free);
    const connected = free && free.reason !== "not_connected";

    return {
      zero: none
        ? { allowed: false, blocked: null, setUp: null }
        : connected || capOf(step).kind === "zero"
          ? { allowed: true }
          : {
              allowed: false,
              blocked: free
                ? `Connect ${label} to count its free minutes.`
                : `${label}'s free minutes couldn't be read.`,
              setUp: free ? "/settings/providers" : null,
            },
      // Until spend past the free minutes is counted on its own, a dollar amount here would count
      // the free minutes too. A plan without free minutes has nothing to mix in.
      usd: (none && hasSpendLimit(step.key)) || capOf(step).kind === "usd",
      soon: !none && capOf(step).kind !== "usd",
      included: none ? null : (free?.quotaMinutes ?? FREE_MINUTES[step.key]),
      noun: none ? null : "free",
    };
  }

  return {
    zero: { allowed: false, blocked: null, setUp: null },
    usd: hasSpendLimit(step.key),
    soon: false,
    included: null,
    noun: null,
  };
}

const PRESETS = [10, 50, 100];

/** The spend cap menu: a dollar amount a month, presets, and no cap. */
function CapMenu({
  step,
  cap,
  options,
  onPick,
}: {
  step: RunnerStep;
  cap: Cap;
  options: CapOptions;
  onPick: (cap: Cap) => void;
}) {
  const label = RUNNER_LABELS[step.key];

  const [text, setText] = useState(
    cap.kind === "usd" ? String(cap.usd) : cap.kind === "zero" ? "0" : "",
  );

  function typed(raw: string) {
    setText(raw);
    const value = Number.parseInt(raw, 10);

    if (Number.isNaN(value)) return;

    if (value === 0 && options.zero.allowed) onPick({ kind: "zero" });
    else if (value >= 1 && options.usd) onPick({ kind: "usd", usd: Math.min(100_000, value) });
  }

  const chip = (
    on: boolean,
    children: ReactNode,
    pick: () => void,
    key: string,
    disabled = false,
  ) => (
    <button
      key={key}
      type="button"
      role="radio"
      aria-checked={on}
      disabled={disabled}
      onClick={pick}
      className={cn(
        "rounded-md border px-2 py-0.5 text-xs disabled:pointer-events-none disabled:opacity-50",
        on
          ? "border-go-edge bg-go-soft text-go"
          : "text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      {children}
    </button>
  );

  return (
    <div className="grid gap-3 text-[13px]">
      <div className="grid gap-0.5">
        <span className="text-sm font-medium">{label} spend cap</span>
        {options.included !== null && (
          <span className="text-xs text-muted-foreground">
            After {n(options.included)} {options.noun} min
          </span>
        )}
      </div>
      {!options.soon && (
        <label className="flex items-center gap-2">
          <span className="flex h-6 w-24 items-center gap-1 rounded-md border bg-background px-2 text-xs focus-within:border-ring">
            <span className="text-muted-foreground">$</span>
            <input
              type="number"
              inputMode="numeric"
              min={options.zero.allowed ? 0 : 1}
              max={100_000}
              value={text}
              placeholder={options.soon ? "0" : "None"}
              aria-label={`${label} spend cap, dollars a month`}
              disabled={!options.usd}
              onChange={(event) => typed(event.target.value)}
              className="w-full bg-transparent tabular-nums [appearance:textfield] focus-visible:outline-none disabled:opacity-60 [&::-webkit-inner-spin-button]:appearance-none"
            />
          </span>
          <span className="text-xs text-muted-foreground">a month</span>
        </label>
      )}
      <div role="radiogroup" aria-label={`${label} spend cap`} className="flex flex-wrap gap-1.5">
        {options.zero.allowed &&
          chip(
            cap.kind === "zero",
            "$0",
            () => {
              setText("0");
              onPick({ kind: "zero" });
            },
            "zero",
          )}
        {cap.kind === "percent" && chip(true, capLabel(cap), () => undefined, "percent")}
        {options.usd &&
          PRESETS.map((usdCap) =>
            chip(
              cap.kind === "usd" && cap.usd === usdCap,
              `$${usdCap}`,
              () => {
                setText(String(usdCap));
                onPick({ kind: "usd", usd: usdCap });
              },
              String(usdCap),
              !options.usd,
            ),
          )}
        {chip(
          cap.kind === "none",
          "No cap",
          () => {
            setText("");
            onPick({ kind: "none" });
          },
          "none",
        )}
      </div>
      {options.soon && (
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          Dollar amounts
          <span className="rounded-md bg-accent px-1.5 text-[11px]">Coming soon</span>
        </span>
      )}
      {!options.zero.allowed && options.zero.blocked ? (
        <span className="text-xs text-muted-foreground">
          {options.zero.blocked}{" "}
          {options.zero.setUp && (
            <Link to={options.zero.setUp} className="text-go hover:text-go-hover">
              Set up
            </Link>
          )}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The minutes from jobs that ask for a provider by name, so no relay sends them and no cap holds them
 * back: hovering the step's minutes names the busiest of those jobs.
 */
function DirectHover({ direct, children }: { direct: DirectMinutes; children: ReactNode }) {
  return (
    <HoverCard openDelay={150}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          className="cursor-default underline decoration-dotted underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
        >
          {children}
        </button>
      </HoverCardTrigger>
      <HoverCardContent className="w-80 text-xs">
        <TipHead title={`${n(direct.minutes)} min skipped the router`} />
        <TipNote>
          These jobs ask for this provider by name in runs-on, so caps don't hold them. Route them
          to keep them under the cap.
        </TipNote>
        <div className="mt-2 grid gap-1">
          {direct.jobs.map((job) => (
            <TipRow
              key={`${job.repository}:${job.workflow}:${job.job}`}
              label={[job.repository, job.workflow, job.job].filter(Boolean).join(" › ")}
              value={`${n(job.minutes)} min`}
            />
          ))}
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

/** Why a limited step can't count its provider's free minutes right now, if it can't. */
function freeMinutesWarning(
  provider: FreeMinutesProvider,
  free: FreeMinutes | null,
): { text: string; setUp: string | null } | null {
  const label = RUNNER_LABELS[provider];
  const takesAll = `so ${label} takes every job until then.`;

  if (!free) return { text: `${label}'s free minutes couldn't be read.`, setUp: null };

  switch (free.reason) {
    case null:
      return null;
    case "not_connected":
      return {
        text: `${label} isn't connected, so its free minutes aren't counted and ${label} takes every job.`,
        setUp: `Connect ${label}`,
      };
    case "not_synced":
      return {
        text: `The first ${label} sync runs within the hour, ${takesAll}`,
        setUp: null,
      };
    case "token_rejected":
      return {
        text: `${label} stopped accepting the token, so its free minutes aren't counted and ${label} takes every job.`,
        setUp: "Paste a new one",
      };
    case "sync_failed":
      return {
        text: `The last ${label} sync failed, so these minutes may be behind.`,
        setUp: "See the connection",
      };
    case "read_failed":
      return {
        text: `${label}'s account couldn't be read just now, so ${label} takes jobs until it can be.`,
        setUp: null,
      };
    case "no_free_minutes": {
      const credit =
        free.balanceUsd != null && free.balanceUsd > 0
          ? ` bills from its ${usd(free.balanceUsd)} of credit, so there are no free minutes to track.`
          : " has no free minutes to track.";

      return {
        text: `${planName(provider, free)}${credit} Set a monthly spend cap to cap ${label}'s usage here.`,
        setUp: null,
      };
    }
  }
}

/** "Groundbox's sponsored plan", or "Groundbox's plan" when the plan wasn't given. */
function planName(provider: FreeMinutesProvider, free: FreeMinutes | null) {
  const plan = free?.plan?.trim();

  return `${RUNNER_LABELS[provider]}'s ${plan ? `${plan} ` : ""}plan`;
}
