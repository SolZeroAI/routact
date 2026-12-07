import { HttpApiMiddleware } from "effect/http-api";

// The API's middleware, as api.ts attaches it to endpoints. src/effect/middleware.ts implements
// each one.

/** Cloudflare Access on /api/admin/* (docs/cloudflare-access.md). */
export class AccessMiddleware extends HttpApiMiddleware.Service<AccessMiddleware>()(
  "api/AccessMiddleware",
) {}

/**
 * This request's Better Auth, its user and session (or agent), a D1 session as c.var.db whose
 * bookmark goes back in a cookie, and the provider list. Every route that isn't public has it.
 */
export class SessionMiddleware extends HttpApiMiddleware.Service<SessionMiddleware>()(
  "api/SessionMiddleware",
) {}

export class UserMiddleware extends HttpApiMiddleware.Service<UserMiddleware>()(
  "api/UserMiddleware",
) {}

export class WorkspaceMiddleware extends HttpApiMiddleware.Service<WorkspaceMiddleware>()(
  "api/WorkspaceMiddleware",
) {}

export class MemberMiddleware extends HttpApiMiddleware.Service<MemberMiddleware>()(
  "api/MemberMiddleware",
) {}

export class ManagerMiddleware extends HttpApiMiddleware.Service<ManagerMiddleware>()(
  "api/ManagerMiddleware",
) {}

export class OperatorMiddleware extends HttpApiMiddleware.Service<OperatorMiddleware>()(
  "api/OperatorMiddleware",
) {}

export class MachineMiddleware extends HttpApiMiddleware.Service<MachineMiddleware>()(
  "api/MachineMiddleware",
) {}

export class OwnerMiddleware extends HttpApiMiddleware.Service<OwnerMiddleware>()(
  "api/OwnerMiddleware",
) {}

export class FeedbackLimitMiddleware extends HttpApiMiddleware.Service<FeedbackLimitMiddleware>()(
  "api/FeedbackLimitMiddleware",
) {}
