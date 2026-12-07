import { describe, expect, test } from "vitest";
import { ranSteps, toWebhookMessage } from "./message.ts";

describe("toWebhookMessage", () => {
  test("returns null for events Kinhin Relay ignores or payloads missing what it needs", () => {
    expect(toWebhookMessage("star", "d", { action: "created" })).toBeNull();
    expect(toWebhookMessage("workflow_job", "d", null)).toBeNull();
    expect(
      toWebhookMessage("workflow_job", "d", { action: "queued", repository: { full_name: "a/b" } }),
    ).toBeNull();
  });

  test("keeps the workflow run fields the Runs page shows", () => {
    const message = toWebhookMessage(
      "workflow_run",
      "d",
      {
        action: "completed",
        installation: { id: 7 },
        repository: { id: 3, full_name: "acme/app", default_branch: "main" },
        workflow_run: {
          id: 42,
          run_attempt: 2,
          name: "CI",
          workflow_id: 9,
          path: ".github/workflows/ci.yml",
          display_title: "fix: keep picks in Default",
          event: "pull_request",
          actor: { login: "author", id: 1 },
          triggering_actor: { login: "rerunner", id: 2 },
          head_branch: "fix-picks",
          head_sha: "abc123",
          head_commit: {
            message: "fix: keep picks\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
          },
          pull_requests: [{ number: 12, head: {} }],
          head_repository: { owner: { login: "acme" } },
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/acme/app/actions/runs/42/attempts/2",
          run_started_at: "2026-11-09T12:00:00Z",
          updated_at: "2026-11-09T12:04:00Z",
          jobs_url: "x",
        },
      },
      "2026-11-09T12:04:01Z",
    );

    expect(message).toEqual({
      deliveryId: "d",
      action: "completed",
      installationId: 7,
      receivedAt: "2026-11-09T12:04:01Z",
      event: "workflow_run",
      repository: { id: 3, fullName: "acme/app" },
      run: {
        id: 42,
        runAttempt: 2,
        workflowName: "CI",
        workflowId: 9,
        workflowPath: ".github/workflows/ci.yml",
        defaultBranch: "main",
        displayTitle: "fix: keep picks in Default",
        event: "pull_request",
        actorLogin: "rerunner",
        startedBy: { id: 1, login: "author" },
        triggeredBy: { id: 2, login: "rerunner" },
        headBranch: "fix-picks",
        headOwner: "acme",
        headSha: "abc123",
        pullRequestNumber: 12,
        headCommitMessage: "fix: keep picks\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
        status: "completed",
        conclusion: "failure",
        htmlUrl: "https://github.com/acme/app/actions/runs/42/attempts/2",
        runStartedAt: "2026-11-09T12:00:00Z",
        updatedAt: "2026-11-09T12:04:00Z",
      },
    });
    expect(toWebhookMessage("workflow_run", "d", { repository: { full_name: "a/b" } })).toBeNull();
  });

  test("keeps only the installation repo fields", () => {
    const message = toWebhookMessage(
      "installation_repositories",
      "d",
      {
        action: "added",
        installation: { id: 7 },
        repositories_added: [{ id: 1, full_name: "acme/app", private: true, node_id: "x" }],
        repositories_removed: [],
      },
      "2026-11-04T00:00:00Z",
    );

    expect(message).toEqual({
      deliveryId: "d",
      action: "added",
      installationId: 7,
      receivedAt: "2026-11-04T00:00:00Z",
      event: "installation_repositories",
      installation: {
        id: 7,
        account: null,
        repositorySelection: "all",
        suspendedAt: null,
        permissions: null,
      },
      added: [{ id: 1, fullName: "acme/app", private: true }],
      removed: [],
    });
  });

  test("summarizes the installation so the consumer can track its status", () => {
    const installation = {
      id: 7,
      account: { id: 10, login: "acme", type: "Organization", avatar_url: "x" },
      repository_selection: "all",
      suspended_at: "2026-11-04T12:00:00Z",
      permissions: { pull_requests: "write", checks: "write", bad: 1 },
    };

    expect(
      toWebhookMessage("installation", "d", { action: "suspend", installation }),
    ).toMatchObject({
      installation: {
        id: 7,
        account: { id: 10, login: "acme", type: "Organization" },
        repositorySelection: "all",
        suspendedAt: "2026-11-04T12:00:00Z",
        permissions: { pull_requests: "write", checks: "write" },
      },
    });
    // installation_repositories carries the new selection at the top level.
    expect(
      toWebhookMessage("installation_repositories", "d", {
        action: "removed",
        repository_selection: "selected",
        installation,
      }),
    ).toMatchObject({
      installation: { repositorySelection: "selected" },
    });
  });

  test("keeps who installed the App, for its workspace's owner", () => {
    const installation = { id: 7, account: { id: 10, login: "acme", type: "Organization" } };
    expect(
      toWebhookMessage("installation", "d", {
        action: "created",
        installation,
        sender: { id: 42, login: "octo" },
      }),
    ).toMatchObject({ senderId: 42 });
    expect(
      toWebhookMessage("installation", "d", { action: "created", installation }),
    ).toMatchObject({ senderId: null });
  });

  test("keeps who revoked the App's authorization, and skips one without a sender", () => {
    expect(
      toWebhookMessage(
        "github_app_authorization",
        "d",
        { action: "revoked", sender: { id: 37834384, login: "octo" } },
        "t",
      ),
    ).toEqual({
      deliveryId: "d",
      action: "revoked",
      installationId: null,
      receivedAt: "t",
      event: "github_app_authorization",
      senderId: 37834384,
    });
    expect(toWebhookMessage("github_app_authorization", "d", { action: "revoked" })).toBeNull();
  });

  test("keeps only the repo fields of a repository event, and skips one without a repo", () => {
    const repository = {
      id: 3,
      name: "app",
      full_name: "acme/app",
      private: false,
      owner: { login: "acme" },
    };

    expect(
      toWebhookMessage(
        "repository",
        "d",
        { action: "renamed", repository, installation: { id: 7 } },
        "2026-11-04T00:00:00Z",
      ),
    ).toEqual({
      deliveryId: "d",
      action: "renamed",
      installationId: 7,
      receivedAt: "2026-11-04T00:00:00Z",
      event: "repository",
      repository: { id: 3, fullName: "acme/app", private: false },
    });
    expect(
      toWebhookMessage("repository", "d", {
        action: "created",
        repository: { full_name: "acme/app" },
      }),
    ).toBeNull();
  });

  describe("pull_request", () => {
    const payload = (action: string, extra: Record<string, unknown> = {}) => ({
      action,
      installation: { id: 7 },
      repository: { id: 1, full_name: "acme/app" },
      pull_request: {
        number: 3,
        title: "feat: x",
        head: { sha: "abc", ref: "feature" },
        base: { ref: "main" },
        body: "long",
        user: { login: "ada" },
        assignees: [{ login: "grace" }],
        additions: 10,
        deletions: 2,
        changed_files: 3,
      },
      ...extra,
    });

    test("keeps the number, title and head commit", () => {
      expect(toWebhookMessage("pull_request", "d", payload("opened"), "t")).toEqual({
        deliveryId: "d",
        action: "opened",
        installationId: 7,
        receivedAt: "t",
        event: "pull_request",
        repository: { id: 1, fullName: "acme/app" },
        pullRequest: {
          number: 3,
          title: "feat: x",
          body: "long",
          headSha: "abc",
          changed: null,
          openedAt: null,
          mergedAt: null,
          closedAt: null,
          updatedAt: null,
          author: "ada",
          assignee: "grace",
          headRef: "feature",
          baseRef: "main",
          additions: 10,
          deletions: 2,
          changedFiles: 3,
        },
      });
    });

    test("keeps when it opened, merged and closed", () => {
      const at = (day: number) => `2026-11-${day}T00:00:00Z`;

      const message = toWebhookMessage("pull_request", "d", {
        ...payload("closed"),
        pull_request: {
          number: 3,
          title: "feat: x",
          head: { sha: "abc" },
          created_at: at(20),
          merged_at: at(22),
          closed_at: at(22),
          updated_at: at(23),
        },
      });

      expect(message).toMatchObject({
        pullRequest: { openedAt: at(20), mergedAt: at(22), closedAt: at(22), updatedAt: at(23) },
      });
    });

    test("reads a missing description as empty", () => {
      const message = toWebhookMessage("pull_request", "d", {
        ...payload("opened"),
        pull_request: { number: 3, title: "feat: x", head: { sha: "abc" }, body: null },
      });

      expect(message).toMatchObject({ pullRequest: { body: "" } });
    });

    test("drops actions that don't change the title, description, head commit or state", () => {
      expect(toWebhookMessage("pull_request", "d", payload("labeled"))).toBeNull();
      expect(
        toWebhookMessage("pull_request", "d", payload("edited", { changes: { base: {} } })),
      ).toBeNull();
      expect(
        toWebhookMessage("pull_request", "d", payload("edited", { changes: { title: {} } })),
      ).toMatchObject({ pullRequest: { changed: ["title"] } });
      expect(
        toWebhookMessage("pull_request", "d", payload("edited", { changes: { body: {} } })),
      ).toMatchObject({ pullRequest: { changed: ["body"] } });
    });
  });

  describe("check_suite", () => {
    const payload = (action: string) => ({
      action,
      installation: { id: 7 },
      repository: { id: 1, full_name: "acme/app" },
      check_suite: {
        id: 99,
        head_sha: "abc",
        head_branch: "feat/x",
        pull_requests: [{ number: 3, head: { sha: "abc" } }],
        app: { id: 5672393 },
      },
    });

    test("keeps the suite id, head commit and pull request numbers", () => {
      expect(toWebhookMessage("check_suite", "d", payload("requested"), "t")).toEqual({
        deliveryId: "d",
        action: "requested",
        installationId: 7,
        receivedAt: "t",
        event: "check_suite",
        repository: { id: 1, fullName: "acme/app" },
        checkSuite: { id: 99, headSha: "abc", headBranch: "feat/x", pullRequests: [3] },
      });
      expect(toWebhookMessage("check_suite", "d", payload("rerequested"))).not.toBeNull();
    });

    test("drops completed suites", () => {
      expect(toWebhookMessage("check_suite", "d", payload("completed"))).toBeNull();
    });
  });
});

describe("ranSteps", () => {
  const step = (name: string, conclusion = "success") => ({
    name,
    conclusion,
    started_at: "2026-11-13T17:00:00Z",
  });

  test("is false when only the runner's own steps started", () => {
    expect(ranSteps([step("Set up job", "failure"), step("Run tests", "skipped")])).toBe(false);
    expect(ranSteps([step("Set up job", "failure"), step("Complete job")])).toBe(false);
  });

  test("is true once a step of the job's own started", () => {
    expect(ranSteps([step("Set up job"), step("Run tests", "failure")])).toBe(true);
  });

  test("is null without steps", () => {
    expect(ranSteps(undefined)).toBeNull();
    expect(ranSteps([])).toBeNull();
  });
});

describe("job steps", () => {
  const payload = (status: string) => ({
    action: status,
    repository: { id: 1, full_name: "a/b" },
    workflow_job: {
      id: 9,
      run_id: 3,
      status,
      head_sha: "abc",
      created_at: "2026-11-14T10:00:00Z",
      steps: [
        {
          name: "Run tests",
          number: 2,
          conclusion: "success",
          started_at: "2026-11-14T10:00:05Z",
          completed_at: "2026-11-14T10:01:00Z",
        },
      ],
    },
  });

  test("ride along on completed jobs only", () => {
    const done = toWebhookMessage("workflow_job", "d", payload("completed"));
    expect(done?.event === "workflow_job" && done.job.steps).toEqual([
      {
        name: "Run tests",
        number: 2,
        conclusion: "success",
        startedAt: "2026-11-14T10:00:05Z",
        completedAt: "2026-11-14T10:01:00Z",
      },
    ]);
    const queued = toWebhookMessage("workflow_job", "d", payload("queued"));
    expect(queued?.event === "workflow_job" && queued.job.steps).toBeUndefined();
  });
});

describe("job runner", () => {
  const payload = (runner_name: string, runner_group_name: string) => ({
    action: "completed",
    repository: { id: 1, full_name: "a/b" },
    workflow_job: {
      id: 9,
      run_id: 3,
      status: "completed",
      head_sha: "abc",
      runner_name,
      runner_group_name,
    },
  });

  test("an empty name and group mean no runner took the job", () => {
    const message = toWebhookMessage("workflow_job", "d", payload("", ""));
    expect(message?.event === "workflow_job" && message.job).toMatchObject({
      runnerName: null,
      runnerGroupName: null,
    });
    const ran = toWebhookMessage("workflow_job", "d", payload("mighty-m1", "Default"));
    expect(ran?.event === "workflow_job" && ran.job).toMatchObject({
      runnerName: "mighty-m1",
      runnerGroupName: "Default",
    });
  });
});

describe("job start", () => {
  const payload = (status: string, runner_name: string | null) => ({
    action: status,
    repository: { id: 1, full_name: "a/b" },
    workflow_job: {
      id: 9,
      run_id: 3,
      status,
      head_sha: "abc",
      created_at: "2026-11-14T10:00:00Z",
      started_at: "2026-11-14T10:00:01Z",
      runner_name,
    },
  });

  const startedAt = (status: string, runner: string | null) => {
    const message = toWebhookMessage("workflow_job", "d", payload(status, runner));

    return message?.event === "workflow_job" ? message.job.startedAt : undefined;
  };

  test("waits for a runner: GitHub's started_at on a job no runner has is left out", () => {
    expect(startedAt("queued", null)).toBeNull();
    expect(startedAt("completed", "")).toBeNull();
    expect(startedAt("in_progress", "mighty-m1")).toBe("2026-11-14T10:00:01Z");
  });
});

describe("events nothing reads", () => {
  const skipped = (labels: string[]) => ({
    action: "completed",
    repository: { id: 1, full_name: "a/b" },
    workflow_job: { id: 9, run_id: 3, status: "completed", conclusion: "skipped", labels },
  });

  test("a skipped job on another runner's labels is dropped", () => {
    expect(toWebhookMessage("workflow_job", "d", skipped(["ubuntu-latest"]))).toBeNull();
  });

  test("a skipped job that asked for Kinhin Relay, or has no labels, is kept", () => {
    for (const labels of [
      ["kinhin-relay"],
      ["rr-0123456789ab"],
      ["rr-runner-0123abcd"],
      ["kinhin-relay-container"],
      [],
    ])
      expect(toWebhookMessage("workflow_job", "d", skipped(labels))).not.toBeNull();
  });

  test("a job that ran keeps its message whatever its labels", () => {
    const ran = skipped(["ubuntu-latest"]);
    ran.workflow_job.conclusion = "success";
    expect(toWebhookMessage("workflow_job", "d", ran)).not.toBeNull();
  });

  test("a run's in_progress is dropped; its other actions stay", () => {
    const run = (action: string) => ({
      action,
      repository: { id: 1, full_name: "a/b" },
      workflow_run: { id: 42, status: action === "requested" ? "queued" : action },
    });

    expect(toWebhookMessage("workflow_run", "d", run("in_progress"))).toBeNull();
    expect(toWebhookMessage("workflow_run", "d", run("requested"))).not.toBeNull();
    expect(toWebhookMessage("workflow_run", "d", run("completed"))).not.toBeNull();
  });
});
