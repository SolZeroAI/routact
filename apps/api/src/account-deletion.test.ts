import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { DELETED_ACCOUNT_NAME } from "./operator/admin-delete.ts";
import type { Env } from "./env.ts";
import * as testing from "./testing.ts";

// Uninstalling the App needs its private key; record the call instead.
const deleteInstallation = vi.hoisted(() => vi.fn(async (_env: unknown, _id: number) => {}));

vi.mock("./github/github-app.ts", async (original) => ({
  ...(await original<typeof import("./github/github-app.ts")>()),
  deleteInstallation,
}));

let env: Env;
const purge = vi.fn(async () => {});

beforeAll(async () => {
  env = await testing.createTestEnv();
  // Durable Objects, which the test env leaves out.
  env.MACHINE_LINK = { getByName: () => ({ purge }) } as unknown as Env["MACHINE_LINK"];
  env.ROUTER = { getByName: () => ({ purge }) } as unknown as Env["ROUTER"];
});

afterEach(() => {
  vi.unstubAllGlobals();
  deleteInstallation.mockClear();
  purge.mockClear();
});

const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>("n")) ?? 0;

// A person with their own account's workspace, an org workspace shared with a teammate, an org
// workspace nobody else signed in to (where they're owner), a connected machine and a
// member.joined event naming them in the shared org's Activity.
async function setUp() {
  const me = await testing.signIn(env);
  const personal = await testing.createWorkspace(env, me.cookie, "Me", `me-${me.githubId}`);
  await env.DB.prepare(
    "update github_installation set account_type = 'User', account_id = ? where id = ?",
  )
    .bind(me.githubId, personal.workspace.installationId)
    .run();
  const org = await testing.createWorkspace(env, personal.cookie, "Org", `org-${me.githubId}`);
  const teammate = await testing.joinWorkspace(env, org.workspace.id, "member");
  const solo = await testing.createWorkspace(env, org.cookie, "Solo", `solo-${me.githubId}`);
  const machineId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      "insert into machine (id, user_id, name, token_hash, created_at, updated_at) values (?, ?, 'laptop', ?, ?, ?)",
    ).bind(machineId, me.user.id, crypto.randomUUID(), Date.now(), Date.now()),
    env.DB.prepare(
      "insert into activity_event (workspace_id, type, actor_user_id, data, occurred_at) values (?, 'member.joined', ?, ?, ?)",
    ).bind(
      org.workspace.id,
      me.user.id,
      JSON.stringify({ name: me.user.name, email: me.user.email, role: "owner" }),
      Date.now(),
    ),
  ]);

  return {
    me,
    cookie: solo.cookie,
    personal: personal.workspace,
    org: org.workspace,
    solo: solo.workspace,
    teammate,
  };
}

describe("GET /api/me/deletion", () => {
  test("sorts workspaces into deleted, last-member and kept, and counts machines", async () => {
    const { cookie, personal, org, solo } = await setUp();
    const response = await testing.call(env, "/me/deletion", cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      deleted: [{ id: personal.id, name: "Me" }],
      lastMember: [{ id: solo.id, name: "Solo", canDelete: true }],
      kept: [{ id: org.id, name: "Org" }],
      machines: 1,
    });
  });
});

describe("DELETE /api/me", () => {
  test("needs a signed-in user and the confirm flag", async () => {
    expect((await testing.call(env, "/me", "", { confirm: true }, "DELETE")).status).toBe(401);
    const { me } = await setUp();
    const unconfirmed = await testing.call(env, "/me", me.cookie, {}, "DELETE");
    expect(unconfirmed.status).toBe(400);
    expect(await count("select count(*) as n from user where id = ?", me.user.id)).toBe(1);
  });

  test("deletes the user, their own and chosen workspaces and machines, and leaves the org's", async () => {
    const { me, cookie, personal, org, solo, teammate } = await setUp();
    const github = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", github);

    const response = await testing.call(
      env,
      "/me",
      cookie,
      { confirm: true, deleteWorkspaces: [solo.id] },
      "DELETE",
    );

    expect(response.status).toBe(200);
    // The session cookie is cleared in this browser.
    expect(response.headers.getSetCookie().join("\n")).toMatch(/session_token=;/);
    // Every cookie sign-out clears comes through, not only the last.
    expect(response.headers.getSetCookie().length).toBeGreaterThan(1);

    expect(await count("select count(*) as n from user where id = ?", me.user.id)).toBe(0);

    for (const table of ["session", "account", "workspace_member", "machine"])
      expect(await count(`select count(*) as n from ${table} where user_id = ?`, me.user.id)).toBe(
        0,
      );

    for (const workspace of [personal, solo])
      expect(await count("select count(*) as n from workspace where id = ?", workspace.id)).toBe(0);
    expect(deleteInstallation.mock.calls.map(([, id]) => id).sort()).toEqual(
      [personal.installationId, solo.installationId].sort(),
    );
    expect(purge).toHaveBeenCalled();

    // The org workspace stays for the teammate, and its Activity no longer names them.
    expect(await count("select count(*) as n from workspace where id = ?", org.id)).toBe(1);
    expect(
      await count(
        "select count(*) as n from workspace_member where workspace_id = ? and user_id = ?",
        org.id,
        teammate.user.id,
      ),
    ).toBe(1);

    const event = await env.DB.prepare(
      "select actor_user_id, data from activity_event where workspace_id = ? and type = 'member.joined'",
    )
      .bind(org.id)
      .first<{ actor_user_id: string | null; data: string }>();

    expect(event?.actor_user_id).toBeNull();
    expect(JSON.parse(event!.data)).toEqual({
      name: DELETED_ACCOUNT_NAME,
      email: "",
      role: "owner",
    });

    // The GitHub sign-in's grant is revoked with the user's token.
    expect(github).toHaveBeenCalledWith(
      "https://api.github.com/applications/id/grant",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ access_token: me.githubToken }),
      }),
    );

    expect((await testing.call(env, "/me", me.cookie)).status).toBe(401);
  });

  test("keeps a last-member workspace they didn't choose to delete", async () => {
    const { cookie, solo } = await setUp();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    expect((await testing.call(env, "/me", cookie, { confirm: true }, "DELETE")).status).toBe(200);
    expect(await count("select count(*) as n from workspace where id = ?", solo.id)).toBe(1);
    expect(deleteInstallation).not.toHaveBeenCalledWith(expect.anything(), solo.installationId);
  });

  test("refuses, changing nothing, for a last-member workspace they don't manage", async () => {
    const { me, cookie, solo, org } = await setUp();
    await env.DB.prepare("update workspace_member set role = 'member' where workspace_id = ?")
      .bind(solo.id)
      .run();
    const plan = await (await testing.call(env, "/me/deletion", cookie)).json();
    expect(plan).toMatchObject({ lastMember: [{ id: solo.id, canDelete: false }] });
    const refused = await testing.call(env, "/me", cookie, { confirm: true }, "DELETE");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "ACCOUNT_LAST_MEMBER" } });
    // Nor can they name a workspace that isn't theirs to delete.
    await env.DB.prepare("update workspace_member set role = 'owner' where workspace_id = ?")
      .bind(solo.id)
      .run();

    const shared = await testing.call(
      env,
      "/me",
      cookie,
      { confirm: true, deleteWorkspaces: [org.id] },
      "DELETE",
    );

    expect(shared.status).toBe(409);
    expect(await count("select count(*) as n from user where id = ?", me.user.id)).toBe(1);
    expect((await testing.call(env, "/me", cookie)).status).toBe(200);
  });

  test("still deletes the account when GitHub can't revoke the grant", async () => {
    const { me, cookie } = await setUp();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect((await testing.call(env, "/me", cookie, { confirm: true }, "DELETE")).status).toBe(200);
    expect(await count("select count(*) as n from user where id = ?", me.user.id)).toBe(0);
  });
});
