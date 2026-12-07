import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import type { CliRequest, CliResponse } from "@kinhin-relay/blacksmith-cli/protocol";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { chooseWorkspace, listConnections } from "./provider-connections.ts";
import {
  purgeOldProviderUsage,
  saveUsage,
  syncConnection,
  syncProviderConnections,
  syncWindow,
} from "./provider-sync.ts";
import { openToken, sealToken, TokenKeyError } from "./provider-tokens.ts";
import * as testing from "../../testing.ts";

const KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const sent: unknown[] = [];
let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv({
    env: {
      PROVIDER_TOKEN_KEY: { get: async () => KEY },
      INSTALLATION_TASKS: {
        sendBatch: async (messages: { body: unknown }[]) => {
          sent.push(...messages.map((m) => m.body));
        },
      } as unknown as Env["INSTALLATION_TASKS"],
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  sent.length = 0;
});

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./billing/fixtures/${name}`, import.meta.url).href), "utf8");

const json = (body: string | object, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Answers Depot's API from the fixtures, and refuses any token but `good-token`. */
function stubDepot() {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");

    if (!url.startsWith("https://api.depot.dev/")) throw new Error(`unexpected ${url}`);

    if (auth !== "Bearer good-token-1234") return json({ code: "unauthenticated" }, 401);

    if (url.endsWith("/ListGithubActionsConnections"))
      return json(fixture("depot-connections.json"));
    const body = JSON.parse(String(init?.body)) as { pageToken?: string };

    return json(fixture(body.pageToken ? "depot-jobs-page-2.json" : "depot-jobs-page-1.json"));
  });
}

async function owner() {
  const { cookie } = await testing.signIn(env);

  return testing.createWorkspace(env, cookie, "Acme", `acme-${crypto.randomUUID().slice(0, 8)}`);
}

const connect = (cookie: string, provider: string, body: unknown) =>
  testing.call(env, `/providers/${provider}/connection`, cookie, body, "PUT");

describe("choosing the workspace for a CLI connection", () => {
  const workspace = (slug: string, accountLogin: string | null) => ({
    id: `id-${slug}`,
    name: slug,
    slug,
    accountLogin,
  });

  const installed = workspace("acme-ci", "acme");
  const named = workspace("acme", null);
  const other = workspace("other", "other");

  test("takes the one installed on the organization", () => {
    expect(chooseWorkspace([installed, other], "ACME", undefined)).toBe(installed);
  });

  test("else the one named like the organization", () => {
    expect(chooseWorkspace([named, other], "acme", undefined)).toBe(named);
    expect(chooseWorkspace([{ ...named, slug: "acme-2" }, other], "Acme", undefined)?.id).toBe(
      named.id,
    );
    // Two installed on it: the one named like it.
    const alsoInstalled = { ...installed, id: "id-acme", name: "acme", slug: "acme" };
    expect(chooseWorkspace([installed, alsoInstalled], "acme", undefined)).toBe(alsoInstalled);
  });

  test("asks when none or several fit", () => {
    expect(chooseWorkspace([other, workspace("third", null)], "acme", undefined)).toBeNull();
    expect(
      chooseWorkspace(
        [installed, { ...installed, id: "id-2", slug: "acme-cd" }],
        "acme",
        undefined,
      ),
    ).toBeNull();
    expect(chooseWorkspace([named, other], undefined, undefined)).toBeNull();
  });

  test("a named workspace wins over the organization", () => {
    expect(chooseWorkspace([installed, other], "acme", "other")).toBe(other);
  });
});

describe("provider tokens", () => {
  test("seal and open round-trip, and a token can't be opened for another workspace", async () => {
    const sealed = await sealToken(env, "ws_1", "depot", "secret-token");
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain("secret-token");
    expect(await openToken(env, "ws_1", "depot", sealed)).toBe("secret-token");
    await expect(openToken(env, "ws_2", "depot", sealed)).rejects.toThrow();
    await expect(openToken(env, "ws_1", "warpbuild", sealed)).rejects.toThrow();
  });

  test("without a key, sealing fails with TokenKeyError", async () => {
    await expect(sealToken({}, "ws", "depot", "t")).rejects.toBeInstanceOf(TokenKeyError);
    const short = { PROVIDER_TOKEN_KEY: { get: async () => btoa("too short") } };
    await expect(sealToken(short, "ws", "depot", "t")).rejects.toBeInstanceOf(TokenKeyError);
  });
});

describe("connecting a provider", () => {
  test("lists every connectable provider, not connected, for any member", async () => {
    const { cookie } = await owner();
    const response = await testing.call(env, "/providers/connections", cookie);
    expect(response.status).toBe(200);
    const { connections } = (await response.json()) as { connections: { provider: string }[] };
    expect(connections.map((c) => c.provider)).toEqual([
      "blacksmith",
      "boat",
      "depot",
      "groundbox",
      "namespace",
      "warpbuild",
    ]);
    expect(connections[4]).toMatchObject({ connected: false, options: { region: "us" } });
  });

  test("an owner saves a token that works: encrypted, hinted, never returned, and synced", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    const response = await connect(cookie, "depot", { token: " good-token-1234 " });
    expect(response.status).toBe(200);
    const view = (await response.json()) as Record<string, unknown>;
    expect(view).toMatchObject({
      provider: "depot",
      connected: true,
      tokenHint: "1234",
      accountName: "acme",
      failure: null,
    });
    expect(JSON.stringify(view)).not.toContain("good-token");

    const row = await env.DB.prepare(
      "select token from provider_connection where workspace_id = ? and provider = 'depot'",
    )
      .bind(workspace.id)
      .first<{ token: string }>();

    expect(row!.token).not.toContain("good-token");
    expect(await openToken(env, workspace.id, "depot", row!.token)).toBe("good-token-1234");
    expect(sent).toEqual([{ kind: "provider-sync", workspaceId: workspace.id, provider: "depot" }]);
  });

  test("a token the provider refuses isn't saved", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    const response = await connect(cookie, "depot", { token: "wrong-token-0000" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "PROVIDER_TOKEN_REJECTED" } });

    const row = await env.DB.prepare("select 1 from provider_connection where workspace_id = ?")
      .bind(workspace.id)
      .first();

    expect(row).toBeNull();
  });

  test("an unreachable provider is a 502, and a bad option or provider is refused", async () => {
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    const { cookie } = await owner();
    expect((await connect(cookie, "depot", { token: "good-token-1234" })).status).toBe(502);

    const badRegion = await connect(cookie, "namespace", {
      token: "good-token-1234",
      options: { region: "mars" },
    });

    expect(await badRegion.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    expect((await connect(cookie, "buildjet", { token: "good-token-1234" })).status).toBe(404);
    expect((await connect(cookie, "depot", { token: "short" })).status).toBe(400);
  });

  test("without the encryption key, saving says storage isn't available", async () => {
    stubDepot();
    const noKey = { ...env, PROVIDER_TOKEN_KEY: undefined };
    const { cookie } = await owner();

    const response = await testing.call(
      noKey,
      "/providers/depot/connection",
      cookie,
      { token: "good-token-1234" },
      "PUT",
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "TOKEN_STORAGE_UNAVAILABLE" } });
  });

  test("a member can look but not connect, test or remove", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    const { cookie: member } = await testing.joinWorkspace(env, workspace.id, "member");
    expect((await testing.call(env, "/providers/connections", member)).status).toBe(200);
    expect((await connect(member, "depot", { token: "good-token-1234" })).status).toBe(403);
    expect((await testing.call(env, "/providers/depot/connection/test", member, {})).status).toBe(
      403,
    );
    expect(
      (await testing.call(env, "/providers/depot/connection", member, {}, "DELETE")).status,
    ).toBe(403);
  });

  test("testing a saved token reports whether it still works", async () => {
    stubDepot();
    const { cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    const ok = await testing.call(env, "/providers/depot/connection/test", cookie, {});
    expect(await ok.json()).toMatchObject({ ok: true, connection: { accountName: "acme" } });

    // The token was revoked at Depot since.
    vi.stubGlobal("fetch", async () => json({ code: "unauthenticated" }, 401));
    const revoked = await testing.call(env, "/providers/depot/connection/test", cookie, {});
    expect(await revoked.json()).toMatchObject({
      ok: false,
      error: "PROVIDER_TOKEN_REJECTED",
      connection: { failure: "token_rejected" },
    });

    const notConnected = await testing.call(
      env,
      "/providers/warpbuild/connection/test",
      cookie,
      {},
    );

    expect(notConnected.status).toBe(404);
  });

  test("removing a connection forgets the token and what it synced", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    await syncConnection(env, workspace.id, "depot");
    const removed = await testing.call(env, "/providers/depot/connection", cookie, {}, "DELETE");
    expect(await removed.json()).toMatchObject({ connected: false, recent: { jobs: 0 } });

    for (const table of ["provider_connection", "provider_job_usage"]) {
      const row = await env.DB.prepare(`select 1 from ${table} where workspace_id = ?`)
        .bind(workspace.id)
        .first();

      expect(row).toBeNull();
    }
  });
});

describe("Blacksmith", () => {
  /**
   * A BLACKSMITH_SYNCER binding that answers from the fixtures, and refuses any token but one. The
   * token is for the organization it's logged in with, or `installedOn`.
   */
  function withBlacksmith(installedOn?: string) {
    const requests: CliRequest[] = [];
    const ran: string[] = [];

    const namespace = {
      idFromName: (name: string) => name,
      get: (workspaceId: string) => ({
        run: async (request: CliRequest): Promise<CliResponse> => {
          requests.push(request);
          ran.push(workspaceId);

          if (request.token !== "1234|good-secret")
            return { ok: false, reason: "auth", message: "401 Unauthorized" };

          return {
            ok: true,
            usage: {
              ...JSON.parse(fixture("blacksmith-usage.json")),
              installation: { installation_name: installedOn ?? request.organization },
            },
            jobPages: request.kind === "usage" ? [JSON.parse(fixture("blacksmith-jobs.json"))] : [],
          };
        },
      }),
    };

    return {
      env: { ...env, BLACKSMITH_SYNCER: namespace as unknown as Env["BLACKSMITH_SYNCER"] },
      requests,
      ran,
    };
  }

  test("connecting checks the org token in the container, defaulting to the workspace's org", async () => {
    const blacksmith = withBlacksmith();
    const { workspace, cookie } = await owner();

    const put = (body: unknown) =>
      testing.call(blacksmith.env, "/providers/blacksmith/connection", cookie, body, "PUT");

    const response = await put({ token: "1234|good-secret" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      provider: "blacksmith",
      connected: true,
      accountName: workspace.slug,
      options: { organization: workspace.slug },
    });
    expect(blacksmith.requests).toEqual([
      { kind: "verify", token: "1234|good-secret", organization: workspace.slug },
    ]);
    expect(blacksmith.ran).toEqual([workspace.id]);

    // A token made for another GitHub organization is refused before any run, and so is a
    // malformed one. The workspace's own, in any case, is fine.
    const other = await put({ token: "1234|good-secret", options: { organization: "other-org" } });
    expect(await other.json()).toMatchObject({
      error: { code: "PROVIDER_ORGANIZATION_MISMATCH" },
    });
    const bad = await put({ token: "1234|good-secret", options: { organization: "no spaces" } });
    expect(await bad.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    expect(blacksmith.requests).toHaveLength(1);

    const same = await put({
      token: "1234|good-secret",
      options: { organization: workspace.slug.toUpperCase() },
    });

    expect(same.status).toBe(200);

    const refused = await put({ token: "1234|wrong-secret" });
    expect(await refused.json()).toMatchObject({ error: { code: "PROVIDER_TOKEN_REJECTED" } });
  });

  test("a token Blacksmith says is for another organization isn't saved", async () => {
    const blacksmith = withBlacksmith("someone-else");
    const { workspace, cookie } = await owner();

    const response = await testing.call(
      blacksmith.env,
      "/providers/blacksmith/connection",
      cookie,
      { token: "1234|good-secret" },
      "PUT",
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "PROVIDER_ORGANIZATION_MISMATCH" },
    });

    const row = await env.DB.prepare("select 1 from provider_connection where workspace_id = ?")
      .bind(workspace.id)
      .first();

    expect(row).toBeNull();
  });

  test("a sync reads usage through the container and stores each job and day", async () => {
    const blacksmith = withBlacksmith();
    const { workspace, cookie } = await owner();
    await testing.call(
      blacksmith.env,
      "/providers/blacksmith/connection",
      cookie,
      { token: "1234|good-secret" },
      "PUT",
    );
    const now = new Date("2026-11-20T19:00:00Z");
    await syncConnection(blacksmith.env, workspace.id, "blacksmith", now);
    expect(blacksmith.requests.at(-1)).toEqual({
      kind: "usage",
      token: "1234|good-secret",
      organization: workspace.slug,
      start: "2026-10-21T00:00:00.000Z",
      end: "2026-11-20T19:00:00.000Z",
    });
    const db = createDb(env.DB);

    const jobs = await db
      .select()
      .from(schema.providerJobUsage)
      .where(eq(schema.providerJobUsage.workspaceId, workspace.id));

    expect(jobs).toHaveLength(5);

    const days = await db
      .select()
      .from(schema.providerDailyUsage)
      .where(eq(schema.providerDailyUsage.workspaceId, workspace.id));

    expect(new Set(days.map((day) => day.unit))).toEqual(
      new Set(["billable_minutes", "runtime_minutes"]),
    );
    const [connection] = await listConnections(db, workspace.id, now, "blacksmith");
    expect(connection).toMatchObject({ failure: null, lastSyncedAt: now.toISOString() });
  });

  test("without the container binding, connecting says Blacksmith can't be reached", async () => {
    const { cookie } = await owner();
    const response = await connect(cookie, "blacksmith", { token: "1234|good-secret" });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "PROVIDER_UNREACHABLE" } });
  });
});

describe("syncing", () => {
  test("a first sync reads 30 days; later ones start 7 hours before the last ended", () => {
    const now = new Date("2026-11-13T00:00:00Z");
    expect(syncWindow(null, now).start).toEqual(new Date("2026-10-14T00:00:00Z"));
    expect(syncWindow(new Date("2026-11-12T23:00:00Z"), now).start).toEqual(
      new Date("2026-11-12T16:00:00Z"),
    );
    // Never further back than providers keep.
    expect(syncWindow(new Date("2026-01-01T00:00:00Z"), now).start).toEqual(
      new Date("2026-08-16T00:00:00Z"),
    );
  });

  test("a sync stores each job once, records where it got to, and the list sums it", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    const now = new Date();
    await syncConnection(env, workspace.id, "depot", now);
    // Seeing the same jobs again replaces them.
    await syncConnection(env, workspace.id, "depot", now);

    const jobs = await createDb(env.DB)
      .select()
      .from(schema.providerJobUsage)
      .where(eq(schema.providerJobUsage.workspaceId, workspace.id));

    expect(jobs.map((j) => j.jobId).sort()).toEqual(["41000000001", "41000000002"]);

    // The fixture's jobs finished on 2026-11-12: 186 + 38 billable seconds, and Depot gives no cost.
    const connections = await listConnections(
      createDb(env.DB),
      workspace.id,
      new Date("2026-11-13T00:00:00Z"),
    );

    expect(connections.find((c) => c.provider === "depot")).toMatchObject({
      lastSyncedAt: now.toISOString(),
      recent: { jobs: 2, billableMinutes: 4, costUsd: null },
    });
  });

  test("a refused token is recorded on the connection instead of thrown", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    vi.stubGlobal("fetch", async () => json({ code: "unauthenticated" }, 401));
    await syncConnection(env, workspace.id, "depot");

    const row = await env.DB.prepare(
      "select failure, synced_through from provider_connection where workspace_id = ?",
    )
      .bind(workspace.id)
      .first<{ failure: string; synced_through: number | null }>();

    expect(row).toEqual({ failure: "token_rejected", synced_through: null });
  });

  test("the hourly cron queues every connection but a refused one, and drops usage past 90 days", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    sent.length = 0;
    const now = new Date("2026-11-13T00:00:00Z");
    const db = createDb(env.DB);
    await saveUsage(
      db,
      workspace.id,
      "warpbuild",
      {
        jobs: [
          {
            jobId: "old",
            runId: null,
            repository: null,
            jobName: null,
            runnerLabel: null,
            startedAt: null,
            finishedAt: new Date("2026-07-01T00:00:00Z"),
            billableSeconds: 60,
            queueSeconds: null,
            costUsd: 0.01,
          },
        ],
        days: [
          { day: new Date("2026-07-01T00:00:00Z"), unit: "jobs", quantity: 1, costUsd: 0.01 },
          { day: new Date("2026-11-12T00:00:00Z"), unit: "jobs", quantity: 2, costUsd: 0.02 },
        ],
      },
      now,
    );
    await syncProviderConnections(env);
    const queued = { kind: "provider-sync", workspaceId: workspace.id, provider: "depot" };
    expect(sent).toContainEqual(queued);

    // Once Depot refuses the token, the cron leaves it alone until someone replaces it.
    await env.DB.prepare(
      "update provider_connection set failure = 'token_rejected' where workspace_id = ?",
    )
      .bind(workspace.id)
      .run();
    sent.length = 0;
    await syncProviderConnections(env);
    expect(sent).not.toContainEqual(queued);

    await purgeOldProviderUsage(db, now);

    const left = await env.DB.prepare(
      "select (select count(*) from provider_job_usage where workspace_id = ?1) as jobs, (select count(*) from provider_daily_usage where workspace_id = ?1) as days",
    )
      .bind(workspace.id)
      .first<{ jobs: number; days: number }>();

    expect(left).toEqual({ jobs: 0, days: 1 });
  });
});
