/**
 * GitHub user tokens: the ones a person's Kinhin Relay sign-in holds, which act as them (their
 * personal account's billing, their installations and memberships).
 *
 * They last 8 hours. Better Auth renews one through its refresh token when it runs out, but GitHub's
 * token endpoint answers a refused renewal (a revoked authorization, a refresh token already used)
 * with HTTP 200 and an `error` in the body, and Better Auth only checks the status: it saves nothing
 * and hands back the old, expired token, which GitHub then answers with 401 "Bad credentials".
 * `refreshGitHubToken` makes the same request and throws when the body is an error, so
 * getAccessToken fails the way it means to (userGitHubToken reads that as "no token") and the log
 * says why GitHub refused.
 */
import { and, eq } from "drizzle-orm";
import { getOAuth2Tokens, refreshAccessTokenRequest, type OAuth2Tokens } from "better-auth/oauth2";
import { type Db, schema } from "../db/index.ts";
import { isRetryable } from "../db/retry.ts";
import { log } from "../log.ts";

const TOKEN_ENDPOINT = "https://github.com/login/oauth/access_token";

/** GitHub refused to renew a user token. `reason` is GitHub's `error`, e.g. bad_refresh_token. */
export class GitHubRefreshError extends Error {
  constructor(readonly reason: string) {
    super(`GitHub refused the token refresh: ${reason}`);
    this.name = "GitHubRefreshError";
  }
}

/**
 * The GitHub provider's `refreshAccessToken` for Better Auth (src/auth/auth.ts). With `db`, it
 * saves the new tokens itself before handing them back (saveRenewedTokens).
 */
export function refreshGitHubToken(
  options: { clientId: string; clientSecret: string; db?: Db },
  fetcher: typeof fetch = fetch,
) {
  return async (refreshToken: string): Promise<OAuth2Tokens> => {
    const { body, headers } = await refreshAccessTokenRequest({
      refreshToken,
      options,
      tokenEndpoint: TOKEN_ENDPOINT,
    });

    const response = await fetcher(TOKEN_ENDPOINT, {
      method: "POST",
      body,
      headers,
      redirect: "manual",
    });

    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;

    if (!response.ok || !data || typeof data.error === "string" || !data.access_token) {
      const reason = typeof data?.error === "string" ? data.error : `http_${response.status}`;
      // A person's sign-in that has to be redone, not a fault: warn, so it doesn't open an Issue.
      log.warn("github.token_refresh_refused", "GitHub refused a user token refresh", {
        reason,
        status: response.status,
      });
      throw new GitHubRefreshError(reason);
    }

    const tokens = getOAuth2Tokens(data);

    if (options.db) await saveRenewedTokens(options.db, refreshToken, tokens);

    return tokens;
  };
}

const SAVE_RETRY_MS = [300, 1000, 3000];

/**
 * GitHub retires a refresh token the moment it hands out the next one, so renewed tokens that
 * never reach D1 leave the person signed out until they sign in again. Better Auth saves them
 * once, with no retry, after this returns; this saves them first and retries a transient D1
 * failure. It's safe to repeat: it only matches the row still holding the old refresh token, so a
 * write D1 ran but reported as failed matches nothing the second time. Tokens are stored as
 * GitHub sends them (Better Auth's encryptOAuthTokens is off). A save that still fails is logged
 * and left to Better Auth's own write.
 */
async function saveRenewedTokens(db: Db, oldRefreshToken: string, tokens: OAuth2Tokens) {
  for (let attempt = 0; ; attempt++) {
    try {
      await db
        .update(schema.account)
        .set({
          accessToken: tokens.accessToken,
          accessTokenExpiresAt: tokens.accessTokenExpiresAt,
          ...(tokens.refreshToken && {
            refreshToken: tokens.refreshToken,
            refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
          }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.account.providerId, "github"),
            eq(schema.account.refreshToken, oldRefreshToken),
          ),
        );

      return;
    } catch (error) {
      const delay = SAVE_RETRY_MS[attempt];

      if (delay === undefined || !isRetryable(error)) {
        log.error("github.token_save_failed", "couldn't save renewed GitHub user tokens", {
          attempts: attempt + 1,
          error,
        });

        return;
      }

      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Whether a token getAccessToken handed back has run out: it renews one within 5 seconds of
 * expiring, so a token still past its expiry means the renewal didn't happen. No expiry means
 * the token doesn't expire.
 */
export function isExpired(expiresAt: Date | string | null | undefined, now = Date.now()) {
  if (!expiresAt) return false;

  return new Date(expiresAt).getTime() <= now;
}

/**
 * Forget a person's GitHub tokens after they revoked the App's authorization: they no longer
 * work, and without them every read that needs them says "sign in again" at once instead of when
 * the access token next expires. Their Kinhin Relay sessions stay; signing in gets new tokens.
 */
export async function forgetGitHubTokens(db: Db, githubUserId: number) {
  const forgotten = await db
    .update(schema.account)
    .set({
      accessToken: null,
      refreshToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.account.providerId, "github"),
        eq(schema.account.accountId, String(githubUserId)),
      ),
    )
    .returning({ userId: schema.account.userId });

  return forgotten.length;
}
