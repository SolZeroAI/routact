import * as Context from "effect/Context";
import type { AccessIdentity as AccessIdentityValue } from "@kinhin-relay/access";
import type { AppEnv } from "../app.ts";
import type { MachineVariables } from "../middleware/machine.ts";
import type { SignedIn } from "../middleware/session.ts";

// What the API's middleware (middleware.ts) resolves for a request, one service each. Endpoints
// list the middleware that provides them (api.ts); requestContext (request.ts) hands the shared
// route handlers what was provided as `c.var`.

type Variables = AppEnv["Variables"];

/** SessionMiddleware: this request's Better Auth, who is signed in, and its D1 session. */
export class CurrentSession extends Context.Service<
  CurrentSession,
  SignedIn & { readonly db: Variables["db"] }
>()("api/CurrentSession") {}

/** WorkspaceMiddleware: the signed-in user's active workspace and their role in it. */
export class CurrentWorkspace extends Context.Service<
  CurrentWorkspace,
  Pick<Variables, "workspace" | "role">
>()("api/CurrentWorkspace") {}

/** MemberMiddleware: the user's role in the workspace named in the path. */
export class CurrentRole extends Context.Service<CurrentRole, Pick<Variables, "role">>()(
  "api/CurrentRole",
) {}

/** MachineMiddleware: the machine calling with its own token, and the primary D1. */
export class CurrentMachine extends Context.Service<CurrentMachine, MachineVariables>()(
  "api/CurrentMachine",
) {}

/** OwnerMiddleware: the machine's owner, acting through it, and their chosen workspace. */
export class MachineOwner extends Context.Service<
  MachineOwner,
  { readonly user: NonNullable<Variables["user"]> } & Pick<Variables, "workspace" | "role">
>()("api/MachineOwner") {}

/** AccessMiddleware: who Cloudflare Access let through to /api/admin. */
export class AccessIdentity extends Context.Service<AccessIdentity, AccessIdentityValue>()(
  "api/AccessIdentity",
) {}
