import { recordEvent } from "../ingest/activity-log.ts";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { PING_WINDOW_MS, readUninstall } from "./operator-pings.ts";
import {
  activityProductEvent,
  collectProductEvents,
  sendProductEvents,
  sendUninstallEvent,
  type ProductEvent,
} from "./product-events.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

let ids = 0;

async function workspace(name: string) {
  ids += 1;
  const { cookie, user, githubId } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, name, `events-${ids}`);

  return { workspace, user, githubId };
}

async function machineArrives(
  workspaceId: string,
  machineId: string,
  type: "machine.enrolled" | "machine.connected",
  occurredAt: Date,
  userId: string | null = null,
) {
  const db = createDb(env.DB);
  await db
    .insert(schema.machine)
    .values({ id: machineId, workspaceId, userId, name: "studio", os: "macos", arch: "arm64" })
    .onConflictDoNothing();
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

async function routed(
  workspaceId: string,
  step: string,
  createdAt: Date,
  startedById: number | null = null,
) {
  ids += 1;
  await createDb(env.DB)
    .insert(schema.routeDecision)
    .values({
      workspaceId,
      repositoryId: 9_000 + ids,
      runId: ids,
      runAttempt: 1,
      step,
      runner: `rr-${ids}`,
      skipped: [],
      notInOrder: [],
      machine: [],
      github: [],
      startedById,
      createdAt,
    });
}

function window() {
  const until = new Date(Date.now() + 1_000);

  return { since: new Date(until.getTime() - PING_WINDOW_MS), until };
}

const forWorkspace = (events: ProductEvent[], id: string) =>
  events.filter(
    (e) =>
      (e.properties.$groups as { workspace?: string } | undefined)?.workspace === id ||
      e.properties.$group_key === id,
  );

describe("product events", () => {
  test("a signup and an App install, credited to the installer", async () => {
    const { workspace: ws, user, githubId } = await workspace("Kiln Events");
    const db = createDb(env.DB);

    const [row] = await db
      .select({ installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, ws.id));

    await db
      .update(schema.githubInstallation)
      .set({ installerGithubId: githubId })
      .where(eq(schema.githubInstallation.id, row!.installationId!));
    const { since, until } = window();
    const events = await collectProductEvents(db, since, until);
    const signup = events.find((e) => e.event === "signed_up" && e.distinct_id === user.id);
    expect(signup?.properties).toEqual({ app: "api" });
    const install = forWorkspace(events, ws.id);
    expect(install.map((e) => e.event)).toEqual(["$groupidentify", "github_app_installed"]);
    expect(install[0]?.properties).toMatchObject({
      $group_type: "workspace",
    });
    // Ids only: no workspace name or slug.
    expect(install[0]?.properties.$group_set).toEqual({ account_type: "organization" });
    // PostHog discards a personless $groupidentify.
    expect(install[0]?.properties.$process_person_profile).toBeUndefined();
    expect(install[1]).toMatchObject({
      distinct_id: user.id,
      properties: { $groups: { workspace: ws.id }, account_type: "organization" },
    });
  });

  test("a machine's first arrival in a workspace, not its reconnects", async () => {
    const { workspace: ws, user } = await workspace("Machine Events");
    const now = Date.now();
    await machineArrives(
      ws.id,
      `ev-m-${ws.id}`,
      "machine.enrolled",
      new Date(now - 1_000),
      user.id,
    );
    await machineArrives(ws.id, `ev-m-${ws.id}`, "machine.connected", new Date(now - 500), user.id);
    const db = createDb(env.DB);
    const { since, until } = window();

    const machines = forWorkspace(await collectProductEvents(db, since, until), ws.id).filter(
      (e) => e.event === "machine_connected",
    );

    expect(machines).toHaveLength(1);
    expect(machines[0]).toMatchObject({
      distinct_id: user.id,
      properties: { machine_id: `ev-m-${ws.id}`, os: "macos", source: "connect" },
    });

    // A reconnect in the next window isn't an arrival.
    await machineArrives(
      ws.id,
      `ev-m-${ws.id}`,
      "machine.connected",
      new Date(until.getTime() + 1_000),
      user.id,
    );
    const later = await collectProductEvents(db, until, new Date(until.getTime() + PING_WINDOW_MS));
    expect(forWorkspace(later, ws.id).filter((e) => e.event === "machine_connected")).toEqual([]);
  });

  test("every routed job: a machine job is the person's, others the workspace's", async () => {
    const { workspace: ws, user, githubId } = await workspace("Routing Events");
    const now = Date.now();
    await routed(ws.id, "machine", new Date(now - 2_000), githubId);
    await routed(ws.id, "github", new Date(now - 1_000), githubId);
    const { since, until } = window();

    const jobs = forWorkspace(
      await collectProductEvents(createDb(env.DB), since, until),
      ws.id,
    ).filter((e) => e.event === "job_routed");

    expect(jobs.map((e) => e.properties.step)).toEqual(["machine", "github"]);
    expect(jobs[0]?.distinct_id).toBe(user.id);
    expect(jobs[0]?.properties).toMatchObject({ $groups: { workspace: ws.id } });
    expect(jobs[0]?.properties.$process_person_profile).toBeUndefined();
    // Not personless: PostHog drops the group from personless events.
    expect(jobs[1]).toMatchObject({
      distinct_id: `workspace:${ws.id}`,
      properties: { $groups: { workspace: ws.id } },
    });
    expect(jobs[1]?.properties.$process_person_profile).toBeUndefined();
  });

  test("a machine job goes to the machine's owner, not whoever started the run", async () => {
    const { workspace: ws, user: owner } = await workspace("Owner Events");
    const { githubId: starterGithubId } = await workspace("Starter Events");
    const db = createDb(env.DB);
    const machineId = `ev-owner-${ws.id}`;
    await db
      .insert(schema.machine)
      .values({ id: machineId, workspaceId: ws.id, userId: owner.id, name: "studio" });

    const [row] = await db
      .select({ installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, ws.id));

    await routed(ws.id, "machine", new Date(Date.now() - 1_000), starterGithubId);
    // routed() gave this run repository 9000 + ids and run id ids.
    await db.insert(schema.workflowJob).values({
      id: 990_000 + ids,
      installationId: row!.installationId!,
      repositoryId: 9_000 + ids,
      repositoryFullName: "acme/app",
      runId: ids,
      runAttempt: 1,
      kind: "job",
      name: "build",
      labels: ["rr-1"],
      headSha: "abc",
      status: "in_progress",
      machineId,
      githubCreatedAt: new Date(),
    });
    const { since, until } = window();

    const jobs = forWorkspace(await collectProductEvents(db, since, until), ws.id).filter(
      (e) => e.event === "job_routed",
    );

    expect(jobs.map((e) => e.distinct_id)).toEqual([owner.id]);
  });

  test("someone who turned analytics off: no signup, and their part goes to the workspace", async () => {
    const { workspace: ws, user, githubId } = await workspace("Quiet Events");
    const db = createDb(env.DB);
    await db
      .update(schema.user)
      .set({ analyticsOffAt: new Date() })
      .where(eq(schema.user.id, user.id));
    await machineArrives(ws.id, `ev-q-${ws.id}`, "machine.enrolled", new Date(), user.id);
    await routed(ws.id, "machine", new Date(), githubId);
    const { since, until } = window();
    const events = await collectProductEvents(db, since, until);
    expect(events.filter((e) => e.distinct_id === user.id)).toEqual([]);
    const theirs = forWorkspace(events, ws.id).filter((e) => e.event !== "$groupidentify");
    expect(theirs.map((e) => e.event).sort()).toEqual([
      "github_app_installed",
      "job_routed",
      "machine_connected",
    ]);
    expect(new Set(theirs.map((e) => e.distinct_id))).toEqual(new Set([`workspace:${ws.id}`]));
  });

  test("settings changes and members joining from the Activity log, without names", async () => {
    const { workspace: ws, user } = await workspace("Settings Events");
    const db = createDb(env.DB);
    await recordEvent(db, {
      workspaceId: ws.id,
      actorUserId: user.id,
      type: "settings.runner_order",
      data: {
        via: "agent",
        agent: "Claude",
        steps: [{ key: "machine" }, { key: "github" }],
        repository: "acme/secret-app",
      },
    });
    await recordEvent(db, {
      workspaceId: ws.id,
      actorUserId: user.id,
      type: "settings.ai",
      data: { via: "dashboard", enabled: false },
    });
    await recordEvent(db, {
      workspaceId: ws.id,
      actorUserId: user.id,
      type: "member.joined",
      data: { name: "Ada", email: "ada@example.com", role: "member" },
    });
    const { since, until } = window();
    const events = forWorkspace(await collectProductEvents(db, since, until), ws.id);
    const order = events.find((e) => e.event === "runner_order_changed");
    expect(order).toMatchObject({
      distinct_id: user.id,
      properties: {
        via: "agent",
        agent: "Claude",
        scope: "repo",
        action: "set",
        steps: 2,
        providers: ["machine", "github"],
      },
    });
    expect(events.find((e) => e.event === "setting_changed")?.properties).toMatchObject({
      setting: "ai",
      via: "dashboard",
    });
    expect(events.find((e) => e.event === "member_joined")?.properties).toMatchObject({
      role: "member",
    });
    const sent = JSON.stringify(events);
    expect(sent).not.toContain("secret-app");
    expect(sent).not.toContain("ada@example.com");
    expect(sent).not.toContain("Settings Events");
  });

  test("an agent connecting, with its app name", async () => {
    const { workspace: ws, user } = await workspace("Agent Events");
    const db = createDb(env.DB);
    ids += 1;
    await db.insert(schema.oauthClient).values({
      id: `client-${ids}`,
      clientId: `client-${ids}`,
      name: "Claude Code",
      redirectUris: ["http://localhost/cb"],
    });
    await db.insert(schema.agentGrant).values({ id: `grant-${ids}`, userId: user.id });
    await db
      .insert(schema.agentGrantWorkspace)
      .values({ grantId: `grant-${ids}`, workspaceId: ws.id });
    await db.insert(schema.oauthConsent).values({
      id: `consent-${ids}`,
      clientId: `client-${ids}`,
      userId: user.id,
      referenceId: `grant-${ids}`,
      scopes: ["openid"],
      createdAt: new Date(),
    });
    const { since, until } = window();

    const agents = forWorkspace(await collectProductEvents(db, since, until), ws.id).filter(
      (e) => e.event === "agent_connected",
    );

    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      distinct_id: user.id,
      properties: { client: "Claude Code" },
    });
  });

  test("an App uninstall goes out right away, before its workspace is deleted", async () => {
    const { workspace: ws } = await workspace("Uninstall Events");
    const db = createDb(env.DB);

    const [row] = await db
      .select({ installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, ws.id));

    const uninstall = await readUninstall(env, db, row!.installationId!);
    expect(uninstall).toMatchObject({ workspaceId: ws.id, accountType: "organization", days: 0 });
    const sent: { batch: ProductEvent[] }[] = [];

    const fetcher = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));

      return new Response("{}");
    }) as unknown as typeof fetch;

    expect(
      await sendUninstallEvent({ ...env, POSTHOG_TOKEN: "phc_test" }, uninstall!, fetcher),
    ).toBe(true);
    expect(sent[0]?.batch[0]).toMatchObject({
      event: "github_app_uninstalled",
      distinct_id: `workspace:${ws.id}`,
      properties: {
        $groups: { workspace: ws.id },
        account_type: "organization",
        days_installed: 0,
      },
    });
  });

  test("leaves out operators, their workspaces and test accounts", async () => {
    const { workspace: ws, user } = await workspace("Ours");
    await createDb(env.DB)
      .update(schema.user)
      .set({ role: "operator" })
      .where(eq(schema.user.id, user.id));
    const tester = await workspace("Test Account");
    const { since, until } = window();
    const events = await collectProductEvents(createDb(env.DB), since, until, [tester.githubId]);
    expect(events.filter((e) => e.distinct_id === user.id)).toEqual([]);
    expect(forWorkspace(events, ws.id)).toEqual([]);
    expect(events.filter((e) => e.distinct_id === tester.user.id)).toEqual([]);
    expect(forWorkspace(events, tester.workspace.id)).toEqual([]);
  });

  test("sends one batch with the token, and nothing without one", async () => {
    await workspace("Batch Events");
    const sent: { url: string; body: { api_key: string; batch: ProductEvent[] } }[] = [];

    const fetcher = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });

      return new Response("{}");
    }) as unknown as typeof fetch;

    const at = new Date(Date.now() + 1_000);

    expect(await sendProductEvents({ ...env, POSTHOG_TOKEN: undefined }, at, fetcher)).toBe(0);
    expect(sent).toEqual([]);

    const count = await sendProductEvents({ ...env, POSTHOG_TOKEN: "phc_test" }, at, fetcher);
    expect(count).toBeGreaterThan(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://us.i.posthog.com/batch/");
    expect(sent[0]?.body.api_key).toBe("phc_test");
    expect(sent[0]?.body.batch).toHaveLength(count);
  });
});

describe("activityProductEvent", () => {
  test("a job that couldn't route keeps its skip reasons, not its repo or message", () => {
    const event = activityProductEvent({
      type: "job.unroutable",
      data: {
        repository: "acme/app",
        runId: 1,
        runAttempt: 1,
        workflow: "ci.yml",
        job: "relay",
        reason: "No runner in acme/app could take it",
        walk: {
          step: null,
          skipped: [
            { key: "machine", reason: "machine_full" },
            { key: "github", reason: "minutes_limit" },
          ],
        },
      },
    } as never);

    expect(event).toEqual({
      name: "job_unroutable",
      properties: { before_order: false, skip_reasons: ["machine_full", "minutes_limit"] },
    });
  });

  test("letting an agent change settings", () => {
    expect(
      activityProductEvent({
        type: "settings.agent_writes",
        data: { via: "dashboard", client: "Claude Code", enabled: true },
      }),
    ).toEqual({ name: "agent_writes_allowed", properties: { on: true, client: "Claude Code" } });
  });

  test("other Activity types aren't product events", () => {
    expect(activityProductEvent({ type: "job.routed", data: {} })).toBeNull();
  });
});
