import { HttpApiMiddleware } from "effect/http-api";
import type {
  AccessIdentity,
  CurrentMachine,
  CurrentRole,
  CurrentSession,
  CurrentWorkspace,
  MachineOwner,
} from "./services.ts";

// The API's middleware, as api.ts attaches it to endpoints, with the service each provides.
// src/effect/middleware.ts implements each one.

/** Cloudflare Access on /api/admin/* (docs/cloudflare-access.md). */
export class AccessMiddleware extends HttpApiMiddleware.Service<
  AccessMiddleware,
  { provides: AccessIdentity }
>()("api/AccessMiddleware") {}

/**
 * This request's Better Auth, its user and session (or agent), a D1 session whose bookmark goes
 * back in a cookie, and the provider list. Every route that isn't public has it.
 */
export class SessionMiddleware extends HttpApiMiddleware.Service<
  SessionMiddleware,
  { provides: CurrentSession }
>()("api/SessionMiddleware") {}

/** A signed-in user (or agent), else 401. */
export class UserMiddleware extends HttpApiMiddleware.Service<UserMiddleware>()(
  "api/UserMiddleware",
) {}

/** The session's active workspace, which the user must belong to. */
export class WorkspaceMiddleware extends HttpApiMiddleware.Service<
  WorkspaceMiddleware,
  { provides: CurrentWorkspace }
>()("api/WorkspaceMiddleware") {}

/** Membership of the workspace in the path (`:id`); anyone else gets a 404. */
export class MemberMiddleware extends HttpApiMiddleware.Service<
  MemberMiddleware,
  { provides: CurrentRole }
>()("api/MemberMiddleware") {}

/** Owners and admins of the workspace only. */
export class ManagerMiddleware extends HttpApiMiddleware.Service<ManagerMiddleware>()(
  "api/ManagerMiddleware",
) {}

/** Operators (user.role) only. */
export class OperatorMiddleware extends HttpApiMiddleware.Service<OperatorMiddleware>()(
  "api/OperatorMiddleware",
) {}

/** A machine calling with its own token (`Authorization: Bearer rrm_…`). */
export class MachineMiddleware extends HttpApiMiddleware.Service<
  MachineMiddleware,
  { provides: CurrentMachine }
>()("api/MachineMiddleware") {}

/** The machine acting as its owner, in the workspace it names. */
export class OwnerMiddleware extends HttpApiMiddleware.Service<
  OwnerMiddleware,
  { provides: MachineOwner }
>()("api/OwnerMiddleware") {}

/** Feedback bodies are small; anything bigger is refused. */
export class FeedbackLimitMiddleware extends HttpApiMiddleware.Service<FeedbackLimitMiddleware>()(
  "api/FeedbackLimitMiddleware",
) {}
