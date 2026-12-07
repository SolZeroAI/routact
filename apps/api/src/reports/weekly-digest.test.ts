import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { notificationSettings, setNotification } from "../notifications.ts";
import * as testing from "../testing.ts";
import { DAY_MS } from "../time.ts";
import { base64url } from "../base64url.ts";
import { readUnsubscribeToken, unsubscribeToken } from "../unsubscribe.ts";
import type { breakdown } from "./breakdown.ts";
import {
  collectWeeklyDigest,
  digestChanges,
  digestWeek,
  periodLabel,
  sendWeeklyDigest,
} from "./weekly-digest.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

type Row = Awaited<ReturnType<typeof breakdown>>["rows"][number];

const workflow = (key: string, counts: Partial<Row>): Row => ({
  key,
  repository: "acme/web",
  workflow: key,
  runs: 20,
  jobs: 40,
  minutes: 100,
  billedMinutes: 110,
  cost: 0,
  failures: 0,
  runnerFailures: 0,
  waitSeconds: null,
  ...counts,
});

describe("digest week", () => {
  test("Monday's run covers Monday to Monday UTC before it", () => {
    const week = digestWeek(new Date("2026-11-30T13:00:00Z"))!;
    expect(new Date(week.from).toISOString()).toBe("2026-11-23T00:00:00.000Z");
    expect(new Date(week.to).toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(periodLabel(week)).toBe("Nov 23 – 29");
  });

  test("other days send nothing, and a week across months names both", () => {
    expect(digestWeek(new Date("2026-12-01T13:00:00Z"))).toBeNull();
    const from = Date.UTC(2026, 10, 30);
    expect(periodLabel({ from, to: from + 7 * DAY_MS })).toBe("Nov 30 – Dec 6");
  });
});

describe("digestChanges", () => {
  const none = { actions: [], workflows: [], priorWorkflows: [], unroutable: 0 };

  test("says nothing about a steady week", () => {
    expect(
      digestChanges({
        ...none,
        workflows: [workflow("ci", { failures: 2 })],
        priorWorkflows: [workflow("ci", { failures: 2 })],
      }),
    ).toEqual([]);
  });

  test("leads with GitHub minutes, then failures, routing and heavier runs", () => {
    const changes = digestChanges({
      actions: [
        {
          accountLogin: "acme",
          usedMinutes: 2410,
          quotaMinutes: 3000,
          projection: {
            outlook: "runs_out",
            minutesPerDay: 200,
            projectedMinutes: 4000,
            runsOutAt: "2026-12-09T00:00:00.000Z",
            resetsAt: "2027-01-01T00:00:00.000Z",
          },
        },
      ],
      workflows: [workflow("e2e", { failures: 31 }), workflow("build", { runs: 20, minutes: 122 })],
      priorWorkflows: [
        workflow("e2e", { failures: 9 }),
        workflow("build", { runs: 20, minutes: 74 }),
      ],
      unroutable: 14,
    });

    expect(changes.map((c) => `${c.lead} ${c.detail}`)).toEqual([
      "GitHub minutes run out Dec 9. acme used 2,410 of 3,000, and they reset Jan 1.",
      "e2e fails more often. 31 failed jobs on acme/web, up from 9.",
      "14 jobs couldn't route. No runner in your order could take them. Activity shows why.",
      "build takes more minutes per run. 6.1 min a run on acme/web, up from 3.7.",
    ]);
    expect(changes.map((c) => c.url)).toEqual([
      "/providers/github",
      "/history",
      "/activity",
      "/performance",
    ]);
  });

  test("needs enough failures and runs before calling a change", () => {
    expect(
      digestChanges({
        ...none,
        workflows: [
          workflow("lint", { failures: 4 }),
          workflow("deploy", { runs: 5, minutes: 50 }),
        ],
        priorWorkflows: [workflow("deploy", { runs: 5, minutes: 10 })],
      }),
    ).toEqual([]);
  });
});

let ids = 0;

// A Monday far from now, so these jobs mix with no other test's.
const WEEK = Date.UTC(2031, 0, 6);

async function job(
  installationId: number,
  at: number,
  { minutes, machine, failed }: { minutes: number; machine?: boolean; failed?: boolean },
) {
  ids += 1;
  await createDb(env.DB)
    .insert(schema.jobTiming)
    .values({
      id: 81_000_000 + ids,
      installationId,
      repositoryId: 6_000,
      repositoryFullName: "acme/web",
      runId: 81_000_000 + ids,
      runAttempt: 1,
      workflowName: "ci",
      name: "test",
      labels: machine ? [`rr-${ids}`] : ["ubuntu-latest"],
      conclusion: failed ? "failure" : "success",
      runnerName: "runner",
      machineId: machine ? "m-1" : null,
      queuedAt: new Date(at - minutes * 60_000 - 1_000),
      startedAt: new Date(at - minutes * 60_000),
      completedAt: new Date(at),
    });
}

describe("weekly digest email", () => {
  test("adds up the week by provider and day, against the week before", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "digest-acme");
    const at = (day: number) => WEEK + day * DAY_MS + 12 * 3_600_000;
    await job(workspace.installationId, at(0), { minutes: 30, machine: true });
    await job(workspace.installationId, at(2), { minutes: 10 });
    await job(workspace.installationId, at(2), { minutes: 10, failed: true });
    await job(workspace.installationId, at(-3), { minutes: 20, machine: true });

    // Two jobs passed Blacksmith at its minutes limit, one at its runway, and one GitHub at its
    // spend limit; one outside the week doesn't count.
    const decision = (at: number, skipped: { key: string; reason: string }[]) => {
      ids += 1;

      return {
        workspaceId: workspace.id,
        repositoryId: 6_000,
        runId: 81_000_000 + ids,
        runAttempt: 1,
        step: "machine",
        skipped,
        notInOrder: [],
        machine: [],
        github: [],
        createdAt: new Date(at),
      };
    };

    await createDb(env.DB)
      .insert(schema.routeDecision)
      .values([
        decision(at(1), [{ key: "blacksmith", reason: "minutes_limit" }]),
        decision(at(1), [{ key: "blacksmith", reason: "minutes_runway" }]),
        decision(at(2), [
          { key: "blacksmith", reason: "minutes_limit" },
          { key: "github", reason: "spend_limit" },
        ]),
        decision(at(3), [{ key: "depot", reason: "busy" }]),
        decision(at(-2), [{ key: "blacksmith", reason: "minutes_limit" }]),
      ]);

    const digest = await collectWeeklyDigest(createDb(env.DB), workspace.id, "Acme", {
      from: WEEK,
      to: WEEK + 7 * DAY_MS,
    });

    expect(digest).toMatchObject({
      period: "Jan 6 – 12",
      minutes: 50,
      runs: 3,
      passed: (2 / 3) * 100,
      prior: { minutes: 20, runs: 1, passed: 100 },
      dayLabels: ["M", "T", "W", "T", "F", "S", "S"],
      workflows: [{ name: "ci", repository: "acme/web", minutes: 50 }],
    });
    expect(digest!.providers.map((p) => [p.id, p.name, p.minutes, p.perDay])).toEqual([
      ["machine", "Your machines", 30, [30, 0, 0, 0, 0, 0, 0]],
      ["github", "GitHub", 20, [0, 0, 20, 0, 0, 0, 0]],
    ]);
    expect(digest!.providers[0]!.spend).toBe(0);
    expect(digest!.limits).toEqual([
      { name: "Blacksmith", kind: "minutes", jobs: 3 },
      { name: "GitHub", kind: "spend", jobs: 1 },
    ]);
    // No GitHub billing read or provider connection yet, so no included minutes to show.
    expect(digest!.allowances).toEqual([]);
  });

  test("notes a GitHub minutes limit it couldn't apply, only while there's a limit", async () => {
    const { cookie, user } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "digest-unread");
    const db = createDb(env.DB);
    await job(workspace.installationId, WEEK + DAY_MS, { minutes: 10 });
    await db.insert(schema.actionsBilling).values({
      installationId: workspace.installationId,
      checkedAt: new Date(WEEK),
      failure: "missing_permission",
      error: "refused",
    });

    const collect = () =>
      collectWeeklyDigest(db, workspace.id, "Acme", { from: WEEK, to: WEEK + 7 * DAY_MS });

    expect((await collect())!.unreadMinutes).toEqual([]);
    await db.insert(schema.repoRunnerOrder).values({
      workspaceId: workspace.id,
      repositoryId: 6_000,
      repository: "digest-unread/web",
      runnerOrder: JSON.stringify({ steps: [{ key: "github", limit: { percent: 80 } }] }),
      updatedBy: user.id,
      updatedAt: new Date(WEEK),
    });
    expect((await collect())!.unreadMinutes).toEqual([
      { account: "digest-unread", accountType: "Organization", reason: "missing_permission" },
    ]);
  });

  test("skips a week with no jobs", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Quiet", "digest-quiet");
    expect(
      await collectWeeklyDigest(createDb(env.DB), workspace.id, "Quiet", {
        from: WEEK,
        to: WEEK + 7 * DAY_MS,
      }),
    ).toBeNull();
  });

  test("emails owners and admins who want it, with a one-click unsubscribe", async () => {
    const owner = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, owner.cookie, "Mail", "digest-mail");
    const admin = await testing.joinWorkspace(env, workspace.id, "admin");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    await setNotification(createDb(env.DB), admin.user.id, "weekly-digest", false);
    await job(workspace.installationId, WEEK + DAY_MS, { minutes: 12 });

    type Sent = { to: string; subject: string; html: string; headers: Record<string, string> };

    const send = vi.fn(async (_message: Sent) => ({
      messageId: "m",
    }));

    const mailEnv = {
      ...env,
      DASHBOARD_URL: "https://app.example",
      EMAIL: { send },
    } as unknown as Env;

    await sendWeeklyDigest(mailEnv, workspace.id, WEEK);

    expect(send.mock.calls.map(([message]) => message.to)).toEqual([owner.user.email]);
    expect(member.user.email).not.toBe(owner.user.email);
    const sent = send.mock.calls[0]![0];
    expect(sent.subject).toBe("Your CI, Jan 6 – 12: 12 minutes, 100% passed (Mail)");
    expect(sent.html).toContain("https://app.example/usage?workspace=digest-mail");
    const url = sent.headers["List-Unsubscribe"]!.slice(1, -1);
    expect(url).toMatch(/^https:\/\/app\.example\/api\/unsubscribe\//);
    expect(sent.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");

    // The mail client's one-click POST turns it off for this workspace, and the next week skips
    // them; their other workspaces still send.
    const path = new URL(url).pathname.replace(/^\/api/, "");
    const page = await testing.call(env, path, "", undefined, "GET");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Unsubscribe from the weekly CI digest for Mail?");
    const done = await testing.call(env, path, "", "List-Unsubscribe=One-Click");
    expect(done.status).toBe(200);
    send.mockClear();
    await sendWeeklyDigest(mailEnv, workspace.id, WEEK);
    expect(send).not.toHaveBeenCalled();
    const settings = await notificationSettings(createDb(env.DB), owner.user);
    expect(settings.find((n) => n.type === "weekly-digest")).toMatchObject({
      enabled: true,
      workspaces: [{ id: workspace.id, enabled: false }],
    });
  });
});

describe("unsubscribe tokens", () => {
  test("read back what was signed, and nothing tampered with", async () => {
    const token = await unsubscribeToken("secret", "user.1", "ws.1", "weekly-digest");
    expect(await readUnsubscribeToken("secret", token)).toEqual({
      userId: "user.1",
      workspaceId: "ws.1",
      type: "weekly-digest",
    });
    expect(await readUnsubscribeToken("other", token)).toBeNull();
    const [user, workspace, , signature] = token.split(".");
    expect(
      await readUnsubscribeToken("secret", `${user}.${workspace}.machine-connected.${signature}`),
    ).toBeNull();
    expect(await readUnsubscribeToken("secret", `${user}.weekly-digest.${signature}`)).toBeNull();
    expect(await readUnsubscribeToken("secret", "nonsense")).toBeNull();
  });

  test("still reads the first digests' links, which name no workspace", async () => {
    const signature = await crypto.subtle.sign(
      "HMAC",
      await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode("secret"),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ),
      new TextEncoder().encode("unsubscribe:user.1:weekly-digest"),
    );

    const token = `${base64url(new TextEncoder().encode("user.1"))}.weekly-digest.${base64url(new Uint8Array(signature))}`;
    expect(await readUnsubscribeToken("secret", token)).toEqual({
      userId: "user.1",
      workspaceId: null,
      type: "weekly-digest",
    });
  });

  test("a bad link shows a page, not a JSON error", async () => {
    const response = await testing.call(
      env,
      "/unsubscribe/bad.weekly-digest.sig",
      "",
      undefined,
      "GET",
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("This link doesn't work");
  });
});
