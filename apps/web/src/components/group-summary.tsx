import { isPersonLogin, mergeAgents, type RunAgent } from "@kinhin-relay/api-types";
import { ChevronRightIcon, GitBranchIcon, GitPullRequestIcon } from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
import { StatusIcon } from "@/components/status-icon";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { BranchGroup } from "@/lib/branch-groups";
import { timeAgo } from "@/lib/activity";
import { minutesText, plural } from "@/lib/job-times";
import { isFailure, pullRequestUrl } from "@/lib/runs";
import { readFlag, saveFlag } from "@/lib/stored-flag";
import { cn } from "@/lib/utils";
import { Byline } from "@/components/commit";

/**
 * Who a pull request group's runs came from: whoever started its oldest one that a person started, and every
 * coding agent behind any of them.
 */
function groupByline(items: Resulted[]) {
  const person = items.findLast((item) => isPersonLogin(item.actor))?.actor ?? null;

  return { login: person, agent: mergeAgents(items.map((item) => item.agent ?? null)) };
}

/**
 * A run or job's result; finished jobs have no status, so a missing one means completed. With who
 * started it and its coding agents, for the group's byline.
 */
type Resulted = {
  sha: string | null;
  status?: string;
  conclusion: string | null;
  actor?: string | null;
  agent?: RunAgent | null;
};

type Result = { status: string; conclusion: string | null };

/**
 * Where a group stands: its newest commit's result. Something still running shows first, then a
 * failure, so one passing workflow doesn't hide another failing on the same commit.
 */
export function latestResult(items: Resulted[]): Result {
  const [first] = items;
  const newest = items.filter((item) => item.sha === first?.sha);

  const shown =
    newest.find((item) => (item.status ?? "completed") !== "completed") ??
    newest.find((item) => isFailure(item.conclusion)) ??
    first;

  return { status: shown?.status ?? "completed", conclusion: shown?.conclusion ?? null };
}

/**
 * A pull request or branch as one row: its newest commit's result, its name, a line of counts, and
 * its CI time. The whole row opens and folds what it holds; the pull request's number links to
 * GitHub.
 */
export function GroupSummary<Item extends Resulted>({
  group,
  noun,
  showRepository,
  workflow,
  updatedAt,
  ciMs,
  open,
  onToggle,
  className,
}: {
  group: BranchGroup<Item>;
  noun: "run" | "job";
  showRepository: boolean;
  /** The one workflow every item came from, said here so the items needn't repeat it. */
  workflow?: string | null;
  updatedAt: number;
  ciMs: number;
  open: boolean;
  onToggle: (key: string) => void;
  className?: string;
}) {
  const pr = group.pullRequest;

  const meta: ReactNode[] = [
    showRepository && group.repository,
    workflow,
    plural(group.items.length, noun),
    `updated ${timeAgo(updatedAt)}`,
  ].filter(Boolean);

  const result = latestResult(group.items);
  const name = pr ? (pr.title ?? group.branch) : group.branch;
  // A pull request's people; a branch's, like main's, are too many to name one.
  const byline = pr ? groupByline(group.items) : null;

  return (
    <div
      className={cn(
        "relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 sm:gap-x-5",
        className,
      )}
    >
      <StatusIcon status={result.status} conclusion={result.conclusion} />
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-1.5">
          {pr ? (
            <GitPullRequestIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <GitBranchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          {/* The button covers the row, so a click anywhere on it opens the group. */}
          <button
            type="button"
            aria-expanded={open}
            onClick={() => onToggle(group.key)}
            className="min-w-0 truncate text-left font-medium outline-none after:absolute after:inset-0 focus-visible:after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          >
            {name}
          </button>
          {pr && (
            <a
              href={pullRequestUrl(group.repository, pr.number)}
              target="_blank"
              rel="noreferrer"
              title="Open the pull request on GitHub"
              className="relative shrink-0 text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              #{pr.number}
            </a>
          )}
        </span>
        <span className="flex min-w-0 items-center gap-2.5 text-xs text-muted-foreground">
          {/* Over the row's button, so its names show on hover. */}
          {byline && (
            <span className="relative min-w-0">
              <Byline {...byline} />
            </span>
          )}
          <span className="truncate">
            {meta.map((part, i) => (
              <span key={i}>
                {i > 0 && " · "}
                {part}
              </span>
            ))}
          </span>
        </span>
      </span>
      <span className="flex items-center gap-2">
        <span
          className="text-sm font-semibold tabular-nums"
          title="CI time: its jobs' run times added up"
        >
          {minutesText(ciMs)} min
        </span>
        <ChevronRightIcon
          aria-hidden
          className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-90")}
        />
      </span>
    </div>
  );
}

/** Which groups someone opened, by key, and a toggle for one. Groups start folded. */
export function useOpenGroups() {
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback((key: string) => setOpened((keys) => toggleKey(keys, key)), []);

  return [opened, toggle] as const;
}

/** The keys with `key` added, or taken out if it was in. */
export function toggleKey(keys: ReadonlySet<string>, key: string) {
  const next = new Set(keys);

  if (!next.delete(key)) next.add(key);

  return next;
}

// Set when someone turns grouping off, so History groups by default. Workflows and Jobs share it.
const UNGROUPED_KEY = "kinhin-relay:history:ungrouped";

/** Whether History's lists group by pull request or branch, kept per browser. */
export function useGrouped() {
  const [ungrouped, setUngrouped] = useState(() => readFlag(UNGROUPED_KEY));

  const setGrouped = (grouped: boolean) => {
    saveFlag(UNGROUPED_KEY, !grouped);
    setUngrouped(!grouped);
  };

  return [!ungrouped, setGrouped] as const;
}

/** Picks between a row per pull request or branch and a row per run or job. */
export function GroupingSelect({
  grouped,
  onChange,
  noun,
  className,
}: {
  grouped: boolean;
  onChange: (grouped: boolean) => void;
  noun: "run" | "job";
  className?: string;
}) {
  return (
    <Select
      value={grouped ? "branch" : "none"}
      onValueChange={(value) => onChange(value === "branch")}
    >
      <SelectTrigger size="sm" aria-label="Grouping" className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="branch">By pull request</SelectItem>
        <SelectItem value="none">Every {noun}</SelectItem>
      </SelectContent>
    </Select>
  );
}
