import { gateAdmin, type AccessIdentity } from "@kinhin-relay/access";
import type { RequestInput } from "../effect/request.ts";
import type { GuardContext, RequestContext } from "../request-context.ts";
import { isOperator } from "../auth/roles.ts";
import { AppError } from "@kinhin-relay/errors";
import { log } from "../log.ts";

// Every /api/admin/* route sits behind Cloudflare Access (docs/cloudflare-access.md); app.ts mounts
// this once for the whole prefix. This Worker's custom domains (api.relayrunner.dev) are public, so it checks the
// Access JWT itself and never trusts the dashboard Worker to have done it. Sets
// c.var.accessIdentity.
// Answers with Access's own response (a 403) when the JWT is missing or wrong.
export const requireAccess = async (c: GuardContext, input: RequestInput) => {
  const gate = await gateAdmin(new Request(input.url, { headers: input.headers }), c.env);

  if ("response" in gate) return gate.response;
  c.set("accessIdentity", gate.identity);

  return undefined;
};

// The signed-in user is an operator (user.role). Admin routes that read or change D1 data need
// this as well as Access, so an Access service token alone can't change who is an operator. Run
// it after requireUser.
export const requireOperator = async (c: RequestContext) => {
  if (!isOperator(c.var.user)) throw new AppError("FORBIDDEN");
};

// Who did it, for audit logs: a person's Access user id (never their email) or a service token's
// Client ID.
export function who(identity: AccessIdentity) {
  return identity.kind === "user" ? identity.sub : identity.clientId;
}

/** Logs an operator's change with who made it, for the audit trail in Workers Logs. */
export function audit(c: RequestContext, msg: string, detail: object) {
  log.info("admin.change", msg, {
    byUserId: c.var.user!.id,
    accessId: who(c.var.accessIdentity),
    ...detail,
  });
}
