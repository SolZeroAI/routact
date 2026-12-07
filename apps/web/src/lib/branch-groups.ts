/** Runs or jobs from one branch, which a pull request names when one of its runs came from one. */
export type BranchGroup<Item> = {
  key: string;
  repository: string;
  branch: string | null;
  pullRequest: { number: number; title: string | null } | null;
  /** The repository's default branch, as GitHub named it on the group's runs. */
  isDefault: boolean;
  items: Item[];
};

type Groupable = {
  repositoryId: number;
  repository: string;
  branch: string | null;
  pullRequest: number | null;
  /** A PR run's title is the PR's; a push's is its commit message. */
  title: string | null;
  sha: string | null;
  /** The repository's default branch when the run was stored. Null when unknown. */
  defaultBranch?: string | null;
};

/**
 * Runs or jobs grouped by repository and branch, so a pull request's pushes and PR runs land
 * together. Groups come in the order of their first item, and hold their items by commit, newest
 * first, keeping the items' order within a commit. An item with no known branch is a group of its
 * own.
 */
export function groupByBranch<Item extends Groupable>(items: Item[]): BranchGroup<Item>[] {
  const groups = new Map<string, BranchGroup<Item>>();
  items.forEach((item, index) => {
    const key = item.branch === null ? `solo:${index}` : `${item.repositoryId}:${item.branch}`;
    let group = groups.get(key);

    if (!group) {
      group = {
        key,
        repository: item.repository,
        branch: item.branch,
        pullRequest: null,
        isDefault: false,
        items: [],
      };
      groups.set(key, group);
    }

    // Only a PR run names the pull request.
    if (!group.pullRequest && item.pullRequest !== null) {
      group.pullRequest = { number: item.pullRequest, title: item.title };
    }

    if (item.branch !== null && item.branch === item.defaultBranch) group.isDefault = true;
    group.items.push(item);
  });

  // A group's commits newest first, each commit's items together, so back-to-back pushes read apart.
  for (const group of groups.values()) {
    const order = new Map<string | null, number>();

    for (const item of group.items) if (!order.has(item.sha)) order.set(item.sha, order.size);
    group.items.sort((a, b) => order.get(a.sha)! - order.get(b.sha)!);
  }

  return [...groups.values()];
}

/** A repository's default branch, unless a pull request came from it. */
export const isDefaultBranch = (group: BranchGroup<unknown>) =>
  group.isDefault && group.pullRequest === null;

/** The groups with the default branch first, since a busy one would otherwise push PRs around. */
export function pinDefaultBranch<Group extends BranchGroup<unknown>>(groups: Group[]): Group[] {
  const pinned: Group[] = [];
  const rest: Group[] = [];

  for (const group of groups) (isDefaultBranch(group) ? pinned : rest).push(group);

  return [...pinned, ...rest];
}
