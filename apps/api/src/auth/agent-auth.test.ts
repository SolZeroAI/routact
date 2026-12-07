import { beforeAll, describe, expect, test, vi } from "vitest";
import { AGENT_CONSENT_PAGE, AGENT_WORKSPACE_PAGE, agentIssuer } from "./agent-auth.ts";
import { app } from "../app.ts";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { wellKnown } from "./well-known.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const REDIRECT_URI = "https://agent.example.com/callback";

function base64url(bytes: ArrayBuffer | Uint8Array) {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString(
    "base64url",
  );
}

function post(path: string, body: unknown, cookie?: string) {
  return app.request(
    `/api${path}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: env.BETTER_AUTH_URL,
        ...(cookie && { cookie }),
      },
      body: JSON.stringify(body),
    },
    env,
  );
}

function asAgent(path: string, token: string, init: RequestInit = {}, workspace?: string) {
  return app.request(
    `/api${path}`,
    {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(workspace && { "x-kinhin-relay-workspace": workspace }),
        ...init.headers,
      },
    },
    env,
  );
}

// An OAuth endpoint's form-encoded POST, as clients send it.
function postForm(path: string, params: Record<string, string>) {
  return app.request(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    },
    env,
  );
}

// The session's active workspace, which the picker checks by default.
async function activeWorkspace(cookie: string) {
  const current = await testing.call(env, "/workspaces/current", cookie);

  return ((await current.json()) as { workspace: { id: string } }).workspace.id;
}

// The signed query Better Auth hands each sign-in page, from the page URL it redirects to.
function oauthQuery(url: string) {
  return new URL(url, env.BETTER_AUTH_URL).search.slice(1);
}

// What an MCP client and the dashboard do together: register, authorize, pick the workspaces on
// /agents/workspace (the active one unless given), approve on /agents/consent, then trade the code
// for tokens.
async function signInAgent(
  cookie: string,
  {
    workspaceIds,
    scope = "workspace:read offline_access",
  }: { workspaceIds?: string[]; scope?: string } = {},
) {
  const registered = await post("/auth/oauth2/register", {
    client_name: "Test agent",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });

  expect(registered.status).toBe(201);
  const { client_id } = (await registered.json()) as { client_id: string };

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));

  const challenge = base64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );

  const authorize = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "state-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: env.AGENTS_MCP_URL,
  });

  const authorized = await app.request(
    `/api/auth/oauth2/authorize?${authorize}`,
    { headers: { cookie } },
    env,
  );

  expect(authorized.status, await authorized.clone().text()).toBe(302);
  const workspacePage = authorized.headers.get("location")!;
  expect(new URL(workspacePage, env.BETTER_AUTH_URL).pathname).toBe(AGENT_WORKSPACE_PAGE);

  // Continuing before picking sends the browser back to the picker.
  const early = await post(
    "/auth/oauth2/continue",
    { postLogin: true, oauth_query: oauthQuery(workspacePage) },
    cookie,
  );

  expect(new URL(((await early.json()) as { url: string }).url, env.BETTER_AUTH_URL).pathname).toBe(
    AGENT_WORKSPACE_PAGE,
  );

  const granted = await testing.call(env, "/agents/grants", cookie, {
    workspaceIds: workspaceIds ?? [await activeWorkspace(cookie)],
  });

  expect(granted.status, await granted.clone().text()).toBe(201);

  const continued = await post(
    "/auth/oauth2/continue",
    { postLogin: true, oauth_query: oauthQuery(workspacePage) },
    cookie,
  );

  expect(continued.status, await continued.clone().text()).toBe(200);
  const consentPage = ((await continued.json()) as { url: string }).url;
  expect(new URL(consentPage, env.BETTER_AUTH_URL).pathname).toBe(AGENT_CONSENT_PAGE);

  const consented = await post(
    "/auth/oauth2/consent",
    { accept: true, oauth_query: oauthQuery(consentPage) },
    cookie,
  );

  expect(consented.status, await consented.clone().text()).toBe(200);
  const callback = new URL(((await consented.json()) as { url: string }).url);
  expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);
  const code = callback.searchParams.get("code")!;

  const tokens = await postForm("/api/auth/oauth2/token", {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id,
    code_verifier: verifier,
    resource: env.AGENTS_MCP_URL,
  });

  expect(tokens.status, await tokens.clone().text()).toBe(200);
  const body = (await tokens.json()) as { access_token: string; refresh_token: string };

  return { ...body, client_id };
}

function refresh(client_id: string, refresh_token: string) {
  return postForm("/api/auth/oauth2/token", {
    grant_type: "refresh_token",
    refresh_token,
    client_id,
    resource: env.AGENTS_MCP_URL,
  });
}

describe("agent sign-in", () => {
  test("an agent token reads its own workspace and nothing else", async () => {
    const { user, cookie } = await testing.signIn(env);

    const { workspace, cookie: jar } = await testing.createWorkspace(
      env,
      cookie,
      "Agents",
      "agents",
    );

    const { access_token } = await signInAgent(jar);

    const me = await asAgent("/me", access_token);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { id: user.id },
      agent: { workspaces: [{ id: workspace.id, name: "Agents" }] },
    });

    for (const path of [
      "/workspaces/current",
      `/workspaces/${workspace.id}/runner-order`,
      "/machines",
      "/runs",
      "/activity",
      "/usage",
      "/usage/actions",
    ]) {
      const response = await asAgent(path, access_token);
      expect(response.status, path).toBe(200);
    }

    const current = (await (await asAgent("/workspaces/current", access_token)).json()) as {
      workspace: { id: string };
    };

    expect(current.workspace.id).toBe(workspace.id);

    // Writes, other workspaces and routes outside the read-only list are refused.
    const order = await asAgent(`/workspaces/${workspace.id}/runner-order`, access_token, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ steps: [{ key: "github" }] }),
    });

    expect(order.status).toBe(403);

    const { workspace: other, cookie: otherJar } = await testing.createWorkspace(
      env,
      jar,
      "Other",
      "agents-other",
    );

    expect(otherJar).toBeTruthy();
    expect((await asAgent(`/workspaces/${other.id}/runner-order`, access_token)).status).toBe(404);
    expect((await asAgent("/github/installations/unclaimed", access_token)).status).toBe(403);
    expect((await asAgent("/auth/get-session", access_token)).status).toBe(403);

    // The token still reads the workspace it was granted, not the session's new active one.
    const after = (await (await asAgent("/workspaces/current", access_token)).json()) as {
      workspace: { id: string };
    };

    expect(after.workspace.id).toBe(workspace.id);
  });

  test("agent tokens are rate limited per user and grant, wherever they're sent from", async () => {
    const { user, cookie } = await testing.signIn(env);
    const { cookie: jar } = await testing.createWorkspace(env, cookie, "Limited", "agents-limit");
    const { access_token } = await signInAgent(jar);
    const keys: string[] = [];
    env.AGENT_LIMITER = {
      limit: async ({ key }) => {
        keys.push(key);

        return { success: keys.length <= 2 };
      },
    };

    try {
      expect((await asAgent("/me", access_token)).status).toBe(200);
      expect((await asAgent("/machines", access_token)).status).toBe(200);
      const limited = await asAgent("/runs", access_token);
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("60");
      expect(await limited.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
      expect(new Set(keys).size).toBe(1);
      expect(keys[0]).toMatch(new RegExp(`^${user.id}:`));
    } finally {
      delete env.AGENT_LIMITER;
    }
  });

  test("one token reads each workspace it was granted, one at a time", async () => {
    const { cookie } = await testing.signIn(env);

    const { workspace: first, cookie: jar } = await testing.createWorkspace(
      env,
      cookie,
      "First",
      "agents-multi-1",
    );

    const { workspace: second, cookie: jar2 } = await testing.createWorkspace(
      env,
      jar,
      "Second",
      "agents-multi-2",
    );

    const { workspace: third, cookie: jar3 } = await testing.createWorkspace(
      env,
      jar2,
      "Third",
      "agents-multi-3",
    );

    const { access_token, refresh_token, client_id } = await signInAgent(jar3, {
      workspaceIds: [first.id, second.id],
    });

    // What the consent page named.
    const pending = (await (await testing.call(env, "/agents/grants/pending", jar3)).json()) as {
      workspaces: { name: string }[];
    };

    expect(pending.workspaces.map((workspace) => workspace.name)).toEqual(["First", "Second"]);

    const me = (await (await asAgent("/me", access_token)).json()) as {
      agent: { workspaces: { id: string; name: string }[] };
    };

    expect(me.agent.workspaces).toEqual([
      { id: first.id, name: "First", canWrite: false },
      { id: second.id, name: "Second", canWrite: false },
    ]);

    // With two workspaces, a request has to say which.
    const unsaid = await asAgent("/workspaces/current", access_token);
    expect(unsaid.status).toBe(409);
    expect(await unsaid.json()).toMatchObject({ error: { code: "WORKSPACE_REQUIRED" } });

    for (const workspace of [first, second]) {
      const current = await asAgent("/workspaces/current", access_token, {}, workspace.id);
      expect(current.status).toBe(200);
      expect(((await current.json()) as { workspace: { id: string } }).workspace.id).toBe(
        workspace.id,
      );
      const order = await asAgent(`/workspaces/${workspace.id}/runner-order`, access_token);
      expect(order.status).toBe(200);
    }

    // The workspace it wasn't granted stays out of reach, by header or by path.
    expect((await asAgent("/workspaces/current", access_token, {}, third.id)).status).toBe(409);
    expect((await asAgent(`/workspaces/${third.id}/runner-order`, access_token)).status).toBe(404);

    // Disconnecting it from one workspace drops that one at once and keeps the other.
    const listed = (await (await testing.call(env, "/agents", jar3)).json()) as {
      agents: { id: string }[];
    };

    expect(listed.agents).toEqual([]);

    const switched = await testing.call(env, "/auth/organization/set-active", jar3, {
      organizationId: first.id,
    });

    const inFirstJar = testing.withSetCookies(jar3, switched);

    const inFirst = (await (await testing.call(env, "/agents", inFirstJar)).json()) as {
      agents: { id: string }[];
    };

    expect(inFirst.agents).toHaveLength(1);

    const removed = await app.request(
      `/api/agents/${inFirst.agents[0].id}`,
      { method: "DELETE", headers: { cookie: inFirstJar, origin: env.BETTER_AUTH_URL } },
      env,
    );

    expect(removed.status).toBe(200);
    expect((await asAgent("/workspaces/current", access_token, {}, first.id)).status).toBe(409);
    const only = await asAgent("/workspaces/current", access_token);
    expect(((await only.json()) as { workspace: { id: string } }).workspace.id).toBe(second.id);
    // The client can still refresh for the workspace it kept.
    expect((await refresh(client_id, refresh_token)).status).toBe(200);
  });

  test("the picker only grants workspaces the person belongs to", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: jar } = await testing.createWorkspace(env, cookie, "Mine", "agents-mine");
    const outsider = await testing.signIn(env);

    const { workspace: theirs } = await testing.createWorkspace(
      env,
      outsider.cookie,
      "Theirs",
      "agents-theirs",
    );

    const granted = await testing.call(env, "/agents/grants", jar, {
      workspaceIds: [await activeWorkspace(jar), theirs.id],
    });

    expect(granted.status).toBe(404);
  });

  test("a tampered or foreign token is rejected", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: jar } = await testing.createWorkspace(env, cookie, "Tamper", "agents-tamper");
    const { access_token } = await signInAgent(jar);
    const [header, payload, signature] = access_token.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());

    const forged = [
      header,
      Buffer.from(JSON.stringify({ ...claims, grant_id: "someone-else" })).toString("base64url"),
      signature,
    ].join(".");

    expect((await asAgent("/me", forged)).status).toBe(401);
  });

  test("removing the member cuts the agent off, refresh included", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Removal", "agents-removal");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const { access_token, refresh_token, client_id } = await signInAgent(member.cookie);
    expect((await asAgent("/workspaces/current", access_token)).status).toBe(200);

    await env.DB.prepare("delete from workspace_member where user_id = ?")
      .bind(member.user.id)
      .run();
    // A token left with no workspace it can read is no longer a valid token.
    expect((await asAgent("/workspaces/current", access_token)).status).toBe(401);
    expect((await refresh(client_id, refresh_token)).status).not.toBe(200);
  });

  test("Settings lists the connected agent, and disconnecting revokes its refresh token", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: jar } = await testing.createWorkspace(env, cookie, "Settings", "agents-list");
    const { refresh_token, client_id } = await signInAgent(jar);

    const listed = (await (await testing.call(env, "/agents", jar)).json()) as {
      agents: { id: string; clientName: string }[];
    };

    expect(listed.agents).toEqual([expect.objectContaining({ clientName: "Test agent" })]);
    // An agent token can't see or change these.
    const refreshed = await refresh(client_id, refresh_token);
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect((await asAgent("/agents", next.access_token)).status).toBe(403);

    const removed = await app.request(
      `/api/agents/${listed.agents[0].id}`,
      { method: "DELETE", headers: { cookie: jar, origin: env.BETTER_AUTH_URL } },
      env,
    );

    expect(removed.status).toBe(200);
    expect((await refresh(client_id, next.refresh_token)).status).not.toBe(200);
    const after = (await (await testing.call(env, "/agents", jar)).json()) as { agents: [] };
    expect(after.agents).toEqual([]);
  });

  test("discovery metadata names the dashboard's auth server", async () => {
    const response = await wellKnown(
      new Request(`${env.BETTER_AUTH_URL}/.well-known/oauth-authorization-server/api/auth`),
      env,
    );

    expect(response?.status).toBe(200);
    const metadata = (await response!.json()) as { issuer: string; registration_endpoint: string };
    expect(metadata.issuer).toBe(agentIssuer(env));
    expect(metadata.registration_endpoint).toBe(`${agentIssuer(env)}/oauth2/register`);
    expect(wellKnown(new Request(`${env.BETTER_AUTH_URL}/api/health`), env)).toBeNull();
  });
});

describe("agent feedback", () => {
  function sendFeedback(
    token: string,
    body: unknown,
    init: { env?: Env; workspace?: string } = {},
  ) {
    return app.request(
      "/api/feedback",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(init.workspace && { "x-kinhin-relay-workspace": init.workspace }),
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      },
      init.env ?? env,
    );
  }

  test("stores sanitized feedback, emails it, and never echoes it back", async () => {
    const { user, cookie } = await testing.signIn(env);

    const { workspace, cookie: jar } = await testing.createWorkspace(
      env,
      cookie,
      "Feedback",
      "agents-feedback",
    );

    const { access_token, client_id } = await signInAgent(jar);
    const send = vi.fn(async () => ({ messageId: "m1" }));
    const withEmail = { ...env, EMAIL: { send } as unknown as SendEmail };

    const response = await sendFeedback(
      access_token,
      {
        category: "bug",
        summary: "list_runs\u202e drops\nqueued runs",
        details: "Called with token=ghp_abcdefghijklmnopqrstuvwxyz0123456789\u0000 and got []",
        tool: "list_runs<script>",
      },
      { env: withEmail, workspace: workspace.id },
    );

    expect(response.status, await response.clone().text()).toBe(201);
    const body = (await response.json()) as { id: string; redacted: number };
    expect(body).toEqual({ id: expect.any(String), redacted: 1 });
    expect(JSON.stringify(body)).not.toContain("ghp_");

    const row = await env.DB.prepare("SELECT * FROM feedback WHERE id = ?")
      .bind(body.id)
      .first<Record<string, unknown>>();

    expect(row).toMatchObject({
      user_id: user.id,
      workspace_id: workspace.id,
      client_id,
      source: "agent",
      category: "bug",
      summary: "list_runs drops queued runs",
      details: "Called with token=[redacted] and got []",
      tool: "list_runsscript",
    });

    expect(send).toHaveBeenCalledOnce();

    const message = (send.mock.calls[0] as unknown[])[0] as {
      to: string;
      replyTo: string;
      subject: string;
      text: string;
      html: string;
    };

    expect(message.to).toBe("feedback@relayrunner.app");
    expect(message.replyTo).toBe(user.email);
    expect(message.subject).toBe("[feedback] bug: list_runs drops queued runs");
    expect(message.text).toContain("Agent: Test agent");
    expect(message.text).toContain("Workspace: Feedback");
    expect(message.text).not.toContain("ghp_");
    expect(message.html).not.toContain("<script>");
  });

  test("refuses bad input, other workspaces, sessions, and floods", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: jar } = await testing.createWorkspace(env, cookie, "Flood", "agents-flood");
    const { access_token } = await signInAgent(jar);
    const noEmail = { ...env, FEEDBACK_EMAIL: undefined };

    expect((await sendFeedback(access_token, { category: "nope", summary: "x" })).status).toBe(400);
    expect(
      (await sendFeedback(access_token, { category: "bug", summary: " \u200b " })).status,
    ).toBe(400);
    expect(
      (await sendFeedback(access_token, { category: "bug", summary: "x".repeat(400) })).status,
    ).toBe(400);
    expect(
      (
        await sendFeedback(
          access_token,
          JSON.stringify({ category: "bug", summary: "x", details: "y".repeat(20_000) }),
        )
      ).status,
    ).toBe(413);
    expect(
      (await sendFeedback(access_token, { category: "bug", summary: "x" }, { workspace: "other" }))
        .status,
    ).toBe(404);
    // A dashboard session sends a message, not an agent's report.
    expect(
      (await testing.call(env, "/feedback", jar, { category: "bug", summary: "x" })).status,
    ).toBe(400);

    for (let i = 0; i < 10; i++) {
      const ok = await sendFeedback(
        access_token,
        { category: "other", summary: `note ${i}` },
        {
          env: noEmail,
        },
      );

      expect(ok.status).toBe(201);
    }

    const limited = await sendFeedback(
      access_token,
      { category: "other", summary: "one more" },
      {
        env: noEmail,
      },
    );

    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("3600");
  });

  test("takes a person's message from the dashboard, with their page and workspace", async () => {
    const { user, cookie } = await testing.signIn(env);

    const { workspace, cookie: jar } = await testing.createWorkspace(
      env,
      cookie,
      "Dashboard feedback",
      "dashboard-feedback",
    );

    const send = vi.fn(async () => ({ messageId: "m2" }));
    const withEmail = { ...env, EMAIL: { send } as unknown as SendEmail };

    const response = await testing.call(withEmail, "/feedback", jar, {
      message: "Love the router page.\nCould it show cost too? password=hunter22",
      page: "/router?tab=rules",
    });

    expect(response.status, await response.clone().text()).toBe(201);
    const body = (await response.json()) as { id: string; redacted: number };
    expect(body).toEqual({ id: expect.any(String), redacted: 1 });

    const row = await env.DB.prepare("SELECT * FROM feedback WHERE id = ?")
      .bind(body.id)
      .first<Record<string, unknown>>();

    expect(row).toMatchObject({
      user_id: user.id,
      workspace_id: workspace.id,
      source: "dashboard",
      client_id: null,
      summary: "Love the router page.",
      details: "Love the router page.\nCould it show cost too? password=[redacted]",
      page: "/router",
    });

    expect(send).toHaveBeenCalledOnce();

    const message = (send.mock.calls[0] as unknown[])[0] as {
      to: string;
      replyTo: string;
      subject: string;
      text: string;
    };

    expect(message.to).toBe("feedback@relayrunner.app");
    expect(message.replyTo).toBe(user.email);
    expect(message.subject).toBe("[feedback] Love the router page.");
    expect(message.text).toContain(`From: ${user.name} <${user.email}>`);
    expect(message.text).toContain("Workspace: Dashboard feedback");
    expect(message.text).toContain("Page: /router");
    expect(message.text).not.toContain("hunter22");

    expect((await testing.call(env, "/feedback", jar, { message: " \u200b " })).status).toBe(400);
    expect((await testing.call(env, "/feedback", jar, {})).status).toBe(400);
  });

  test("needs a signed-in person", async () => {
    const response = await app.request(
      "/api/feedback",
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: env.BETTER_AUTH_URL },
        body: JSON.stringify({ message: "hi" }),
      },
      env,
    );

    expect(response.status).toBe(401);
  });
});

describe("agent changes", () => {
  const json = (body: unknown) => ({
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  async function connected(slug: string) {
    const { user, cookie } = await testing.signIn(env);
    const { workspace, cookie: jar } = await testing.createWorkspace(env, cookie, slug, slug);
    const { access_token } = await signInAgent(jar);

    const listed = (await (await testing.call(env, "/agents", jar)).json()) as {
      agents: { id: string; canWrite: boolean }[];
    };

    return { user, workspace, jar, access_token, listed, agentId: listed.agents[0].id };
  }

  const allowChanges = (jar: string, agentId: string, enabled: boolean) =>
    testing.call(env, `/agents/${agentId}/changes`, jar, { enabled }, "PUT");

  async function settingsActivity(jar: string) {
    const page = (await (await testing.call(env, "/activity?filter=settings", jar)).json()) as {
      items: { type: string; data: Record<string, unknown>; actor: { id: string } | null }[];
    };

    return page.items;
  }

  test("are off until the person allows them, then logged with the agent's name", async () => {
    const { user, workspace, jar, access_token, listed, agentId } = await connected("changes");
    expect(listed).toMatchObject({ agents: [{ canWrite: false }] });
    const orderPath = `/workspaces/${workspace.id}/runner-order`;

    const refused = await asAgent(orderPath, access_token, json({ steps: [{ key: "github" }] }));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "AGENT_CHANGES_OFF" } });

    const pause = () =>
      asAgent("/machines/no-such-machine/pause", access_token, { method: "POST" });

    expect(await (await pause()).json()).toMatchObject({ error: { code: "AGENT_CHANGES_OFF" } });

    expect((await allowChanges(jar, agentId, true)).status).toBe(200);
    // Past the switch, pausing is the dashboard's route, with its own checks.
    expect((await pause()).status).toBe(404);

    const me = (await (await asAgent("/me", access_token)).json()) as {
      agent: { workspaces: { canWrite: boolean }[] };
    };

    expect(me.agent.workspaces).toEqual([expect.objectContaining({ canWrite: true })]);

    const read = (await (await asAgent(orderPath, access_token)).json()) as { version: string };
    expect(read.version).toBe("default");

    const stale = await asAgent(
      orderPath,
      access_token,
      json({ steps: [{ key: "github" }], version: "0123456789abcdef" }),
    );

    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "RUNNER_ORDER_CHANGED" } });

    const saved = await asAgent(
      orderPath,
      access_token,
      json({ steps: [{ key: "github" }, { key: "machine" }], version: read.version }),
    );

    expect(saved.status, await saved.clone().text()).toBe(200);
    const body = (await saved.json()) as { version: string; previous: unknown };
    expect(body.previous).toEqual({ steps: [{ key: "machine" }, { key: "github" }] });
    expect(body.version).toMatch(/^[0-9a-f]{16}$/);
    expect(
      ((await (await asAgent(orderPath, access_token)).json()) as { version: string }).version,
    ).toBe(body.version);

    for (const [route, change] of [
      ["auto-size", { size: 8 }],
      ["retry-settings", { enabled: true, runner: "any", max: 2 }],
      ["ai", { enabled: false }],
      ["provider-health", { enabled: false }],
    ] as const) {
      const response = await asAgent(
        `/workspaces/${workspace.id}/${route}`,
        access_token,
        json(change),
      );

      expect(response.status, route).toBe(200);
    }

    // Saving what's already set logs nothing.
    await asAgent(`/workspaces/${workspace.id}/auto-size`, access_token, json({ size: 8 }));

    const [allowed, ...items] = (await settingsActivity(jar)).reverse();
    // Allowing the agent is logged first, from the dashboard, with the agent's name.
    expect(allowed).toMatchObject({
      type: "settings.agent_writes",
      data: { via: "dashboard", client: "Test agent", enabled: true },
    });
    items.reverse();
    expect(items.map((item) => item.type)).toEqual([
      "settings.skip_unhealthy",
      "settings.ai",
      "settings.retries",
      "settings.auto_size",
      "settings.runner_order",
    ]);

    for (const item of items) {
      expect(item.actor?.id).toBe(user.id);
      expect(item.data).toMatchObject({ via: "agent", agent: "Test agent" });
    }

    // The dashboard's own changes are logged too, and turning changes off takes effect at once.
    await testing.call(env, `/workspaces/${workspace.id}/auto-size`, jar, { size: 4 }, "PUT");
    expect((await settingsActivity(jar))[0]).toMatchObject({
      type: "settings.auto_size",
      data: { via: "dashboard", size: 4 },
    });
    expect((await allowChanges(jar, agentId, false)).status).toBe(200);

    const off = await asAgent(
      `/workspaces/${workspace.id}/auto-size`,
      access_token,
      json({ size: 2 }),
    );

    expect(off.status).toBe(403);
  });

  test("change only their own person's emails, within the grant", async () => {
    const { cookie } = await testing.signIn(env);

    const { workspace: other, cookie: first } = await testing.createWorkspace(
      env,
      cookie,
      "emails-other",
      "emails-other",
    );

    const { workspace, cookie: jar } = await testing.createWorkspace(
      env,
      first,
      "emails",
      "emails",
    );

    const { access_token } = await signInAgent(jar, { workspaceIds: [workspace.id] });

    const listed = (await (await testing.call(env, "/agents", jar)).json()) as {
      agents: { id: string }[];
    };

    const path = "/me/notifications/weekly-digest";
    const put = (body: unknown) => asAgent(path, access_token, json(body));

    // The list names only the granted workspace.
    const read = (await (await asAgent("/me/notifications", access_token)).json()) as {
      notifications: { type: string; workspaces?: { id: string }[] }[];
    };

    const digest = read.notifications.find(({ type }) => type === "weekly-digest");
    expect(digest?.workspaces?.map(({ id }) => id)).toEqual([workspace.id]);

    expect(await (await put({ enabled: false, workspaceId: workspace.id })).json()).toMatchObject({
      error: { code: "AGENT_CHANGES_OFF" },
    });
    expect((await allowChanges(jar, listed.agents[0].id, true)).status).toBe(200);

    expect(await (await put({ enabled: false, workspaceId: workspace.id })).json()).toEqual({
      type: "weekly-digest",
      workspaceId: workspace.id,
      enabled: false,
    });
    // Not every workspace at once, and not one outside the grant.
    expect((await put({ enabled: false })).status).toBe(400);
    expect((await put({ enabled: false, workspaceId: other.id })).status).toBe(404);

    // An email about no workspace is the person's alone.
    const connected = await asAgent(
      "/me/notifications/machine-connected",
      access_token,
      json({ enabled: false }),
    );

    expect(connected.status).toBe(200);

    const after = (await (await testing.call(env, "/me/notifications", jar)).json()) as {
      notifications: {
        type: string;
        enabled: boolean;
        workspaces?: { id: string; enabled: boolean }[];
      }[];
    };

    const byType = new Map(after.notifications.map((n) => [n.type, n]));
    expect(byType.get("machine-connected")?.enabled).toBe(false);
    expect(byType.get("weekly-digest")?.workspaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: workspace.id, enabled: false }),
        expect.objectContaining({ id: other.id, enabled: true }),
      ]),
    );
  });

  test("members can allow their own agent, which can't do more than they can", async () => {
    const { workspace, agentId } = await connected("changes-role");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const { access_token } = await signInAgent(member.cookie, { workspaceIds: [workspace.id] });

    const listed = (await (await testing.call(env, "/agents", member.cookie)).json()) as {
      agents: { id: string }[];
    };

    const allowed = await allowChanges(member.cookie, listed.agents[0].id, true);
    expect(allowed.status).toBe(200);
    // Someone else's agent isn't theirs to change.
    expect((await allowChanges(member.cookie, agentId, false)).status).toBe(404);

    // Past the switch, the route checks the member's role, as it does for the dashboard.
    const order = await asAgent(
      `/workspaces/${workspace.id}/runner-order`,
      access_token,
      json({ steps: [{ key: "github" }] }),
    );

    expect(order.status).toBe(403);
    expect(await order.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
  });
});

// A CLI signing in where a browser redirect can't reach it: it registers for the device grant,
// asks for a code bound to the MCP URL, the person approves it on /device with the workspace
// picker, and the CLI polls the token endpoint.
describe("agent device sign-in", () => {
  const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

  async function registerCli(name = "Kinhin Relay CLI") {
    const registered = await post("/auth/oauth2/register", {
      client_name: name,
      token_endpoint_auth_method: "none",
      grant_types: [DEVICE_GRANT, "refresh_token"],
      response_types: [],
    });

    expect(registered.status, await registered.clone().text()).toBe(201);

    return ((await registered.json()) as { client_id: string }).client_id;
  }

  async function requestCode(client_id: string) {
    const response = await postForm("/api/auth/device/code", {
      client_id,
      scope: "workspace:read offline_access",
      resource: env.AGENTS_MCP_URL,
    });

    expect(response.status, await response.clone().text()).toBe(200);

    return (await response.json()) as { device_code: string; user_code: string };
  }

  function poll(client_id: string, device_code: string) {
    return postForm("/api/auth/oauth2/token", { grant_type: DEVICE_GRANT, device_code, client_id });
  }

  async function signInCli(cookie: string, workspaceIds: string[], client_id?: string) {
    const client = client_id ?? (await registerCli());
    const { device_code, user_code } = await requestCode(client);

    const looked = await testing.call(
      env,
      `/machines/device?user_code=${user_code}`,
      cookie,
      undefined,
      "GET",
    );

    expect(await looked.json()).toMatchObject({
      status: "pending",
      agent: { name: "Kinhin Relay CLI" },
    });

    const approved = await testing.call(env, "/agents/device/approve", cookie, {
      userCode: user_code,
      workspaceIds,
    });

    expect(approved.status, await approved.clone().text()).toBe(200);
    const tokens = await poll(client, device_code);
    expect(tokens.status, await tokens.clone().text()).toBe(200);
    const body = (await tokens.json()) as { access_token: string; refresh_token: string };

    return { ...body, client_id: client, device_code, user_code };
  }

  test("an approved code gets agent tokens for the picked workspaces, refresh included", async () => {
    const { user, cookie } = await testing.signIn(env);

    const { workspace, cookie: jar } = await testing.createWorkspace(
      env,
      cookie,
      "Device",
      "agents-device",
    );

    const { access_token, refresh_token, client_id } = await signInCli(jar, [workspace.id]);
    expect(refresh_token).toBeTruthy();

    const me = await asAgent("/me", access_token);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { id: user.id },
      agent: { workspaces: [{ id: workspace.id, canWrite: false }] },
    });
    // Agent tokens, not a session: dashboard-only routes stay closed.
    expect((await asAgent("/agents", access_token)).status).toBe(403);

    const refreshed = await refresh(client_id, refresh_token);
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    const next = (await refreshed.json()) as { access_token: string };
    expect((await asAgent("/me", next.access_token)).status).toBe(200);
  });

  test("changes follow Allow changes, and disconnecting in Settings ends it", async () => {
    const { cookie } = await testing.signIn(env);

    const { workspace, cookie: jar } = await testing.createWorkspace(
      env,
      cookie,
      "Device order",
      "agents-device-order",
    );

    const { access_token, refresh_token, client_id } = await signInCli(jar, [workspace.id]);
    const orderPath = `/workspaces/${workspace.id}/runner-order`;

    const put = () =>
      asAgent(orderPath, access_token, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ steps: [{ key: "github" }] }),
      });

    expect(await (await put()).json()).toMatchObject({ error: { code: "AGENT_CHANGES_OFF" } });

    const listed = (await (await testing.call(env, "/agents", jar, undefined, "GET")).json()) as {
      agents: { id: string; clientName: string }[];
    };

    expect(listed.agents).toEqual([expect.objectContaining({ clientName: "Kinhin Relay CLI" })]);
    const agentId = listed.agents[0].id;
    expect(
      (await testing.call(env, `/agents/${agentId}/changes`, jar, { enabled: true }, "PUT")).status,
    ).toBe(200);
    expect((await put()).status).toBe(200);

    const removed = await app.request(
      `/api/agents/${agentId}`,
      { method: "DELETE", headers: { cookie: jar, origin: env.BETTER_AUTH_URL } },
      env,
    );

    expect(removed.status).toBe(200);
    expect((await asAgent("/me", access_token)).status).toBe(401);
    expect((await refresh(client_id, refresh_token)).status).not.toBe(200);
  });

  // What `kinhin-relay order --repo` sends: read the order a repo walks, give it its own, put it
  // back on the workspace's.
  test("a repo's own order: read, saved and removed with ?repo=", async () => {
    const { cookie } = await testing.signIn(env);

    const { workspace, cookie: jar } = await testing.createWorkspace(
      env,
      cookie,
      "Device repo",
      "agents-device-repo",
    );

    const repo = {
      id: Math.floor(Math.random() * 1e9),
      fullName: `acme/api-${crypto.randomUUID().slice(0, 8)}`,
    };

    await createDb(env.DB)
      .insert(schema.githubRepository)
      .values({
        ...repo,
        installationId: workspace.installationId,
        private: true,
        githubStateAt: new Date(),
      });
    const { access_token } = await signInCli(jar, [workspace.id]);

    const listed = (await (await testing.call(env, "/agents", jar, undefined, "GET")).json()) as {
      agents: { id: string }[];
    };

    await testing.call(
      env,
      `/agents/${listed.agents[0].id}/changes`,
      jar,
      { enabled: true },
      "PUT",
    );

    const workspaceOrder = `/workspaces/${workspace.id}/runner-order`;
    const repoOrder = `${workspaceOrder}?repo=${encodeURIComponent(repo.fullName)}`;

    const send = (path: string, method: string, body?: unknown) =>
      asAgent(path, access_token, {
        method,
        ...(body !== undefined && {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      });

    const inherited = await send(repoOrder, "GET");
    expect(inherited.status).toBe(200);
    const read = (await inherited.json()) as { version: string };
    expect(read).toMatchObject({ scope: "workspace", repository: repo.fullName, canEdit: true });

    const steps = [{ key: "github", limit: { percent: 80 } }, { key: "machine" }];
    const saved = await send(repoOrder, "PUT", { steps, version: read.version });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toMatchObject({
      scope: "repository",
      repository: repo.fullName,
      order: { steps },
    });
    // The repo's order is its own: the workspace's stays as it was.
    expect(await (await send(workspaceOrder, "GET")).json()).toMatchObject({
      scope: "workspace",
      isDefault: true,
      ownOrders: [{ repository: repo.fullName }],
    });
    expect(await (await send(repoOrder, "GET")).json()).toMatchObject({
      scope: "repository",
      order: { steps },
    });

    const reset = await send(repoOrder, "DELETE");
    expect(reset.status).toBe(200);
    expect(await reset.json()).toMatchObject({
      scope: "workspace",
      repository: repo.fullName,
      previous: { steps },
    });
    expect(await (await send(repoOrder, "GET")).json()).toMatchObject({ scope: "workspace" });
    expect((await send(`${workspaceOrder}?repo=someone%2Felse`, "GET")).status).toBe(404);
  });

  test("signing in again replaces the client's grant", async () => {
    const { cookie } = await testing.signIn(env);

    const { workspace, cookie: jar } = await testing.createWorkspace(
      env,
      cookie,
      "Again",
      "agents-device-again",
    );

    const first = await signInCli(jar, [workspace.id]);
    const second = await signInCli(jar, [workspace.id], first.client_id);
    expect((await asAgent("/me", second.access_token)).status).toBe(200);
    expect((await asAgent("/me", first.access_token)).status).toBe(401);
    expect((await refresh(first.client_id, first.refresh_token)).status).not.toBe(200);

    const listed = (await (await testing.call(env, "/agents", jar, undefined, "GET")).json()) as {
      agents: unknown[];
    };

    expect(listed.agents).toHaveLength(1);
  });

  test("codes go to the right approval, and only for the person's own workspaces", async () => {
    const { cookie } = await testing.signIn(env);

    const { workspace, cookie: jar } = await testing.createWorkspace(
      env,
      cookie,
      "Mixed",
      "agents-device-mixed",
    );

    const client_id = await registerCli();
    const { device_code, user_code } = await requestCode(client_id);

    // Not a machine's code, and not a first-party session either.
    const asMachine = await testing.call(env, "/machines/approve", jar, {
      userCode: user_code,
      name: "laptop",
    });

    expect(await asMachine.json()).toMatchObject({ error: { code: "DEVICE_CODE_INVALID" } });

    const session = await app.request(
      "/api/auth/device/token",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant_type: DEVICE_GRANT, device_code, client_id }),
      },
      env,
    );

    expect(session.status).not.toBe(200);

    const other = await testing.signIn(env);

    const { workspace: theirs } = await testing.createWorkspace(
      env,
      other.cookie,
      "Theirs",
      "agents-device-theirs",
    );

    const foreign = await testing.call(env, "/agents/device/approve", jar, {
      userCode: user_code,
      workspaceIds: [workspace.id, theirs.id],
    });

    expect(foreign.status).toBe(404);
    expect(await (await poll(client_id, device_code)).json()).toMatchObject({
      error: "authorization_pending",
    });
  });
});
