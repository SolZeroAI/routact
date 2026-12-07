// Installation tokens shared through the workspace's Router. Each pick, takeover and machine job
// runs in an object that starts cold, so a token cached in its own memory is almost never there
// for the next one, and minting per job runs into the App's 2,000 tokens an hour. A workspace is
// one installation and its Router stays awake while jobs come in, so it holds the one token every
// job of the workspace reuses (src/durable-objects/router.ts, installationToken). It lives in
// memory only: never in storage.

import type { Env } from "../env.ts";
import {
  appInstallationToken,
  cachedInstallationToken,
  keepInstallationToken,
} from "./github-app.ts";
import { GitHubRateLimitError } from "./github-api.ts";

/** What the Router answers: the token, or how long GitHub wants mints held back. */
export type SharedTokenAnswer =
  | { token: string; expiresAt: number }
  | { rateLimited: true; retryAfter?: number; message: string };

/**
 * The installation's token, from this isolate's memory, else the workspace's Router, else minted
 * here when the Router can't be reached. A workspace is one installation, so the pair always
 * agrees.
 */
export async function workspaceInstallationToken(
  env: Env,
  workspaceId: string | undefined,
  installationId: number,
): Promise<string> {
  // Work queued before it carried its workspace mints here, as it used to.
  if (!workspaceId) return appInstallationToken(env, installationId);
  const cached = cachedInstallationToken(installationId);

  if (cached) return cached.token;
  let answer: SharedTokenAnswer;

  try {
    answer = await env.ROUTER.getByName(workspaceId).installationToken(installationId);
  } catch {
    // Errors lose their class over RPC, and a mint that failed in the Router (GitHub down, the
    // App uninstalled) fails the same way here, with the error callers expect.
    return appInstallationToken(env, installationId);
  }

  // Rebuilt here, since a rate limit decides how callers retry.
  if ("rateLimited" in answer)
    throw new GitHubRateLimitError(answer.message, undefined, answer.retryAfter);
  keepInstallationToken(installationId, answer);

  return answer.token;
}
