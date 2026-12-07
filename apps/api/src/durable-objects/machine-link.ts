import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import { DurableStorage } from "../effect/durable-storage.ts";
import {
  checkSentRoute,
  MachineSockets,
  sendRoute,
  type RunResult,
} from "../effect/machine-link.ts";
import { WorkerEnv } from "../effect/worker-env.ts";
import { runInObject } from "./run-effect.ts";
import { eq } from "drizzle-orm";
import type { DisconnectReason } from "@kinhin-relay/activity";
import { recordMachineEvent } from "../reports/activity.ts";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  encodeMessage,
  PROTOCOL_VERSION,
  type JobMessage,
  type QueueEntry,
} from "@kinhin-relay/machine-protocol";
import { setJobUsage } from "../ingest/jobs.ts";
import { originFromJson, type RequestOrigin } from "../machines/device-origin.ts";
import { sendEmail } from "../email.ts";
import {
  helloChanged,
  helloColumns,
  issuePendingToken,
  pausedByName,
  promotePendingToken,
  recordMacAppFirstUse,
} from "../machines/machines.ts";
import { ROUTE_TTL_MS, takeHold, type MachineHold, type Route } from "../routing/routing.ts";
import { LOST_GRACE_MS } from "../routing/stranded-jobs.ts";
import { annotate, traced } from "../tracing.ts";
import {
  CLOSE,
  handleFrame,
  HEARTBEAT_TIMEOUT_MS,
  isStale,
  isTakeover,
  MACHINE_ID_HEADER,
  MACHINE_ORIGIN_HEADER,
  newSession,
  OFFLINE,
  statusOf,
  type MachineStatus,
  type SessionState,
} from "./machine-session.ts";
import { log } from "../log.ts";
import {
  attachment,
  close,
  HOLD_KEY,
  isOpen,
  OWN_CLOSE_CODES,
  SENT_KEY,
  shut,
  type SentRoute,
} from "./machine-sockets.ts";

// Jobs waiting for a slot here, per workspace whose Router counted them (setWaiting): a count from
// before the Router said which jobs, else the jobs.
const WAITING_KEY = "waiting:";

// When jobs that fit here went elsewhere because every slot was busy (spilled), for an hour.
const SPILLED_KEY = "spilled";
const SPILLED_FOR_MS = 60 * 60_000;

// How many waiting jobs the CLI hears about by name (WaitingMessage.queue).
const QUEUE_SHOWN = 5;

// One per enrolled machine, addressed by machine id. Holds the machine's `kinhin-relay connect`
// WebSocket, so a live socket that has said hello means the machine is online. Uses the
// hibernation API: each socket's SessionState lives in its attachment, not in memory.
export class MachineLink extends DurableObject<Env> {
  // Called by GET /api/machines/connect once the machine token checks out.
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket.", { status: 426 });
    const machineId = request.headers.get(MACHINE_ID_HEADER);

    if (!machineId) return new Response("Missing machine id.", { status: 400 });
    annotate({ "kinhin-relay.machine_id": machineId });

    // One socket per machine: a newer connection wins, so a restarted CLI never waits for the
    // old socket to time out. When it pushes out a live connection from another address, someone
    // else may have the token, so the owner hears about it.
    const now = Date.now();
    const from = originFromJson(request.headers.get(MACHINE_ORIGIN_HEADER));
    let takenFrom: RequestOrigin | undefined;
    const replaced = this.ctx.getWebSockets().filter(isOpen);

    for (const old of replaced) {
      const session = attachment(old);

      if (session && isTakeover(session, from, now)) takenFrom = session.from;
      shut(old, CLOSE.replaced, "replaced");
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(newSession(machineId, now, from));

    // A restarted CLI may have left its runners behind, so check the jobs sent to them.
    if (replaced.length > 0) await this.watchSent(now);
    await this.armAlarm(now + HEARTBEAT_TIMEOUT_MS);
    await this.touch(machineId);

    // Not awaited: the email shouldn't hold up the new connection, and the socket keeps this
    // object alive while it sends.
    if (takenFrom && from)
      this.ctx.waitUntil(
        this.reportTakeover(machineId, takenFrom, from, now).catch((error: unknown) =>
          log.error("machine.takeover_not_reported", "machine takeover not reported", {
            machineId,
            error,
          }),
        ),
      );

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, frame: string | ArrayBuffer) {
    const session = attachment(ws);

    if (!session) return close(ws, CLOSE.policy, "unknown socket");

    // A socket the gateway already closed (replaced, timed out) is done, whatever it still sends.
    if (session.closedAt !== undefined) return;
    annotate({ "kinhin-relay.machine_id": session.machineId });
    const outcome = handleFrame(session, frame, Date.now());
    ws.serializeAttachment(outcome.state);

    // The first hello is when the machine comes online. A paused machine hears so right away.
    if (!session.hello && outcome.state.hello) {
      const db = createDb(this.env.DB);
      await recordMachineEvent(db, session.machineId, {
        type: "machine.connected",
        data: {
          runnerVersion: outcome.state.hello.runnerVersion ?? null,
          cliVersion: outcome.state.hello.cliVersion ?? null,
        },
      });
      const machine = await saveHello(db, session.machineId, outcome.state.hello);

      if (machine?.pausedAt) ws.send(pausedFrame(true, await pausedByName(db, machine)));

      if (outcome.state.hello.hearsWaiting) {
        const waiting = await this.waiting();

        if ((waiting.jobs > 0 || waiting.spilled.length > 0) && ws.readyState === WebSocket.OPEN)
          ws.send(waitingFrame(waiting));
      }

      // Rotate the token on every connect, so a copy of the token file taken earlier stops
      // working once the CLI saves the new one (TokenMessage in @kinhin-relay/machine-protocol).
      // Only for a socket that's still open: a newer connection that replaced it during the
      // awaits above rotates for itself, and overwriting its pending token would strand it.
      if (outcome.state.hello.rotatesToken && ws.readyState === WebSocket.OPEN) {
        const issued = await issuePendingToken(db, session.machineId);
        const current = attachment(ws);

        if (issued && current && ws.readyState === WebSocket.OPEN) {
          // Frames handled during the awaits (the status after hello) are in the attachment now.
          ws.serializeAttachment({ ...current, pendingTokenHash: issued.hash });
          ws.send(encodeMessage({ v: PROTOCOL_VERSION, type: "token", token: issued.token }));
        }
      }
    }

    if ("promote" in outcome && outcome.promote)
      await promotePendingToken(createDb(this.env.DB), session.machineId, outcome.promote);

    // A status can change what the hello said, such as the runner version after the CLI updated
    // it while connected.
    if (session.hello && outcome.state.hello && outcome.state.hello !== session.hello)
      await saveHello(createDb(this.env.DB), session.machineId, outcome.state.hello);

    if ("job" in outcome && outcome.job) await this.onJob(session.machineId, outcome.job);

    if ("reply" in outcome) {
      ws.send(outcome.reply);
      shut(ws, outcome.close.code, outcome.close.reason);
      await this.touch(session.machineId);
      await this.disconnected(session, "error");
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    // Finish the closing handshake; the machine started it.
    close(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
    const session = attachment(ws);

    if (!session) return;
    annotate({ "kinhin-relay.machine_id": session.machineId });
    await this.touch(session.machineId);

    // A close this side started (timeout, revoke, replaced, protocol error) was logged when it
    // closed, or deliberately not logged (replaced), so only the machine's own close counts here.
    // The machine may answer that close with its own code, or the socket may end with 1006 long
    // after, so the socket's mark counts too.
    if (session.closedAt === undefined && !OWN_CLOSE_CODES.has(code))
      await this.disconnected(session, "closed");
  }

  async webSocketError(ws: WebSocket) {
    const session = attachment(ws);

    if (!session) return;
    annotate({ "kinhin-relay.machine_id": session.machineId });
    await this.touch(session.machineId);
  }

  // Closes sockets that have gone quiet, and checks again while any remain. Also checks the jobs
  // sent to the machine that are due (checkSent).
  async alarm() {
    const now = Date.now();
    let earliest: number | undefined;

    for (const ws of this.ctx.getWebSockets()) {
      const session = attachment(ws);

      // Closed and logged already; the machine never finished the close.
      if (session?.closedAt !== undefined) continue;

      if (!session || isStale(session, now)) {
        shut(ws, CLOSE.timeout, "heartbeat timeout");

        if (session) {
          await this.touch(session.machineId);
          await this.disconnected(session, "timeout");
        }

        continue;
      }

      earliest = Math.min(earliest ?? Infinity, session.lastHeardAt);
    }

    const next = Math.min(
      earliest === undefined ? Infinity : earliest + HEARTBEAT_TIMEOUT_MS,
      (await this.checkSent(now)) ?? Infinity,
    );

    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  // Sets the alarm for `at`, unless it's already set sooner.
  private async armAlarm(at: number) {
    const current = await this.ctx.storage.getAlarm();

    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  // The machine dropped: each job sent to it that may not have reached its runner gets checked
  // after LOST_GRACE_MS (checkSent). Also forgets routes older than any job could still be queued.
  private async watchSent(now: number) {
    const sent = [...(await this.ctx.storage.list<SentRoute>({ prefix: SENT_KEY }))];
    const live = (r: SentRoute) => now - (r.sentAt ?? now) <= ROUTE_TTL_MS;
    const expired = sent.filter(([, r]) => !live(r)).map(([key]) => key);

    if (expired.length > 0) await this.ctx.storage.delete(expired.slice(0, 128));
    const checkAt = now + LOST_GRACE_MS;

    const watch = Object.fromEntries(
      sent
        .filter(([, r]) => r.runner && r.checkAt === undefined && live(r))
        .map(([key, r]) => [key, { ...r, checkAt }]),
    );

    if (Object.keys(watch).length === 0) return;
    await this.ctx.storage.put(watch);
    await this.armAlarm(checkAt);
  }

  // Checks each sent job that's due, and returns when the next one is.
  private async checkSent(now: number): Promise<number | undefined> {
    const sent = await this.ctx.storage.list<SentRoute>({ prefix: SENT_KEY });
    let next = Infinity;

    for (const [key, route] of sent) {
      if (route.checkAt === undefined) continue;
      const at = route.checkAt > now ? route.checkAt : await this.checkOne(key, route, now);

      if (at !== undefined) next = Math.min(next, at);
    }

    return next === Infinity ? undefined : next;
  }

  // Checks one sent job now (src/effect/machine-link.ts). When GitHub couldn't say, returns when
  // to look again.
  private checkOne(key: string, route: SentRoute, now: number) {
    return runInObject(checkSentRoute(key, route, now).pipe(this.provided()));
  }

  /**
   * Online (said hello, heard from within the heartbeat timeout), idle or busy, with its slots and
   * the jobs it reports running.
   */
  async status(): Promise<MachineStatus> {
    const ws = this.onlineSocket();

    return ws ? statusOf(attachment(ws), Date.now()) : OFFLINE;
  }

  /**
   * Holds one of the machine's slots for a route a Router is making, unless the machine has none
   * free: its other unexpired holds plus the jobs it reports running fill its slots (takeHold).
   * False then, and the Router tries its next machine. The reads and the write run with no other
   * call in between (a Durable Object's input gate stays closed across storage calls), so when
   * several workspaces pick this machine at once they can't take more slots than it has. A hold
   * ends when the machine reports the route's job started or failed, or after ROUTE_HOLD_MS.
   */
  async reserve(want: { routeId: string; workspaceId: string }): Promise<boolean> {
    const now = Date.now();
    const stored = await this.ctx.storage.list<MachineHold>({ prefix: HOLD_KEY });
    const lapsed = [...stored].filter(([, hold]) => now >= hold.until).map(([key]) => key);

    if (lapsed.length > 0) await this.ctx.storage.delete(lapsed);
    const { slots, running } = await this.status();
    const hold = takeHold([...stored.values()], want, { slots, running }, now);

    if (!hold) return false;
    await this.ctx.storage.put(HOLD_KEY + want.routeId, hold);

    return true;
  }

  /**
   * Gives back the slot a route held, when its job is going elsewhere: the machine went offline
   * before the job was sent (Router.requeue), so a reconnect finds the slot free.
   */
  async dropHold(routeId: string): Promise<void> {
    await this.ctx.storage.delete(HOLD_KEY + routeId);
  }

  /**
   * Hands a claimed route's job to the machine: mints a one-job runner on the route's label, on
   * the job's own repo (src/routing/machine-runner.ts), named after the machine, and sends it in a `run`
   * message. Safe to call again for the same route and job (a redelivered webhook): only the
   * first call mints. A re-run routed again on the route is a new job, and is sent again.
   * "offline" means the machine has no live socket: the Router puts the job back in line
   * (Router.requeue).
   */
  async run(work: { route: Route; workspaceId: string }): Promise<RunResult> {
    const { route } = work;

    return traced(
      "machine.run",
      {
        "kinhin-relay.workspace_id": work.workspaceId,
        "kinhin-relay.machine_id": route.machineId,
        "kinhin-relay.route_id": route.id,
        "github.repository": route.repo,
        "github.job_id": route.jobId,
      },
      async (span) => {
        const result = await this.send(work);
        span.setAttribute("kinhin-relay.run.result", result);

        return result;
      },
    );
  }

  private send(work: { route: Route; workspaceId: string }): Promise<RunResult> {
    return runInObject(sendRoute(work).pipe(this.provided()));
  }

  // What the Effect work (src/effect/machine-link.ts) runs with: the bindings, this object's
  // storage and its live socket.
  private provided() {
    return <A, E>(work: Effect.Effect<A, E, WorkerEnv | DurableStorage | MachineSockets>) =>
      work.pipe(
        Effect.provideService(WorkerEnv, this.env),
        Effect.provideService(DurableStorage, this.ctx.storage),
        Effect.provideService(MachineSockets, { online: () => this.onlineSocket() }),
      );
  }

  /**
   * Tells the machine's CLI it was paused or resumed, if it's online. Routing reads the pause from
   * D1, so this is only so `kinhin-relay connect` can say so.
   */
  async notifyPaused(paused: boolean, by: string | null): Promise<void> {
    this.onlineSocket()?.send(pausedFrame(paused, by));
  }

  /**
   * Notes which of a workspace's jobs wait for a slot on this machine (Router.drain), and tells
   * the machine's CLI about them over all its workspaces, if it's online and reads `waiting`.
   */
  async setWaiting(workspaceId: string, jobs: QueueEntry[]): Promise<void> {
    if (jobs.length > 0) await this.ctx.storage.put(WAITING_KEY + workspaceId, jobs);
    else await this.ctx.storage.delete(WAITING_KEY + workspaceId);
    await this.tellWaiting();
  }

  /**
   * Notes that a job that fit this machine went to another runner because every slot was busy
   * (Router.decide), so the app can say so for the next hour.
   */
  async spilled(at: number): Promise<void> {
    const kept = (await this.ctx.storage.get<number[]>(SPILLED_KEY)) ?? [];
    await this.ctx.storage.put(SPILLED_KEY, [...recent(kept, at), at]);
    await this.tellWaiting();
  }

  private async tellWaiting() {
    const ws = this.onlineSocket();

    if (ws && attachment(ws)?.hello?.hearsWaiting) ws.send(waitingFrame(await this.waiting()));
  }

  private async waiting(): Promise<{ jobs: number; queue: QueueEntry[]; spilled: number[] }> {
    const [stored, spilled] = await Promise.all([
      this.ctx.storage.list<QueueEntry[] | number>({ prefix: WAITING_KEY }),
      this.ctx.storage.get<number[]>(SPILLED_KEY),
    ]);

    let jobs = 0;
    const queue: QueueEntry[] = [];

    for (const value of stored.values()) {
      if (typeof value === "number") jobs += value;
      else {
        jobs += value.length;
        queue.push(...value);
      }
    }

    queue.sort((a, b) => a.since - b.since);

    return { jobs, queue: queue.slice(0, QUEUE_SHOWN), spilled: recent(spilled ?? [], Date.now()) };
  }

  /** Closes the machine's socket for good. DELETE /api/machines/:id calls this on revoke. */
  async revoke(): Promise<void> {
    for (const ws of this.ctx.getWebSockets().filter(isOpen)) {
      const session = attachment(ws);
      shut(ws, CLOSE.revoked, "revoked");

      if (session) await this.disconnected(session, "revoked");
    }
  }

  /**
   * Closes the socket and wipes this object's storage and alarm. Operator deletes call this
   * (src/operator/admin-delete.ts) before the machine row goes, since nothing would ever call it again.
   */
  async purge(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) close(ws, CLOSE.revoked, "revoked");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // The machine's progress on a route. Once the job has started (the machine now says busy) or
  // the runner failed, the route stops holding the machine, here and in the Router that made it.
  private async onJob(machineId: string, job: JobMessage) {
    const key = SENT_KEY + job.routeId;
    const sent = await this.ctx.storage.get<SentRoute>(key);
    log.info("machine.job", "machine job", {
      machineId,
      routeId: job.routeId,
      state: job.state,
      message: job.message,
      known: Boolean(sent),
    });
    await this.ctx.storage.delete(HOLD_KEY + job.routeId);

    if (!sent) return;
    const jobId = await this.env.ROUTER.getByName(sent.workspaceId).release(job.routeId);

    if (job.usage && jobId) await setJobUsage(createDb(this.env.DB), jobId, job.usage);

    if (job.state === "started") return;
    // The runner is over. If it never got the job, the job goes elsewhere now.
    const next = await this.checkOne(key, { ...sent, runnerGone: true }, Date.now());

    if (next !== undefined) await this.armAlarm(next);
  }

  private onlineSocket() {
    const now = Date.now();

    return (
      this.ctx
        .getWebSockets()
        .find((ws) => ws.readyState === WebSocket.OPEN && statusOf(attachment(ws), now).online) ??
      null
    );
  }

  // Logs that an online machine went offline. A socket that never said hello was never online, so
  // it logs nothing.
  private async disconnected(session: SessionState, reason: DisconnectReason) {
    if (!session.hello) return;
    await this.watchSent(Date.now());
    await recordMachineEvent(createDb(this.env.DB), session.machineId, {
      type: "machine.disconnected",
      data: { reason },
    });
  }

  // Logs a takeover and emails the machine's owner, who can revoke it if it wasn't them.
  private async reportTakeover(
    machineId: string,
    was: RequestOrigin,
    now: RequestOrigin,
    at: number,
  ) {
    log.warn(
      "machine.connection_taken_over",
      "machine connection taken over from another address",
      { machineId, was, now },
    );
    const db = createDb(this.env.DB);

    const [row] = await db
      .select({ machineName: schema.machine.name, email: schema.user.email })
      .from(schema.machine)
      .innerJoin(schema.user, eq(schema.user.id, schema.machine.userId))
      .where(eq(schema.machine.id, machineId))
      .limit(1);

    if (!row) return;
    await sendEmail(this.env, {
      to: row.email,
      template: "machine-taken-over",
      context: {
        machineName: row.machineName,
        was,
        now,
        at: new Date(at),
      },
    });
  }

  // last_seen_at is written when a connection opens or ends, not on every heartbeat. While the
  // machine is online, status() is the live answer.
  private async touch(machineId: string) {
    await createDb(this.env.DB)
      .update(schema.machine)
      .set({ lastSeenAt: new Date() })
      .where(eq(schema.machine.id, machineId));
  }
}

function waitingFrame(waiting: { jobs: number; queue: QueueEntry[]; spilled: number[] }): string {
  return encodeMessage({ v: PROTOCOL_VERSION, type: "waiting", ...waiting });
}

// The times within the last hour.
function recent(times: number[], now: number): number[] {
  return times.filter((at) => at > now - SPILLED_FOR_MS);
}

function pausedFrame(paused: boolean, by: string | null) {
  return encodeMessage({ v: PROTOCOL_VERSION, type: "paused", paused, by });
}

// Saves what a machine's hello says about it, and returns the machine as it was. Written only when
// it changed: a deploy reconnects every machine at once, and most report the same OS and device as
// last time.
async function saveHello(
  db: ReturnType<typeof createDb>,
  machineId: string,
  hello: NonNullable<SessionState["hello"]>,
) {
  const [machine] = await db
    .select()
    .from(schema.machine)
    .where(eq(schema.machine.id, machineId))
    .limit(1);

  const now = new Date();
  const columns = helloColumns(hello, now);

  if (machine && helloChanged(machine, columns))
    await db.update(schema.machine).set(columns).where(eq(schema.machine.id, machineId));

  if (machine) await recordMacAppFirstUse(db, machine, hello.macAppVersion, now);

  return machine;
}
