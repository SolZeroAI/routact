import { beforeAll, describe, expect, test } from "vitest";
import { app } from "./app.ts";
import type { Env } from "./env.ts";
import * as testing from "./testing.ts";
import { createDb, schema } from "./db/index.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const signIn = () => testing.signIn(env);

const call = (path: string, cookie: string, body?: unknown) =>
  testing.call(env, path, cookie, body);

const createWorkspace = (cookie: string, name: string, slug: string) =>
  testing.createWorkspace(env, cookie, name, slug);

describe("user role", () => {
  test("the session carries user.role, which is how the dashboard spots operators", async () => {
    const { user, cookie } = await signIn();
    await env.DB.prepare("update user set role = 'operator' where id = ?").bind(user.id).run();
    const response = await call("/auth/get-session", cookie);
    const body = (await response.json()) as { user: { role: string | null } };
    expect(body.user.role).toBe("operator");
  });
});

describe("workspaces", () => {
  test("a signed-out request is rejected", async () => {
    const response = await app.request("/api/workspaces/current", {}, env);
    expect(response.status).toBe(401);
  });

  test("a signed-in user without a workspace gets no_active_workspace", async () => {
    const { cookie } = await signIn();
    const response = await call("/workspaces/current", cookie);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "NO_ACTIVE_WORKSPACE" } });
  });

  test("a workspace's owner reads it as active, with its one installation", async () => {
    const { user, cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Acme", "acme");

    const current = await call("/workspaces/current", jar);
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({
      workspace: expect.objectContaining({
        id: workspace.id,
        name: "Acme",
        slug: "acme",
        installationId: workspace.installationId,
      }),
      role: "owner",
      ownerPending: false,
      provider: null,
      installations: [expect.objectContaining({ id: workspace.installationId })],
    });

    const row = await env.DB.prepare(
      "select workspace_id, user_id, role from workspace_member where workspace_id = ?",
    )
      .bind(workspace.id)
      .first();

    expect(row).toEqual({ workspace_id: workspace.id, user_id: user.id, role: "owner" });
  });

  test("a workspace lists only its own GitHub installation", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Globex", "globex");
    await createWorkspace((await signIn()).cookie, "Other", "globex-other");

    const current = await call("/workspaces/current", jar);
    const body = (await current.json()) as { installations: { id: number }[] };
    expect(body.installations.map((installation) => installation.id)).toEqual([
      workspace.installationId,
    ]);
  });

  test("a workspace can have more than one member", async () => {
    const { cookie } = await signIn();

    const {
      workspace: { id },
    } = await createWorkspace(cookie, "Initech", "initech");

    const admin = await testing.joinWorkspace(env, id, "admin");
    const member = await testing.joinWorkspace(env, id, "member");

    const rows = await env.DB.prepare(
      "select user_id, role from workspace_member where workspace_id = ? order by created_at",
    )
      .bind(id)
      .all();

    expect(rows.results).toEqual([
      expect.objectContaining({ role: "owner" }),
      { user_id: admin.user.id, role: "admin" },
      { user_id: member.user.id, role: "member" },
    ]);
    const current = await call("/workspaces/current", member.cookie);
    expect(await current.json()).toMatchObject({ role: "member" });
  });
});

describe("runner order", () => {
  const put = (id: string, cookie: string, body: unknown) =>
    app.request(
      `/api/workspaces/${id}/runner-order`,
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json", origin: env.BETTER_AUTH_URL },
        body: JSON.stringify(body),
      },
      env,
    );

  test("a new workspace reads the default order: machine, then github", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Order", "order-default");
    const response = await call(`/workspaces/${workspace.id}/runner-order`, jar);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      order: { steps: [{ key: "machine" }, { key: "github" }] },
      scope: "workspace",
      isDefault: true,
      version: "default",
      ownOrders: [],
    });
  });

  test("a member saves an order and reads it back", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Order", "order-save");
    const order = { steps: [{ key: "github" }, { key: "machine" }] };
    const saved = await put(workspace.id, jar, order);
    expect(saved.status).toBe(200);
    const body = (await saved.json()) as { version: string };
    expect(body).toEqual({
      order,
      scope: "workspace",
      isDefault: false,
      version: expect.stringMatching(/^[0-9a-f]{16}$/),
      previous: { steps: [{ key: "machine" }, { key: "github" }] },
    });

    const read = await call(`/workspaces/${workspace.id}/runner-order`, jar);
    expect(await read.json()).toEqual({
      order,
      scope: "workspace",
      isDefault: false,
      version: body.version,
      ownOrders: [],
    });

    const row = await env.DB.prepare("select runner_order from workspace where id = ?")
      .bind(workspace.id)
      .first<{ runner_order: string }>();

    expect(JSON.parse(row!.runner_order)).toEqual(order);
  });

  test("an empty order or a repeated provider is rejected with a reason", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Order", "order-invalid");

    const empty = await put(workspace.id, jar, { steps: [] });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({
      error: {
        code: "RUNNER_ORDER_INVALID",
        details: { issues: [{ path: ["steps"], message: "Add at least one provider." }] },
      },
    });

    const twice = await put(workspace.id, jar, { steps: [{ key: "machine" }, { key: "machine" }] });
    expect(twice.status).toBe(400);
    expect(await twice.json()).toMatchObject({
      error: {
        message: "Self-hosted is already in the order.",
        details: {
          issues: [{ path: ["steps", 1, "key"], message: "Self-hosted is already in the order." }],
        },
      },
    });

    const unknown = await put(workspace.id, jar, { steps: [{ key: "buildkite" }] });
    expect(unknown.status).toBe(400);

    const read = await call(`/workspaces/${workspace.id}/runner-order`, jar);
    expect(await read.json()).toMatchObject({ isDefault: true });
  });

  test("someone outside the workspace can't read or change its order", async () => {
    const { cookie } = await signIn();
    const { workspace } = await createWorkspace(cookie, "Order", "order-private");
    const { cookie: outsider } = await signIn();

    const read = await call(`/workspaces/${workspace.id}/runner-order`, outsider);
    expect(read.status).toBe(404);
    const write = await put(workspace.id, outsider, { steps: [{ key: "github" }] });
    expect(write.status).toBe(404);

    const signedOut = await app.request(`/api/workspaces/${workspace.id}/runner-order`, {}, env);
    expect(signedOut.status).toBe(401);
  });
});

describe("public repos", () => {
  test("a member reads the public repos the workspace's installation still sees", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Repos", "repos-public");

    const repo = (id: number, name: string, isPrivate: number, removedAt: number | null = null) =>
      env.DB.prepare(
        "insert into github_repository (id, installation_id, full_name, private, removed_at, github_state_at, created_at, updated_at) values (?, ?, ?, ?, ?, 0, 0, 0)",
      ).bind(id, workspace.installationId, name, isPrivate, removedAt);

    await env.DB.batch([
      repo(7101, "repos-public/site", 0),
      repo(7102, "repos-public/app", 1),
      repo(7103, "repos-public/docs", 0),
      repo(7104, "repos-public/gone", 0, 1),
    ]);

    const response = await call(`/workspaces/${workspace.id}/public-repos`, jar);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      repositories: ["repos-public/docs", "repos-public/site"],
    });

    const { cookie: outsider } = await signIn();
    expect((await call(`/workspaces/${workspace.id}/public-repos`, outsider)).status).toBe(404);
  });
});

describe("roles (#134)", () => {
  const put = (id: string, cookie: string, body: unknown) =>
    app.request(
      `/api/workspaces/${id}/runner-order`,
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json", origin: env.BETTER_AUTH_URL },
        body: JSON.stringify(body),
      },
      env,
    );

  const post = (path: string, cookie: string, body: unknown) => call(path, cookie, body);
  const code = async (response: Response) => ((await response.json()) as { code?: string }).code;

  test("a member reads the runner order but only owners and admins change it", async () => {
    const { cookie } = await signIn();
    const { workspace } = await createWorkspace(cookie, "Roles", "roles-order");
    const admin = await testing.joinWorkspace(env, workspace.id, "admin");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const order = { steps: [{ key: "github" }] };

    expect((await call(`/workspaces/${workspace.id}/runner-order`, member.cookie)).status).toBe(
      200,
    );
    const write = await put(workspace.id, member.cookie, order);
    expect(write.status).toBe(403);
    expect(await write.json()).toMatchObject({ error: { code: "FORBIDDEN" } });

    expect((await put(workspace.id, admin.cookie, order)).status).toBe(200);
  });

  test("the last owner can't be demoted", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: owner } = await createWorkspace(cookie, "Roles", "roles-owner");
    const admin = await testing.joinWorkspace(env, workspace.id, "admin");

    const [ownerRow] = (
      await env.DB.prepare(
        "select id from workspace_member where workspace_id = ? and role = 'owner'",
      )
        .bind(workspace.id)
        .all<{ id: string }>()
    ).results;

    const demote = await post("/auth/organization/update-member-role", owner, {
      organizationId: workspace.id,
      memberId: ownerRow.id,
      role: "admin",
    });

    expect(demote.status).toBe(400);
    expect(await code(demote)).toBe("YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER");

    const demotedByAdmin = await post("/auth/organization/update-member-role", admin.cookie, {
      organizationId: workspace.id,
      memberId: ownerRow.id,
      role: "member",
    });

    expect(demotedByAdmin.ok).toBe(false);

    const owners = await env.DB.prepare(
      "select count(*) as n from workspace_member where workspace_id = ? and role = 'owner'",
    )
      .bind(workspace.id)
      .first();

    expect(owners).toEqual({ n: 1 });
  });

  test("a member can't change roles", async () => {
    const { cookie } = await signIn();
    const { workspace } = await createWorkspace(cookie, "Roles", "roles-member");
    const admin = await testing.joinWorkspace(env, workspace.id, "admin");
    const member = await testing.joinWorkspace(env, workspace.id, "member");

    const [adminRow] = (
      await env.DB.prepare("select id from workspace_member where user_id = ?")
        .bind(admin.user.id)
        .all<{ id: string }>()
    ).results;

    const promote = await post("/auth/organization/update-member-role", member.cookie, {
      organizationId: workspace.id,
      memberId: adminRow.id,
      role: "member",
    });

    expect(await code(promote)).toBe("YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_MEMBER");
  });

  test("membership comes from GitHub, so invites, removing, leaving, renaming and deleting are off (#317)", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: owner } = await createWorkspace(cookie, "Roles", "roles-off");
    const admin = await testing.joinWorkspace(env, workspace.id, "admin");
    const organizationId = workspace.id;

    const attempts: [string, unknown][] = [
      [
        "/auth/organization/invite-member",
        { organizationId, email: "a@example.com", role: "member" },
      ],
      ["/auth/organization/remove-member", { organizationId, memberIdOrEmail: admin.user.id }],
      ["/auth/organization/leave", { organizationId }],
      ["/auth/organization/update", { organizationId, data: { name: "Renamed" } }],
      ["/auth/organization/delete", { organizationId }],
    ];

    for (const [path, body] of attempts) expect((await post(path, owner, body)).status).toBe(404);
    expect((await testing.call(env, "/auth/organization/list-invitations", owner)).status).toBe(
      404,
    );

    const members = await env.DB.prepare(
      "select count(*) as n from workspace_member where workspace_id = ?",
    )
      .bind(workspace.id)
      .first();

    expect(members).toEqual({ n: 2 });
  });
});

describe("workspace enterprises", () => {
  test("names the enterprise each of the user's workspaces is in, and only theirs", async () => {
    const { cookie } = await signIn();
    const inEnterprise = await createWorkspace(cookie, "Ent org", "ent-org");
    const alone = await createWorkspace(cookie, "Lone org", "lone-org");
    const outsider = await createWorkspace((await signIn()).cookie, "Other", "ent-other");
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (?, ?, 'example-ent', 'Enterprise', ?, ?)",
      ).bind(950_000_001, 950_000_001, now, now),
      ...[inEnterprise, outsider].map(({ workspace }) =>
        env.DB.prepare(
          "insert into github_enterprise_organization (organization_id, enterprise_installation_id, created_at, updated_at) values (?, ?, ?, ?)",
        ).bind(workspace.installationId, 950_000_001, now, now),
      ),
    ]);

    const response = await call("/workspaces/enterprises", cookie);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { workspaces: unknown[] };
    expect(body.workspaces).toHaveLength(2);
    expect(body.workspaces).toEqual(
      expect.arrayContaining([
        {
          id: inEnterprise.workspace.id,
          enterprise: {
            slug: "example-ent",
            avatar: "https://avatars.githubusercontent.com/b/950000001?v=4",
          },
        },
        { id: alone.workspace.id, enterprise: null },
      ]),
    );
  });
});

describe("machine counts (#136)", () => {
  test("counts each member's live, claimed machines and nobody else's", async () => {
    const { user, cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Counts", "counts");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const outsider = await signIn();
    await createWorkspace(outsider.cookie, "Other", "counts-other");

    // Machines belong to users (#318) and take jobs in the workspaces they're put in (#363).
    const insert = async (id: string, userId: string, extra = "") => {
      await env.DB.prepare(
        `insert into machine (id, user_id, name, os, arch, revoked_at, created_at, updated_at)
         values (?, ?, ?, ${extra.includes("pending") ? "null" : "'macos'"}, 'arm64', ${
           extra.includes("revoked") ? "1" : "null"
         }, 1, 1)`,
      )
        .bind(id, userId, id)
        .run();

      if (!extra.includes("elsewhere"))
        await env.DB.prepare(
          "insert into machine_workspace (machine_id, workspace_id, created_at) values (?, ?, 1)",
        )
          .bind(id, workspace.id)
          .run();
    };

    await insert("count-a", user.id);
    await insert("count-b", user.id);
    await insert("count-c", member.user.id);
    await insert("count-revoked", member.user.id, "revoked");
    await insert("count-pending", member.user.id, "pending");
    await insert("count-other", outsider.user.id);
    // The member's machine they didn't put here.
    await insert("count-elsewhere", member.user.id, "elsewhere");

    for (const viewer of [jar, member.cookie]) {
      const response = await call("/workspaces/current/machine-counts", viewer);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        counts: { [user.id]: 2, [member.user.id]: 1 },
      });
    }
  });
});

describe("setup status", () => {
  test("says whether the workspace has a runner and has routed a job", async () => {
    const { user, cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Setup", "setup-status");
    const read = async () => (await call("/workspaces/current/setup", jar)).json();

    expect(await read()).toEqual({ runners: false, routed: false });

    // A pending machine (no os yet) doesn't count; a claimed one does.
    await env.DB.prepare(
      `insert into machine (id, user_id, name, os, arch, created_at, updated_at)
       values ('setup-pending', ?, 'pending', null, null, 1, 1), ('setup-mac', ?, 'mac', 'macos', 'arm64', 1, 1)`,
    )
      .bind(user.id, user.id)
      .run();
    await env.DB.prepare(
      "insert into machine_workspace (machine_id, workspace_id, created_at) values ('setup-pending', ?, 1)",
    )
      .bind(workspace.id)
      .run();
    expect(await read()).toEqual({ runners: false, routed: false });
    await env.DB.prepare(
      "insert into machine_workspace (machine_id, workspace_id, created_at) values ('setup-mac', ?, 1)",
    )
      .bind(workspace.id)
      .run();
    expect(await read()).toEqual({ runners: true, routed: false });

    await createDb(env.DB)
      .insert(schema.routeDecision)
      .values({
        workspaceId: workspace.id,
        repositoryId: 1,
        runId: 1,
        runAttempt: 1,
        step: "github",
        runner: "ubuntu-latest",
        skipped: [],
        notInOrder: [],
        machine: [],
        github: ["ubuntu-latest"],
      });
    expect(await read()).toEqual({ runners: true, routed: true });
  });
});

describe("skipping runners that stop picking up jobs", () => {
  const cleared: string[] = [];
  const unhealthy = [{ key: "depot", label: "depot-ubuntu-24.04", misses: 3, retryAt: 1 }];

  const withRouter = () =>
    ({
      ...env,
      ROUTER: {
        getByName: () => ({
          unhealthy: async () => unhealthy,
          clearHealth: async (_key: string, label: string) => void cleared.push(label),
        }),
      },
    }) as unknown as Env;

  const request = (path: string, cookie: string, method = "GET", body?: unknown) =>
    app.request(
      `/api/workspaces/${path}`,
      {
        method,
        headers: { cookie, "content-type": "application/json", origin: env.BETTER_AUTH_URL },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      withRouter(),
    );

  test("is on by default, and an owner turns it off", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Health", "health-toggle");
    const read = await request(`${workspace.id}/provider-health`, jar);
    expect(await read.json()).toEqual({ enabled: true, unhealthy });

    const off = await request(`${workspace.id}/provider-health`, jar, "PUT", { enabled: false });
    expect(await off.json()).toEqual({ enabled: false, previous: true });
    const again = await request(`${workspace.id}/provider-health`, jar);
    expect(await again.json()).toMatchObject({ enabled: false });

    const bad = await request(`${workspace.id}/provider-health`, jar, "PUT", { enabled: "no" });
    expect(bad.status).toBe(400);
  });

  test("AI is on by default, an owner turns it off, and members can't change it", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Ai", "ai-on");
    const read = await request(`${workspace.id}/ai`, jar);
    expect(await read.json()).toEqual({ offAt: null, saved: false });

    const off = await request(`${workspace.id}/ai`, jar, "PUT", { enabled: false });
    expect(await off.json()).toEqual({ enabled: false, previous: true });
    expect(await (await request(`${workspace.id}/ai`, jar)).json()).toMatchObject({
      offAt: expect.any(String),
    });
    await request(`${workspace.id}/ai`, jar, "PUT", { enabled: true });
    expect(await (await request(`${workspace.id}/ai`, jar)).json()).toEqual({
      offAt: null,
      saved: false,
    });

    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const denied = await request(`${workspace.id}/ai`, member.cookie, "PUT", { enabled: false });
    expect(denied.status).toBe(403);
    const bad = await request(`${workspace.id}/ai`, jar, "PUT", { enabled: "yes" });
    expect(bad.status).toBe(400);
  });

  test("turning AI off keeps its saved answers; deleting them is a separate owner action", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Ai", "ai-answers");
    const db = createDb(env.DB);
    await db.insert(schema.jobType).values({
      workspaceId: workspace.id,
      repositoryId: 1,
      workflow: "CI",
      job: "suite",
      kind: "test",
      confidence: 0.9,
      classifiedAt: new Date(),
    });
    await db.insert(schema.aiCache).values({
      key: `ai-answers-${workspace.id}`,
      workspaceId: workspace.id,
      feature: "failure_cause",
      answers: "{}",
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    await request(`${workspace.id}/ai`, jar, "PUT", { enabled: false });
    expect(await (await request(`${workspace.id}/ai`, jar)).json()).toMatchObject({ saved: true });

    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const denied = await request(`${workspace.id}/ai/answers`, member.cookie, "DELETE");
    expect(denied.status).toBe(403);

    const deleted = await request(`${workspace.id}/ai/answers`, jar, "DELETE");
    expect(await deleted.json()).toEqual({ saved: false });
    expect(await (await request(`${workspace.id}/ai`, jar)).json()).toMatchObject({ saved: false });
    // Still off: deleting doesn't change the switch.
    expect(await (await request(`${workspace.id}/ai`, jar)).json()).toMatchObject({
      offAt: expect.any(String),
    });
  });

  test("retries are off by default, and an owner turns them on", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Retries", "retry-settings");
    const read = await request(`${workspace.id}/retry-settings`, jar);
    expect(await read.json()).toEqual({ enabled: false, runner: "any", max: 1 });

    const settings = { enabled: true, runner: "other", max: 2 };
    const saved = await request(`${workspace.id}/retry-settings`, jar, "PUT", settings);
    expect(await saved.json()).toEqual({
      ...settings,
      previous: { enabled: false, runner: "any", max: 1 },
    });
    const again = await request(`${workspace.id}/retry-settings`, jar);
    expect(await again.json()).toEqual(settings);
    // A setting left out stays as it is.
    const off = await request(`${workspace.id}/retry-settings`, jar, "PUT", { enabled: false });
    expect(await off.json()).toMatchObject({ enabled: false, runner: "other", max: 2 });

    const bad = await request(`${workspace.id}/retry-settings`, jar, "PUT", {
      ...settings,
      max: 5,
    });

    expect(bad.status).toBe(400);
  });

  test("Try again now clears a runner type", async () => {
    const { cookie } = await signIn();
    const { workspace, cookie: jar } = await createWorkspace(cookie, "Health", "health-clear");

    const response = await request(
      `${workspace.id}/provider-health/depot/depot-ubuntu-24.04`,
      jar,
      "DELETE",
    );

    expect(response.status).toBe(200);
    expect(cleared).toContain("depot-ubuntu-24.04");
    const unknown = await request(`${workspace.id}/provider-health/nope/x`, jar, "DELETE");
    expect(unknown.status).toBe(400);
  });
});
