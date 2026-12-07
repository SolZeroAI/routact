import { recordEvent } from "../ingest/activity-log.ts";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  collectOperatorPings,
  FIRST_FRESH_MS,
  handleOperatorPingBatch,
  loadExclusions,
  parseGithubIds,
  PING_WINDOW_MS,
  pingKey,
  renderOperatorPing,
  sendOperatorPings,
  uninstallPingText,
} from "./operator-pings.ts";
import type { OperatorPingMessage } from "./ping-queue.ts";
import { SETTLE_MS } from "../routing/stickiness.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

let ids = 0;

async function workspace(name: string) {
  ids += 1;
  const { cookie: signedIn, user, githubId } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, signedIn, name, `pings-${ids}`);

  return { workspace, user, githubId };
}

async function machineArrives(
  workspaceId: string,
  type: "machine.enrolled" | "machine.connected",
  occurredAt: Date,
) {
  ids += 1;
  const machineId = `pings-machine-${ids}`;
  const db = createDb(env.DB);
  await db
    .insert(schema.machine)
    .values({ id: machineId, workspaceId, name: "studio", os: "macos", deviceModel: "Mac mini" });
  await recordEvent(
    db,
    type === "machine.enrolled"
      ? {
          workspaceId,
          machineId,
          type,
          data: { machineName: "studio", os: "macos", arch: "arm64" },
          occurredAt,
        }
      : {
          workspaceId,
          machineId,
          type,
          data: { machineName: "studio", runnerVersion: null },
          occurredAt,
        },
  );
}

/** `userId`'s first Mac app hello, from a machine taking jobs in `workspaceId`. */
async function macAppUse(userId: string, workspaceId: string, firstUsedAt: Date) {
  ids += 1;
  const machineId = `pings-mac-${ids}`;
  const db = createDb(env.DB);
  await db.insert(schema.machine).values({
    id: machineId,
    userId,
    name: "studio",
    os: "macos",
    deviceModel: "MacBook Pro",
    macAppVersion: "0.7.0",
  });
  await db.insert(schema.machineWorkspace).values({ machineId, workspaceId });
  await db
    .insert(schema.macAppFirstUse)
    .values({ userId, machineId, macAppVersion: "0.7.0", firstUsedAt });
}

async function machineRun(workspaceId: string, createdAt: Date, step = "machine", runId?: number) {
  ids += 1;
  await createDb(env.DB)
    .insert(schema.routeDecision)
    .values({
      workspaceId,
      repositoryId: runId === undefined ? 7_000 + ids : 6_000 + runId,
      runId: runId ?? ids,
      runAttempt: 1,
      step,
      runner: `rr-${ids}`,
      skipped: [],
      notInOrder: [],
      machine: [],
      github: [],
      startedByLogin: "dana",
      createdAt,
    });
}

async function unroutable(workspaceId: string, occurredAt: Date, reason: string) {
  ids += 1;
  await recordEvent(createDb(env.DB), {
    workspaceId,
    type: "job.unroutable",
    data: {
      repository: "acme/app",
      runId: ids,
      runAttempt: 1,
      workflow: "CI",
      job: "relay",
      reason,
      walk: null,
    },
    occurredAt,
  });
}

/** A first-attempt CI run on main, first seen at `seenAt`, with a pick when relayed. */
async function ciRun(installationId: number, seenAt: Date, relayed: boolean, branch = "main") {
  ids += 1;
  const runId = 90_000 + ids;
  const db = createDb(env.DB);
  await db.insert(schema.workflowRun).values({
    id: runId,
    runAttempt: 1,
    installationId,
    repositoryId: 8_000,
    repositoryFullName: "acme/dropped",
    workflowName: "CI",
    workflowPath: ".github/workflows/ci.yml",
    defaultBranch: "main",
    event: "push",
    headBranch: branch,
    headSha: "abc",
    status: "completed",
    conclusion: "success",
    runStartedAt: seenAt,
    githubUpdatedAt: seenAt,
    createdAt: seenAt,
  });

  if (!relayed) return;
  await db.insert(schema.workflowJob).values({
    id: runId * 10,
    installationId,
    repositoryId: 8_000,
    repositoryFullName: "acme/dropped",
    runId,
    runAttempt: 1,
    kind: "pick",
    name: "relay",
    labels: ["kinhin-relay"],
    headSha: "abc",
    status: "completed",
    githubCreatedAt: seenAt,
  });
}

async function startEvaluation(workspaceId: string, startedById: string, createdAt: Date) {
  ids += 1;
  const id = `pings-eval-${ids}`;
  await createDb(env.DB)
    .insert(schema.evaluation)
    .values({
      id,
      workspaceId,
      installationId: 8,
      repositoryId: 6_000 + ids,
      repositoryFullName: "acme/web",
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      provider: "blacksmith",
      vcpus: 4,
      label: "blacksmith-4vcpu-ubuntu-2404",
      ref: "main",
      runs: 5,
      state: "dispatching",
      startedById,
      createdAt,
    });

  return id;
}

function window() {
  const until = new Date(Date.now() + 1_000);

  return { since: new Date(until.getTime() - PING_WINDOW_MS), until };
}

function about(pings: string[], name: string) {
  return pings.filter((ping) => ping.includes(name));
}

/** A queued ping's text, leaving out `ignored` test accounts. */
function render(message: OperatorPingMessage, ignored: number[] = [], now = Date.now()) {
  const db = createDb(env.DB);

  return renderOperatorPing(db, message, now, () => loadExclusions(db, ignored));
}

/** A queue batch of `bodies`, recording what was acked and retried. */
function batchOf(...bodies: OperatorPingMessage[]) {
  const acked: OperatorPingMessage[] = [];
  const retried: OperatorPingMessage[] = [];

  const messages = bodies.map((body) => ({
    id: crypto.randomUUID(),
    timestamp: new Date(),
    attempts: 1,
    body,
    ack: () => acked.push(body),
    retry: () => retried.push(body),
  }));

  const batch = {
    queue: "kinhin-relay-operator-pings",
    messages,
    ackAll: () => acked.push(...bodies),
    retryAll: () => retried.push(...bodies),
  } as unknown as MessageBatch<OperatorPingMessage>;

  return { batch, acked, retried };
}

function slackTexts(fetcher: { mock: { calls: unknown[][] } }) {
  return fetcher.mock.calls.map(
    (call) => (JSON.parse((call[1] as RequestInit).body as string) as { text: string }).text,
  );
}

describe("operator pings", () => {
  test("pings a signup and an App install", async () => {
    const { workspace: ws, user } = await workspace("Kiln Dev");
    expect(await render({ kind: "signup", userId: user.id })).toBe(
      `:wave: New signup: *${user.name}* (${user.email})`,
    );
    expect(await render({ kind: "install", workspaceId: ws.id })).toBe(
      `:electric_plug: App installed on the org *<https://github.com/${ws.slug}|${ws.slug}>* (all repos)`,
    );
    // A sign-in re-saving an old workspace isn't an install.
    expect(
      await render({ kind: "install", workspaceId: ws.id }, [], Date.now() + FIRST_FRESH_MS + 1),
    ).toBeNull();
  });

  test("pings a workspace's first machine, not one that arrived long ago", async () => {
    const { workspace: ws } = await workspace("First Machine");
    const now = Date.now();
    await machineArrives(ws.id, "machine.enrolled", new Date(now - 1_000));
    await machineArrives(ws.id, "machine.connected", new Date(now - 500));
    expect(await render({ kind: "first_machine", workspaceId: ws.id })).toBe(
      ":computer: *First Machine*: first machine connected, studio (Mac mini, macos)",
    );
    // A reconnect hours later: the first arrival is old news.
    expect(
      await render({ kind: "first_machine", workspaceId: ws.id }, [], now + FIRST_FRESH_MS + 1),
    ).toBeNull();
  });

  test("pings someone's first use of the Mac app", async () => {
    const { workspace: ws, user } = await workspace("Mac Co");
    await macAppUse(user.id, ws.id, new Date(Date.now() - 500));
    expect(await render({ kind: "mac_app", userId: user.id })).toBe(
      `:apple: *${user.name}* started using the Mac app 0.7.0 on studio (MacBook Pro) for *Mac Co*`,
    );
  });

  test("pings a workspace's first run on a machine, not one long ago", async () => {
    const { workspace: ws } = await workspace("First Run");
    const now = Date.now();
    await machineRun(ws.id, new Date(now - 2_000));
    await machineRun(ws.id, new Date(now - 1_000));
    expect(await render({ kind: "first_machine_run", workspaceId: ws.id })).toBe(
      ":tada: *First Run*: first run routed to a machine, started by dana",
    );
    expect(
      await render({ kind: "first_machine_run", workspaceId: ws.id }, [], now + FIRST_FRESH_MS + 1),
    ).toBeNull();
  });

  test("pings a workspace's first run on each cloud provider, but not evaluation runs", async () => {
    const { workspace: ws, user } = await workspace("Cloud Co");
    const now = Date.now();
    // An evaluation's run on Ubicloud doesn't count as their first cloud runner.
    const evaluation = await startEvaluation(ws.id, user.id, new Date(now - 5_000));
    const evalRun = 900_000 + ids;
    await createDb(env.DB)
      .update(schema.evaluation)
      .set({ runId: evalRun, repositoryId: 6_000 + evalRun })
      .where(eq(schema.evaluation.id, evaluation));
    await machineRun(ws.id, new Date(now - 4_000), "ubicloud", evalRun);

    const cloudRun = (provider: string) =>
      ({ kind: "first_cloud_run", workspaceId: ws.id, provider }) as const;

    expect(await render(cloudRun("ubicloud"))).toBeNull();

    await machineRun(ws.id, new Date(now - 3_000), "blacksmith");
    await machineRun(ws.id, new Date(now - 2_000), "blacksmith");
    await machineRun(ws.id, new Date(now - 1_000), "boat");
    expect(await render(cloudRun("blacksmith"))).toBe(
      ":cloud: *Cloud Co*: first run routed to *Blacksmith* (first cloud runner), started by dana",
    );
    expect(await render(cloudRun("boat"))).toBe(
      ":cloud: *Cloud Co*: first run routed to *Boat*, started by dana",
    );
    expect(await render(cloudRun("boat"), [], now + FIRST_FRESH_MS + 1)).toBeNull();
    expect(pingKey(cloudRun("boat"))).toBe(`first_cloud_run:${ws.id}:boat`);
  });

  test("pings each evaluation started, and not one an operator started", async () => {
    const { workspace: ws, user } = await workspace("Eval Co");
    const id = await startEvaluation(ws.id, user.id, new Date(Date.now() - 1_000));
    expect(await render({ kind: "evaluation", evaluationId: id })).toBe(
      `:test_tube: *Eval Co* started evaluating *Blacksmith* (4 vCPU, 5 runs) on <https://github.com/acme/web/blob/HEAD/.github/workflows/ci.yml|acme/web › CI>, started by ${user.name}`,
    );
    const db = createDb(env.DB);
    await db.update(schema.user).set({ role: "operator" }).where(eq(schema.user.id, user.id));
    const later = await startEvaluation(ws.id, user.id, new Date());
    expect(await render({ kind: "evaluation", evaluationId: later })).toBeNull();
  });

  test("the queue posts a ping once, however often it's queued", async () => {
    const { workspace: ws } = await workspace("Once Co");
    await machineArrives(ws.id, "machine.enrolled", new Date());
    await machineArrives(ws.id, "machine.connected", new Date());
    const fetcher = vi.fn(async () => new Response("ok"));
    const env2 = { ...env, OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x" };
    const message: OperatorPingMessage = { kind: "first_machine", workspaceId: ws.id };
    const first = batchOf(message, message);
    await handleOperatorPingBatch(first.batch, env2, Date.now(), fetcher as never);
    const second = batchOf(message);
    await handleOperatorPingBatch(second.batch, env2, Date.now(), fetcher as never);
    expect(slackTexts(fetcher)).toEqual([
      ":computer: *Once Co*: first machine connected, studio (Mac mini, macos)",
    ]);
    expect(first.acked).toHaveLength(2);
    expect(second.acked).toHaveLength(1);
  });

  test("a failed post retries, and the retry still posts", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { user } = await workspace("Retry Co");

    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("no", { status: 500 }))
      .mockResolvedValue(new Response("ok"));

    const env2 = { ...env, OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x" };
    const message: OperatorPingMessage = { kind: "signup", userId: user.id };
    const failed = batchOf(message, { kind: "text", text: "after" });
    await handleOperatorPingBatch(failed.batch, env2, Date.now(), fetcher as never);
    expect(failed.retried).toEqual([message]);
    expect(failed.acked).toEqual([{ kind: "text", text: "after" }]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("operator ping not sent"));

    const retry = batchOf(message);
    await handleOperatorPingBatch(retry.batch, env2, Date.now(), fetcher as never);
    expect(retry.acked).toEqual([message]);
    expect(slackTexts(fetcher).filter((text) => text.includes(user.email))).toHaveLength(2);
    error.mockRestore();
  });

  test("the queue drops pings without a Slack webhook", async () => {
    const fetcher = vi.fn(async () => new Response("ok"));
    const { batch, acked } = batchOf({ kind: "text", text: "hi" });
    await handleOperatorPingBatch(batch, env, Date.now(), fetcher as never);
    expect(acked).toHaveLength(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("batches unroutable runs into one ping per workspace, naming the latest", async () => {
    const { workspace: ws } = await workspace("Stuck Co");
    const now = Date.now();
    await unroutable(ws.id, new Date(now - 2_000), "nothing fits: machine offline");
    await unroutable(ws.id, new Date(now - 1_000), "nothing fits: github not set");
    const { since, until } = window();
    const pings = about(await collectOperatorPings(createDb(env.DB), since, until), "Stuck Co");
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatch(
      /^:warning: \*Stuck Co\*: 2 runs couldn't be routed in the last 15 minutes\. Latest in <https:\/\/github\.com\/acme\/app\/actions\/runs\/\d+\|acme\/app>: "nothing fits: github not set"$/,
    );
  });

  test("pings once when a workspace that adopted the relay takes it out", async () => {
    const { workspace: ws } = await workspace("Dropped Co");
    const db = createDb(env.DB);

    const [row] = await db
      .select({ installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, ws.id));

    const installationId = row!.installationId;
    const now = Date.now();
    const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000);
    await ciRun(installationId, hoursAgo(5), true);
    await ciRun(installationId, hoursAgo(4), false);
    await ciRun(installationId, hoursAgo(3), false);
    // The third run without the relay settles in this window.
    await ciRun(installationId, new Date(now - SETTLE_MS - 1_000), false);
    const { since, until } = window();
    const pings = about(await collectOperatorPings(db, since, until), "Dropped Co");
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatch(
      /^:leftwards_arrow_with_hook: \*Dropped Co\* took the relay out: 3 runs without it in <https:\/\/github\.com\/acme\/dropped\|acme\/dropped> since its last relay \(<https:\/\/github\.com\/acme\/dropped\/blob\/HEAD\/\.github\/workflows\/ci\.yml\|CI>, /,
    );
    const later = await collectOperatorPings(db, until, new Date(until.getTime() + PING_WINDOW_MS));
    expect(about(later, "Dropped Co")).toEqual([]);
  });

  test("runs off the default branch without the relay don't say it was taken out", async () => {
    // A gated relay skipped on a PR branch, or a branch that never had it: only main counts.
    const { workspace: ws } = await workspace("Branch Co");
    const db = createDb(env.DB);

    const [row] = await db
      .select({ installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, ws.id));

    const installationId = row!.installationId;
    const now = Date.now();
    await ciRun(installationId, new Date(now - 5 * 3_600_000), true);
    await ciRun(installationId, new Date(now - 4 * 3_600_000), false, "docs-only");
    await ciRun(installationId, new Date(now - 3 * 3_600_000), false, "docs-only");
    await ciRun(installationId, new Date(now - SETTLE_MS - 1_000), false, "docs-only");
    const { since, until } = window();
    expect(about(await collectOperatorPings(db, since, until), "Branch Co")).toEqual([]);
  });

  test("writes an uninstall's ping before the workspace is forgotten", async () => {
    const { workspace: ws } = await workspace("Gone Co");
    const db = createDb(env.DB);

    const [row] = await db
      .select({ installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, ws.id));

    const at = Date.now() + 3 * 24 * 3_600_000;
    expect(await uninstallPingText(env, db, row!.installationId, at)).toMatch(
      /^:wastebasket: App uninstalled from the .+ after 3 days$/,
    );
    // Already gone (an operator delete): nothing to say.
    expect(await uninstallPingText(env, db, 987_654_321, at)).toBeNull();
  });

  test("leaves out operators' signups and our own workspaces, but not a user's org with an operator in it", async () => {
    const db = createDb(env.DB);
    const member = await workspace("Ours Member");
    await db
      .update(schema.user)
      .set({ role: "operator" })
      .where(eq(schema.user.id, member.user.id));
    await machineArrives(member.workspace.id, "machine.connected", new Date());
    await unroutable(member.workspace.id, new Date(), "nothing fits");
    await macAppUse(member.user.id, member.workspace.id, new Date());

    // Installed by an operator who isn't a member (yet).
    const installed = await workspace("Ours Installed");
    await db
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.workspaceId, installed.workspace.id));
    await db
      .update(schema.githubInstallation)
      .set({ installerGithubId: member.githubId })
      .where(eq(schema.githubInstallation.id, installed.workspace.installationId));
    await machineRun(installed.workspace.id, new Date());

    // A real user's org that invited an operator in still pings.
    const theirs = await workspace("Theirs With Us");
    await db.insert(schema.workspaceMember).values({
      id: crypto.randomUUID(),
      workspaceId: theirs.workspace.id,
      userId: member.user.id,
      role: "member",
    });
    await unroutable(theirs.workspace.id, new Date(), "nothing fits");

    const { since, until } = window();
    const pings = await collectOperatorPings(db, since, until);
    expect(about(pings, "Theirs With Us")).toHaveLength(1);
    expect(about(pings, "Ours")).toEqual([]);
    expect(await render({ kind: "signup", userId: member.user.id })).toBeNull();
    expect(await render({ kind: "mac_app", userId: member.user.id })).toBeNull();
    expect(await render({ kind: "install", workspaceId: member.workspace.id })).toBeNull();
    expect(await render({ kind: "first_machine", workspaceId: member.workspace.id })).toBeNull();
    expect(await render({ kind: "install", workspaceId: installed.workspace.id })).toBeNull();
    expect(
      await render({ kind: "first_machine_run", workspaceId: installed.workspace.id }),
    ).toBeNull();
    expect(await render({ kind: "install", workspaceId: theirs.workspace.id })).not.toBeNull();
  });

  test("leaves out test accounts by GitHub id, but not workspaces real users are in", async () => {
    const db = createDb(env.DB);
    const tester = await workspace("Tester Only");
    await unroutable(tester.workspace.id, new Date(), "nothing fits");

    // A real user's workspace the test account joined still pings.
    const shared = await workspace("Shared With Tester");
    await db.insert(schema.workspaceMember).values({
      id: crypto.randomUUID(),
      workspaceId: shared.workspace.id,
      userId: tester.user.id,
      role: "member",
    });
    await unroutable(shared.workspace.id, new Date(), "nothing fits");

    // The test account's personal install, before anyone synced into it.
    const personal = await workspace("Tester Personal");
    await db
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.workspaceId, personal.workspace.id));
    await db
      .update(schema.githubInstallation)
      .set({ accountId: tester.githubId, accountType: "User" })
      .where(eq(schema.githubInstallation.id, personal.workspace.installationId));
    await machineRun(personal.workspace.id, new Date());

    const { since, until } = window();
    const ignored = [tester.githubId];
    const pings = await collectOperatorPings(db, since, until, ignored);
    expect(about(pings, "Tester Only")).toEqual([]);
    expect(about(pings, "Shared With Tester")).toHaveLength(1);
    expect(await render({ kind: "signup", userId: tester.user.id }, ignored)).toBeNull();
    expect(await render({ kind: "install", workspaceId: tester.workspace.id }, ignored)).toBeNull();
    expect(
      await render({ kind: "install", workspaceId: personal.workspace.id }, ignored),
    ).toBeNull();
    expect(
      await render({ kind: "first_machine_run", workspaceId: personal.workspace.id }, ignored),
    ).toBeNull();
    expect(
      await render({ kind: "install", workspaceId: shared.workspace.id }, ignored),
    ).not.toBeNull();

    // Without the list, the test account pings like anyone.
    const unfiltered = await collectOperatorPings(db, since, until);
    expect(about(unfiltered, "Tester Only")).toHaveLength(1);
    expect(await render({ kind: "signup", userId: tester.user.id })).not.toBeNull();
  });

  test("reads the ignore list from a comma-separated var", () => {
    expect(parseGithubIds(" 8841125, 42 ,,nope,-1")).toEqual([8841125, 42]);
    expect(parseGithubIds(undefined)).toEqual([]);
  });

  test("escapes names for Slack", async () => {
    const { workspace: ws } = await workspace("<!channel> & co");
    await unroutable(ws.id, new Date(), "nope");
    const { since, until } = window();
    const pings = await collectOperatorPings(createDb(env.DB), since, until);
    expect(about(pings, "&lt;!channel&gt; &amp; co")).toHaveLength(1);
    expect(pings.some((ping) => ping.includes("<!channel>"))).toBe(false);
  });

  test("posts each ping to the Slack webhook, and does nothing without one", async () => {
    const fetcher = vi.fn(async () => new Response("ok"));
    const { workspace: ws } = await workspace("Posted");
    await unroutable(ws.id, new Date(), "nope");
    const at = new Date(Date.now() + 1_000);

    expect(await sendOperatorPings(env, at, fetcher)).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();

    const url = "https://hooks.slack.com/services/T/B/x";
    const sent = await sendOperatorPings({ ...env, OPERATOR_SLACK_WEBHOOK_URL: url }, at, fetcher);
    expect(sent).toBeGreaterThan(0);
    expect(fetcher).toHaveBeenCalledTimes(sent);

    const bodies = fetcher.mock.calls.map(
      (call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string).text,
    );

    expect(bodies.some((text: string) => text.includes("*Posted*"))).toBe(true);
    expect((fetcher.mock.calls[0] as unknown as [string])[0]).toBe(url);
  });

  test("a failed post is logged and the rest still go out", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("no", { status: 500 }))
      .mockResolvedValue(new Response("ok"));

    const { workspace: a } = await workspace("Fail A");
    const { workspace: b } = await workspace("Fail B");
    await unroutable(a.id, new Date(), "x");
    await unroutable(b.id, new Date(), "y");
    const at = new Date(Date.now() + 1_000);
    const env2 = { ...env, OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x" };

    const total = (
      await collectOperatorPings(createDb(env.DB), new Date(at.getTime() - PING_WINDOW_MS), at)
    ).length;

    const sent = await sendOperatorPings(env2, at, fetcher as unknown as typeof fetch);
    expect(sent).toBe(total - 1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("operator ping not sent"));
    error.mockRestore();
  });
});
