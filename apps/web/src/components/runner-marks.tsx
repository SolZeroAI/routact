import { labelOfEnvironment, runnerSize, sizeText } from "@kinhin-relay/providers";
import {
  providerOf,
  providerStyle,
  type Provider,
  RunnerMark,
  runnerName,
} from "@/components/providers";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import type { Environment } from "@/lib/job-times";
import { cn } from "@/lib/utils";

type Runner = Pick<Environment, "key" | "label" | "size" | "machine">;

type Group = { key: string; provider: Provider; runners: [Runner, ...Runner[]] };

/**
 * Runners grouped by the mark they show: one per provider, so a provider's sizes share a logo.
 * A `kinhin-relay connect` machine shows its device, so those group by device kind instead.
 */
function groupByMark(runners: Runner[]): Group[] {
  const groups = new Map<string, Group>();

  for (const runner of runners) {
    const provider = providerOf(runner);
    const personal = runner.key.startsWith("machine:") && runner.machine?.source !== "github";
    const key = personal ? `personal:${runner.machine?.kind ?? ""}` : provider;
    const group = groups.get(key);

    if (group) group.runners.push(runner);
    else groups.set(key, { key, provider, runners: [runner] });
  }

  return [...groups.values()];
}

const groupTitle = ({ key, provider }: Group) =>
  key.startsWith("personal:") ? "Personal runner" : providerStyle(provider).name;

function runnerLine(provider: Provider, runner: Runner) {
  const size = runner.size ?? runnerSize(provider, labelOfEnvironment(runner.key));

  return { name: runnerName(provider, runner.label), size: sizeText(size) };
}

/**
 * The runners something ran on as marks, one per provider and `max` at most, with "+N" for the
 * providers left over. Hovering a mark lists that provider's runners and their sizes.
 */
export function RunnerMarks({
  runners,
  max = 4,
  className,
}: {
  runners: Runner[];
  max?: number;
  className?: string;
}) {
  const groups = groupByMark(runners);
  const shown = groups.slice(0, max);

  const label = groups
    .map((group) => {
      const names = group.runners.map((runner) => runnerName(group.provider, runner.label));

      return `${groupTitle(group)}: ${names.join(", ")}`;
    })
    .join("; ");

  return (
    <span className={cn("flex items-center gap-2", className)} aria-label={`Ran on ${label}`}>
      <span className="flex gap-1">
        {shown.map((group) => (
          <MarkCard key={group.key} group={group} />
        ))}
      </span>
      {groups.length > shown.length && (
        <span className="text-xs text-muted-foreground">+{groups.length - shown.length}</span>
      )}
    </span>
  );
}

function MarkCard({ group }: { group: Group }) {
  const { provider, runners } = group;

  return (
    <HoverCard openDelay={150}>
      <HoverCardTrigger asChild>
        {/* Above a row's stretched link, so hovering the mark opens its card. */}
        <span aria-hidden className="relative z-10">
          <RunnerMark runner={runners[0]} className="size-5 rounded-[5px]" />
        </span>
      </HoverCardTrigger>
      <HoverCardContent className="w-auto max-w-80 min-w-48 p-3" align="center">
        <p className="text-xs font-medium">{groupTitle(group)}</p>
        <ul className="mt-2 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 text-xs">
          {runners.map((runner) => {
            const { name, size } = runnerLine(provider, runner);

            return (
              <li key={runner.key} className="contents">
                <span className="truncate">{name}</span>
                <span className="text-right whitespace-nowrap text-muted-foreground">
                  {size ?? ""}
                </span>
              </li>
            );
          })}
        </ul>
      </HoverCardContent>
    </HoverCard>
  );
}
