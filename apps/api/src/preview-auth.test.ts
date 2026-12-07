import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { app } from "./app.ts";
import { sharedCookieDomain } from "./auth/auth.ts";
import type { Env } from "./env.ts";
import { createTestEnv } from "./testing.ts";

// Sign-in from a dashboard preview, end to end through the oAuthProxy plugin, with GitHub's OAuth
// endpoints stubbed. Uses the production BETTER_AUTH_URL and the PREVIEW_ORIGINS from wrangler.jsonc.
const production = "https://app.relayrunner.dev";
const preview = "https://feature-x-kinhin-relay-app.relayrun.workers.dev";

// The old workers.dev dashboard, which older CLIs still open, signs in the same way.
const oldDashboard = "https://kinhin-relay-app.relayrun.workers.dev";

let env: Env;

beforeAll(async () => {
  env = await createTestEnv({ env: { BETTER_AUTH_URL: production } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubGitHub() {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());

    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

    if (url.href === "https://github.com/login/oauth/access_token") {
      return json({
        access_token: "gho_test",
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    }

    if (url.href === "https://api.github.com/user") {
      return json({
        id: 4242,
        login: "octo",
        name: "Octo Cat",
        email: null,
        avatar_url: "https://example.com/a.png",
      });
    }

    if (url.href === "https://api.github.com/user/emails") {
      return json([{ email: "octo@example.com", primary: true, verified: true }]);
    }

    return realFetch(input, init);
  });
}

function cookiesFrom(response: Response) {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

function startSignIn(origin: string) {
  return app.request(
    `${origin}/api/auth/sign-in/social`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ provider: "github", callbackURL: "/runners" }),
    },
    env,
  );
}

describe("preview sign-in", () => {
  test.each([
    ["a preview", preview],
    ["the old workers.dev dashboard", oldDashboard],
  ])(
    "%s signs in through the production callback and gets its own session cookie",
    async (_, preview) => {
      // 1. The preview starts sign-in. GitHub must be told to return to production.
      const started = await startSignIn(preview);
      expect(started.status).toBe(200);
      const { url } = (await started.json()) as { url: string };
      const authorize = new URL(url);
      expect(authorize.origin).toBe("https://github.com");
      expect(authorize.searchParams.get("redirect_uri")).toBe(
        `${production}/api/auth/callback/github`,
      );
      const state = authorize.searchParams.get("state");
      expect(state).toBeTruthy();

      // 2. GitHub redirects to production, which exchanges the code and hands off to the preview.
      stubGitHub();

      const callback = await app.request(
        `${production}/api/auth/callback/github?code=abc&state=${encodeURIComponent(state!)}`,
        {},
        env,
      );

      expect(callback.status).toBe(302);
      const handoff = new URL(callback.headers.get("location")!);
      expect(handoff.origin).toBe(preview);
      expect(handoff.pathname).toBe("/api/auth/callback/github/oauth-proxy");
      expect(handoff.searchParams.get("profile")).toBeTruthy();
      // Production must not have signed anyone in on its own host.
      expect(
        callback.headers.getSetCookie().some((cookie) => cookie.includes("session_token")),
      ).toBe(false);

      // 3. The preview completes the hand-off, sets its session cookie, and lands on the app.
      const completed = await app.request(
        handoff.href,
        { headers: { cookie: cookiesFrom(started) } },
        env,
      );

      expect(completed.status).toBe(302);
      expect(completed.headers.get("location")).toBe("/runners");
      const cookie = cookiesFrom(completed);
      expect(cookie).toContain("session_token");

      // Both share the cookie across relayrun.workers.dev, so one sign-in covers every preview URL.
      const sessionCookie = completed.headers
        .getSetCookie()
        .find((set) => set.includes("session_token"))!;

      expect(/domain=([^;]+)/i.exec(sessionCookie)?.[1]).toBe("relayrun.workers.dev");

      const session = await app.request(
        `${preview}/api/auth/get-session`,
        { headers: { cookie } },
        env,
      );

      expect(((await session.json()) as { user: { email: string } }).user.email).toBe(
        "octo@example.com",
      );
    },
  );

  test("an untrusted host never receives the hand-off", async () => {
    // Better Auth skips its Origin/CSRF check under vitest (and only enforces it when cookies are
    // sent), so this checks the plugin's own guard: an untrusted request host is never used as the
    // hand-off target, the profile goes back to production instead.
    const evil = "https://feature-x-kinhin-relay-app.evil.workers.dev";
    const started = await startSignIn(evil);

    const state = new URL(((await started.json()) as { url: string }).url).searchParams.get(
      "state",
    )!;

    stubGitHub();

    const callback = await app.request(
      `${production}/api/auth/callback/github?code=abc&state=${encodeURIComponent(state)}`,
      {},
      env,
    );

    expect(callback.status).toBe(302);
    expect(new URL(callback.headers.get("location")!, production).origin).toBe(production);
  });

  test("a replayed hand-off is refused once it is older than a minute", async () => {
    const started = await startSignIn(preview);

    const state = new URL(((await started.json()) as { url: string }).url).searchParams.get(
      "state",
    )!;

    stubGitHub();

    const callback = await app.request(
      `${production}/api/auth/callback/github?code=abc&state=${encodeURIComponent(state)}`,
      {},
      env,
    );

    const handoff = callback.headers.get("location")!;

    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });

    try {
      const completed = await app.request(handoff, {}, env);
      expect(completed.status).toBe(302);
      expect(completed.headers.get("location")).toContain("error=payload_expired");
      expect(cookiesFrom(completed)).not.toContain("session_token");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sharedCookieDomain", () => {
  const env = { SESSION_COOKIE_DOMAIN: "relayrun.workers.dev" };
  test.each([
    ["kinhin-relay-app.relayrun.workers.dev", "relayrun.workers.dev"],
    ["feature-x-kinhin-relay-app.relayrun.workers.dev", "relayrun.workers.dev"],
    ["relayrun.workers.dev", undefined],
    ["evilrelayrun.workers.dev", undefined],
    ["relayrun.workers.dev.evil.com", undefined],
    ["app.relayrunner.app", undefined],
    ["localhost", undefined],
  ])("%s -> %s", (host, expected) => {
    expect(sharedCookieDomain(env, host)).toBe(expected);
  });

  test("is off without SESSION_COOKIE_DOMAIN", () => {
    expect(sharedCookieDomain({}, "kinhin-relay-app.relayrun.workers.dev")).toBeUndefined();
  });
});
