import { generateKeyPairSync, createPublicKey, verify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { clearListedPages, GitHubAccessError, GitHubRateLimitError } from "./github-api.ts";
import {
  appInstallationToken,
  appJwt,
  cachedInstallationToken,
  clearInstallationTokens,
  importAppPrivateKey,
  installationTokenWithExpiry,
  keepInstallationToken,
} from "./github-app.ts";
import { userCanReadRepo, userCanWriteRepo } from "./repos-api.ts";
import {
  deleteRunner,
  generateJitConfig,
  listRunners,
  runnerBusy,
  runnerScope,
} from "./runners-api.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = createPublicKey(privateKey);

function verifies(jwt: string) {
  const [header, payload, signature] = jwt.split(".");

  return verify(
    "sha256",
    Buffer.from(`${header}.${payload}`),
    publicKey,
    Buffer.from(signature, "base64url"),
  );
}

describe("GitHub App auth", () => {
  test.each([
    ["PKCS#8", pkcs8],
    ["PKCS#1 (GitHub download)", pkcs1],
    ["PKCS#1 pasted without line breaks", pkcs1.replace(/\n/g, " ")],
    ["PKCS#8 pasted without line breaks", pkcs8.replace(/\n/g, "")],
  ])("signs a verifiable App JWT from a %s key", async (_name, pem) => {
    const jwt = await appJwt("5605512", await importAppPrivateKey(pem), Date.UTC(2026, 10, 4));
    expect(verifies(jwt)).toBe(true);
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
    expect(claims).toEqual({
      iss: "5605512",
      iat: Date.UTC(2026, 10, 4) / 1000 - 60,
      exp: Date.UTC(2026, 10, 4) / 1000 + 480,
    });
  });
});

describe("installation tokens", () => {
  const env = {
    GITHUB_APP_ID: "5605512",
    GITHUB_APP_PRIVATE_KEY: { get: async () => pkcs8 },
  };

  const now = Date.UTC(2026, 10, 10, 2);
  let mints: number;

  beforeEach(() => {
    clearInstallationTokens();
    mints = 0;
    vi.stubGlobal("fetch", async () => {
      mints += 1;

      return Response.json({
        token: `ghs_${mints}`,
        expires_at: new Date(now + 60 * 60_000).toISOString(),
      });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("reuses a token until 5 minutes before it expires", async () => {
    expect(await appInstallationToken(env, 1, now)).toBe("ghs_1");
    expect(await appInstallationToken(env, 1, now + 54 * 60_000)).toBe("ghs_1");
    expect(mints).toBe(1);
    expect(await appInstallationToken(env, 1, now + 56 * 60_000)).toBe("ghs_2");
  });

  test("keeps each installation's token apart", async () => {
    expect(await appInstallationToken(env, 1, now)).toBe("ghs_1");
    expect(await appInstallationToken(env, 2, now)).toBe("ghs_2");
    expect(await appInstallationToken(env, 1, now)).toBe("ghs_1");
  });

  test("backs off every mint after GitHub refuses one, using the held token meanwhile", async () => {
    expect(await appInstallationToken(env, 1, now)).toBe("ghs_1");
    vi.stubGlobal("fetch", async () => {
      mints += 1;

      return new Response("rate limited", { status: 429, headers: { "retry-after": "120" } });
    });
    // Inside the reuse margin a fresh mint is tried; refused, the old token still has 4 minutes.
    const late = now + 56 * 60_000;
    expect(await appInstallationToken(env, 1, late)).toBe("ghs_1");
    expect(mints).toBe(2);
    // Blocked: no installation asks GitHub until `retry-after` passes.
    expect(await appInstallationToken(env, 1, late + 1_000)).toBe("ghs_1");
    await expect(appInstallationToken(env, 2, late + 1_000)).rejects.toMatchObject({
      code: "GITHUB_RATE_LIMITED",
      retryAfter: 119,
    });
    expect(mints).toBe(2);
    // Once it passes, GitHub is asked again.
    await expect(appInstallationToken(env, 2, late + 121_000)).rejects.toBeInstanceOf(
      GitHubRateLimitError,
    );
    expect(mints).toBe(3);
  });

  test("hands out the token's expiry and keeps tokens minted elsewhere", async () => {
    expect(await installationTokenWithExpiry(env, 1, now)).toEqual({
      token: "ghs_1",
      expiresAt: now + 60 * 60_000,
    });
    keepInstallationToken(2, { token: "ghs_router", expiresAt: now + 60 * 60_000 });
    expect(cachedInstallationToken(2, now)?.token).toBe("ghs_router");
    expect(await appInstallationToken(env, 2, now)).toBe("ghs_router");
    expect(mints).toBe(1);
  });
});

describe("runner scope", () => {
  test("a personal (User) install registers on the job's repo, an org install in the org", () => {
    expect(runnerScope("User", "atticoos/side-project")).toEqual({
      kind: "repo",
      repo: "atticoos/side-project",
    });
    expect(runnerScope("Organization", "kinhin-relay/kinhin-relay")).toEqual({
      kind: "org",
      org: "kinhin-relay",
    });
    // An installation Kinhin Relay hasn't recorded keeps the old org behavior.
    expect(runnerScope(undefined, "kinhin-relay/kinhin-relay")).toEqual({
      kind: "org",
      org: "kinhin-relay",
    });
  });
});

describe("JIT runners by scope", () => {
  const calls: {
    url: string;
    method: string;
    body?: Record<string, unknown>;
  }[] = [];

  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });

      return Response.json({
        runner: { id: 7, labels: [{ name: "kinhin-relay" }] },
        encoded_jit_config: "abc",
        busy: true,
      });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const repo = { kind: "repo", repo: "atticoos/side-project" } as const;
  const org = { kind: "org", org: "kinhin-relay" } as const;

  test("a repo runner uses the repo endpoints and the Default group", async () => {
    const jit = await generateJitConfig("t", repo, {
      name: "pick",
      labels: ["kinhin-relay"],
    });

    expect(jit).toEqual({
      runnerId: 7,
      labels: ["kinhin-relay"],
      encodedJitConfig: "abc",
    });
    await runnerBusy("t", repo, 7);
    await deleteRunner("t", repo, 7);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://api.github.com/repos/atticoos/side-project/actions/runners/generate-jitconfig",
      "GET https://api.github.com/repos/atticoos/side-project/actions/runners/7",
      "DELETE https://api.github.com/repos/atticoos/side-project/actions/runners/7",
    ]);
    expect(calls[0].body?.runner_group_id).toBe(1);
  });

  test("lists a repo's runners for the sweep", async () => {
    await listRunners("t", repo);
    expect(calls[0].url).toBe(
      "https://api.github.com/repos/atticoos/side-project/actions/runners?per_page=100&page=1",
    );
  });

  test("a repo runner ignores a runner group, which only orgs have", async () => {
    await generateJitConfig("t", repo, {
      name: "c",
      labels: ["x"],
      runnerGroupId: 4,
    });
    expect(calls[0].body?.runner_group_id).toBe(1);
  });

  test("an org runner uses the org endpoints and the given group", async () => {
    await generateJitConfig("t", org, {
      name: "c",
      labels: ["x"],
      runnerGroupId: 4,
    });
    await generateJitConfig("t", org, {
      name: "pick",
      labels: ["kinhin-relay"],
    });
    await deleteRunner("t", org, 7);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://api.github.com/orgs/kinhin-relay/actions/runners/generate-jitconfig",
      "POST https://api.github.com/orgs/kinhin-relay/actions/runners/generate-jitconfig",
      "DELETE https://api.github.com/orgs/kinhin-relay/actions/runners/7",
    ]);
    expect(calls.map((call) => call.body?.runner_group_id)).toEqual([4, 1, undefined]);
  });
});

describe("listed pages", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearListedPages();
  });

  test("asks again with the ETag and reuses the page GitHub says is unchanged", async () => {
    const sent: (string | null)[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
      const etag = new Headers(init.headers).get("if-none-match");
      sent.push(etag);

      if (etag === '"v1"') return new Response(null, { status: 304 });

      return Response.json(
        {
          runners: [{ id: 3, name: "mac", os: "macOS", status: "online", busy: false }],
        },
        { headers: { etag: '"v1"' } },
      );
    });
    const first = await listRunners("t", { kind: "org", org: "acme" });
    const second = await listRunners("t", { kind: "org", org: "acme" });
    expect(sent).toEqual([null, '"v1"']);
    expect(second).toEqual(first);
    expect(second.map((runner) => runner.id)).toEqual([3]);
  });
});

describe("userCanReadRepo", () => {
  afterEach(() => vi.unstubAllGlobals());

  const answer = (permission: number | string) =>
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/user/2")) return Response.json({ login: "zach dunn" });

      if (typeof permission === "number") return new Response("", { status: permission });

      return Response.json({ permission });
    });

  test("any permission but none can read", async () => {
    for (const permission of ["admin", "maintain", "write", "triage", "read"]) {
      answer(permission);
      expect(await userCanReadRepo("ghs_x", "acme/app", 2)).toBe(true);
    }

    answer("none");
    expect(await userCanReadRepo("ghs_x", "acme/app", 2)).toBe(false);
  });

  test("write and admin can push; read, none and an unknown user can't", async () => {
    for (const [permission, push] of [
      ["admin", true],
      ["write", true],
      ["read", false],
      ["none", false],
      [404, false],
    ] as const) {
      answer(permission);
      expect(await userCanWriteRepo("ghs_x", "acme/app", 2), String(permission)).toBe(push);
    }
  });

  test("asks by the user's current login, encoded", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);

      return Response.json(
        url.endsWith("/user/2") ? { login: "zach dunn" } : { permission: "read" },
      );
    });
    await userCanReadRepo("ghs_x", "acme/app", 2);
    expect(urls[1]).toBe(
      "https://api.github.com/repos/acme/app/collaborators/zach%20dunn/permission",
    );
  });

  test("a spent API limit throws GitHubRateLimitError; a missing permission doesn't", async () => {
    const respond = (status: number, headers: Record<string, string> = {}) =>
      vi.stubGlobal("fetch", async () => new Response("", { status, headers }));

    respond(429);
    await expect(userCanReadRepo("ghs_x", "acme/app", 2)).rejects.toBeInstanceOf(
      GitHubRateLimitError,
    );
    respond(403, { "x-ratelimit-remaining": "0" });
    await expect(userCanReadRepo("ghs_x", "acme/app", 2)).rejects.toBeInstanceOf(
      GitHubRateLimitError,
    );
    respond(403, { "retry-after": "60" });
    await expect(userCanReadRepo("ghs_x", "acme/app", 2)).rejects.toBeInstanceOf(
      GitHubRateLimitError,
    );
    respond(403, { "x-ratelimit-remaining": "4000" });
    await expect(userCanReadRepo("ghs_x", "acme/app", 2)).rejects.toBeInstanceOf(GitHubAccessError);
  });

  test("a spent API limit answers GITHUB_RATE_LIMITED with GitHub's wait", async () => {
    const respond = (headers: Record<string, string>) =>
      vi.stubGlobal("fetch", async () => new Response("", { status: 403, headers }));

    respond({ "retry-after": "60" });
    await expect(userCanReadRepo("ghs_x", "acme/app", 2)).rejects.toMatchObject({
      code: "GITHUB_RATE_LIMITED",
      status: 503,
      retryAfter: 60,
    });
    const reset = Math.floor(Date.now() / 1000) + 120;
    respond({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(reset),
    });
    const error = await userCanReadRepo("ghs_x", "acme/app", 2).catch((e: unknown) => e);
    expect((error as GitHubRateLimitError).retryAfter).toBeGreaterThan(110);
    expect((error as GitHubRateLimitError).retryAfter).toBeLessThanOrEqual(120);
    expect(String((error as Error).cause)).toContain("GET /user/:id failed with 403");
  });

  test("a 404 is no access; other failures throw", async () => {
    answer(404);
    expect(await userCanReadRepo("ghs_x", "acme/app", 2)).toBe(false);
    answer(500);
    await expect(userCanReadRepo("ghs_x", "acme/app", 2)).rejects.toThrow("500");
  });
});
