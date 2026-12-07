// Coding agents a workflow run can come from. The API labels a run with one when it's stored, from
// the GitHub account that started it or a trailer in its head commit's message, and at read time
// from its branch name (apps/api/src/reports/run-filters.ts).

export type AgentId = "claude" | "codex" | "copilot" | "cursor" | "devin" | "jules" | "aider";

export interface Agent {
  id: AgentId;
  name: string;
  /** GitHub logins the agent pushes or opens pull requests as, lowercased. */
  logins: readonly string[];
  /** What its commits carry in their message: a co-author trailer or a "generated with" line. */
  trailers: readonly RegExp[];
  /** Branch names it creates start with one of these. */
  branchPrefixes: readonly string[];
}

const coAuthor = (name: string) => new RegExp(`^co-authored-by:\\s*${name}\\b`, "im");

export const AGENTS: readonly Agent[] = [
  {
    id: "claude",
    name: "Claude",
    logins: ["claude[bot]"],
    trailers: [coAuthor("claude"), /generated with \[?claude code/i],
    branchPrefixes: ["claude/"],
  },
  {
    id: "codex",
    name: "Codex",
    logins: ["chatgpt-codex-connector[bot]"],
    trailers: [coAuthor("codex")],
    branchPrefixes: ["codex/"],
  },
  {
    id: "copilot",
    name: "Copilot",
    logins: ["copilot", "copilot-swe-agent[bot]"],
    trailers: [coAuthor("copilot")],
    branchPrefixes: ["copilot/"],
  },
  {
    id: "cursor",
    name: "Cursor",
    logins: ["cursor[bot]", "cursor-agent[bot]"],
    trailers: [coAuthor("cursor")],
    branchPrefixes: ["cursor/"],
  },
  {
    id: "devin",
    name: "Devin",
    logins: ["devin-ai-integration[bot]"],
    trailers: [coAuthor("devin")],
    branchPrefixes: ["devin/"],
  },
  {
    id: "jules",
    name: "Jules",
    logins: ["google-labs-jules[bot]"],
    trailers: [coAuthor("jules")],
    branchPrefixes: [],
  },
  {
    id: "aider",
    name: "Aider",
    logins: [],
    trailers: [coAuthor("aider"), /^aider:/im],
    branchPrefixes: [],
  },
];

const BY_ID = new Map(AGENTS.map((agent) => [agent.id, agent]));

export const agentById = (id: string): Agent | undefined => BY_ID.get(id as AgentId);

/** An agent's name, or its id when it's none we know. */
export const agentName = (id: string) => agentById(id)?.name ?? id;

/**
 * The agents a run came from by what it says outright: the account that started it, then its head
 * commit's message, which can name more than one (a co-author trailer each). Empty when neither
 * names one.
 */
export function explicitAgents(
  logins: readonly (string | null | undefined)[],
  message: string | null | undefined,
): AgentId[] {
  const lower = logins.flatMap((login) => (login ? [login.toLowerCase()] : []));
  const byLogin = AGENTS.filter((agent) => agent.logins.some((login) => lower.includes(login)));

  const byTrailer = message
    ? AGENTS.filter((agent) => agent.trailers.some((trailer) => trailer.test(message)))
    : [];

  return [...new Set([...byLogin, ...byTrailer].map((agent) => agent.id))];
}

// workflow_run.agent holds a run's agents comma-separated, the one that started it first.

/** The agents as workflow_run.agent stores them: null for none. */
export const agentColumn = (ids: readonly AgentId[]) => (ids.length ? ids.join(",") : null);

/** The agents a stored workflow_run.agent names, known ones only. */
export const storedAgents = (stored: string | null | undefined): AgentId[] =>
  stored ? (stored.split(",").filter((id) => agentById(id)) as AgentId[]) : [];

/** The agent a branch name suggests, which is only a guess: people can name branches anything. */
export function branchAgent(branch: string | null | undefined): AgentId | null {
  if (!branch) return null;
  const lower = branch.toLowerCase();

  return (
    AGENTS.find((agent) => agent.branchPrefixes.some((prefix) => lower.startsWith(prefix)))?.id ??
    null
  );
}

/**
 * A run's agent: `likely` when only its branch name points to it. `others` are more agents its
 * commit names as co-authors, left out when there are none.
 */
export type RunAgent = { id: AgentId; likely: boolean; others?: AgentId[] };

export function runAgent(
  stored: string | null | undefined,
  branch: string | null | undefined,
): RunAgent | null {
  const [id, ...others] = storedAgents(stored);

  if (id) return others.length ? { id, likely: false, others } : { id, likely: false };
  const guess = branchAgent(branch);

  return guess ? { id: guess, likely: true } : null;
}

/** Every agent a run names, its first one first. */
export const agentIds = (agent: RunAgent | null): AgentId[] =>
  agent ? [agent.id, ...(agent.others ?? [])] : [];

/**
 * Several runs' agents as one, as for a pull request's runs: every agent they name, else the first
 * one a branch name suggests.
 */
export function mergeAgents(agents: Iterable<RunAgent | null>): RunAgent | null {
  const ids = new Set<AgentId>();
  let guess: RunAgent | null = null;

  for (const agent of agents) {
    if (agent?.likely) guess ??= agent;
    else for (const id of agentIds(agent)) ids.add(id);
  }

  const [id, ...others] = ids;

  if (!id) return guess;

  return others.length ? { id, likely: false, others } : { id, likely: false };
}

/** Whether a GitHub login is one an agent pushes or opens pull requests as. */
export const isAgentLogin = (login: string) =>
  AGENTS.some((agent) => agent.logins.includes(login.toLowerCase()));

/** Whether a login is a person's: not a bot's or an agent's account. */
export const isPersonLogin = (login: string | null | undefined): login is string =>
  !!login && !login.endsWith("[bot]") && !isAgentLogin(login);
