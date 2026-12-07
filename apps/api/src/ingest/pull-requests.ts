// When each pull request opened, merged and closed, who opened it, its branches and size, from the
// main App's pull_request deliveries (opened, reopened, synchronize, edited and closed all carry
// them), for the Usage page's Pull requests table (src/reports/pull-request-minutes.ts).
import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import { sql } from "drizzle-orm";
import { type Db, isMissingColumn, isMissingTable, schema } from "../db/index.ts";
import { findInstallation } from "../github/installations.ts";
import { parseDate } from "./jobs.ts";

const table = schema.pullRequest;

type PullRequestMessage = Extract<WebhookMessage, { event: "pull_request" }>;

/** Stores the pull request's row. False when its installation isn't one Kinhin Relay knows. */
export async function recordPullRequest(db: Db, message: PullRequestMessage): Promise<boolean> {
  const { installationId, repository, pullRequest, receivedAt } = message;

  if (!installationId || !(await findInstallation(db, installationId))) return false;

  const values = {
    installationId,
    repositoryFullName: repository.fullName,
    openedAt: parseDate(pullRequest.openedAt),
    mergedAt: parseDate(pullRequest.mergedAt),
    closedAt: parseDate(pullRequest.closedAt),
    githubUpdatedAt: parseDate(pullRequest.updatedAt) ?? new Date(receivedAt),
  };

  // Undefined in a message queued before they were read, which leaves what's stored.
  const details = {
    authorLogin: pullRequest.author,
    assigneeLogin: pullRequest.assignee,
    headRef: pullRequest.headRef,
    baseRef: pullRequest.baseRef,
    additions: pullRequest.additions,
    deletions: pullRequest.deletions,
    changedFiles: pullRequest.changedFiles,
  };

  const upsert = (row: typeof values & Partial<typeof details>) =>
    db
      .insert(table)
      .values({ repositoryId: repository.id, number: pullRequest.number, ...row })
      .onConflictDoUpdate({
        target: [table.repositoryId, table.number],
        set: { ...row, updatedAt: new Date() },
        setWhere: sql`excluded.github_updated_at >= ${table.githubUpdatedAt}`,
      });

  try {
    await upsert({ ...values, ...details }).catch((error) => {
      // Deployed ahead of the migration that adds the details: the dates still go in.
      if (isMissingColumn(error)) return upsert(values);
      throw error;
    });
  } catch (error) {
    // Deployed ahead of its migration: the dates are a nicety, so the delivery's checks go on.
    if (isMissingTable(error)) return false;
    throw error;
  }

  return true;
}
