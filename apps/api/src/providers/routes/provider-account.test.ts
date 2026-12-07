import type { CatalogProvider } from "@kinhin-relay/providers/catalog";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { app } from "../../app.ts";
import { createDb } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { findIntegrationProblems } from "../../operator/integration-issues.ts";
import * as testing from "../../testing.ts";
import { accessEnv, accessJwt } from "../../testing-access.ts";

let env: Env;

beforeAll(async () => {
  env = { ...(await testing.createTestEnv()), ...accessEnv };
});

afterEach(() => vi.unstubAllGlobals());

type Account = {
  provider: CatalogProvider;
  check: { checkedAt: string; error: string | null } | null;
  waiting: unknown[];
};

const account = (cookie: string, body?: unknown, method = "PUT", path = "") =>
  testing.call(env, `/provider-account${path}`, cookie, body, method);

async function link(provider: string, workspace: string | null) {
  const op = await testing.signInOperator(env);

  return app.request(
    `/api/admin/providers/${provider}/workspace`,
    {
      method: "PUT",
      headers: {
        cookie: op.cookie,
        "content-type": "application/json",
        "Cf-Access-Jwt-Assertion": await accessJwt(),
      },
      body: JSON.stringify({ workspace }),
    },
    env,
  );
}

let workspaces = 0;

/** A workspace of its own, linked to `provider`. */
async function providerWorkspace(provider: string) {
  workspaces += 1;
  const slug = `provider-org-${workspaces}`;
  const { cookie: signedIn } = await testing.signIn(env);
  const { workspace, cookie } = await testing.createWorkspace(env, signedIn, "Provider org", slug);
  expect((await link(provider, slug)).status).toBe(200);

  return { workspace, cookie };
}

describe("/api/provider-account", () => {
  test("is only for a workspace an operator linked to a provider", async () => {
    const { cookie: signedIn } = await testing.signIn(env);
    const { cookie } = await testing.createWorkspace(env, signedIn, "Someone", "someone");
    const res = await account(cookie);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "PROVIDER_NOT_LINKED" } });
    expect((await link("depot", "no-such-workspace")).status).toBe(404);
  });

  test("a linked workspace sees its provider, and the link shows on the workspace", async () => {
    const { cookie } = await providerWorkspace("depot");
    const res = await account(cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Account;
    expect(body.provider).toMatchObject({ id: "depot", name: "Depot" });
    const current = await (await testing.call(env, "/workspaces/current", cookie)).json();
    expect(current).toMatchObject({ provider: "depot" });
    // One workspace speaks for one provider.
    const slug = `provider-org-${workspaces}`;
    expect((await link("namespace", slug)).status).toBe(409);
    await link("depot", null);
  });

  test("owners edit the listing and it shows in Activity; members only look", async () => {
    const { workspace, cookie } = await providerWorkspace("warpbuild");
    const before = ((await (await account(cookie)).json()) as Account).provider;

    const res = await account(cookie, {
      summary: "Fast runners.",
      setup: before.setup,
      docsUrl: "https://warpbuild.example/docs",
      dashboardUrl: before.dashboardUrl,
    });

    expect(res.status).toBe(200);
    expect(((await res.json()) as Account).provider).toMatchObject({
      summary: "Fast runners.",
      docsUrl: "https://warpbuild.example/docs",
      name: before.name,
      labels: before.labels,
    });

    const events = await env.DB.prepare(
      "select data from activity_event where workspace_id = ? and type = 'settings.provider_listing'",
    )
      .bind(workspace.id)
      .all<{ data: string }>();

    expect(events.results.map((row) => JSON.parse(row.data))).toEqual([
      { provider: "warpbuild", change: "listing", via: "dashboard" },
    ]);

    const member = await testing.joinWorkspace(env, workspace.id, "member");
    expect((await account(member.cookie)).status).toBe(200);
    expect((await account(member.cookie, { summary: "Nope." })).status).toBe(403);
    expect((await account(cookie, { summary: "x", docsUrl: "http://plain" })).status).toBe(400);
  });

  test("hiding takes the listing off the Providers page", async () => {
    const { cookie } = await providerWorkspace("ubicloud");
    const res = await account(cookie, {}, "POST", "/hide");
    expect(res.status).toBe(200);
    expect(((await res.json()) as Account).provider.status).toBe("hidden");
  });

  test("Check now reads the price file, at most once a minute, and a broken file is a problem to tell", async () => {
    const { workspace, cookie } = await providerWorkspace("namespace");
    const current = ((await (await account(cookie)).json()) as Account).provider;
    await account(cookie, {
      summary: current.summary,
      priceUrl: "https://namespace.example/.well-known/runner-prices.json",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 200 })),
    );
    const res = await account(cookie, {}, "POST", "/check");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Account;
    expect(body.check?.error).toBeTruthy();

    expect((await account(cookie, {}, "POST", "/check")).status).toBe(429);

    const problems = await findIntegrationProblems(createDb(env.DB));
    expect(problems).toContainEqual(
      expect.objectContaining({
        kind: "price-file",
        workspaceId: workspace.id,
        providerName: "Namespace",
      }),
    );
  });
});
