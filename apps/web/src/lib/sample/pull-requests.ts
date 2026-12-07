// CI minutes per pull request for the dev preview (lib/sample/answers.ts).
import {
  parsePullRequestSort,
  PULL_REQUEST_PAGE,
  type PullRequestMinutes,
  pullRequestPage,
  type PullRequestReport,
  runAgent,
  parseRunFilters,
  agentMatches,
} from "@kinhin-relay/api-types";
import { DAY_MS } from "@/lib/job-times";
import { seededRandom } from "./shared";

const TITLES = [
  "Add retry budget to the router",
  "Cache pnpm store between jobs",
  "Fix flaky checkout test",
  "Split e2e suite into shards",
  "Bump TypeScript to 7.1",
  "Show queue wait on provider pages",
  "Move billing poll to its own queue",
  "docs: explain runner groups",
  "Drop Node 22 from the matrix",
  "Speed up Docker layer cache",
  "Rename workspace settings tabs",
  "Add Windows build to release",
];

const REPOS = ["acme/app", "acme/api", "acme/site"];

/** Example pull requests over a window, epoch ms, asked for as the API is (repo, sort, offset, limit). */
export function samplePullRequests(
  { from, to }: { from: number; to: number },
  query: URLSearchParams,
): PullRequestReport {
  const days = Math.max(1, Math.round((to - from) / DAY_MS));
  const random = seededRandom(days + 7);
  const count = Math.max(3, Math.round(days * 2.4));

  const pullRequests: PullRequestMinutes[] = Array.from({ length: count }, (_, i) => {
    const repository = REPOS[i % 7 === 0 ? 2 : i % 3 === 0 ? 1 : 0]!;
    const commits = 1 + Math.floor(random() ** 2 * 9);
    const perCommit = repository === "acme/site" ? 3 + random() * 4 : 12 + random() * 30;
    const minutes = tenths(commits * perCommit);
    // Newer pull requests have higher numbers; most of the older ones have merged.
    const openedAt = from + ((count - i) / count) * (to - from) - random() * DAY_MS;
    const mergedAt = random() < 0.7 ? Math.min(to, openedAt + random() * 3 * DAY_MS) : null;

    return {
      repository,
      number: 900 - i,
      title: TITLES[i % TITLES.length]!,
      minutes,
      rerunMinutes: random() < 0.3 ? tenths(minutes * random() * 0.4) : 0,
      cost: Math.round(Math.ceil(minutes * 1.15) * 6) / 1000,
      commits,
      openedAt,
      mergedAt,
      closedAt: mergedAt,
      firstRunAt: Math.max(from, openedAt),
      author: i % 4 === 3 ? "hubot" : "octocat",
      // Some from coding agents, a few with two, and one only by its branch name.
      agent: runAgent(
        i % 5 === 0 ? "claude,codex" : i % 3 === 0 ? "claude" : null,
        i % 7 === 2 ? "copilot/x" : null,
      ),
      // Older ones from before sizes were kept have none; one merges into a release branch.
      size:
        i % 9 === 8
          ? null
          : {
              additions: Math.round(commits * (20 + random() * 120)),
              deletions: Math.round(commits * random() * 60),
              files: 1 + Math.floor(commits * random() * 4),
            },
      base: i % 11 === 4 ? "release/2.4" : null,
    };
  });

  const repo = query.get("repo");
  const { agent } = parseRunFilters(Object.fromEntries(query));
  const keep = (row: { repository: string }) => !repo || row.repository === repo;
  const outside = REPOS.map((repository, i) => ({ repository, minutes: days * (40 - i * 12) }));
  const shown = pullRequests.filter((pr) => keep(pr) && (!agent || agentMatches(agent, pr.agent)));

  return {
    ...pullRequestPage(shown, outside.filter(keep), {
      sort: parsePullRequestSort(query.get("sort")),
      offset: Number(query.get("offset")) || 0,
      limit: Number(query.get("limit")) || PULL_REQUEST_PAGE,
    }),
    repositories: REPOS,
  };
}

const tenths = (value: number) => Math.round(value * 10) / 10;
