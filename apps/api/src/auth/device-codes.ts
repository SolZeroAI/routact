import { APIError } from "better-auth/api";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import type { AppEnv } from "../app.ts";
import { createDb, schema } from "../db/index.ts";
import { AppError, type ErrorCode } from "@relayrunner/errors";

// Device codes have two kinds of client (auth.ts): `relayrunner connect` enrolling a machine
// (routes/machines/enroll.ts), and an agent signing in with the OAuth device grant
// (routes/agents.ts), whose code names its OAuth client.

/**
 * Ties a pending code to the signed-in user (Better Auth only lets that user approve or deny it)
 * and loads it, for an approval of `kind`. The dashboard only looks at codes through GET
 * /api/machines/device, which doesn't claim them, so this is where it happens.
 */
export async function claimDeviceCode(
  c: Context<AppEnv>,
  userCode: string,
  kind: "machine" | "agent",
) {
  try {
    await c.var.auth.api.deviceVerify({
      query: { user_code: userCode },
      headers: c.req.raw.headers,
    });
  } catch (error) {
    throw deviceError(error);
  }

  const [code] = await createDb(c.env.DB)
    .select()
    .from(schema.deviceCode)
    .where(eq(schema.deviceCode.userCode, userCode))
    .limit(1);

  if (!code || code.expiresAt < new Date()) throw new AppError("DEVICE_CODE_EXPIRED");

  if ((code.oauthClientId ? "agent" : "machine") !== kind)
    throw new AppError("DEVICE_CODE_INVALID");

  if (code.status !== "pending") throw new AppError("DEVICE_CODE_USED");

  if (code.userId !== c.var.user!.id) throw new AppError("DEVICE_CODE_CLAIMED");

  return code;
}

/** Approves a code claimed with claimDeviceCode, so its client's next poll gets its tokens. */
export async function approveDeviceCode(c: Context<AppEnv>, userCode: string) {
  try {
    await c.var.auth.api.deviceApprove({ body: { userCode }, headers: c.req.raw.headers });
  } catch (error) {
    throw deviceError(error);
  }
}

// Better Auth's device errors carry an RFC 8628 code in the body; give each its own code.
const DEVICE_ERRORS: Record<string, ErrorCode> = {
  expired_token: "DEVICE_CODE_EXPIRED",
  device_code_already_processed: "DEVICE_CODE_USED",
  access_denied: "DEVICE_CODE_CLAIMED",
};

export function deviceError(error: unknown) {
  if (!(error instanceof APIError)) return error;
  const body = error.body as { error?: string } | undefined;

  return new AppError(DEVICE_ERRORS[body?.error ?? ""] ?? "DEVICE_CODE_INVALID", { cause: error });
}
