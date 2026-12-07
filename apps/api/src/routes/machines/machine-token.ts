import type { RequestContext } from "../../request-context.ts";
import type { RequestInput } from "../../effect/request.ts";
import { withStatus } from "../../web-response.ts";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createDb, type Db, schema } from "../../db/index.ts";
import { requestOrigin } from "../../machines/device-origin.ts";
import { FAILED_CONCLUSIONS } from "../../ingest/job-counts.ts";
import { MACHINE_ID_HEADER, MACHINE_ORIGIN_HEADER } from "../../durable-objects/machine-session.ts";
import {
  addMachinesToWorkspace,
  pausedByName,
  presentMachine,
  presentMachineWorkspaces,
  removeMachineFromWorkspace,
  setMachineSharing,
  userWorkspaces,
} from "../../machines/machines.ts";
import { isBillingProvider } from "@kinhin-relay/providers";
import {
  chooseWorkspace,
  connectProvider,
  managedWorkspaces,
  parseOptions,
} from "../../providers/connections/provider-connections.ts";
import { AppError } from "@kinhin-relay/errors";
import { machineJobFailure } from "../../reports/job-failures.ts";
import {
  JOB_RESULTS,
  MAX_MACHINE_JOBS,
  machineJob,
  machineJobs,
  machineJobSteps,
  machineWorkspaceFor,
} from "../../machines/machine-jobs.ts";
import { pauseResponse, SharingBody } from "./shared.ts";
import { sanitizeMessage } from "../../operator/feedback.ts";
import { invalid, MachineFeedbackBody, saveFeedback } from "../../feedback/store.ts";
import type { MachineEnv } from "../../middleware/machine.ts";

// Routes a machine calls as itself, with its token: `Authorization: Bearer rrm_…`. A missing,
// unknown or revoked token gets a 401 (requireMachine), before /connect's WebSocket upgrade too.

const JobId = z.coerce.number().int().positive();

const JobsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_MACHINE_JOBS).optional(),
  before: z.coerce.number().int().positive().optional(),
  repo: z.string().min(1).max(200).optional(),
  workflow: z.string().min(1).max(200).optional(),
  result: z.enum(JOB_RESULTS).optional(),
  since: z.coerce.number().int().positive().optional(),
});

const MachineConnectBody = z.object({
  token: z.string().trim().min(8).max(4096),
  options: z.record(z.string(), z.string()).optional(),
  workspace: z.string().trim().min(1).max(200).optional(),
});

/** The person who enrolled the machine, as a list of one, or none for a machine without an owner. */
function machineOwner(db: Db, machine: { userId: string | null }) {
  if (!machine.userId) return Promise.resolve([]);

  return db
    .select({ id: schema.user.id, name: schema.user.name, email: schema.user.email })
    .from(schema.user)
    .where(eq(schema.user.id, machine.userId))
    .limit(1);
}

// Routes a machine calls as itself, with its token. requireMachine runs first (app.ts), on paths of
// their own, so the token check can't reach the dashboard's routes.
export const machineTokenRoutes = {
  // The machine's WebSocket: `Upgrade: websocket`, handed to its MachineLink Durable Object, whose
  // 101 goes back untouched (fromRoute passes it through), so the socket survives. After the
  // upgrade the machine sends `hello`, then `status` as a heartbeat (src/durable-objects/
  // machine-session.ts has the timings and close codes). The token is checked first because a
  // failed upgrade hides its status from the CLI, so it asks with a plain GET: 401 means sign in
  // again, 426 means the token is fine.
  connect: async (c: RequestContext<MachineEnv>, input: RequestInput) => {
    const { machine } = c.var;

    if (input.headers.get("upgrade")?.toLowerCase() !== "websocket")
      throw new AppError("WEBSOCKET_REQUIRED");

    const headers = new Headers(input.headers);
    headers.delete("authorization");
    headers.set(MACHINE_ID_HEADER, machine.id);
    // Where the connection came from, so MachineLink can tell the owner when a connection from
    // somewhere else takes over (request.cf doesn't reach a Durable Object).
    headers.set(MACHINE_ORIGIN_HEADER, JSON.stringify(requestOrigin(input.raw)));

    return c.env.MACHINE_LINK.getByName(machine.id).fetch(new Request(input.url, { headers }));
  },

  // Who a machine token belongs to, for `kinhin-relay whoami`.
  me: async (c: RequestContext<MachineEnv>) => {
    const { machine, machineDb: db } = c.var;

    const [{ workspace, workspaces }, [enrolledBy], status] = await Promise.all([
      presentMachineWorkspaces(db, machine),
      machineOwner(db, machine),
      c.env.MACHINE_LINK.getByName(machine.id).status(),
    ]);

    return {
      machine: { ...presentMachine(machine, await pausedByName(db, machine)), status },
      // As in the claim: one workspace for CLI 0.5.0, and the full list.
      workspace,
      workspaces,
      enrolledBy: enrolledBy ?? null,
    };
  },
  // `kinhin-relay feedback`, which Kinhin Relay for Mac uses to send a crash report the person saw and
  // chose to send. Stored and emailed as the machine owner's feedback, like the dashboard's, with
  // the machine named in the email. With `contact: false` it carries no name or email: only the
  // machine, which the rate limit counts.
  postMeFeedback: async (c: RequestContext<MachineEnv>, input: RequestInput) => {
    const { machine, machineDb: db } = c.var;
    const parsed = MachineFeedbackBody.safeParse(input.body);

    if (!parsed.success) throw invalid(parsed.error);

    if (!machine.userId) throw new AppError("MACHINE_NOT_OWNED");
    const [owner] = parsed.data.contact ? await machineOwner(db, machine) : [];

    if (parsed.data.contact && !owner) throw new AppError("MACHINE_NOT_OWNED");

    const entry = {
      ...sanitizeMessage(parsed.data.message),
      source: "machine" as const,
      category: parsed.data.category,
      machine: { name: machine.name, macAppVersion: machine.macAppVersion },
    };

    const sender = owner
      ? { user: owner, machineId: machine.id }
      : { user: null, machineId: machine.id };

    const id = await saveFeedback(c, db, sender, entry, null);

    return withStatus(input.response, 201, { id, redacted: entry.redacted });
  },
  // Sharing from the machine itself, for `kinhin-relay share` and `connect --share` (#244). Only an
  // owner may change sharing, and the token lives on the owner's computer, so the change is logged
  // as theirs.
  putMeSharing: async (c: RequestContext<MachineEnv>, input: RequestInput) => {
    const { machine, machineDb: db } = c.var;
    const body = SharingBody.safeParse(input.body);

    if (!body.success) throw new AppError("INVALID_REQUEST");

    if (!machine.userId) throw new AppError("MACHINE_NOT_OWNED");

    const result = await setMachineSharing(db, machine.id, body.data.sharing, {
      userId: machine.userId,
      via: "cli",
    });

    if (!result) throw new AppError("NOT_FOUND");

    return {
      machine: {
        ...presentMachine(result.machine, await pausedByName(db, result.machine)),
        status: await c.env.MACHINE_LINK.getByName(machine.id).status(),
      },
    };
  },
  // The jobs this machine ran, for Kinhin Relay for Mac, newest first; `before` (ms, from `next`)
  // continues. A machine sees only its own jobs.
  meJobs: async (c: RequestContext<MachineEnv>, input: RequestInput) => {
    const { machine, machineDb: db } = c.var;
    const query = JobsQuery.safeParse(input.query);

    if (!query.success) throw new AppError("INVALID_REQUEST");

    return await machineJobs(db, machine.id, query.data);
  },
  // One of them with its steps from GitHub (null when GitHub no longer has the job) and, for a
  // failed one, why, as /failure has it (null otherwise), read together. 404 when the job didn't
  // run on this machine.
  meJobsByJobId: async (c: RequestContext<MachineEnv>, input: RequestInput) => {
    const { machine, machineDb: db } = c.var;
    const jobId = JobId.safeParse(input.params.jobId ?? "");

    if (!jobId.success) throw new AppError("INVALID_REQUEST");
    const found = await machineJob(db, machine.id, jobId.data);

    if (!found) throw new AppError("NOT_FOUND");
    const failed = FAILED_CONCLUSIONS.includes(found.job.conclusion ?? "");

    const [steps, failure] = await Promise.all([
      machineJobSteps(c.env, found.job, found.installationId),
      failed
        ? machineWorkspaceFor(db, machine, found.installationId).then((workspaceId) =>
            machineJobFailure(db, c.env, machine.id, jobId.data, workspaceId),
          )
        : null,
    ]);

    return { job: found.job, steps, failure };
  },
  // Why one of them failed: the failed step, annotations, a log excerpt and, when the workspace has
  // AI on, the likely cause. 404 when it didn't run here or didn't fail.
  meJobsByJobIdFailure: async (c: RequestContext<MachineEnv>, input: RequestInput) => {
    const { machine, machineDb: db } = c.var;
    const jobId = JobId.safeParse(input.params.jobId ?? "");

    if (!jobId.success) throw new AppError("INVALID_REQUEST");
    const found = await machineJob(db, machine.id, jobId.data);

    if (!found) throw new AppError("NOT_FOUND");
    const workspaceId = await machineWorkspaceFor(db, machine, found.installationId);
    const failure = await machineJobFailure(db, c.env, machine.id, jobId.data, workspaceId);

    if (!failure) throw new AppError("NOT_FOUND");

    return failure;
  },
  // The machine's workspaces, for `kinhin-relay workspaces` (#366). `workspaces` are the ones it
  // takes jobs in, `others` its owner's other ones.
  meWorkspaces: async (c: RequestContext<MachineEnv>) => {
    const { machine, machineDb: db } = c.var;

    return await presentWorkspaceChoice(db, machine);
  },
  // Adds the machine to, or takes it out of, one of its owner's workspaces. The token lives on the
  // owner's computer, so the change is logged as theirs.
  putMeWorkspacesByWorkspaceId: async (c: RequestContext<MachineEnv>, input: RequestInput) => {
    const { machine, machineDb: db } = c.var;

    if (!machine.userId) throw new AppError("MACHINE_NOT_OWNED");
    const workspaceId = input.params.workspaceId ?? "";
    const mine = await userWorkspaces(db, machine.userId);

    if (!mine.some((workspace) => workspace.id === workspaceId)) throw new AppError("NOT_FOUND");

    if (input.method === "PUT")
      await addMachinesToWorkspace(db, {
        userId: machine.userId,
        workspaceId,
        machineIds: [machine.id],
      });
    else await removeMachineFromWorkspace(db, machine, workspaceId, machine.userId);

    return await presentWorkspaceChoice(db, machine);
  },
  // Connects a provider account for one of the owner's workspaces, for `kinhin-relay blacksmith
  // connect`. The owner must own or administer that workspace, as in Settings → Providers.
  // `workspace` (an id, slug or name) picks one; without it, the workspace installed on the
  // provider's organization, or the owner's only one.
  putMeProvidersByProviderConnection: async (
    c: RequestContext<MachineEnv>,
    input: RequestInput,
  ) => {
    const { machine, machineDb: db } = c.var;

    if (!machine.userId) throw new AppError("MACHINE_NOT_OWNED");
    const provider = input.params.provider ?? "";

    if (!isBillingProvider(provider)) throw new AppError("NOT_FOUND");
    const parsed = MachineConnectBody.safeParse(input.body);

    if (!parsed.success)
      throw new AppError("INVALID_REQUEST", { message: "Send the whole token." });
    const options = parseOptions(provider, parsed.data.options);

    if (!options) throw new AppError("INVALID_REQUEST", { message: "Check the options." });
    const managed = await managedWorkspaces(db, machine.userId);

    if (managed.length === 0)
      throw new AppError("FORBIDDEN", {
        message: "Only a workspace's owners and admins can connect a provider.",
      });
    const workspace = chooseWorkspace(managed, options.organization, parsed.data.workspace);

    if (!workspace)
      throw new AppError(parsed.data.workspace ? "NOT_FOUND" : "PROVIDER_WORKSPACE_UNCLEAR", {
        details: {
          workspaces: managed.map(({ id, name, slug }) => ({ id, name, slug })),
        },
      });

    const result = await connectProvider(c.env, db, {
      workspaceId: workspace.id,
      provider,
      token: parsed.data.token,
      options,
      userId: machine.userId,
    });

    if (!result.ok) throw new AppError(result.error, { details: { reason: result.message } });

    return {
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
      connection: result.connection,
    };
  },
  // `kinhin-relay eval`, as the machine's owner (machine-evaluations.ts).
  // Pausing from the machine itself, for `kinhin-relay pause` and `resume`.
  postMeByAction: async (c: RequestContext<MachineEnv>, input: RequestInput) => {
    const { machine, machineDb: db } = c.var;

    return pauseResponse(c.env, db, machine.id, (input.params.action ?? "") === "pause", {
      userId: null,
      via: "cli",
    });
  },
};

// What `kinhin-relay workspaces` shows: the machine, the owner's workspaces it takes jobs in, and
// their others.
async function presentWorkspaceChoice(
  db: ReturnType<typeof createDb>,
  machine: { id: string; name: string; sharing: string; userId: string | null },
) {
  const [mine, rows] = await Promise.all([
    machine.userId ? userWorkspaces(db, machine.userId) : Promise.resolve([]),
    db
      .select({ workspaceId: schema.machineWorkspace.workspaceId })
      .from(schema.machineWorkspace)
      .where(eq(schema.machineWorkspace.machineId, machine.id)),
  ]);

  const listed = new Set(rows.map((row) => row.workspaceId));

  return {
    machine: { id: machine.id, name: machine.name, sharing: machine.sharing },
    workspaces: mine.filter((workspace) => listed.has(workspace.id)),
    others: mine.filter((workspace) => !listed.has(workspace.id)),
  };
}
