import { beforeAll, describe, expect, test, vi } from "vitest";
import { WEBHOOK_DLQ, WEBHOOK_QUEUE, type WebhookMessage } from "@kinhin-relay/github-webhooks";
import type { Env } from "../env.ts";
import { recordJobTiming } from "./job-timings.ts";
import { recordWorkflowJob, setJobMachine } from "./jobs.ts";
import { createTestEnv } from "../testing.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import * as consumer from "./webhook-queue.ts";

// Storage is covered against a real D1 in jobs.test.ts and job-timings.test.ts.
vi.mock("./jobs.ts", () => ({
  recordWorkflowJob: vi.fn(async () => true),
  setJobMachine: vi.fn(async () => {}),
}));

vi.mock("./job-timings.ts", () => ({
  recordJobTiming: vi.fn(async () => true),
  withTimeout: vi.fn(async (_env: unknown, _db: unknown, message: unknown) => message),
}));

const start = vi.fn();
const getByName = vi.fn(() => ({ start }));
const env = { PICK_RUNNER: { getByName } } as unknown as Env;

// An empty database: the consumer reads the installation before handing the job to storage.
beforeAll(async () => {
  env.DB = (await createTestEnv()).DB;
});

function message(body: WebhookMessage, attempts = 1) {
  return { body, attempts, ack: vi.fn(), retry: vi.fn() };
}

function batch(queue: string, messages: ReturnType<typeof message>[]) {
  return { queue, messages } as unknown as MessageBatch<WebhookMessage>;
}

const installation: WebhookMessage = {
  event: "installation",
  deliveryId: "d-1",
  action: "created",
  installationId: 7,
  receivedAt: new Date().toISOString(),
  installation: null,
  repositories: [],
};

const malformed = {
  ...installation,
  event: "workflow_job",
  deliveryId: "d-2",
} as unknown as WebhookMessage; // no repository/job

function workflowJob(labels: string[], action = "queued", runAttempt = 1): WebhookMessage {
  return {
    event: "workflow_job",
    deliveryId: "d-3",
    action,
    installationId: 7,
    receivedAt: new Date().toISOString(),
    repository: { id: 1, fullName: "kinhin-relay/kinhin-relay" },
    job: {
      id: 42,
      runId: 9,
      runAttempt,
      name: "pick",
      workflowName: "Kinhin Relay dev",
      status: action,
      conclusion: null,
      labels,
      headBranch: "main",
      headSha: "abc",
      runnerName: null,
      createdAt: new Date().toISOString(),
    },
  };
}

describe("webhook queue consumer", () => {
  test("acks a processed message", async () => {
    const msg = message(installation);
    await consumer.handleWebhookBatch(batch(WEBHOOK_QUEUE, [msg]), env);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  test("retries only the failing message, with backoff", async () => {
    const good = message(installation);
    const bad = message(malformed, 3);
    await consumer.handleWebhookBatch(batch(WEBHOOK_QUEUE, [bad, good]), env);
    expect(bad.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
    expect(bad.ack).not.toHaveBeenCalled();
    expect(good.ack).toHaveBeenCalledOnce();
  });

  test("processes a batch's messages side by side", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let finish!: () => void;
    // The first message's pick stays slow until the second message is done.
    start.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const slow = message(workflowJob(["kinhin-relay"]));
    const fast = message(installation);
    const done = consumer.handleWebhookBatch(batch(WEBHOOK_QUEUE, [slow, fast]), env);
    await vi.waitFor(() => expect(fast.ack).toHaveBeenCalledOnce());
    expect(slow.ack).not.toHaveBeenCalled();
    finish();
    await done;
    expect(slow.ack).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  test("archives dead letters without processing them", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const put = vi.fn(async () => null);

    const dlqEnv = {
      ...env,
      DEAD_LETTERS: { get: vi.fn(async () => null), put },
    } as unknown as Env;

    const msg = message(malformed, 7);
    await consumer.handleWebhookBatch(batch(WEBHOOK_DLQ, [msg]), dlqEnv);
    expect(put).toHaveBeenCalledOnce();
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({
      event: "webhook.dead_lettered",
      deliveryId: "d-2",
    });
    error.mockRestore();
  });

  test("says a workflow job that asks for kinhin-relay was handled as a pick", async () => {
    expect(await consumer.processWebhook(env, workflowJob(["Kinhin-Relay"]))).toMatchObject({
      handler: "pick",
      labels: ["Kinhin-Relay"],
      runAttempt: 1,
    });
  });

  test("hands other runners' jobs to storage without waking a pick runner", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    start.mockClear();
    vi.mocked(recordWorkflowJob).mockClear();
    vi.mocked(recordJobTiming).mockClear();
    await consumer.processWebhook(env, workflowJob(["ubuntu-latest"]));
    expect(recordWorkflowJob).toHaveBeenCalledWith(expect.anything(), expect.anything(), false, {
      installation: null,
      workspaceId: null,
    });
    // Its timing is kept from the start, for the Runs page while it runs and the usage report once
    // it finishes, even though Kinhin Relay didn't route it.
    expect(recordJobTiming).toHaveBeenCalledOnce();
    await consumer.processWebhook(env, workflowJob(["ubuntu-latest"], "completed"));
    expect(recordJobTiming).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test("wakes a pick runner, keyed by job id, only when a kinhin-relay job is queued", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    start.mockClear();
    await consumer.processWebhook(env, workflowJob(["kinhin-relay"]));
    expect(getByName).toHaveBeenLastCalledWith("42");
    expect(start).toHaveBeenCalledWith({
      jobId: 42,
      installationId: 7,
      repo: "kinhin-relay/kinhin-relay",
      // When GitHub queued it, for the pick's queued-age fields.
      queuedAt: expect.any(Number),
    });
    await consumer.processWebhook(env, workflowJob(["kinhin-relay"], "in_progress"));
    expect(start).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  test("only logs Checks App deliveries, even ones the main App acts on", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    start.mockClear();
    vi.mocked(recordWorkflowJob).mockClear();

    const outcome = await consumer.processWebhook(env, {
      ...workflowJob(["kinhin-relay"]),
      app: "checks",
    });

    expect(recordWorkflowJob).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(outcome).toEqual({ handler: "checks_app", lint: false });
    log.mockRestore();
  });

  test("starts a container runner for a queued kinhin-relay-container job from an allowed org", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const startContainer = vi.fn();
    const containers = vi.fn(() => ({ start: startContainer }));

    const withContainers = (orgs?: string) =>
      ({
        ...env,
        CONTAINER_RUNNER: { getByName: containers },
        CONTAINER_RUNNER_ORGS: orgs,
      }) as unknown as Env;

    await consumer.processWebhook(
      withContainers("Kinhin-Relay"),
      workflowJob(["Kinhin-Relay-Container"]),
    );
    expect(containers).toHaveBeenLastCalledWith("42");
    expect(startContainer).toHaveBeenCalledWith({
      jobId: 42,
      installationId: 7,
      repo: "kinhin-relay/kinhin-relay",
    });
    // Later actions, orgs outside the allowlist and an unset allowlist start nothing.
    await consumer.processWebhook(
      withContainers("kinhin-relay"),
      workflowJob(["kinhin-relay-container"], "in_progress"),
    );
    await consumer.processWebhook(
      withContainers("other-org"),
      workflowJob(["kinhin-relay-container"]),
    );
    await consumer.processWebhook(withContainers(), workflowJob(["kinhin-relay-container"]));
    expect(startContainer).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  describe("route jobs", () => {
    let db: D1Database;
    const claim = vi.fn();
    const machineFor = vi.fn(async () => null);
    const run = vi.fn(async () => "sent");
    const claimRunner = vi.fn();
    const releaseRunnerJob = vi.fn();
    const machineJobEnded = vi.fn();
    const reroute = vi.fn();
    const dropWaiting = vi.fn();
    const requeue = vi.fn();
    const endJob = vi.fn();
    const strandedName = vi.fn((_name: string) => ({ start: endJob }));
    const watch = vi.fn();
    const takeoverName = vi.fn((_name: string) => ({ start: watch }));

    const routeEnv = () =>
      ({
        DB: db,
        ROUTER: {
          getByName: vi.fn(() => ({
            claim,
            machineFor,
            claimRunner,
            releaseRunnerJob,
            machineJobEnded,
            reroute,
            dropWaiting,
            requeue,
          })),
        },
        MACHINE_LINK: { getByName: vi.fn(() => ({ run })) },
        STRANDED_JOB: { getByName: strandedName },
        PROVIDER_TAKEOVER: { getByName: takeoverName },
      }) as unknown as Env;

    beforeAll(async () => {
      const env = await createTestEnv();
      db = env.DB;
      const now = Date.now();
      await db
        .prepare(
          "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'kinhin-relay', 'Organization', ?, ?)",
        )
        .bind(now, now)
        .run();
      await db
        .prepare(
          "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?)",
        )
        .bind(now)
        .run();
      await db
        .prepare(
          "insert into machine (id, workspace_id, name, os, source, installation_id, github_runner_id, routing_label, created_at, updated_at) values ('gh1', 'w1', 'atticus-mac-mini', 'macos', 'github', 7, 11, 'rr-runner-0a1b2c3d', ?, ?)",
        )
        .bind(now, now)
        .run();
      // Run 9's relay routed its job to rr-abcdefabcdef.
      await db
        .prepare(
          "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, runner, skipped, not_in_order, machine, github, hosted, created_at) values ('w1', 1, 9, 1, 'relay-a', 'machine', 'rr-abcdefabcdef', '[]', '[]', '[\"self-hosted\"]', '[]', '{}', ?)",
        )
        .bind(now)
        .run();
      // And its second relay sent another job to Groundbox.
      await db
        .prepare(
          "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, runner, skipped, not_in_order, machine, github, hosted, created_at) values ('w1', 1, 9, 1, 'relay-b', 'groundbox', 'groundbox-2vcpu', '[]', '[]', '[]', '[]', '{}', ?)",
        )
        .bind(now)
        .run();
    });

    test("a queued job the pick sent to a hosted provider is watched for a takeover", async () => {
      watch.mockClear();
      const queued = workflowJob(["groundbox-2vcpu"]);
      await consumer.processWebhook(routeEnv(), queued);
      expect(takeoverName).toHaveBeenLastCalledWith("takeover:42");
      expect(watch).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 42,
          workspaceId: "w1",
          repositoryId: 1,
          runId: 9,
          runAttempt: 1,
          key: "groundbox",
          label: "groundbox-2vcpu",
        }),
      );
      // Not once it started, nor a provider label the pick didn't answer, nor GitHub's own.
      await consumer.processWebhook(routeEnv(), workflowJob(["groundbox-2vcpu"], "in_progress"));
      await consumer.processWebhook(routeEnv(), workflowJob(["depot-ubuntu-24.04"]));
      await consumer.processWebhook(routeEnv(), workflowJob(["ubuntu-latest"]));
      expect(watch).toHaveBeenCalledOnce();
    });

    test("a job on an added runner's label claims the route without minting a runner", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(setJobMachine).mockClear();
      claimRunner.mockResolvedValueOnce({ id: "0123456789ab", machineId: "gh1" });
      run.mockClear();
      const env = routeEnv();
      await consumer.processWebhook(env, workflowJob(["RR-RUNNER-0a1b2c3d"]));
      expect(claimRunner).toHaveBeenCalledWith("gh1", { jobId: 42, repositoryId: 1, runId: 9 });
      expect(run).not.toHaveBeenCalled();
      expect(setJobMachine).toHaveBeenCalledWith(expect.anything(), 42, "gh1");
      // Once it starts, the route ends: the runner's own busy status takes over.
      releaseRunnerJob.mockResolvedValueOnce("gh1");

      const released = await consumer.processWebhook(
        env,
        workflowJob(["rr-runner-0a1b2c3d"], "in_progress"),
      );

      expect(releaseRunnerJob).toHaveBeenCalledWith("gh1", {
        jobId: 42,
        repositoryId: 1,
        runId: 9,
      });
      expect(released).toMatchObject({
        handler: "runner_job",
        result: "tracked",
        machineId: "gh1",
      });
      log.mockRestore();
    });

    test("a finished job on an added runner tells the Router how its machine did", async () => {
      machineJobEnded.mockClear();

      const finished = (runnerId: number) => {
        const done = workflowJob(["self-hosted", "macOS"], "completed") as Extract<
          WebhookMessage,
          { event: "workflow_job" }
        >;

        return {
          ...done,
          job: { ...done.job, conclusion: "success", runnerName: "runner", runnerId },
        };
      };

      // It named the runner's labels itself, with no relay: found by GitHub's runner id.
      await consumer.processWebhook(routeEnv(), finished(11));
      expect(machineJobEnded).toHaveBeenCalledWith("gh1", { passed: true });
      // Another org's runner, or one never added, isn't ours.
      machineJobEnded.mockClear();
      await consumer.processWebhook(routeEnv(), finished(99));
      expect(machineJobEnded).not.toHaveBeenCalled();
    });

    test("an unknown runner label is left alone", async () => {
      claimRunner.mockClear();

      const outcome = await consumer.processWebhook(
        routeEnv(),
        workflowJob(["rr-runner-ffffffff"]),
      );

      expect(claimRunner).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ result: "no_machine" });
    });

    test("a queued rr-<id> job claims its route and goes to the route's machine", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const route = { id: "0123456789ab", machineId: "m1" };
      claim.mockResolvedValueOnce(route);
      const env = routeEnv();
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const outcome = await consumer.processWebhook(env, workflowJob(["rr-0123456789ab"]));
      expect(env.ROUTER.getByName).toHaveBeenCalledWith("w1");
      expect(claim).toHaveBeenCalledWith("0123456789ab", { jobId: 42, repositoryId: 1, runId: 9 });
      expect(env.MACHINE_LINK.getByName).toHaveBeenCalledWith("m1");
      expect(run).toHaveBeenCalledWith({ route, workspaceId: "w1" });
      expect(setJobMachine).toHaveBeenCalledWith(expect.anything(), 42, "m1");
      expect(outcome).toMatchObject({ handler: "route_job", result: "sent", machineId: "m1" });
      expect(JSON.parse(info.mock.calls.at(-1)![0])).toMatchObject({
        event: "machine.dispatch",
        source: "webhook",
        result: "sent",
        routeId: "0123456789ab",
        machineId: "m1",
      });
      log.mockRestore();
    });

    test("a retried queued job that has since ended gets no runner", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const now = Date.now();
      await db
        .prepare(
          "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, labels, head_sha, github_created_at, created_at, updated_at) values (43, 7, 1, 'kinhin-relay/kinhin-relay', 9, 1, 'build', 'other', 'completed', '[\"rr-0123456789ab\"]', 'abc', ?1, ?1, ?1)",
        )
        .bind(now)
        .run();
      claim.mockReset();
      run.mockClear();

      const ended = workflowJob(["rr-0123456789ab"]) as Extract<
        WebhookMessage,
        { event: "workflow_job" }
      >;

      ended.job.id = 43;
      expect(await consumer.processWebhook(routeEnv(), ended, { retry: true })).toMatchObject({
        result: "job_ended",
      });
      expect(claim).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      log.mockRestore();
    });

    test("a job whose machine went offline after the pick goes back in line", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      claim.mockResolvedValueOnce({ id: "0123456789ab", machineId: "m1" });
      run.mockResolvedValueOnce("offline");
      requeue.mockClear();
      await consumer.processWebhook(routeEnv(), workflowJob(["rr-0123456789ab"]));
      expect(requeue).toHaveBeenCalledWith("0123456789ab");
      expect(JSON.parse(warn.mock.calls.at(-1)![0])).toMatchObject({ result: "offline" });
      warn.mockRestore();
    });

    test("an unknown or mismatched route gets nothing, and only queued jobs claim", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      claim.mockReset().mockResolvedValue(null);
      run.mockClear();
      const env = routeEnv();
      expect(await consumer.processWebhook(env, workflowJob(["rr-0123456789ab"]))).toMatchObject({
        result: "no_route",
      });
      claim.mockClear();
      await consumer.processWebhook(env, workflowJob(["rr-0123456789ab"], "in_progress"));
      expect(claim).not.toHaveBeenCalled();
      expect(machineFor).toHaveBeenCalledWith("0123456789ab", {
        jobId: 42,
        repositoryId: 1,
        runId: 9,
      });
      expect(run).not.toHaveBeenCalled();
      warn.mockRestore();
      log.mockRestore();
    });

    test("a job waiting for a machine slot is left to the Router, and leaves the line when it ends", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      claim.mockReset().mockResolvedValueOnce("waiting");
      run.mockClear();
      reroute.mockClear();
      const env = routeEnv();
      const outcome = await consumer.processWebhook(env, workflowJob(["rr-0123456789ab"]));
      expect(run).not.toHaveBeenCalled();
      expect(reroute).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ result: "waiting" });
      // Cancelled before a machine took it.
      await consumer.processWebhook(env, workflowJob(["rr-0123456789ab"], "completed"));
      expect(dropWaiting).toHaveBeenCalledWith("0123456789ab", {
        jobId: 42,
        repositoryId: 1,
        runId: 9,
      });
      dropWaiting.mockClear();
      await consumer.processWebhook(env, workflowJob(["rr-0123456789ab"], "in_progress"));
      expect(dropWaiting).not.toHaveBeenCalled();
      log.mockRestore();
    });

    test("a re-run the route won't take asks the Router to route it again", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      claim.mockReset().mockResolvedValue(null);
      const route = { id: "0123456789ab", machineId: "m2", jobId: 42, runAttempt: 2 };
      reroute.mockResolvedValueOnce(route);
      run.mockClear();
      await consumer.processWebhook(routeEnv(), workflowJob(["rr-0123456789ab"], "queued", 2));
      expect(reroute).toHaveBeenCalledWith("0123456789ab", {
        jobId: 42,
        repositoryId: 1,
        runId: 9,
        runAttempt: 2,
        workspaceId: "w1",
        installationId: 7,
        repo: "kinhin-relay/kinhin-relay",
      });
      expect(run).toHaveBeenCalledWith({ route, workspaceId: "w1" });
      // Every machine that fits is full: the re-run waits in the Router's line.
      reroute.mockResolvedValueOnce("waiting");
      run.mockClear();

      const outcome = await consumer.processWebhook(
        routeEnv(),
        workflowJob(["rr-0123456789ab"], "queued", 3),
      );

      expect(run).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ result: "waiting" });
      log.mockRestore();
    });

    test("a re-run on the run's own label that the Router can't route again is ended", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      claim.mockReset().mockResolvedValue(null);
      reroute.mockReset().mockResolvedValue(null);
      endJob.mockClear();
      run.mockClear();

      const outcome = await consumer.processWebhook(
        routeEnv(),
        workflowJob(["rr-abcdefabcdef"], "queued", 2),
      );

      expect(strandedName).toHaveBeenCalledWith("abcdefabcdef:42");
      expect(endJob).toHaveBeenCalledWith({
        routeId: "abcdefabcdef",
        jobId: 42,
        installationId: 7,
        repo: "kinhin-relay/kinhin-relay",
        reason: "not_routable",
      });
      expect(run).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ result: "ended", reason: "not_routable" });
      warn.mockRestore();
    });

    test("a job on another run's label, or not queued, is never ended", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      claim.mockReset().mockResolvedValue(null);
      reroute.mockReset().mockResolvedValue(null);
      endJob.mockClear();
      // A label no pick of run 9 answered.
      expect(
        await consumer.processWebhook(routeEnv(), workflowJob(["rr-0123456789ab"], "queued", 2)),
      ).toMatchObject({ result: "no_route" });
      // Run 9's label copied into run 10.
      const copied = workflowJob(["rr-abcdefabcdef"], "queued", 2);

      if (copied.event !== "workflow_job") throw new Error("expected a job");
      expect(
        await consumer.processWebhook(routeEnv(), {
          ...copied,
          job: { ...copied.job, runId: 10 },
        }),
      ).toMatchObject({ result: "no_route" });
      // Our own label, but the job already left the queue.
      await consumer.processWebhook(routeEnv(), workflowJob(["rr-abcdefabcdef"], "in_progress", 2));
      expect(endJob).not.toHaveBeenCalled();
      warn.mockRestore();
      log.mockRestore();
    });
  });

  test("backs off from 30 seconds up to 15 minutes", () => {
    expect([1, 2, 3, 6, 10].map(retryDelaySeconds)).toEqual([30, 60, 120, 900, 900]);
  });
});
