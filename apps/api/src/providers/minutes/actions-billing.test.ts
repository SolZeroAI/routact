import { generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import {
  type AccountUsage,
  accountUsage,
  burnRate,
  cycleStart,
  pollActionsUsage,
  pollInstallation,
  REFUSED_RETRY_MS,
} from "./actions-billing.ts";
import { createDb, schema } from "../../db/index.ts";
import { syncAppInstallations } from "../../github/enterprise.ts";
import type { Env } from "../../env.ts";
import type { InstallationTask } from "../../github/installation-queue.ts";
import { runInstallationTask } from "../../github/installation-tasks.ts";
import { recordSpendInstallation } from "../../github/spend-app.ts";
import * as testing from "../../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const NOW = new Date("2026-11-08T20:00:00Z");
let ids = 0;

async function connectedOrg(accountType = "Organization", { ownerIsAccount = true } = {}) {
  ids += 1;
  const { cookie: signedIn, user, githubToken } = await testing.signIn(env);

  const { workspace, cookie } = await testing.createWorkspace(
    env,
    signedIn,
    `Billing ${ids}`,
    `billing-${ids}`,
  );

  const installationId = 7000 + ids;
  const org = `billing-org-${ids}`;
  const db = createDb(env.DB);

  // A personal account is owned by the GitHub user who signed in and made the workspace, unless a
  // test wants an owner who isn't here.
  const [ownerAccount] = await db
    .select({ accountId: schema.account.accountId })
    .from(schema.account)
    .where(eq(schema.account.userId, user.id));

  await db.insert(schema.githubInstallation).values({
    id: installationId,
    accountId:
      accountType === "Organization" || !ownerIsAccount
        ? installationId
        : Number(ownerAccount!.accountId),
    accountLogin: org,
    accountType,
  });
  await testing.useInstallation(env, workspace.id, installationId);
  await db.insert(schema.githubRepository).values([
    {
      id: installationId * 10,
      installationId,
      fullName: `${org}/app`,
      private: true,
      githubStateAt: NOW,
    },
    {
      id: installationId * 10 + 1,
      installationId,
      fullName: `${org}/site`,
      private: false,
      githubStateAt: NOW,
    },
  ]);

  return { db, cookie, installationId, org, workspaceId: workspace.id, githubToken };
}

function item(day: string, repositoryName: string, quantity: number, sku = "Actions Linux") {
  const rate = sku === "Actions macOS" ? 0.062 : 0.006;
  const gross = quantity * rate;

  return {
    date: `${day}T05:22:12Z`,
    product: "actions",
    sku,
    quantity,
    unitType: "Minutes",
    pricePerUnit: rate,
    grossAmount: gross,
    discountAmount: gross,
    netAmount: 0,
    organizationName: "org",
    repositoryName,
  };
}

function spendEvent(action: string, accountId: number, login: string, id: number) {
  return {
    app: "spend" as const,
    event: "installation" as const,
    action,
    deliveryId: `d-${action}`,
    installationId: id,
    receivedAt: new Date().toISOString(),
    installation: {
      id,
      account: { id: accountId, login, type: "Organization" },
      repositorySelection: "all" as const,
      suspendedAt: null,
    },
    repositories: [],
  };
}

interface GitHubFake {
  plan?: string;
  usage?: unknown[];
  usageStatus?: number;
  // Tokens (as their Authorization header) whose usage reads GitHub refuses.
  refuse?: string[];
  budgets?: unknown[];
  // What GET /app/installations lists.
  appInstallations?: unknown[];
  // Usage reports per account, by the account's name in the path; others get `usage`.
  usageFor?: Record<string, unknown[]>;
  // An enterprise's cost centers, by id, and the usage each one's report holds.
  costCenters?: Record<string, unknown[]>;
}

function fakeGitHub(fake: GitHubFake) {
  const calls: string[] = [];
  const tokens: Record<string, string> = {};
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);

    if (!url.startsWith("https://api.github.com/")) return realFetch(input, init);
    const { pathname, search } = new URL(url);
    calls.push(pathname + search);
    tokens[pathname] = new Headers(init?.headers).get("authorization") ?? "";

    if (pathname.endsWith("/settings/billing/usage")) {
      if (fake.usageStatus) return new Response("Forbidden", { status: fake.usageStatus });

      if (fake.refuse?.includes(tokens[pathname]!))
        return new Response("Forbidden", { status: 403 });
      const center = new URLSearchParams(search).get("cost_center_id");

      if (center) return Response.json({ usageItems: fake.costCenters?.[center] ?? [] });

      const own = Object.entries(fake.usageFor ?? {}).find(([name]) =>
        pathname.includes(`/${name}/`),
      );

      return Response.json({ usageItems: own ? own[1] : (fake.usage ?? []) });
    }

    const minted = pathname.match(/^\/app\/installations\/(\d+)\/access_tokens$/);

    if (minted) return Response.json({ token: `spend-${minted[1]}` }, { status: 201 });

    if (pathname === "/app/installations") return Response.json(fake.appInstallations ?? []);

    if (pathname.endsWith("/settings/billing/cost-centers"))
      return Response.json({
        costCenters: Object.keys(fake.costCenters ?? {}).map((id) => ({ id, name: id })),
      });

    if (pathname.endsWith("/settings/billing/budgets"))
      return Response.json({ budgets: fake.budgets ?? [] });

    if (pathname.startsWith("/orgs/") || pathname === "/user")
      return Response.json({ plan: { name: fake.plan ?? "free" } });

    return new Response("not found", { status: 404 });
  });

  return Object.assign(calls, { tokens });
}

const actionsBudget = {
  id: "b1",
  budget_type: "ProductPricing",
  budget_product_sku: "actions",
  budget_scope: "organization",
  budget_amount: 0,
  prevent_further_usage: true,
  budget_alerting: { will_alert: true, alert_recipients: ["atticoos"] },
};

describe("pollInstallation", () => {
  test("stores month totals per repo and SKU, plan and budget, and counts private and unknown repos", async () => {
    const { db, installationId, org } = await connectedOrg();

    const calls = fakeGitHub({
      plan: "free",
      usage: [
        item("2026-11-04", "app", 284),
        item("2026-11-06", "app", 16), // same repo and SKU on another day: one month row
        item("2026-11-04", "site", 500), // public: free, doesn't count
        item("2026-11-05", "unmirrored", 10), // unknown: counts as private
        item("2026-11-05", "app", 5, "Actions macOS"), // 5 macOS minutes use ~51.7 Linux minutes
        item("2026-10-31", "app", 999), // last cycle
        { ...item("2026-11-05", "app", 3), product: "copilot" },
      ],
      budgets: [actionsBudget, { ...actionsBudget, budget_product_sku: "packages" }],
    });

    await pollInstallation(db, "tok", { id: installationId, accountLogin: org }, NOW);

    expect(calls).toContain(`/organizations/${org}/settings/billing/usage?year=2026&month=11`);

    const rows = await db
      .select()
      .from(schema.actionsUsage)
      .where(eq(schema.actionsUsage.installationId, installationId));

    expect(rows).toHaveLength(4);
    expect(
      rows.find((row) => row.repositoryName === "app" && row.sku === "Actions Linux"),
    ).toMatchObject({
      quantity: 300,
      cycleStart: new Date("2026-11-01T00:00:00Z"),
    });

    const usage = (await accountUsage(db, installationId, NOW)) as AccountUsage;
    expect(usage).toMatchObject({
      status: "ok",
      reason: null,
      plan: "free",
      quotaMinutes: 2000,
      usedMinutes: 361.7,
      netAmount: 0,
      budget: { amountUsd: 0, preventFurtherUsage: true },
      cycleStart: "2026-11-01T00:00:00.000Z",
      readAt: NOW.toISOString(),
      burnRatePerHour: null,
    });
  });

  test("keeps each day's private minutes, and the dashboard's read projects the cycle from them", async () => {
    const { db, installationId, org } = await connectedOrg();
    fakeGitHub({
      plan: "free",
      usage: [
        item("2026-11-03", "app", 100),
        item("2026-11-03", "unmirrored", 20),
        item("2026-11-03", "site", 500), // public: doesn't count
        item("2026-11-05", "app", 5, "Actions macOS"),
        item("2026-10-31", "app", 999), // last cycle
      ],
    });
    await pollInstallation(db, "tok", { id: installationId, accountLogin: org }, NOW);

    const days = await db
      .select({ day: schema.actionsUsageDay.day, usedMinutes: schema.actionsUsageDay.usedMinutes })
      .from(schema.actionsUsageDay)
      .where(eq(schema.actionsUsageDay.installationId, installationId))
      .orderBy(schema.actionsUsageDay.day);

    expect(days).toEqual([
      { day: "2026-11-03", usedMinutes: 120 },
      { day: "2026-11-05", usedMinutes: 51.7 },
    ]);

    // Routing's read skips it; the dashboard's carries it.
    expect(await accountUsage(db, installationId, NOW)).not.toHaveProperty("projection");
    const usage = await accountUsage(db, installationId, NOW, { withProjection: true });
    expect(usage?.projection).toMatchObject({
      outlook: "surplus",
      resetsAt: "2026-12-01T00:00:00.000Z",
      runsOutAt: null,
    });
  });

  test("replaces the month's rows on each poll and gets a burn rate from consecutive readings", async () => {
    const { db, installationId, org } = await connectedOrg();
    const installation = { id: installationId, accountLogin: org };
    const earlier = new Date(NOW.getTime() - 3_600_000);
    fakeGitHub({ usage: [item("2026-11-08", "app", 100)] });
    await pollInstallation(db, "tok", installation, earlier);
    fakeGitHub({ usage: [item("2026-11-08", "app", 160)] });
    await pollInstallation(db, "tok", installation, NOW);

    const rows = await db
      .select()
      .from(schema.actionsUsage)
      .where(eq(schema.actionsUsage.installationId, installationId));

    expect(rows.map((row) => row.quantity)).toEqual([160]);
    const usage = await accountUsage(db, installationId, NOW);
    expect(usage?.usedMinutes).toBe(160);
    expect(usage?.burnRatePerHour).toBe(60);
  });

  test("writes only the rows and days that changed, and drops the ones GitHub stops reporting", async () => {
    const { db, installationId, org } = await connectedOrg();
    const installation = { id: installationId, accountLogin: org };
    const earlier = new Date(NOW.getTime() - 3_600_000);
    fakeGitHub({ usage: [item("2026-11-03", "app", 100), item("2026-11-04", "unmirrored", 10)] });
    await pollInstallation(db, "tok", installation, earlier);
    fakeGitHub({ usage: [item("2026-11-03", "app", 100), item("2026-11-05", "api", 30)] });
    await pollInstallation(db, "tok", installation, NOW);

    const rows = await db
      .select({
        repositoryName: schema.actionsUsage.repositoryName,
        updatedAt: schema.actionsUsage.updatedAt,
      })
      .from(schema.actionsUsage)
      .where(eq(schema.actionsUsage.installationId, installationId))
      .orderBy(schema.actionsUsage.repositoryName);

    // The unchanged row keeps its first write; "unmirrored" is gone, and so is its day.
    expect(rows).toEqual([
      { repositoryName: "api", updatedAt: NOW },
      { repositoryName: "app", updatedAt: earlier },
    ]);

    const days = await db
      .select({ day: schema.actionsUsageDay.day })
      .from(schema.actionsUsageDay)
      .where(eq(schema.actionsUsageDay.installationId, installationId))
      .orderBy(schema.actionsUsageDay.day);

    expect(days.map((row) => row.day)).toEqual(["2026-11-03", "2026-11-05"]);
  });

  test("billed overage logs one Activity event per cycle", async () => {
    const { db, installationId, org, workspaceId } = await connectedOrg();
    const installation = { id: installationId, accountLogin: org, workspaceId };
    const overage = { ...item("2026-11-08", "app", 100), netAmount: 0.6 };

    const overageEvents = () =>
      db
        .select()
        .from(schema.activityEvent)
        .where(eq(schema.activityEvent.workspaceId, workspaceId));

    fakeGitHub({ usage: [item("2026-11-08", "app", 100)] });
    await pollInstallation(db, "tok", installation, new Date(NOW.getTime() - 1_800_000));
    expect(await overageEvents()).toEqual([]);

    fakeGitHub({ usage: [overage] });
    await pollInstallation(db, "tok", installation, new Date(NOW.getTime() - 900_000));
    await pollInstallation(db, "tok", installation, NOW);
    const events = await overageEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "minutes.overage",
      data: {
        account: org,
        installationId,
        cycleStart: "2026-11-01T00:00:00.000Z",
        netAmount: 0.6,
      },
    });

    // A new month can log it again.
    const december = new Date("2026-12-02T00:00:00Z");
    fakeGitHub({ usage: [{ ...overage, date: "2026-12-01T05:00:00Z" }] });
    await pollInstallation(db, "tok", installation, december);
    expect(await overageEvents()).toHaveLength(2);
  });

  test("stores hundreds of repos in one poll", async () => {
    const { db, installationId, org } = await connectedOrg();
    const usage = Array.from({ length: 500 }, (_, i) => item("2026-11-08", `repo-${i}`, 1));
    fakeGitHub({ usage });
    await pollInstallation(db, "tok", { id: installationId, accountLogin: org }, NOW);
    expect((await accountUsage(db, installationId, NOW))?.usedMinutes).toBe(500);
  });

  test("a refused usage read is 'missing_permission' and keeps the last good numbers", async () => {
    const { db, installationId, org } = await connectedOrg();
    const installation = { id: installationId, accountLogin: org };
    fakeGitHub({ usage: [item("2026-11-08", "app", 42)] });
    await pollInstallation(db, "tok", installation, new Date(NOW.getTime() - 900_000));
    fakeGitHub({ usageStatus: 403 });
    await pollInstallation(db, "tok", installation, NOW);

    const usage = await accountUsage(db, installationId, NOW);
    expect(usage).toMatchObject({
      status: "not_available",
      reason: "missing_permission",
      usedMinutes: 42,
    });
  });

  test("a refused usage read is tried again with the fallback token", async () => {
    const { db, installationId, org } = await connectedOrg();
    const calls = fakeGitHub({ usage: [item("2026-11-08", "app", 42)], refuse: ["Bearer tok"] });
    const installation = { id: installationId, accountLogin: org };
    await pollInstallation(db, "tok", installation, NOW, async () => "main");
    expect(calls.tokens[`/organizations/${org}/settings/billing/usage`]).toBe("Bearer main");
    expect(await accountUsage(db, installationId, NOW)).toMatchObject({
      status: "ok",
      usedMinutes: 42,
    });
  });

  test("enterprise and unknown plans aren't available yet", async () => {
    const enterprise = await connectedOrg();
    fakeGitHub({ plan: "enterprise" });
    await pollInstallation(
      enterprise.db,
      "tok",
      { id: enterprise.installationId, accountLogin: enterprise.org },
      NOW,
    );
    expect(await accountUsage(enterprise.db, enterprise.installationId, NOW)).toMatchObject({
      status: "not_available",
      reason: "enterprise",
      quotaMinutes: null,
    });

    const odd = await connectedOrg();
    fakeGitHub({ plan: "legacy_gold" });
    await pollInstallation(odd.db, "tok", { id: odd.installationId, accountLogin: odd.org }, NOW);
    expect((await accountUsage(odd.db, odd.installationId, NOW))?.reason).toBe("unknown_plan");
  });
});

describe("enterprise", () => {
  const ENTERPRISE_INSTALL = 9100;

  function enterpriseItem(org: string, repositoryName: string, quantity: number) {
    return { ...item("2026-11-04", repositoryName, quantity), organizationName: org };
  }

  async function enterpriseInstalled(id: number, slug: string) {
    const db = createDb(env.DB);
    await db
      .insert(schema.githubInstallation)
      .values({ id, accountId: id, accountLogin: slug, accountType: "Enterprise" });

    return db;
  }

  test("an org in an enterprise is judged against the enterprise's shared minutes", async () => {
    const org = await connectedOrg();
    const other = await connectedOrg();
    const db = await enterpriseInstalled(ENTERPRISE_INSTALL, "acme-ent");

    const calls = fakeGitHub({
      usage: [
        enterpriseItem(org.org, "app", 1000),
        // Public repos don't use the quota.
        enterpriseItem(org.org, "site", 400),
        enterpriseItem(other.org, "app", 500),
        // An org without the App still counts, as private.
        enterpriseItem("not-installed", "tools", 250),
      ],
      budgets: [{ ...actionsBudget, budget_scope: "enterprise", budget_amount: 50 }],
    });

    await pollInstallation(
      db,
      "ent-token",
      { id: ENTERPRISE_INSTALL, accountLogin: "acme-ent", accountType: "Enterprise" },
      NOW,
    );
    expect(calls).toContain("/enterprises/acme-ent/settings/billing/usage?year=2026&month=11");

    for (const { installationId, org: login } of [org, other])
      expect(await accountUsage(db, installationId, NOW)).toMatchObject({
        installationId,
        accountLogin: login,
        accountType: "Organization",
        status: "ok",
        reason: null,
        enterprise: "acme-ent",
        quotaMinutes: 50_000,
        usedMinutes: 1750,
        budget: { amountUsd: 50, preventFurtherUsage: true },
      });

    // The dashboard's read also says how much of that each org used itself.
    expect(await accountUsage(db, org.installationId, NOW, { withProjection: true })).toMatchObject(
      { usedMinutes: 1750, orgUsedMinutes: 1000 },
    );
    expect(
      await accountUsage(db, other.installationId, NOW, { withProjection: true }),
    ).toMatchObject({ orgUsedMinutes: 500 });
    expect(await accountUsage(db, org.installationId, NOW)).not.toHaveProperty("orgUsedMinutes");
  });

  test("a refused enterprise read asks the enterprise to accept the permission", async () => {
    const org = await connectedOrg();
    const db = await enterpriseInstalled(ENTERPRISE_INSTALL + 1, "refusing-ent");
    await db.insert(schema.githubEnterpriseOrganization).values({
      organizationId: org.installationId,
      enterpriseInstallationId: ENTERPRISE_INSTALL + 1,
    });
    fakeGitHub({ usageStatus: 403 });
    vi.spyOn(console, "log").mockImplementation(() => {});
    await pollInstallation(
      db,
      "ent-token",
      { id: ENTERPRISE_INSTALL + 1, accountLogin: "refusing-ent", accountType: "Enterprise" },
      NOW,
    );
    expect(await accountUsage(db, org.installationId, NOW)).toMatchObject({
      status: "not_available",
      reason: "enterprise_permission",
      enterprise: "refusing-ent",
    });
  });

  test("the hourly sync finds a new enterprise install, and the poll reads it without a workspace", async () => {
    const org = await connectedOrg();
    const id = ENTERPRISE_INSTALL + 2;

    const calls = fakeGitHub({
      plan: "enterprise",
      usage: [enterpriseItem(org.org, "app", 300)],
      appInstallations: [
        {
          id,
          account: { id: 555, slug: "found-ent", name: "Found" },
          target_type: "Enterprise",
          suspended_at: null,
        },
        {
          id: org.installationId,
          account: { id: 556, login: org.org, type: "Organization" },
          suspended_at: null,
          permissions: { pull_requests: "write" },
        },
      ],
    });

    await syncAppInstallations(keyedEnv(), org.db, NOW);
    await runActionsUsagePoll(keyedEnv(), NOW);

    // The same list keeps what each org install granted.
    const [orgRow] = await org.db
      .select({ permissions: schema.githubInstallation.permissions })
      .from(schema.githubInstallation)
      .where(eq(schema.githubInstallation.id, org.installationId));

    expect(orgRow!.permissions).toEqual({ pull_requests: "write" });

    expect(calls).toContain("/enterprises/found-ent/settings/billing/usage?year=2026&month=11");
    expect(calls.tokens["/enterprises/found-ent/settings/billing/usage"]).toBe(
      `Bearer spend-${id}`,
    );

    const [workspace] = await org.db
      .select()
      .from(schema.workspace)
      .where(eq(schema.workspace.installationId, id));

    expect(workspace).toBeUndefined();
    expect(await accountUsage(org.db, org.installationId, NOW)).toMatchObject({
      enterprise: "found-ent",
      usedMinutes: 300,
      quotaMinutes: 50_000,
    });
  });

  test("an org whose usage belongs to a cost center is linked from that cost center's report", async () => {
    const org = await connectedOrg();
    const id = ENTERPRISE_INSTALL + 3;
    const db = await enterpriseInstalled(id, "centered-ent");

    const calls = fakeGitHub({
      usage: [enterpriseItem("not-installed", "tools", 26)],
      costCenters: { "cc-1": [enterpriseItem(org.org, "app", 6000)] },
    });

    await pollInstallation(
      db,
      "ent-token",
      { id, accountLogin: "centered-ent", accountType: "Enterprise" },
      NOW,
    );
    expect(calls).toContain(
      "/enterprises/centered-ent/settings/billing/usage?year=2026&month=11&cost_center_id=cc-1",
    );
    expect(await accountUsage(db, org.installationId, NOW)).toMatchObject({
      status: "ok",
      enterprise: "centered-ent",
      quotaMinutes: 50_000,
      usedMinutes: 6026,
    });
  });
});

describe("accountUsage", () => {
  test("unpolled accounts, personal or org, say not read yet", async () => {
    const personal = await connectedOrg("User");
    expect((await accountUsage(personal.db, personal.installationId, NOW))?.reason).toBe(
      "not_read_yet",
    );
    const fresh = await connectedOrg();
    expect((await accountUsage(fresh.db, fresh.installationId, NOW))?.reason).toBe("not_read_yet");
    expect(await accountUsage(fresh.db, 999_999, NOW)).toBeNull();
  });

  test("last month's read counts as not read yet in a new cycle", async () => {
    const { db, installationId, org } = await connectedOrg();
    fakeGitHub({ usage: [item("2026-10-30", "app", 500)] });
    await pollInstallation(
      db,
      "tok",
      { id: installationId, accountLogin: org },
      new Date("2026-10-31T23:50:00Z"),
    );
    const usage = await accountUsage(db, installationId, NOW);
    expect(usage).toMatchObject({ reason: "not_read_yet", usedMinutes: 0 });
  });
});

// An env with keys for both the main App and the Spend App, so either can mint a token.
let pem: string | undefined;

function keyedEnv(): Env {
  pem ??= generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const key = { get: async () => pem! };

  return {
    ...env,
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: key,
    GITHUB_SPEND_APP_PRIVATE_KEY: key,
  };
}

// The cron queues one read per account; this runs what it queued, as the consumer would.
async function runActionsUsagePoll(target: Env, now: Date) {
  const queued: InstallationTask[] = [];

  const queue = {
    sendBatch: async (messages: { body: InstallationTask }[]) => {
      queued.push(...messages.map((message) => message.body));
    },
  } as unknown as Queue<InstallationTask>;

  await pollActionsUsage({ ...target, INSTALLATION_TASKS: queue }, now);
  expect(queued.every((task) => task.kind === "actions-usage")).toBe(true);

  for (const task of queued) await runInstallationTask(target, task);
}

describe("pollActionsUsage", () => {
  test("reads an account that ran no job lately about hourly, and a busy one every time", async () => {
    const idle = await connectedOrg();
    const busy = await connectedOrg();
    fakeGitHub({ plan: "team", usage: [item("2026-11-04", "app", 10)] });

    const queuedAt = async (at: Date) => {
      const queued: number[] = [];

      const queue = {
        sendBatch: async (messages: { body: InstallationTask }[]) => {
          for (const { body } of messages)
            if (body.kind === "actions-usage") queued.push(body.account.id);
        },
      } as unknown as Queue<InstallationTask>;

      await pollActionsUsage({ ...env, INSTALLATION_TASKS: queue }, at);

      return queued;
    };

    for (const { installationId, org } of [idle, busy])
      await pollInstallation(idle.db, "tok", { id: installationId, accountLogin: org }, NOW);
    await idle.db.insert(schema.jobTiming).values({
      id: 990_000 + ids,
      installationId: busy.installationId,
      repositoryId: 1,
      repositoryFullName: `${busy.org}/app`,
      runId: 1,
      runAttempt: 1,
      name: "test",
      labels: ["ubuntu-latest"],
      completedAt: new Date(NOW.getTime() - 30 * 60_000),
    });

    const soon = await queuedAt(new Date(NOW.getTime() + 15 * 60_000));
    expect(soon).toContain(busy.installationId);
    expect(soon).not.toContain(idle.installationId);
    expect(await queuedAt(new Date(NOW.getTime() + 60 * 60_000))).toContain(idle.installationId);
  });

  test("reads a personal account with its owner's sign-in token", async () => {
    const { db, installationId, org, githubToken } = await connectedOrg("User");

    const calls = fakeGitHub({
      plan: "pro",
      usage: [item("2026-11-04", "app", 120), item("2026-11-04", "site", 500)],
    });

    vi.spyOn(console, "error").mockImplementation(() => {});
    await runActionsUsagePoll(env, NOW);

    const path = `/users/${org}/settings/billing/usage`;
    expect(calls).toContain(`${path}?year=2026&month=11`);
    expect(calls.tokens[path]).toBe(`Bearer ${githubToken}`);
    expect(calls.tokens["/user"]).toBe(`Bearer ${githubToken}`);
    expect(calls.some((call) => call.includes(`/${org}/settings/billing/budgets`))).toBe(false);
    expect(await accountUsage(db, installationId, NOW)).toMatchObject({
      status: "ok",
      reason: null,
      accountType: "User",
      plan: "pro",
      quotaMinutes: 3000,
      usedMinutes: 120,
      budget: null,
    });
  });

  test("a personal account whose owner isn't in the workspace needs a sign-in", async () => {
    const { db, installationId, org } = await connectedOrg("User", { ownerIsAccount: false });
    const calls = fakeGitHub({});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runActionsUsagePoll(env, NOW);
    expect(calls.some((call) => call.startsWith(`/users/${org}/`))).toBe(false);
    expect((await accountUsage(db, installationId, NOW))?.reason).toBe("sign_in_needed");
  });

  test("a personal token GitHub no longer accepts needs a sign-in, and doesn't log an error", async () => {
    const { db, installationId } = await connectedOrg("User");
    fakeGitHub({ usageStatus: 401 });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await runActionsUsagePoll(env, NOW);
    expect((await accountUsage(db, installationId, NOW))?.reason).toBe("sign_in_needed");
    const logged = errors.mock.calls.flat().map(String);
    expect(logged.filter((line) => line.includes(`"installationId":${installationId},`))).toEqual(
      [],
    );
  });

  test("an owner's token that couldn't be renewed needs a sign-in, without asking GitHub", async () => {
    const { db, installationId, org } = await connectedOrg("User");
    // Expired, with no refresh token: getAccessToken hands back the expired token as it is.
    await db
      .update(schema.account)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 60_000), refreshToken: null })
      .where(eq(schema.account.providerId, "github"));
    const calls = fakeGitHub({});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runActionsUsagePoll(env, NOW);
    expect(calls.some((call) => call.startsWith(`/users/${org}/`))).toBe(false);
    expect((await accountUsage(db, installationId, NOW))?.reason).toBe("sign_in_needed");
  });

  test("an owner who has to sign in again isn't asked for on every poll, and is read once they do", async () => {
    const { db, installationId, org } = await connectedOrg("User");
    const github = eq(schema.account.providerId, "github");
    // Expired, with no refresh token, last touched before the first poll.
    await db
      .update(schema.account)
      .set({
        accessTokenExpiresAt: new Date(Date.now() - 60_000),
        refreshToken: null,
        updatedAt: new Date(NOW.getTime() - 60_000),
      })
      .where(github);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const read = (calls: string[]) => calls.some((call) => call.startsWith(`/users/${org}/`));

    const checkedAt = async () => {
      const [row] = await db
        .select({ checkedAt: schema.actionsBilling.checkedAt })
        .from(schema.actionsBilling)
        .where(eq(schema.actionsBilling.installationId, installationId));

      return row?.checkedAt;
    };

    fakeGitHub({});
    await runActionsUsagePoll(env, NOW);
    expect((await accountUsage(db, installationId, NOW))?.reason).toBe("sign_in_needed");

    // The next poll leaves it alone, so its dead refresh token isn't sent to GitHub again...
    const next = new Date(NOW.getTime() + 15 * 60_000);
    let calls = fakeGitHub({ usage: [] });
    await runActionsUsagePoll(env, next);
    expect(await checkedAt()).toEqual(NOW);
    expect(read(calls)).toBe(false);

    // ...until the owner signs in again.
    await db
      .update(schema.account)
      .set({ accessTokenExpiresAt: null, updatedAt: new Date(next.getTime() + 60_000) })
      .where(github);
    calls = fakeGitHub({ usage: [] });
    await runActionsUsagePoll(env, new Date(next.getTime() + 15 * 60_000));
    expect(read(calls)).toBe(true);
  });

  test("a personal token without Plan: read is a missing permission", async () => {
    const { db, installationId } = await connectedOrg("User");
    fakeGitHub({ usageStatus: 404 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runActionsUsagePoll(env, NOW);
    expect((await accountUsage(db, installationId, NOW))?.reason).toBe("missing_permission");
  });

  test("reads an org with the Spend App's token when the org installed it", async () => {
    const { db, installationId, org } = await connectedOrg();

    const [installation] = await db
      .select({ accountId: schema.githubInstallation.accountId })
      .from(schema.githubInstallation)
      .where(eq(schema.githubInstallation.id, installationId));

    await recordSpendInstallation(db, spendEvent("created", installation!.accountId, org, 77));
    const calls = fakeGitHub({ usage: [item("2026-11-04", "app", 30)] });

    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();

    await runActionsUsagePoll(
      { ...env, GITHUB_SPEND_APP_PRIVATE_KEY: { get: async () => pem } },
      NOW,
    );
    expect(calls.tokens[`/organizations/${org}/settings/billing/usage`]).toBe("Bearer spend-77");
    expect(await accountUsage(db, installationId, NOW)).toMatchObject({
      status: "ok",
      usedMinutes: 30,
      spendApp: true,
    });

    await recordSpendInstallation(db, spendEvent("deleted", installation!.accountId, org, 77));
    expect((await accountUsage(db, installationId, NOW))?.spendApp).toBe(false);
  });

  test("a refused Spend token falls back to the main App's", async () => {
    const { db, installationId, org } = await connectedOrg();

    const [installation] = await db
      .select({ accountId: schema.githubInstallation.accountId })
      .from(schema.githubInstallation)
      .where(eq(schema.githubInstallation.id, installationId));

    await recordSpendInstallation(db, spendEvent("created", installation!.accountId, org, 78));

    const calls = fakeGitHub({
      usage: [item("2026-11-04", "app", 30)],
      refuse: ["Bearer spend-78"],
    });

    await runActionsUsagePoll(keyedEnv(), NOW);
    expect(calls.tokens[`/organizations/${org}/settings/billing/usage`]).toBe(
      `Bearer spend-${installationId}`,
    );
    expect((await accountUsage(db, installationId, NOW))?.status).toBe("ok");
  });

  test("a refused org backs off without logging an error until something could fix it", async () => {
    const { db, installationId, org } = await connectedOrg();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const usagePath = `/organizations/${org}/settings/billing/usage`;
    const polled = (calls: string[]) => calls.some((call) => call.startsWith(usagePath));

    let calls = fakeGitHub({ usageStatus: 403 });
    await runActionsUsagePoll(keyedEnv(), NOW);
    expect(polled(calls)).toBe(true);
    expect((await accountUsage(db, installationId, NOW))?.reason).toBe("missing_permission");
    expect(error.mock.calls.some(([line]) => String(line).includes(String(installationId)))).toBe(
      false,
    );

    // The next polls skip it...
    calls = fakeGitHub({ usageStatus: 403 });
    await runActionsUsagePoll(keyedEnv(), new Date(NOW.getTime() + 15 * 60_000));
    expect(polled(calls)).toBe(false);

    // ...until REFUSED_RETRY_MS has passed.
    calls = fakeGitHub({ usageStatus: 403 });
    const later = new Date(NOW.getTime() + REFUSED_RETRY_MS + 60_000);
    await runActionsUsagePoll(keyedEnv(), later);
    expect(polled(calls)).toBe(true);

    // Installing the Spend App retries it on the next poll.
    const [installation] = await db
      .select({ accountId: schema.githubInstallation.accountId })
      .from(schema.githubInstallation)
      .where(eq(schema.githubInstallation.id, installationId));

    vi.useFakeTimers({ now: later.getTime() + 60_000, toFake: ["Date"] });
    await recordSpendInstallation(db, spendEvent("created", installation!.accountId, org, 79));
    vi.useRealTimers();
    calls = fakeGitHub({ usage: [] });
    await runActionsUsagePoll(keyedEnv(), new Date(later.getTime() + 15 * 60_000));
    expect(calls.tokens[usagePath]).toBe("Bearer spend-79");
  });

  test("records a token failure per installation and keeps going", async () => {
    const { db, installationId } = await connectedOrg();

    const broken = {
      ...env,
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: { get: async () => Promise.reject(new Error("no key")) },
    } as Env;

    vi.spyOn(console, "error").mockImplementation(() => {});
    await runActionsUsagePoll(broken, NOW);

    const [billing] = await db
      .select()
      .from(schema.actionsBilling)
      .where(eq(schema.actionsBilling.installationId, installationId));

    expect(billing).toMatchObject({ failure: "error", error: "no key", readAt: null });
    expect((await accountUsage(db, installationId, NOW))?.reason).toBe("error");
  });
});

describe("GET /api/usage/actions", () => {
  test("lists the workspace's accounts", async () => {
    const { db, cookie, installationId, org } = await connectedOrg();
    const now = new Date();
    fakeGitHub({ usage: [item(now.toISOString().slice(0, 10), "app", 12)] });
    await pollInstallation(db, "tok", { id: installationId, accountLogin: org }, now);
    const res = await testing.call(env, "/usage/actions", cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { accounts: AccountUsage[] };
    expect(body.accounts).toHaveLength(1);
    expect(body.accounts[0]).toMatchObject({ installationId, accountLogin: org, usedMinutes: 12 });
  });
});

describe("POST /api/usage/actions/refresh", () => {
  test("reads an enterprise org's enterprise install again now, then holds off for a minute", async () => {
    const { db, cookie, installationId, org } = await connectedOrg();
    const now = new Date();
    await db.insert(schema.actionsBilling).values({
      installationId,
      plan: "enterprise",
      checkedAt: new Date(now.getTime() - 10 * 60_000),
      readAt: new Date(now.getTime() - 10 * 60_000),
    });
    const id = 9300;
    await db
      .insert(schema.githubInstallation)
      .values({ id, accountId: id, accountLogin: "new-ent", accountType: "Enterprise" });
    // Read before, when its report didn't name the org.
    await db.insert(schema.actionsBilling).values({
      installationId: id,
      plan: "enterprise",
      checkedAt: new Date(now.getTime() - 10 * 60_000),
      readAt: new Date(now.getTime() - 10 * 60_000),
    });

    const calls = fakeGitHub({
      plan: "enterprise",
      usageFor: {
        "new-ent": [{ ...item(now.toISOString().slice(0, 10), "app", 40), organizationName: org }],
      },
      usage: [],
    });

    const refresh = () => testing.call(keyedEnv(), "/usage/actions/refresh", cookie, {});

    const res = await refresh();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { accounts: AccountUsage[] };
    expect(body.accounts[0]).toMatchObject({
      installationId,
      enterprise: "new-ent",
      quotaMinutes: 50_000,
    });
    expect(calls).toContain(
      `/enterprises/new-ent/settings/billing/usage?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`,
    );

    const before = calls.filter(
      (call) => call.includes(`/new-ent/`) || call.includes(`/${org}`),
    ).length;

    expect((await refresh()).status).toBe(200);
    expect(
      calls.filter((call) => call.includes(`/new-ent/`) || call.includes(`/${org}`)).length,
    ).toBe(before);
  });
});

describe("helpers", () => {
  test("cycleStart is the UTC month", () => {
    expect(cycleStart(new Date("2026-12-01T00:00:00Z")).toISOString()).toBe(
      "2026-12-01T00:00:00.000Z",
    );
    expect(cycleStart(new Date("2026-11-30T23:59:59Z")).toISOString()).toBe(
      "2026-11-01T00:00:00.000Z",
    );
  });

  test("burnRate needs two readings at least 10 minutes apart", () => {
    const at = (minutes: number, used: number) => ({
      readAt: new Date(NOW.getTime() + minutes * 60_000),
      usedMinutes: used,
    });

    expect(burnRate([at(0, 10)])).toBeNull();
    expect(burnRate([at(0, 10), at(5, 20)])).toBeNull();
    expect(burnRate([at(0, 10), at(30, 20), at(120, 70)])).toBe(30);
  });
});
