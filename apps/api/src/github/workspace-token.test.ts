import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { GitHubRateLimitError } from "./github-api.ts";
import { clearInstallationTokens, keepInstallationToken } from "./github-app.ts";
import { type SharedTokenAnswer, workspaceInstallationToken } from "./workspace-token.ts";

vi.mock("./github-app.ts", async (original) => ({
  ...(await original<typeof import("./github-app.ts")>()),
  appInstallationToken: vi.fn(async () => "ghs_direct"),
}));

function envWith(installationToken: (installationId: number) => Promise<SharedTokenAnswer>) {
  const asked: string[] = [];

  const env = {
    ROUTER: {
      getByName: (workspaceId: string) => {
        asked.push(workspaceId);

        return { installationToken };
      },
    },
  } as unknown as Env;

  return { env, asked };
}

describe("workspaceInstallationToken", () => {
  beforeEach(() => clearInstallationTokens());
  afterEach(() => vi.clearAllMocks());

  test("asks the workspace's Router once, then reuses its token", async () => {
    const answer = vi.fn(async () => ({ token: "ghs_shared", expiresAt: Date.now() + 3_600_000 }));
    const { env, asked } = envWith(answer);
    expect(await workspaceInstallationToken(env, "ws_1", 7)).toBe("ghs_shared");
    expect(await workspaceInstallationToken(env, "ws_1", 7)).toBe("ghs_shared");
    expect(asked).toEqual(["ws_1"]);
    expect(answer).toHaveBeenCalledWith(7);
  });

  test("uses a token already in this isolate without asking", async () => {
    keepInstallationToken(7, { token: "ghs_held", expiresAt: Date.now() + 3_600_000 });

    const { env, asked } = envWith(async () => {
      throw new Error("not asked");
    });

    expect(await workspaceInstallationToken(env, "ws_1", 7)).toBe("ghs_held");
    expect(asked).toEqual([]);
  });

  test("rebuilds the Router's rate limit as GitHubRateLimitError", async () => {
    const { env } = envWith(async () => ({
      rateLimited: true,
      retryAfter: 30,
      message: "GitHub is refusing new installation tokens for now",
    }));

    const error = await workspaceInstallationToken(env, "ws_1", 7).catch((caught) => caught);
    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect(error.retryAfter).toBe(30);
  });

  test("mints directly when the Router can't be reached or the work has no workspace", async () => {
    const { env } = envWith(async () => {
      throw new Error("Durable Object reset");
    });

    expect(await workspaceInstallationToken(env, "ws_1", 7)).toBe("ghs_direct");
    expect(await workspaceInstallationToken(env, undefined, 7)).toBe("ghs_direct");
  });
});
