// The queue message for one verified GitHub delivery. The ingress Worker builds it and the API
// Worker's queue consumer reads it.
//
// It carries only the fields Kinhin Relay acts on, never the raw payload: a Cloudflare Queues
// message is capped at 128 KB, and GitHub payloads can be much larger. Add a field here when the
// consumer needs it.

export interface WorkflowJob {
  id: number;
  runId: number;
  runAttempt: number;
  name: string;
  workflowName: string | null;
  status: string;
  conclusion: string | null;
  labels: string[];
  headBranch: string | null;
  headSha: string;
  runnerName: string | null;
  // GitHub's id for the runner that took the job, or null before one did. Absent on messages from
  // an ingress that predates it.
  runnerId?: number | null;
  createdAt: string;
  // Absent on messages from an ingress that predates them.
  startedAt?: string | null;
  completedAt?: string | null;
  // The runner's group once one took the job. GitHub-hosted runners report "GitHub Actions".
  runnerGroupName?: string | null;
  // Whether any of the job's own steps started, past GitHub's "Set up job". False when the job
  // ended in setup (its runner never got going); null when GitHub sent no steps.
  ranSteps?: boolean | null;
  // The job's steps, on `completed` only, for trace export (apps/api/src/telemetry). Absent on
  // other actions and from an ingress that predates them.
  steps?: JobStep[];
}

export interface JobStep {
  name: string;
  number: number;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

// A workflow run (one attempt), for the Runs page: what started it and how it ended. Every action
// (requested, completed) carries the whole run, so the newest `updatedAt` wins. The ingress drops
// `in_progress`.
export interface WorkflowRun {
  id: number;
  runAttempt: number;
  workflowName: string | null;
  // The workflow's id and file path (.github/workflows/ci.yml).
  workflowId: number | null;
  workflowPath: string | null;
  // The repo's default branch.
  defaultBranch: string | null;
  // The commit or PR title GitHub shows for the run.
  displayTitle: string | null;
  // What triggered it: push, pull_request, schedule, workflow_dispatch, and so on.
  event: string;
  // Who started this attempt (the re-runner on a re-run), else who started the run.
  actorLogin: string | null;
  // Who started the run (`actor`) and this attempt (`triggering_actor`), by GitHub account id.
  startedBy: { id: number | null; login: string } | null;
  triggeredBy: { id: number | null; login: string } | null;
  headBranch: string | null;
  // Who owns the repo the head branch is on: a fork's owner for a pull request from a fork,
  // whose run lists no pull request. Absent from messages queued before it was added.
  headOwner?: string | null;
  headSha: string;
  // The first open pull request for the head commit, if any (never one from a fork).
  pullRequestNumber: number | null;
  // The head commit's message, to spot a coding agent's trailer. Read, never stored.
  headCommitMessage: string | null;
  status: string;
  conclusion: string | null;
  htmlUrl: string | null;
  runStartedAt: string | null;
  updatedAt: string;
}

// A pull request whose title or head commit changed, for the App's PR title check run.
export interface PullRequest {
  number: number;
  title: string;
  // The description, "" when it has none.
  body: string;
  headSha: string;
  // For an `edited` action, the fields that changed, as GitHub names them ("title", "body").
  // Null for other actions.
  changed: string[] | null;
  // When it opened, merged and closed, and GitHub's updated_at, as ISO strings (null when not).
  openedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  updatedAt: string | null;
  // Read from deliveries since #1014, so optional: messages queued before then lack them.
  // The login of the account that opened it, and of its first assignee (who asked, when an agent's
  // account opened it).
  author?: string | null;
  assignee?: string | null;
  // Its branch and the branch it merges into.
  headRef?: string | null;
  baseRef?: string | null;
  // Its size when delivered: lines added and deleted, and files changed.
  additions?: number | null;
  deletions?: number | null;
  changedFiles?: number | null;
}

export interface InstallationRepo {
  id: number;
  fullName: string;
  private: boolean;
}

// The installation as GitHub describes it on installation events, so the consumer can keep each
// connected org's status current (account, suspension, which repos the App sees).
export interface InstallationSummary {
  id: number;
  account: { id: number; login: string; type: string } | null;
  repositorySelection: "all" | "selected";
  suspendedAt: string | null;
  // What the account granted, by GitHub's permission name ("pull_requests": "write"). Null when
  // the event didn't say, and absent from messages queued before it was added.
  permissions?: Record<string, string> | null;
}

// Which GitHub App the delivery came from. Absent means the main Kinhin Relay App; "checks" is the
// separate, opt-in Kinhin Relay Checks App (lint check runs) and "spend" the opt-in Kinhin Relay
// Spend App (org billing). Each posts to its own webhook path.
export type WebhookApp = "checks" | "spend";

// A check suite GitHub asks an App to run, on a push or a "Re-run all checks" click.
export interface CheckSuite {
  id: number;
  headSha: string;
  headBranch: string | null;
  // Open pull requests whose head is this commit, by number. Empty for forks and plain pushes.
  pullRequests: number[];
}

interface Base {
  app?: WebhookApp;
  // X-GitHub-Delivery. Unique per delivery; a manual redelivery reuses it.
  deliveryId: string;
  action: string | null;
  installationId: number | null;
  // When the ingress Worker accepted the delivery, so the consumer can tell how long it waited.
  receivedAt: string;
}

export type WebhookMessage =
  | (Base & {
      event: "workflow_job";
      repository: { id: number; fullName: string };
      job: WorkflowJob;
    })
  | (Base & {
      event: "workflow_run";
      repository: { id: number; fullName: string };
      run: WorkflowRun;
    })
  | (Base & {
      event: "installation";
      installation: InstallationSummary | null;
      repositories: InstallationRepo[];
      // The GitHub user who acted: on `created`, whoever installed the App (its workspace's owner).
      senderId?: number | null;
    })
  | (Base & {
      event: "installation_repositories";
      installation: InstallationSummary | null;
      added: InstallationRepo[];
      removed: InstallationRepo[];
    })
  // A repo the installation can see was created, renamed, made public or private, transferred,
  // deleted, and so on. For "All repositories" installs it is the only event that reports new repos.
  | (Base & { event: "repository"; repository: InstallationRepo })
  | (Base & {
      event: "pull_request";
      repository: { id: number; fullName: string };
      pullRequest: PullRequest;
    })
  | (Base & {
      event: "check_suite";
      repository: { id: number; fullName: string };
      checkSuite: CheckSuite;
    })
  // Someone revoked the App's authorization to act as them (GitHub › Settings › Applications), so
  // their sign-in tokens stop working. GitHub sends it to every App whatever it subscribes to; it
  // has no installation. The only action is `revoked`.
  | (Base & { event: "github_app_authorization"; senderId: number });

// The pull_request actions that give a PR a new title, description or head commit, and `closed`,
// which says whether and when it merged. `edited` counts only when the title or description
// changed (not the base branch).
const PULL_REQUEST_ACTIONS = new Set(["opened", "reopened", "synchronize", "edited", "closed"]);

// The check_suite actions that ask the App to run its checks. `completed` is only a report.
const CHECK_SUITE_ACTIONS = new Set(["requested", "rerequested"]);

// Delivery → queue message, or null when Kinhin Relay doesn't act on this event (or the payload is
// missing what it needs). Never throws.
export function toWebhookMessage(
  event: string,
  deliveryId: string,
  payload: unknown,
  receivedAt = new Date().toISOString(),
): WebhookMessage | null {
  if (!isRecord(payload)) return null;

  const base: Base = {
    deliveryId,
    action: typeof payload.action === "string" ? payload.action : null,
    installationId:
      isRecord(payload.installation) && typeof payload.installation.id === "number"
        ? payload.installation.id
        : null,
    receivedAt,
  };

  switch (event) {
    case "workflow_job": {
      const job = payload.workflow_job;
      const repo = payload.repository;

      if (
        !isRecord(job) ||
        !isRecord(repo) ||
        typeof job.id !== "number" ||
        typeof repo.full_name !== "string"
      )
        return null;

      const labels = Array.isArray(job.labels)
        ? job.labels.filter((label): label is string => typeof label === "string")
        : [];

      if (skippedElsewhere(job, labels)) return null;

      return {
        ...base,
        event,
        repository: { id: Number(repo.id), fullName: repo.full_name },
        job: {
          id: job.id,
          runId: Number(job.run_id),
          runAttempt: Number(job.run_attempt ?? 1),
          name: String(job.name ?? ""),
          workflowName: stringOrNull(job.workflow_name),
          status: String(job.status ?? ""),
          conclusion: stringOrNull(job.conclusion),
          labels,
          headBranch: stringOrNull(job.head_branch),
          headSha: String(job.head_sha ?? ""),
          // GitHub sends "" for both when a job ended before any runner took it (cancelled while
          // queued): no runner, not one named "".
          runnerName: stringOrNull(job.runner_name) || null,
          runnerId: typeof job.runner_id === "number" && job.runner_id > 0 ? job.runner_id : null,
          runnerGroupName: stringOrNull(job.runner_group_name) || null,
          createdAt: String(job.created_at ?? ""),
          // GitHub sets started_at before any runner takes the job, so a job still waiting for a
          // busy runner would read as running. It has started once a runner has it.
          startedAt: job.runner_name ? stringOrNull(job.started_at) : null,
          completedAt: stringOrNull(job.completed_at),
          ranSteps: ranSteps(job.steps),
          ...(job.status === "completed" && { steps: jobSteps(job.steps) }),
        },
      };
    }

    case "workflow_run": {
      const run = payload.workflow_run;
      const repo = payload.repository;

      // `in_progress` only says the run started, which its jobs say too (the Runs page reads it from
      // them), and GitHub sends it more than once per run.
      if (base.action === "in_progress") return null;

      if (
        !isRecord(run) ||
        !isRecord(repo) ||
        typeof run.id !== "number" ||
        typeof repo.full_name !== "string"
      )
        return null;
      const actor = isRecord(run.triggering_actor) ? run.triggering_actor : run.actor;

      const pullRequests = Array.isArray(run.pull_requests)
        ? run.pull_requests.filter(isRecord)
        : [];

      return {
        ...base,
        event,
        repository: { id: Number(repo.id), fullName: repo.full_name },
        run: {
          id: run.id,
          runAttempt: Number(run.run_attempt ?? 1),
          workflowName: stringOrNull(run.name),
          workflowId: typeof run.workflow_id === "number" ? run.workflow_id : null,
          workflowPath: stringOrNull(run.path),
          defaultBranch: stringOrNull(repo.default_branch),
          displayTitle: stringOrNull(run.display_title),
          event: String(run.event ?? ""),
          actorLogin: isRecord(actor) ? stringOrNull(actor.login) : null,
          startedBy: githubActor(run.actor),
          triggeredBy: githubActor(run.triggering_actor) ?? githubActor(run.actor),
          headBranch: stringOrNull(run.head_branch),
          headOwner:
            isRecord(run.head_repository) && isRecord(run.head_repository.owner)
              ? stringOrNull(run.head_repository.owner.login)
              : null,
          headSha: String(run.head_sha ?? ""),
          pullRequestNumber:
            typeof pullRequests[0]?.number === "number" ? pullRequests[0].number : null,
          headCommitMessage: isRecord(run.head_commit)
            ? stringOrNull(run.head_commit.message)
            : null,
          status: String(run.status ?? ""),
          conclusion: stringOrNull(run.conclusion),
          htmlUrl: stringOrNull(run.html_url),
          runStartedAt: stringOrNull(run.run_started_at),
          updatedAt: String(run.updated_at ?? base.receivedAt),
        },
      };
    }

    case "installation":
      return {
        ...base,
        event,
        installation: installationSummary(payload.installation),
        repositories: repos(payload.repositories),
        senderId:
          isRecord(payload.sender) && typeof payload.sender.id === "number"
            ? payload.sender.id
            : null,
      };
    case "installation_repositories":
      return {
        ...base,
        event,
        // The new selection comes at the top level of this event.
        installation: installationSummary(payload.installation, payload.repository_selection),
        added: repos(payload.repositories_added),
        removed: repos(payload.repositories_removed),
      };
    case "github_app_authorization": {
      if (!isRecord(payload.sender) || typeof payload.sender.id !== "number") return null;

      return { ...base, event, senderId: payload.sender.id };
    }

    case "repository": {
      const repo = payload.repository;

      if (!isRecord(repo) || typeof repo.id !== "number" || typeof repo.full_name !== "string")
        return null;

      return {
        ...base,
        event,
        repository: { id: repo.id, fullName: repo.full_name, private: repo.private === true },
      };
    }

    case "pull_request": {
      const pr = payload.pull_request;
      const repo = payload.repository;

      if (
        !base.action ||
        !PULL_REQUEST_ACTIONS.has(base.action) ||
        !isRecord(pr) ||
        !isRecord(repo) ||
        typeof pr.number !== "number" ||
        typeof pr.title !== "string" ||
        !isRecord(pr.head) ||
        typeof pr.head.sha !== "string" ||
        typeof repo.full_name !== "string"
      )
        return null;

      const changed =
        base.action === "edited"
          ? Object.keys(isRecord(payload.changes) ? payload.changes : {})
          : null;

      // The checks read only the title and description, so other edits (the base branch) are dropped.
      if (changed && !changed.includes("title") && !changed.includes("body")) return null;

      return {
        ...base,
        event,
        repository: { id: Number(repo.id), fullName: repo.full_name },
        pullRequest: {
          number: pr.number,
          title: pr.title,
          body: typeof pr.body === "string" ? pr.body : "",
          headSha: pr.head.sha,
          changed,
          openedAt: stringOrNull(pr.created_at),
          mergedAt: stringOrNull(pr.merged_at),
          closedAt: stringOrNull(pr.closed_at),
          updatedAt: stringOrNull(pr.updated_at),
          author: loginOf(pr.user),
          assignee: Array.isArray(pr.assignees) ? loginOf(pr.assignees[0]) : null,
          headRef: stringOrNull(pr.head.ref),
          baseRef: isRecord(pr.base) ? stringOrNull(pr.base.ref) : null,
          additions: numberOrNull(pr.additions),
          deletions: numberOrNull(pr.deletions),
          changedFiles: numberOrNull(pr.changed_files),
        },
      };
    }

    case "check_suite": {
      const suite = payload.check_suite;
      const repo = payload.repository;

      if (
        !base.action ||
        !CHECK_SUITE_ACTIONS.has(base.action) ||
        !isRecord(suite) ||
        !isRecord(repo) ||
        typeof suite.id !== "number" ||
        typeof suite.head_sha !== "string" ||
        typeof repo.full_name !== "string"
      )
        return null;

      return {
        ...base,
        event,
        repository: { id: Number(repo.id), fullName: repo.full_name },
        checkSuite: {
          id: suite.id,
          headSha: suite.head_sha,
          headBranch: stringOrNull(suite.head_branch),
          pullRequests: Array.isArray(suite.pull_requests)
            ? suite.pull_requests
                .filter(isRecord)
                .map((pr) => pr.number)
                .filter((number): number is number => typeof number === "number")
            : [],
        },
      };
    }

    default:
      return null;
  }
}

function installationSummary(value: unknown, selection?: unknown): InstallationSummary | null {
  if (!isRecord(value) || typeof value.id !== "number") return null;

  const account =
    isRecord(value.account) && typeof value.account.login === "string"
      ? {
          id: Number(value.account.id),
          login: value.account.login,
          type: String(value.account.type ?? "User"),
        }
      : null;

  const picked = selection ?? value.repository_selection;

  return {
    id: value.id,
    account,
    repositorySelection: picked === "selected" ? "selected" : "all",
    suspendedAt: stringOrNull(value.suspended_at),
    permissions: isRecord(value.permissions)
      ? Object.fromEntries(
          Object.entries(value.permissions).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : null,
  };
}

function repos(value: unknown): InstallationRepo[] {
  if (!Array.isArray(value)) return [];

  return value.filter(isRecord).map((repo) => ({
    id: Number(repo.id),
    fullName: String(repo.full_name),
    private: repo.private === true,
  }));
}

// A job GitHub skipped (its `if:` was false, or a job it needs failed) that never asked for a
// Kinhin Relay runner. It never ran and every report leaves skipped jobs out, so it isn't worth a
// queue message or a row. Jobs with no labels stay: a relay that couldn't route leaves its
// dependents skipped with no labels, and Activity names them. The label rules match the API's
// usesKinhinRelay, routeIdFromLabels, routingLabelFromLabels and CONTAINER_LABEL.
function skippedElsewhere(job: Record<string, any>, labels: string[]) {
  if (job.status !== "completed" || job.conclusion !== "skipped" || labels.length === 0)
    return false;

  return !labels.some((label) => {
    const lower = label.toLowerCase();

    return lower === "kinhin-relay" || lower.startsWith("kinhin-relay-") || lower.startsWith("rr-");
  });
}

function stringOrNull(value: unknown) {
  return typeof value === "string" ? value : null;
}

const numberOrNull = (value: unknown) => (typeof value === "number" ? value : null);

/** A GitHub account's login, from a user object. */
const loginOf = (user: unknown) => (isRecord(user) ? stringOrNull(user.login) : null);

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function githubActor(value: unknown): { id: number | null; login: string } | null {
  if (!isRecord(value) || typeof value.login !== "string" || !value.login) return null;

  return { id: typeof value.id === "number" ? value.id : null, login: value.login };
}

// Steps kept per job and characters per step name, so one job never comes near the 128 KB message
// cap. GitHub allows 1,000 steps; real jobs have tens.
const MAX_STEPS = 300;
const MAX_STEP_NAME = 200;

/** A completed job's steps, compacted for the queue message. */
function jobSteps(steps: unknown): JobStep[] {
  if (!Array.isArray(steps)) return [];

  return steps
    .filter(isRecord)
    .slice(0, MAX_STEPS)
    .map((step) => ({
      name: String(step.name ?? "").slice(0, MAX_STEP_NAME),
      number: Number(step.number ?? 0),
      conclusion: stringOrNull(step.conclusion),
      startedAt: stringOrNull(step.started_at),
      completedAt: stringOrNull(step.completed_at),
    }));
}

// The steps GitHub adds to every job around its own: setting up the runner and tearing it down.
const RUNNER_STEPS = new Set(["Set up job", "Complete job"]);

/**
 * Whether a job's own steps started: one besides GitHub's setup and teardown has a start time and
 * wasn't skipped. Null without steps.
 */
export function ranSteps(steps: unknown): boolean | null {
  if (!Array.isArray(steps) || steps.length === 0) return null;

  return steps.some(
    (step) =>
      isRecord(step) &&
      !RUNNER_STEPS.has(String(step.name)) &&
      typeof step.started_at === "string" &&
      step.conclusion !== "skipped",
  );
}
