import { AUTO_SIZES } from "@kinhin-relay/providers";
import { RUNNER_KEYS, RUNNER_LABELS, type RunnerKey } from "@kinhin-relay/runner-order";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useState } from "react";
import { ProviderMark } from "@/components/providers";
import { PublicRepoMark } from "@/components/public-repo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { timeAgo } from "@/lib/activity";
import { type AutoJob, autoJobName } from "@/lib/auto-jobs";
import { plural } from "@/lib/job-times";
import type { RouterSetup, SetupWorkflow } from "@/lib/router-setup";
import { cn } from "@/lib/utils";

// The vCPU and Runs on buttons keep one width each, so every row's line up. On a phone the name
// takes its own line above them.
const COLUMNS =
  "grid-cols-[minmax(0,1fr)_5.5rem_8.5rem] [&>*:nth-child(2)]:col-start-2 sm:[&>*:nth-child(2)]:col-start-auto";

type Setting = Pick<AutoJob, "size" | "first">;

/**
 * Every job the Router picks for, as `workflow / job` rows under their repo, each with the size it
 * gets and the runner it tries first. A job whose relay names labels is pinned in its workflow file,
 * so its row shows them and can't change. Workflows and repos that don't route yet get Add to
 * router, which opens the "Route a repo" sheet. Repos go most recently run first, with only the first
 * open; past five, the rest wait behind "All N repos" and a search finds any repo or job.
 */
export function RouterJobs({
  setup,
  jobs,
  steps,
  installed,
  onChange,
  toRoute,
  onSetUp,
}: {
  setup: RouterSetup | null;
  jobs: AutoJob[];
  /** The runners in the order, in order: the ones a job can try first. */
  steps: RunnerKey[];
  /** Runners outside the order to show as unavailable: the providers whose app is installed. */
  installed: RunnerKey[];
  onChange: (job: AutoJob, setting: Setting) => Promise<void>;
  /** Repos with workflows left to route. */
  toRoute: Set<number>;
  /** Opens the "Route a repo" sheet at a repo's jobs. */
  onSetUp: (repositoryId: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  // Repos opened or shut this visit, by id. Until someone does, only the most recent repo is open.
  const [toggled, setToggled] = useState<ReadonlySet<number>>(new Set());

  const toggle = (id: number) =>
    setToggled((now) => {
      const next = new Set(now);

      if (!next.delete(id)) next.add(id);

      return next;
    });

  const repos = groupByRepo(setup, jobs, toRoute);

  if (repos.length === 0) return null;
  const routed = repos.filter((repo) => repo.jobs.length > 0);
  const notRouted = repos.filter((repo) => repo.jobs.length === 0);
  const isPublic = (id: number) => setup?.repos.find((repo) => repo.id === id)?.private === false;
  const many = routed.length > FIRST_REPOS;
  const search = query.trim().toLowerCase();

  const shown = search
    ? matching(routed, search)
    : showAll || !many
      ? routed
      : routed.slice(0, FIRST_REPOS);

  // A search opens every repo it finds; otherwise the first repo starts open and the rest shut.
  const isOpen = (id: number) => search !== "" || (id === routed[0]?.id) !== toggled.has(id);

  return (
    <section
      aria-label="Jobs"
      className="grid overflow-hidden rounded-xl border bg-card px-4 pt-3.5"
    >
      <div className="flex items-center justify-between gap-3 pb-3">
        <h2 className="text-sm font-semibold">Jobs</h2>
        {many && (
          <label className="relative w-56 max-w-[60%]">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Find one of ${routed.length} repos`}
              aria-label="Find a repo or job"
              className="h-7 pl-7 text-xs md:text-xs"
            />
          </label>
        )}
      </div>
      {shown.map((repo) => (
        <div key={repo.id} className="grid">
          <RepoBand
            repository={repo.repository}
            open={isOpen(repo.id)}
            summary={repoSummary(repo)}
            onToggle={() => toggle(repo.id)}
          />
          <div hidden={!isOpen(repo.id)} className="ml-4 grid divide-y">
            {repo.jobs.map((job) => (
              <JobRow
                key={job.id}
                job={job}
                steps={steps}
                installed={isPublic(repo.id) ? installed.filter((k) => k !== "machine") : installed}
                publicRepo={isPublic(repo.id)}
                onChange={(setting) => onChange(job, setting)}
              />
            ))}
            {repo.left.map((workflow) => (
              <NotRoutedRow
                key={workflow.workflow}
                name={workflow.workflow}
                detail={plural(workflow.jobs.length, "job")}
                onAdd={() => onSetUp(repo.id)}
              />
            ))}
          </div>
        </div>
      ))}
      {search && shown.length === 0 && (
        <p className="-mx-4 border-t px-4 py-3 text-[13px] text-muted-foreground">
          No repo or job matches “{query.trim()}”.
        </p>
      )}
      {many && !search && !showAll && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="-mx-4 border-t px-4 py-2 text-left text-xs text-muted-foreground hover:text-foreground"
        >
          All {routed.length} repos
        </button>
      )}
      {!search &&
        (!many || showAll) &&
        notRouted.map((repo) => (
          <div
            key={repo.id}
            className="-mx-4 flex items-center justify-between gap-3 border-t bg-muted px-4 py-2"
          >
            <span className="flex min-w-0 items-baseline text-[13px] font-semibold">
              <span className="truncate">{repo.repository}</span>
              <PublicRepoMark repository={repo.repository} />
            </span>
            <AddButton onClick={() => onSetUp(repo.id)} />
          </div>
        ))}
      <p className="-mx-4 border-t px-4 py-2.5 text-xs text-muted-foreground">
        Jobs show here once they run with the Kinhin Relay GitHub App installed.
      </p>
    </section>
  );
}

/** A quiet label over the vCPU or Runs on menus. */
export function ColumnHeading({ children }: { children: React.ReactNode }) {
  return <span className="pl-1.5 text-xs font-normal text-muted-foreground">{children}</span>;
}

/** A repo's header over its jobs: clicking it folds them away or opens them again. */
function RepoBand({
  repository,
  open,
  summary,
  onToggle,
}: {
  repository: string;
  open: boolean;
  /** Its jobs, last run and settings, shown while it's shut. */
  summary: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="-mx-4 flex items-center gap-1.5 border-y bg-muted px-4 py-2 text-left hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none [section>div:first-of-type>&]:border-t"
    >
      <ChevronRightIcon
        aria-hidden
        className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform",
          open && "rotate-90",
        )}
      />
      <span className="flex min-w-0 items-baseline text-[13px] font-semibold">
        <span className="truncate">{repository}</span>
        <PublicRepoMark repository={repository} />
      </span>
      {!open && (
        <span className="ml-auto shrink-0 pl-3 text-xs font-normal text-muted-foreground">
          {summary}
        </span>
      )}
    </button>
  );
}

function JobRow({
  job,
  steps,
  installed,
  publicRepo,
  onChange,
}: {
  job: AutoJob;
  steps: RunnerKey[];
  installed: RunnerKey[];
  publicRepo: boolean;
  onChange: (setting: Setting) => Promise<void>;
}) {
  const file = workflowFile(job);
  const name = autoJobName(job);
  const pinned = job.pinned;

  return (
    <div className={cn("grid items-center gap-2 py-1.5", COLUMNS)}>
      <span
        className="col-span-3 grid min-w-0 text-[13px] sm:col-span-1"
        title={`${job.relayJob} in ${job.workflowPath}`}
      >
        <span className="truncate">
          <span className="text-muted-foreground">{workflowShort(job)} / </span>
          {name}
        </span>
        {pinned && <span className="truncate text-xs text-muted-foreground">Set in {file}</span>}
      </span>
      {pinned ? (
        <>
          <Trigger label={`${name} size`} disabled>
            <SizeText size={job.cpus} />
          </Trigger>
          <Trigger label={`${name} runner`} disabled>
            <RunnerText runner={pinned[0] ?? null} more={pinned.length - 1} />
          </Trigger>
        </>
      ) : (
        <>
          {job.cpus !== null ? (
            // The relay's `cpus` input sets the size in the workflow file.
            <Trigger label={`${name} size, set in ${file}`} disabled>
              <SizeText size={job.cpus} />
            </Trigger>
          ) : (
            <SizeMenu
              name={name}
              size={job.size}
              disabled={!job.canEdit}
              onChange={(size) => onChange({ size, first: job.first })}
            />
          )}
          <RunnerMenu
            name={name}
            first={job.first}
            steps={publicRepo ? steps.filter((k) => k !== "machine") : steps}
            installed={installed}
            disabled={!job.canEdit}
            onChange={(first) => onChange({ size: job.size, first })}
          />
        </>
      )}
    </div>
  );
}

/** A job's size: Default (the workspace's) or a vCPU count. */
export function SizeMenu({
  name,
  size,
  disabled,
  onChange,
}: {
  name: string;
  size: number | null;
  disabled: boolean;
  onChange: (size: number | null) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Trigger label={`${name} size`}>
          <SizeText size={size} />
        </Trigger>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <Choice checked={size === null} onSelect={() => onChange(null)}>
          Default
        </Choice>
        {AUTO_SIZES.map((each) => (
          <Choice key={each} checked={size === each} onSelect={() => onChange(each)}>
            {each} vCPU
          </Choice>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The runner a job tries first: the runner order, or one of the runners in it. */
export function RunnerMenu({
  name,
  first,
  steps,
  installed,
  disabled,
  onChange,
}: {
  name: string;
  first: RunnerKey | null;
  steps: RunnerKey[];
  installed: RunnerKey[];
  disabled: boolean;
  onChange: (first: RunnerKey | null) => void;
}) {
  // A runner can only go first when it's in the order. Ones outside it show, unavailable; a job
  // already set to one keeps it until it changes.
  const outside = RUNNER_KEYS.filter(
    (key) => !steps.includes(key) && (installed.includes(key) || key === first),
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Trigger label={`${name} runner`}>
          <RunnerText runner={first} />
        </Trigger>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <Choice checked={first === null} onSelect={() => onChange(null)}>
          Runner order
          <span className="rounded-md bg-accent px-1.5 text-xs text-muted-foreground">Default</span>
        </Choice>
        {steps.map((key) => (
          <Choice key={key} checked={first === key} onSelect={() => onChange(key)}>
            <ProviderMark provider={key} />
            {RUNNER_LABELS[key]}
          </Choice>
        ))}
        {outside.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              Not in your runner order
            </DropdownMenuLabel>
            {outside.map((key) => (
              <Choice key={key} checked={first === key} disabled>
                <ProviderMark provider={key} />
                {RUNNER_LABELS[key]}
              </Choice>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Choice({
  checked,
  disabled,
  onSelect,
  children,
}: {
  checked: boolean;
  disabled?: boolean;
  onSelect?: () => void;
  children: React.ReactNode;
}) {
  return (
    <DropdownMenuItem disabled={disabled} onSelect={onSelect} className="text-[13px]">
      {children}
      {checked && <CheckIcon aria-label="Selected" className="ml-auto text-go" />}
    </DropdownMenuItem>
  );
}

// A quiet text menu, like the runner order's spend cap: the value and a chevron, no outline. It
// sits at its column's right edge so every row's chevrons line up, and its hover only covers the
// value. Disabled, it's the value alone, in the same spot.
function Trigger({
  label,
  disabled,
  children,
  className,
  ...props
}: React.ComponentProps<"button"> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      className={cn(
        "inline-flex h-6 w-fit max-w-full min-w-0 items-center justify-self-end gap-1 rounded px-1.5 text-left text-[13px] whitespace-nowrap hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60",
        className,
      )}
      {...props}
    >
      <span className="flex min-w-0 items-center gap-1.5">{children}</span>
      {/* Disabled, the chevron keeps its space so the value lines up with the menus above it. */}
      <ChevronDownIcon
        aria-hidden
        className={cn("size-3.5 shrink-0 opacity-60", disabled && "invisible")}
      />
    </button>
  );
}

function SizeText({ size }: { size: number | null }) {
  return size === null ? (
    <span className="text-muted-foreground">Default</span>
  ) : (
    <span>{size} vCPU</span>
  );
}

function RunnerText({ runner, more = 0 }: { runner: RunnerKey | null; more?: number }) {
  if (!runner) return <span className="text-muted-foreground">Runner order</span>;

  return (
    <>
      <ProviderMark provider={runner} className="size-4 rounded-[4px]" />
      <span className="truncate">{RUNNER_LABELS[runner]}</span>
      {more > 0 && <span className="text-muted-foreground">+{more}</span>}
    </>
  );
}

function NotRoutedRow({
  name,
  detail,
  onAdd,
}: {
  name: string;
  detail: string;
  onAdd: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <span className="grid min-w-0 text-[13px]">
        <span className="truncate">{name}</span>
        <span className="truncate text-xs text-muted-foreground">Not on the router · {detail}</span>
      </span>
      <AddButton onClick={onAdd} />
    </div>
  );
}

function AddButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      onClick={onClick}
      className="w-[8.5rem] shrink-0 font-normal"
    >
      <PlusIcon aria-hidden />
      Add to router
    </Button>
  );
}

/** How many repos show before "All N repos". */
const FIRST_REPOS = 5;

/** "4 jobs · 2h ago · 2 set": a shut repo's line. */
function repoSummary(repo: RepoJobs) {
  const set = repo.jobs.filter((job) => job.size !== null || job.first !== null).length;

  return [plural(repo.jobs.length, "job"), timeAgo(lastRun(repo)), set > 0 && `${set} set`]
    .filter(Boolean)
    .join(" · ");
}

const lastRun = (repo: RepoJobs) => Math.max(...repo.jobs.map((job) => job.lastSeenAt));

/** Repos whose name matches, with all their jobs, and repos with a matching job, with just those. */
function matching(repos: RepoJobs[], search: string) {
  return repos.flatMap((repo) => {
    if (repo.repository.toLowerCase().includes(search)) return [repo];

    const jobs = repo.jobs.filter((job) =>
      `${workflowShort(job)} / ${autoJobName(job)}`.toLowerCase().includes(search),
    );

    return jobs.length > 0 ? [{ ...repo, jobs, left: [] }] : [];
  });
}

/** The workflow's file name: `ci.yml`, or its name when GitHub didn't say. */
function workflowFile(job: Pick<AutoJob, "workflowPath" | "workflow">) {
  return job.workflowPath.split("/").at(-1) || job.workflow || job.workflowPath;
}

/** The workflow as the row names it: `ci` for `.github/workflows/ci.yml`. */
function workflowShort(job: Pick<AutoJob, "workflowPath" | "workflow">) {
  return workflowFile(job).replace(/\.ya?ml$/i, "");
}

type RepoJobs = {
  id: number;
  repository: string;
  /** Its workflows with a job on the router. */
  workflows: number;
  jobs: AutoJob[];
  /** Its workflows with no runs through a relay and no jobs. */
  left: SetupWorkflow[];
};

// Repos with jobs first, then repos with nothing routed, each by name. A repo's jobs go by
// workflow file, then job.
function groupByRepo(setup: RouterSetup | null, jobs: AutoJob[], toRoute: Set<number>) {
  const repos = new Map<number, RepoJobs>();

  const repoOf = (id: number, repository: string) => {
    let repo = repos.get(id);

    if (!repo) repos.set(id, (repo = { id, repository, workflows: 0, jobs: [], left: [] }));

    return repo;
  };

  for (const job of jobs) repoOf(job.repositoryId, job.repository).jobs.push(job);

  for (const repo of repos.values()) {
    repo.jobs.sort(
      (a, b) =>
        workflowShort(a).localeCompare(workflowShort(b)) ||
        autoJobName(a).localeCompare(autoJobName(b)),
    );
    repo.workflows = new Set(repo.jobs.map((job) => job.workflowPath)).size;
  }

  const routedNames = new Set(jobs.map((job) => `${job.repositoryId}:${job.workflow}`));

  for (const workflow of setup?.workflows ?? []) {
    const routed =
      workflow.routedRuns > 0 || routedNames.has(`${workflow.repositoryId}:${workflow.workflow}`);

    if (routed || !toRoute.has(workflow.repositoryId)) continue;
    repoOf(workflow.repositoryId, workflow.repository).left.push(workflow);
  }

  // Repos with jobs go most recently run first; the rest by name.
  const recent = (repo: RepoJobs) => (repo.jobs.length > 0 ? lastRun(repo) : 0);

  return [...repos.values()].sort(
    (a, b) =>
      Number(b.jobs.length > 0) - Number(a.jobs.length > 0) ||
      recent(b) - recent(a) ||
      a.repository.localeCompare(b.repository),
  );
}
