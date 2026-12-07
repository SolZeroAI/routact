import {
  type AgentId,
  agentIds,
  agentName,
  isAgentLogin,
  type RunAgent,
} from "@kinhin-relay/api-types";
import { GitCommitHorizontalIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/workspace-menu";
import { cn } from "@/lib/utils";

/** A commit's short sha, as GitHub shows it. */
export const shortSha = (sha: string) => sha.slice(0, 7);

/** A GitHub account's small avatar and its name, the login unless `name` is given. */
export function GithubUser({
  login,
  name = login,
  nameClassName,
}: {
  login: string;
  name?: string;
  nameClassName?: string;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <UserAvatar
        user={{ name, image: githubAvatar(login) }}
        className="size-4 border-0 text-[8px]"
      />
      <span className={cn("truncate", nameClassName)}>{name}</span>
    </span>
  );
}

const githubAvatar = (login: string) =>
  `https://github.com/${encodeURIComponent(login)}.png?size=32`;

// Each agent's mark: short initials on a quiet tint, so two agents in a pile tell apart.
const AGENT_MARK: Record<AgentId, { initials: string; className: string }> = {
  claude: {
    initials: "C",
    className: "bg-[#ead9cf] text-[#7a3e22] dark:bg-[#3a2a22] dark:text-[#e9b597]",
  },
  codex: {
    initials: "Cx",
    className: "bg-[#dbe4e0] text-[#2c4a3f] dark:bg-[#22302b] dark:text-[#a8cbbd]",
  },
  copilot: {
    initials: "Co",
    className: "bg-[#dfe0ea] text-[#34375a] dark:bg-[#262838] dark:text-[#b5b8dc]",
  },
  cursor: {
    initials: "Cu",
    className: "bg-[#e4e4e4] text-[#333] dark:bg-[#2a2a2a] dark:text-[#ccc]",
  },
  devin: {
    initials: "D",
    className: "bg-[#dde6ee] text-[#2b4458] dark:bg-[#1f2b35] dark:text-[#a9c3d8]",
  },
  jules: {
    initials: "J",
    className: "bg-[#e6def0] text-[#4a3566] dark:bg-[#2c2338] dark:text-[#c9b6e3]",
  },
  aider: {
    initials: "A",
    className: "bg-[#e9e6d6] text-[#4f4a26] dark:bg-[#2d2b1d] dark:text-[#d4cd9c]",
  },
};

const AVATAR = "size-4 shrink-0 rounded-full text-[8px]";

/** A coding agent's small mark, dashed when only a branch name suggests it. */
function AgentAvatar({ id, likely, z }: { id: AgentId; likely: boolean; z?: number }) {
  const mark = AGENT_MARK[id];

  return (
    <span
      aria-hidden
      style={z === undefined ? undefined : { zIndex: z }}
      className={cn(
        AVATAR,
        "relative grid place-items-center leading-none font-semibold",
        likely
          ? "border border-dashed border-muted-foreground bg-card text-muted-foreground"
          : mark.className,
      )}
    >
      {mark.initials}
    </span>
  );
}

/** A person's small avatar from GitHub. */
const PersonAvatar = ({ login, className }: { login: string; className?: string }) => (
  <UserAvatar
    user={{ name: login, image: githubAvatar(login) }}
    className={cn(AVATAR, "border-0", className)}
  />
);

/** One line of a byline's hover: an avatar, a name and what they did. */
const TipLine = ({ avatar, name, role }: { avatar: ReactNode; name: string; role: string }) => (
  <span className="flex items-center gap-2">
    {avatar}
    {name}
    <span className="ml-auto pl-4 opacity-70">{role}</span>
  </span>
);

/**
 * Who made a run or pull request: the person's avatar with any coding agents tucked behind it, and
 * the person's name. Hovering lists each. With only agents (an agent's own account started it, or
 * no person is known), the agents and the first one's name.
 */
export function Byline({
  login,
  agent,
  nameClassName,
}: {
  login: string | null;
  agent?: RunAgent | null;
  nameClassName?: string;
}) {
  const agents = agentIds(agent ?? null);
  const person = login && !(agents.length && isAgentLogin(login)) ? login : null;

  if (!agents.length)
    return person ? <GithubUser login={person} nameClassName={nameClassName} /> : null;
  const likely = agent?.likely ?? false;
  const role = likely ? "Likely, from its branch name" : person ? "Co-author" : "Author";
  const name = person ?? agentName(agents[0]!);

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className="flex shrink-0 items-center [&>*]:ring-[1.5px] [&>*]:ring-card [&>*+*]:-ml-1">
              {person && <PersonAvatar login={person} className="relative z-10" />}
              {/* Each one over the next, the person over them all. */}
              {agents.map((id, i) => (
                <AgentAvatar key={id} id={id} likely={likely} z={agents.length - i} />
              ))}
            </span>
            <span className={cn("truncate", nameClassName)}>{name}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent className="grid min-w-44 gap-1 py-2">
          {person && (
            <TipLine avatar={<PersonAvatar login={person} />} name={person} role="Author" />
          )}
          {agents.map((id) => (
            <TipLine
              key={id}
              avatar={<AgentAvatar id={id} likely={likely} />}
              name={agentName(id)}
              role={role}
            />
          ))}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * Who started a run, with any coding agents behind it, and its short commit, under a run or job's
 * name. With `repository`, the commit links to GitHub, for places that aren't already inside a
 * link. Nothing for runs from before either was stored.
 */
export function CommitBy({
  actor,
  agent,
  sha,
  repository,
  className,
}: {
  actor: string | null;
  /** The coding agents behind the commit, tucked behind who started it. */
  agent?: RunAgent | null;
  sha: string | null;
  repository?: string;
  className?: string;
}) {
  if (!actor && !agent && !sha) return null;

  const commit = sha && (
    <>
      <GitCommitHorizontalIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="font-mono">{shortSha(sha)}</span>
    </>
  );

  return (
    <span className={cn("inline-flex min-w-0 items-center gap-x-2.5", className)}>
      <Byline login={actor} agent={agent} />
      {commit &&
        (repository ? (
          <a
            href={`https://github.com/${repository}/commit/${sha}`}
            target="_blank"
            rel="noreferrer"
            title="Open the commit on GitHub"
            className="inline-flex shrink-0 items-center gap-1 underline-offset-4 hover:text-foreground hover:underline"
          >
            {commit}
          </a>
        ) : (
          <span className="inline-flex shrink-0 items-center gap-1">{commit}</span>
        ))}
    </span>
  );
}
