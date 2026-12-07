// One comment on a pull request that lists its failing tests, posted by the main App once a run on
// it fails a test and edited as later runs finish: new failures are added, fixed ones move to a
// struck-through list, and it says when everything passes. Green pull requests never get one.
// It needs Pull requests write; installations that haven't granted it are skipped. A repo turns
// it off with `comments: { failing-tests: false }` in kinhin-relay.yml.

import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import { and, eq } from "drizzle-orm";
import { type Db, createDb, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { attemptJobs, jobAnnotationList, jobLogTail } from "../github/actions-api.ts";
import { GitHubAccessError } from "../github/github-api.ts";
import { appInstallationToken, rateLimits } from "../github/github-app.ts";
import { openPullRequestFrom, writeIssueComment } from "../github/repos-api.ts";
import { FAILED_CONCLUSIONS } from "../ingest/job-counts.ts";
import { log } from "../log.ts";
import { jobUrl } from "../reports/run-job.ts";
import {
  type FailingTest,
  type WorkflowFailures,
  failedTests,
  failingTestsComment,
  fixedTests,
  isNewerRun,
} from "./failing-tests.ts";
import { loadRepoConfig } from "./repo-config.ts";

type RunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

// Failed jobs read per run, each an annotations request and, when those name no test, a log.
const MAX_JOBS = 10;
const TAIL_BYTES = 256 * 1024;

// Of the installation's hourly API calls, the share these reads leave for routing.
const RESERVE = 0.2;

// Installations that refused a comment lately (no Pull requests write), so their failed runs
// don't spend calls reading logs for a comment that can't be posted.
const REFUSED_MS = 60 * 60_000;
const refusedUntil = new Map<number, number>();

const failures = schema.pullRequestTestFailures;
const comments = schema.pullRequestTestComment;

/** The failing tests of a run's failed jobs, read from GitHub. */
async function readFailingTests(token: string, repo: string, run: RunMessage["run"]) {
  const jobs = await attemptJobs(token, repo, run.id, run.runAttempt);
  const failed = jobs.filter((job) => FAILED_CONCLUSIONS.includes(job.conclusion ?? ""));

  const read = await Promise.all(
    failed.slice(0, MAX_JOBS).map(async (job): Promise<FailingTest[]> => {
      const annotations = await jobAnnotationList(token, repo, job.id).catch(() => []);

      const names = await failedTests(annotations, () =>
        jobLogTail(token, repo, job.id, TAIL_BYTES).catch(() => null),
      );

      const url = jobUrl(repo, run.id, job.id);

      return names.map((name) => ({ name, job: job.name, url }));
    }),
  );

  return read.flat();
}

/** Keep the comment on a pull request current after one of its runs finished. Never throws. */
export async function updateFailingTestsComment(env: Env, message: RunMessage) {
  const { run, installationId } = message;

  if (message.action !== "completed" || !installationId || !run.headSha) return;
  const fork = run.pullRequestNumber ? null : forkHead(message);

  if (!run.pullRequestNumber && !fork) return;

  if ((refusedUntil.get(installationId) ?? 0) > Date.now()) return;
  let pullRequest = run.pullRequestNumber;

  try {
    if (fork) {
      const token = await appInstallationToken(env, installationId);
      pullRequest = await openPullRequestFrom(
        token,
        message.repository.fullName,
        fork.owner,
        fork.branch,
      );
    }

    if (!pullRequest) return;
    await update(env, createDb(env.DB), message, installationId, pullRequest);
  } catch (error) {
    // Before the migration runs there's nowhere to keep state: wait for it quietly.
    if (isMissingTable(error)) return;
    log.warn("checks.failing_tests_failed", "failing tests comment not updated", {
      repo: message.repository.fullName,
      pullRequest,
      error: String(error),
    });
  }
}

/**
 * Where a run on a pull request from a fork came from, or null for any other run. GitHub sends
 * those runs without the pull request's number.
 */
function forkHead({ run, repository }: RunMessage) {
  const { event, headOwner, headBranch } = run;

  if (event !== "pull_request" || !headOwner || !headBranch) return null;

  return headOwner === repository.fullName.split("/")[0]
    ? null
    : { owner: headOwner, branch: headBranch };
}

async function update(
  env: Env,
  db: Db,
  { run, repository }: RunMessage,
  installationId: number,
  pullRequest: number,
) {
  const repo = repository.fullName;

  const onPullRequest = (table: typeof failures | typeof comments) =>
    and(eq(table.repositoryId, repository.id), eq(table.pullRequestNumber, pullRequest));

  const [rows, [comment]] = await Promise.all([
    db.select().from(failures).where(onPullRequest(failures)),
    db.select().from(comments).where(onPullRequest(comments)),
  ]);

  // Someone deleted the comment: leave this pull request alone.
  if (comment?.dismissedAt) return;
  const workflow = String(run.workflowId ?? run.workflowName ?? "");
  const previous = rows.find((row) => row.workflow === workflow) ?? null;

  // A delivery that arrives after a newer run of the same workflow says nothing new.
  if (previous && !isNewerRun({ runId: run.id, runAttempt: run.runAttempt }, previous)) return;
  const failed = FAILED_CONCLUSIONS.includes(run.conclusion ?? "");

  // Nothing has failed on this pull request yet, and this run didn't either.
  if (!rows.length && !failed) return;

  const token = await appInstallationToken(env, installationId);
  let failing: FailingTest[] = [];

  if (failed) {
    // Before any comment is up, a repo that turned it off costs no more reads.
    if (!comment?.commentId) {
      const config = await loadRepoConfig(token, repo);

      if (config.kind === "config" && !config.failingTestsComment) return;
    }

    const { core } = await rateLimits(token);

    if (core && core.remaining < core.limit * RESERVE) return;
    failing = await readFailingTests(token, repo, run);
  }

  // A failure that names no test (a build or lint step) doesn't start a comment.
  if (!rows.length && !failing.length) return;

  const row = {
    installationId,
    repositoryId: repository.id,
    pullRequestNumber: pullRequest,
    workflow,
    headSha: run.headSha,
    runId: run.id,
    runAttempt: run.runAttempt,
    failing,
    fixed: fixedTests(previous, failing),
  };

  await db
    .insert(failures)
    .values(row)
    .onConflictDoUpdate({
      target: [failures.repositoryId, failures.pullRequestNumber, failures.workflow],
      set: { ...row, updatedAt: new Date() },
    });

  const workflows: WorkflowFailures[] = [
    ...rows.filter((other) => other.workflow !== workflow),
    row,
  ];

  const commentId = comment?.commentId ?? null;

  // Only a failing test starts a comment: one that would open with "All tests pass" waits.
  if (!commentId && !workflows.some((w) => w.failing.length)) return;
  const body = failingTestsComment(workflows);

  if (!body || body === comment?.body) return;
  const target = { installationId, repositoryId: repository.id, repo, pullRequest };
  await writeComment(db, target, { token, commentId, body });
}

/** Post the comment, or edit the one already there, and remember it. */
async function writeComment(
  db: Db,
  target: { installationId: number; repositoryId: number; repo: string; pullRequest: number },
  { token, commentId, body }: { token: string; commentId: number | null; body: string },
) {
  let values: Partial<typeof comments.$inferInsert>;

  try {
    const id = await writeIssueComment(
      token,
      target.repo,
      commentId ? { commentId } : { issue: target.pullRequest },
      body,
    );

    values = { commentId: id, body, dismissedAt: null };
  } catch (error) {
    if (!(error instanceof GitHubAccessError)) throw error;

    if (error.status === 403) {
      refusedUntil.set(target.installationId, Date.now() + REFUSED_MS);
      log.info("checks.failing_tests_comment", "failing tests comment refused", {
        repo: target.repo,
        pullRequest: target.pullRequest,
        result: "no_permission",
      });

      return;
    }

    // Someone deleted it: leave the pull request alone from now on.
    values = { dismissedAt: new Date() };
  }

  await db
    .insert(comments)
    .values({
      installationId: target.installationId,
      repositoryId: target.repositoryId,
      pullRequestNumber: target.pullRequest,
      ...values,
    })
    .onConflictDoUpdate({
      target: [comments.repositoryId, comments.pullRequestNumber],
      set: { ...values, updatedAt: new Date() },
    });
  log.info("checks.failing_tests_comment", "failing tests comment written", {
    repo: target.repo,
    pullRequest: target.pullRequest,
    result: values.dismissedAt ? "dismissed" : commentId ? "edited" : "posted",
  });
}

/** Forgets which installations refused a comment, for tests. */
export function forgetRefusedComments() {
  refusedUntil.clear();
}
