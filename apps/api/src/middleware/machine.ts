import type { RequestInput } from "../effect/request.ts";
import type { RequestContext } from "../request-context.ts";
import type { AppEnv } from "../app.ts";
import { bearerToken } from "../auth/bearer.ts";
import { createDb, type Db, schema } from "../db/index.ts";
import { verifyMachineToken } from "../machines/machines.ts";
import { AppError } from "@kinhin-relay/errors";
import { annotate } from "../tracing.ts";

/** What requireMachine resolves: the machine and the primary D1. */
export type MachineVariables = {
  machine: typeof schema.machine.$inferSelect;
  /** The primary, since a token rotation may have just promoted the pending token. */
  machineDb: Db;
};

/** The routes a machine calls as itself, behind requireMachine. */
export type MachineEnv = AppEnv & { Variables: MachineVariables };

// For the routes a machine calls as itself (`kinhin-relay` and Kinhin Relay for Mac):
// `Authorization: Bearer rrm_…`. A missing, unknown or revoked token gets a 401.
export const requireMachine = async (
  c: Pick<RequestContext, "env">,
  input: RequestInput,
): Promise<MachineVariables> => {
  const db = createDb(c.env.DB);
  const machine = await verifyMachineToken(db, bearerToken(input.headers));

  if (!machine) throw new AppError("UNAUTHENTICATED");
  annotate({ "kinhin-relay.machine_id": machine.id, "user.id": machine.userId });

  return { machine, machineDb: db };
};
