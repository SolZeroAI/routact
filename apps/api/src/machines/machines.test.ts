import cliPackage from "../../../cli/package.json" with { type: "json" };
import type { ActivityPage } from "@kinhin-relay/activity";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { app } from "../app.ts";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  deviceColumns,
  helloChanged,
  helloColumns,
  recordMacAppFirstUse,
  presentMachine,
  issuePendingToken,
  promotePendingToken,
  verifyMachineToken,
} from "./machines.ts";
import { forgetRunnerReleases } from "./runner-releases.ts";
import { forgetInstallation } from "../operator/admin-delete.ts";
import * as testing from "../testing.ts";

let env: Env;

// MachineLink is a Durable Object, which the test env leaves out; its own logic is
// tested in durable-objects/machine-session.test.ts. Each machine id gets a stub.
const links = new Map<string, ReturnType<typeof fakeLink>>();

function fakeLink() {
  return {
    status: vi.fn(async () => ({ online: false, state: null, connectedAt: null })),
    revoke: vi.fn(async () => {}),
    notifyPaused: vi.fn(async (_paused: boolean, _by: string | null) => {}),
    fetch: vi.fn(async (_request: Request) => new Response("upgraded")),
  };
}

function link(machineId: string) {
  if (!links.has(machineId)) links.set(machineId, fakeLink());

  return links.get(machineId)!;
}

beforeAll(async () => {
  env = await testing.createTestEnv();
  env.MACHINE_LINK = { getByName: link } as unknown as Env["MACHINE_LINK"];
});

beforeEach(() => links.clear());

const call = (path: string, cookie: string, body?: unknown) =>
  testing.call(env, path, cookie, body);

// A request as Cloudflare's edge delivers it: `cf-connecting-ip` and `request.cf`.
function fromEdge(request: Request, edge?: { ip?: string; country?: string; city?: string }) {
  if (!edge) return request;

  if (edge.ip) request.headers.set("cf-connecting-ip", edge.ip);
  Object.defineProperty(request, "cf", { value: { country: edge.country, city: edge.city } });

  return request;
}

// What `kinhin-relay connect` does first.
async function requestCode(
  clientId = "kinhin-relay-cli",
  edge?: { ip?: string; country?: string; city?: string },
) {
  const request = new Request("http://localhost/api/auth/device/code", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: clientId }),
  });

  const response = await app.request(fromEdge(request, edge), undefined, env);

  return {
    status: response.status,
    body: (await response.json()) as {
      device_code: string;
      user_code: string;
      verification_uri_complete: string;
      error?: string;
    },
  };
}

async function pollToken(deviceCode: string) {
  const response = await app.request(
    "/api/auth/device/token",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: "kinhin-relay-cli",
      }),
    },
    env,
  );

  return { status: response.status, body: (await response.json()) as Record<string, string> };
}

function claim(accessToken: string, body: unknown) {
  return app.request(
    "/api/machines/claim",
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      body: JSON.stringify(body),
    },
    env,
  );
}

async function owner(slug: string) {
  const { cookie } = await testing.signIn(env);

  return testing.createWorkspace(env, cookie, slug, slug);
}

// Runs the whole flow and returns the machine token the CLI would keep.
async function enroll(slug: string, name = "atticus-mbp") {
  const { workspace, cookie } = await owner(slug);

  return enrollAs(cookie, workspace.id, name);
}

// The same flow for a user already in the workspace, in whatever role. The machine takes jobs in
// `workspaceIds`, ticked on /device: by default just that workspace.
async function enrollAs(
  cookie: string,
  workspaceId: string,
  name: string,
  workspaceIds = [workspaceId],
) {
  const { body: code } = await requestCode();

  const approved = await call("/machines/approve", cookie, {
    userCode: code.user_code,
    workspaceIds,
    name,
  });

  expect(approved.status).toBe(200);
  const { body: token } = await pollToken(code.device_code);

  const claimed = await claim(token.access_token, {
    deviceCode: code.device_code,
    os: "macos",
    arch: "arm64",
  });

  expect(claimed.status).toBe(200);

  const body = (await claimed.json()) as {
    machine: { id: string; name: string; os: string };
    workspace: { id: string; memberCount: number } | null;
    workspaces: { id: string; name: string; slug: string; memberCount: number }[];
    token: string;
  };

  return { ...body, cookie, workspaceId, accessToken: token.access_token, code };
}

describe("recordMacAppFirstUse", () => {
  test("keeps the owner's first Mac app hello, and writes nothing for later ones", async () => {
    const { machine } = await enroll("mac-first-use");
    const db = createDb(env.DB);
    const [row] = await db.select().from(schema.machine).where(eq(schema.machine.id, machine.id));

    const firstUse = () =>
      db.select().from(schema.macAppFirstUse).where(eq(schema.macAppFirstUse.userId, row!.userId!));

    // A plain CLI hello isn't a Mac app use.
    await recordMacAppFirstUse(db, row!, undefined, new Date(1_000));
    expect(await firstUse()).toEqual([]);

    await recordMacAppFirstUse(db, row!, "0.7.0", new Date(2_000));
    // Already on the Mac app: a reconnect, so nothing to note.
    await recordMacAppFirstUse(db, { ...row!, macAppVersion: "0.7.0" }, "0.8.0", new Date(3_000));
    // Their first Mac app hello from another machine, later on: the first one stands.
    await recordMacAppFirstUse(db, { ...row!, macAppVersion: null }, "0.8.0", new Date(4_000));
    expect(await firstUse()).toEqual([
      {
        userId: row!.userId,
        machineId: machine.id,
        macAppVersion: "0.7.0",
        firstUsedAt: new Date(2_000),
      },
    ]);
  });
});

describe("helloChanged", () => {
  const device = { kind: "laptop" as const, model: "MacBook Pro", chip: "Apple M3", cpuCores: 12 };
  const hello = { os: "macos", arch: "arm64", device };
  const row = { id: "m1", name: "mac", ...helloColumns(hello, new Date(1_000)) };

  test("ignores when it was reported, so a reconnect writes nothing", () => {
    expect(helloChanged(row, helloColumns(hello, new Date(2_000)))).toBe(false);
  });

  test("notices any reported field that changed", () => {
    const changed = (next: typeof hello) => helloChanged(row, helloColumns(next, new Date()));
    expect(changed({ ...hello, device: { ...device, cpuCores: 16 } })).toBe(true);
    expect(changed({ ...hello, os: "linux" })).toBe(true);
  });
});

describe("machine enrollment", () => {
  test("device codes are only issued to the kinhin-relay CLI", async () => {
    const { status, body } = await requestCode("someone-else");
    expect(status).toBe(400);
    expect(body.error).toBe("invalid_client");
  });

  test("the verification link points at the dashboard's /device page", async () => {
    const { body } = await requestCode();
    expect(body.verification_uri_complete).toBe(
      `http://localhost:8787/device?user_code=${body.user_code}`,
    );
  });

  test("the CLI waits until the code is approved", async () => {
    const { body } = await requestCode();
    const { status, body: error } = await pollToken(body.device_code);
    expect(status).toBe(400);
    expect(error.error).toBe("authorization_pending");
  });

  test("approve, poll and claim yields a machine token for a machine its user owns", async () => {
    const { machine, workspace, workspaces, token, workspaceId, accessToken } =
      await enroll("enroll-ok");

    expect(token).toMatch(/^rrm_[\w-]{43}$/);
    expect(workspace?.id).toBe(workspaceId);
    expect(workspaces).toEqual([
      { id: workspaceId, name: "enroll-ok", slug: "enroll-ok", logo: null, memberCount: 1 },
    ]);
    expect(machine).toMatchObject({ name: "atticus-mbp", os: "macos" });

    const db = createDb(env.DB);
    // It's the user's, not the workspace's (#318).
    expect(await verifyMachineToken(db, token)).toMatchObject({
      id: machine.id,
      workspaceId: null,
      userId: expect.any(String),
    });
    expect(await verifyMachineToken(db, "rrm_nope")).toBeNull();
    expect(await verifyMachineToken(db, accessToken)).toBeNull();

    // Only the hash is stored.
    const row = await env.DB.prepare("select token_hash, enrollment_hash from machine where id = ?")
      .bind(machine.id)
      .first<{ token_hash: string; enrollment_hash: string | null }>();

    expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.enrollment_hash).toBeNull();
  });

  test("the device-flow user session is revoked by the claim", async () => {
    const { accessToken, code } = await enroll("enroll-session");

    const me = await app.request(
      "/api/me",
      { headers: { authorization: `Bearer ${accessToken}` } },
      env,
    );

    expect(me.status).toBe(401);

    // And the same code can't claim twice (the session is gone, and so is the enrollment).
    const again = await claim(accessToken, {
      deviceCode: code.device_code,
      os: "macos",
      arch: "arm64",
    });

    expect(again.status).toBe(401);
  });

  test("a workspace id sent with the approval doesn't put the machine in that workspace", async () => {
    const { workspace, cookie: theirs } = await owner("enroll-theirs");
    const { cookie } = await testing.signIn(env);
    const { body: code } = await requestCode();

    const response = await call("/machines/approve", cookie, {
      userCode: code.user_code,
      workspaceId: workspace.id,
      name: "intruder",
    });

    expect(response.status).toBe(200);
    const { body: token } = await pollToken(code.device_code);

    const claimed = await claim(token.access_token, {
      deviceCode: code.device_code,
      os: "linux",
      arch: "x64",
    });

    // Its owner is in no workspace yet, so it's in none.
    expect(await claimed.json()).toMatchObject({ workspace: null, workspaces: [] });

    const { machines } = (await (await call("/machines", theirs)).json()) as {
      machines: unknown[];
    };

    expect(machines).toEqual([]);
  });

  test("looking at a code doesn't claim it, so another account can still approve it", async () => {
    const viewer = await owner("enroll-viewer");
    const approver = await owner("enroll-approver");
    const { body: code } = await requestCode();
    const looked = await call(`/machines/device?user_code=${code.user_code}`, viewer.cookie);
    expect(looked.status).toBe(200);
    expect(await looked.json()).toMatchObject({
      user_code: code.user_code,
      status: "pending",
      requested_from: null,
    });

    const response = await call("/machines/approve", approver.cookie, {
      userCode: code.user_code,
      workspaceId: approver.workspace.id,
      name: "approved",
    });

    expect(response.status).toBe(200);
    expect((await call(`/machines/device?user_code=${code.user_code}`, viewer.cookie)).status).toBe(
      200,
    );
  });

  test("the approval page sees where the code was requested from", async () => {
    const viewer = await owner("enroll-origin");

    const { body: code } = await requestCode("kinhin-relay-cli", {
      ip: "203.0.113.7",
      country: "PT",
      city: "Lisbon",
    });

    const [row] = await createDb(env.DB)
      .select()
      .from(schema.deviceCode)
      .where(eq(schema.deviceCode.deviceCode, code.device_code));

    expect(row).toMatchObject({
      requestIp: "203.0.113.7",
      requestCountry: "PT",
      requestCity: "Lisbon",
    });

    const look = (country?: string) =>
      app.request(
        fromEdge(
          new Request(`http://localhost/api/machines/device?user_code=${code.user_code}`, {
            headers: { cookie: viewer.cookie },
          }),
          country ? { country } : undefined,
        ),
        undefined,
        env,
      );

    const elsewhere = (await (await look("US")).json()) as Record<string, unknown>;
    expect(elsewhere.requested_from).toEqual({
      country: "PT",
      city: "Lisbon",
      differentCountry: true,
    });
    expect(typeof elsewhere.requested_at).toBe("string");
    const near = (await (await look("PT")).json()) as Record<string, unknown>;
    expect(near.requested_from).toMatchObject({ differentCountry: false });
    // The approver's own country unknown: no warning either way.
    const unknown = (await (await look()).json()) as Record<string, unknown>;
    expect(unknown.requested_from).toMatchObject({ differentCountry: null });
  });

  test("looking up a code that doesn't exist is an invalid request", async () => {
    const { cookie } = await owner("enroll-missing");
    const response = await call("/machines/device?user_code=NOPENOPE", cookie);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "DEVICE_CODE_INVALID" } });
  });

  test("a code another user claimed can't be approved", async () => {
    const first = await owner("enroll-first");
    const second = await owner("enroll-second");
    const { body: code } = await requestCode();
    expect((await call(`/auth/device?user_code=${code.user_code}`, first.cookie)).status).toBe(200);

    const response = await call("/machines/approve", second.cookie, {
      userCode: code.user_code,
      workspaceId: second.workspace.id,
      name: "stolen",
    });

    expect(response.status).toBe(403);
    expect(
      await env.DB.prepare("select count(*) as n from machine where name = 'stolen'").first(),
    ).toEqual({ n: 0 });
  });

  test("an approved code can't be approved again", async () => {
    const { workspace, cookie } = await owner("enroll-twice");
    const { body: code } = await requestCode();
    const body = { userCode: code.user_code, workspaceId: workspace.id, name: "once" };
    expect((await call("/machines/approve", cookie, body)).status).toBe(200);
    expect((await call("/machines/approve", cookie, body)).status).toBe(409);
  });

  test("the user code is accepted with its dash and in lowercase", async () => {
    const { workspace, cookie } = await owner("enroll-dash");
    const { body: code } = await requestCode();
    const userCode = `${code.user_code.slice(0, 4)}-${code.user_code.slice(4)}`.toLowerCase();

    const response = await call("/machines/approve", cookie, {
      userCode,
      workspaceId: workspace.id,
      name: "dashed",
    });

    expect(response.status).toBe(200);
  });

  test("claim checks the body and the device code", async () => {
    const { workspace, cookie } = await owner("enroll-claim");
    const { body: code } = await requestCode();
    await call("/machines/approve", cookie, {
      userCode: code.user_code,
      workspaceId: workspace.id,
      name: "box",
    });
    const { body: token } = await pollToken(code.device_code);
    expect(
      (await claim(token.access_token, { deviceCode: code.device_code, os: "beos", arch: "x64" }))
        .status,
    ).toBe(400);
    expect(
      (await claim(token.access_token, { deviceCode: "wrong", os: "linux", arch: "x64" })).status,
    ).toBe(404);
  });

  test("a denied code ends the CLI's polling", async () => {
    const { cookie } = await owner("enroll-deny");
    const { body: code } = await requestCode();
    // Denying claims the code itself; the page never opened it.
    expect((await call("/machines/deny", cookie, { userCode: code.user_code })).status).toBe(200);
    const { body } = await pollToken(code.device_code);
    expect(body.error).toBe("access_denied");
  });
});

describe("machines in the dashboard", () => {
  test("lists the active workspace's enrolled machines", async () => {
    const { cookie, machine } = await enroll("list-ok", "build-box");
    // An approved but unclaimed code doesn't show up.
    const { body: code } = await requestCode();

    const { workspace } = (await (await call("/workspaces/current", cookie)).json()) as {
      workspace: { id: string };
    };

    await call("/machines/approve", cookie, {
      userCode: code.user_code,
      workspaceId: workspace.id,
      name: "never-claimed",
    });

    const response = await call("/machines", cookie);
    expect(response.status).toBe(200);
    const { machines } = (await response.json()) as { machines: Record<string, unknown>[] };
    expect(machines).toEqual([
      expect.objectContaining({
        id: machine.id,
        name: "build-box",
        os: "macos",
        arch: "arm64",
        // The same labels routing matches on.
        labels: ["self-hosted", "macOS", "ARM64"],
        status: { online: false, state: null, connectedAt: null },
      }),
    ]);
    expect(machines[0]).not.toHaveProperty("tokenHash");
    // Its CLI hasn't reported a device yet.
    expect(machines[0].device).toBeNull();
  });

  test("shows the device its CLI reported on hello", async () => {
    const { cookie, machine } = await enroll("device-ok", "atticus-mbp");
    const reportedAt = new Date("2026-11-06T17:00:00.000Z");
    await createDb(env.DB)
      .update(schema.machine)
      .set(
        deviceColumns(
          {
            kind: "laptop",
            model: "MacBook Pro",
            modelId: "Mac15,9",
            chip: "Apple M3 Pro",
            cpuCores: 12,
            memoryMb: 36864,
            osVersion: "macOS 15.1",
          },
          reportedAt,
        ),
      )
      .where(eq(schema.machine.id, machine.id));

    const { machines } = (await (await call("/machines", cookie)).json()) as {
      machines: { device: unknown }[];
    };

    expect(machines[0].device).toEqual({
      kind: "laptop",
      model: "MacBook Pro",
      modelId: "Mac15,9",
      chip: "Apple M3 Pro",
      cpuCores: 12,
      memoryMb: 36864,
      osVersion: "macOS 15.1",
      reportedAt: reportedAt.toISOString(),
    });
  });

  test("a hello updates where the machine's jobs run, so an isolated Mac routes as Linux", async () => {
    const { machine } = await enroll("hello-os");
    const db = createDb(env.DB);
    await db
      .update(schema.machine)
      .set(helloColumns({ os: "linux", arch: "arm64" }, new Date()))
      .where(eq(schema.machine.id, machine.id));
    const [row] = await db.select().from(schema.machine).where(eq(schema.machine.id, machine.id));
    expect(row).toMatchObject({ os: "linux", arch: "arm64" });
    // Without a device in the hello, the device columns stay as they were. A CLI too old to send
    // its version clears the one an earlier, newer CLI left.
    expect(helloColumns({ os: "macos", arch: "arm64" }, new Date())).toEqual({
      os: "macos",
      arch: "arm64",
      isolatedOs: null,
      isolatedArch: null,
      vmCpus: null,
      vmMemoryGb: null,
      vmCacheGb: null,
      vmDockerCacheGb: null,
      cliVersion: null,
      macAppVersion: null,
      runnerVersion: null,
    });
    // A CLI running jobs in VMs says how big each one is.
    expect(
      helloColumns({ os: "linux", arch: "arm64", vm: { cpus: 4, memoryGb: 8 } }, new Date()),
    ).toMatchObject({ vmCpus: 4, vmMemoryGb: 8 });
    // And how much each repo's caches may hold between its jobs, 0 when turned off.
    expect(
      helloColumns(
        {
          os: "linux",
          arch: "arm64",
          vm: { cpus: 4, memoryGb: 8, cacheGb: 10, dockerCacheGb: 0 },
        },
        new Date(),
      ),
    ).toMatchObject({ vmCacheGb: 10, vmDockerCacheGb: 0 });
  });

  test("a hello saves the machine's VM as a second place for jobs, and clears it when it's gone", async () => {
    const { machine } = await enroll("hello-isolated");
    const db = createDb(env.DB);

    const save = (hello: Parameters<typeof helloColumns>[0]) =>
      db
        .update(schema.machine)
        .set(helloColumns(hello, new Date()))
        .where(eq(schema.machine.id, machine.id));

    const read = async () =>
      (await db.select().from(schema.machine).where(eq(schema.machine.id, machine.id)))[0];

    await save({ os: "macos", arch: "arm64", isolated: { os: "linux", arch: "arm64" } });
    expect(presentMachine(await read())).toMatchObject({
      labels: ["self-hosted", "macOS", "ARM64"],
      isolatedLabels: ["self-hosted", "Linux", "ARM64"],
    });
    await save({ os: "macos", arch: "arm64" });
    expect(presentMachine(await read()).isolatedLabels).toBeUndefined();
  });

  test("shows the CLI version from the last hello, with the release to update to", async () => {
    const { cookie, machine } = await enroll("cli-version", "zach-mbp");
    const db = createDb(env.DB);

    const cliOf = async (cliVersion: string) => {
      await db
        .update(schema.machine)
        .set(helloColumns({ os: "macos", arch: "arm64", cliVersion }, new Date()))
        .where(eq(schema.machine.id, machine.id));

      const { machines } = (await (await call("/machines", cookie)).json()) as {
        machines: { cli: unknown }[];
      };

      return machines[0].cli;
    };

    expect(await cliOf("0.1.0")).toEqual({ version: "0.1.0", update: cliPackage.version });
    expect(await cliOf(cliPackage.version)).toEqual({ version: cliPackage.version, update: null });
  });

  test("shows the Mac app version when the Mac app runs the CLI, and drops it when it doesn't", async () => {
    const { cookie, machine } = await enroll("mac-app-version", "zach-mbp");
    const db = createDb(env.DB);

    const macAppOf = async (macAppVersion?: string) => {
      await db
        .update(schema.machine)
        .set(
          helloColumns(
            { os: "macos", arch: "arm64", cliVersion: "0.13.0", macAppVersion },
            new Date(),
          ),
        )
        .where(eq(schema.machine.id, machine.id));

      const { machines } = (await (await call("/machines", cookie)).json()) as {
        machines: { macApp: unknown }[];
      };

      return machines[0].macApp;
    };

    expect(await macAppOf("0.2.0")).toEqual({ version: "0.2.0" });
    expect(await macAppOf()).toBeNull();
  });

  test("shows the runner version from the last hello, with the release to update to", async () => {
    const { cookie, machine } = await enroll("runner-version", "zach-mbp");
    const db = createDb(env.DB);
    await db.insert(schema.runnerRelease).values([
      { version: "2.330.0", publishedAt: new Date("2026-10-01T00:00:00Z") },
      { version: "2.331.0", publishedAt: new Date("2026-11-01T00:00:00Z") },
    ]);
    forgetRunnerReleases();
    await db
      .update(schema.machine)
      .set(helloColumns({ os: "macos", arch: "arm64", runnerVersion: "2.329.0" }, new Date()))
      .where(eq(schema.machine.id, machine.id));

    const { machines } = (await (await call("/machines", cookie)).json()) as {
      machines: { runner: unknown }[];
    };

    // 30 days after 2.330.0, the first release past it.
    expect(machines[0].runner).toEqual({
      version: "2.329.0",
      update: "2.331.0",
      updateBy: "2026-10-31T00:00:00.000Z",
    });
  });

  test("revoking a machine kills its token and hides it", async () => {
    const { cookie, machine, token } = await enroll("revoke-ok");

    const response = await app.request(
      `/api/machines/${machine.id}`,
      { method: "DELETE", headers: { cookie, origin: env.BETTER_AUTH_URL } },
      env,
    );

    expect(response.status).toBe(200);
    expect(await verifyMachineToken(createDb(env.DB), token)).toBeNull();
    // Its live socket is closed too.
    expect(link(machine.id).revoke).toHaveBeenCalledOnce();

    const { machines } = (await (await call("/machines", cookie)).json()) as {
      machines: unknown[];
    };

    expect(machines).toEqual([]);
  });

  test("enrolling and revoking a machine are logged in Activity, with who did it", async () => {
    const { cookie, machine } = await enroll("revoke-log", "studio");

    const revoked = await app.request(
      `/api/machines/${machine.id}`,
      { method: "DELETE", headers: { cookie, origin: env.BETTER_AUTH_URL } },
      env,
    );

    expect(revoked.status).toBe(200);
    const { items } = (await (await call("/activity", cookie)).json()) as ActivityPage;
    expect(items).toMatchObject([
      { type: "machine.revoked", machine: { id: machine.id, name: "studio" }, actor: {} },
      {
        type: "machine.enrolled",
        data: { machineName: "studio", os: "macos", arch: "arm64" },
        actor: {},
      },
    ]);
    expect(items[0].actor).toEqual(items[1].actor);
    expect(items[0].actor).not.toBeNull();
  });

  test("another workspace can't revoke the machine", async () => {
    const { machine, token } = await enroll("revoke-mine");
    const other = await owner("revoke-other");

    const response = await app.request(
      `/api/machines/${machine.id}`,
      { method: "DELETE", headers: { cookie: other.cookie } },
      env,
    );

    expect(response.status).toBe(404);
    expect(await verifyMachineToken(createDb(env.DB), token)).not.toBeNull();
    expect(link(machine.id).revoke).not.toHaveBeenCalled();
  });

  test("the list carries each machine's live status", async () => {
    const { cookie, machine } = await enroll("list-live");
    link(machine.id).status.mockResolvedValue({
      online: true,
      state: "busy",
      connectedAt: 1,
    } as never);

    const { machines } = (await (await call("/machines", cookie)).json()) as {
      machines: { status: unknown }[];
    };

    expect(machines[0]?.status).toEqual({ online: true, state: "busy", connectedAt: 1 });
  });
});

describe("machines and roles (#134)", () => {
  const revoke = (id: string, cookie: string) =>
    app.request(
      `/api/machines/${id}`,
      { method: "DELETE", headers: { cookie, origin: env.BETTER_AUTH_URL } },
      env,
    );

  const list = async (cookie: string) =>
    (
      (await (await call("/machines", cookie)).json()) as {
        machines: { id: string; canRevoke: boolean }[];
      }
    ).machines;

  test("a member enrolls a machine and revokes it", async () => {
    const { workspace } = await owner("roles-member-own");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const { machine, token } = await enrollAs(member.cookie, workspace.id, "member-mbp");
    expect(await list(member.cookie)).toEqual([
      expect.objectContaining({ id: machine.id, canRevoke: true }),
    ]);
    expect((await revoke(machine.id, member.cookie)).status).toBe(200);
    expect(await verifyMachineToken(createDb(env.DB), token)).toBeNull();
  });

  test("a member can't revoke someone else's machine", async () => {
    const { machine, token, workspaceId } = await enroll("roles-member-other");
    const member = await testing.joinWorkspace(env, workspaceId, "member");
    expect(await list(member.cookie)).toEqual([
      expect.objectContaining({ id: machine.id, canRevoke: false }),
    ]);
    const response = await revoke(machine.id, member.cookie);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(await verifyMachineToken(createDb(env.DB), token)).not.toBeNull();
    expect(link(machine.id).revoke).not.toHaveBeenCalled();
  });

  test("an owner or admin can't revoke a member's machine either: it's theirs (#318)", async () => {
    const { workspace, cookie } = await owner("roles-admin");
    const admin = await testing.joinWorkspace(env, workspace.id, "admin");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const { machine, token } = await enrollAs(member.cookie, workspace.id, "member-mini");
    expect(await list(cookie)).toEqual([
      expect.objectContaining({ id: machine.id, canRevoke: false }),
    ]);
    expect((await revoke(machine.id, cookie)).status).toBe(403);
    expect((await revoke(machine.id, admin.cookie)).status).toBe(403);
    expect(await verifyMachineToken(createDb(env.DB), token)).not.toBeNull();
  });

  test("a member revoking a machine that isn't there gets not found", async () => {
    const { workspace } = await owner("roles-missing");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    expect((await revoke("nope", member.cookie)).status).toBe(404);
  });
});

describe("machines belong to their user (#318)", () => {
  // A user who owns one workspace and is a member of another with a teammate in it.
  async function inTwo(slug: string) {
    const team = await owner(`${slug}-team`);
    const user = await testing.joinWorkspace(env, team.workspace.id, "member");
    const own = await testing.createWorkspace(env, user.cookie, `${slug}-own`, `${slug}-own`);

    // Ticked in both on /device, as the migration leaves machines that were already connected.
    const enrolled = await enrollAs(own.cookie, own.workspace.id, `${slug}-mbp`, [
      team.workspace.id,
      own.workspace.id,
    ]);

    return { team, user, own, enrolled };
  }

  const activate = async (cookie: string, workspaceId: string) =>
    testing.withSetCookies(
      cookie,
      await call("/auth/organization/set-active", cookie, { organizationId: workspaceId }),
    );

  test("one machine shows up in every workspace its owner is in", async () => {
    const { team, own, enrolled } = await inTwo("both");

    const ids = async (cookie: string) =>
      (
        (await (await call("/machines", cookie)).json()) as { machines: { id: string }[] }
      ).machines.map((machine) => machine.id);

    expect(await ids(own.cookie)).toEqual([enrolled.machine.id]);
    // The team's owner sees their member's machine, without anyone adding it there.
    expect(await ids(team.cookie)).toEqual([enrolled.machine.id]);
  });

  test("the claim lists every workspace, and `workspace` is the one with teammates", async () => {
    const { team, own, enrolled } = await inTwo("claim-list");
    expect(enrolled.workspaces.map((workspace) => workspace.id).sort()).toEqual(
      [team.workspace.id, own.workspace.id].sort(),
    );
    // CLI 0.5.0 reads only `workspace`: the busiest one keeps its sharing prompt asking.
    expect(enrolled.workspace).toMatchObject({ id: team.workspace.id, memberCount: 2 });
  });

  test("whoami lists the workspaces too", async () => {
    const { team, enrolled } = await inTwo("whoami-list");

    const body = (await (
      await app.request(
        "/api/machines/me",
        { headers: { authorization: `Bearer ${enrolled.token}` } },
        env,
      )
    ).json()) as { workspace: { id: string }; workspaces: unknown[] };

    expect(body.workspace.id).toBe(team.workspace.id);
    expect(body.workspaces).toHaveLength(2);
  });

  test("its events are logged in every workspace it's in", async () => {
    const { team, own, enrolled } = await inTwo("events");
    const ownCookie = own.cookie;
    expect((await call(`/machines/${enrolled.machine.id}/pause`, ownCookie, {})).status).toBe(200);

    for (const cookie of [ownCookie, team.cookie]) {
      const { items } = (await (await call("/activity", cookie)).json()) as ActivityPage;
      expect(items.slice(0, 2)).toMatchObject([
        { type: "machine.paused", machine: { id: enrolled.machine.id } },
        { type: "machine.enrolled", machine: { id: enrolled.machine.id } },
      ]);
    }

    // The owner can pause it from either workspace it shows up in.
    const teamCookie = await activate(own.cookie, team.workspace.id);
    expect((await call(`/machines/${enrolled.machine.id}/resume`, teamCookie, {})).status).toBe(
      200,
    );
  });

  test("/machines/mine lists your own machines, without a workspace", async () => {
    const { team, own, enrolled } = await inTwo("mine");

    const mine = async (cookie: string) =>
      (
        (await (await call("/machines/mine", cookie)).json()) as { machines: { id: string }[] }
      ).machines.map((machine) => machine.id);

    expect(await mine(own.cookie)).toEqual([enrolled.machine.id]);
    // The teammate sees it in the team's Runners list, but it isn't theirs.
    expect(await mine(team.cookie)).toEqual([]);
    // Signed in with no workspace at all.
    const { cookie } = await testing.signIn(env);
    expect((await call("/machines/mine", cookie)).status).toBe(200);
    expect(await mine(cookie)).toEqual([]);
  });

  test("uninstalling one workspace's App leaves the machine, still in the other", async () => {
    const { team, own, enrolled } = await inTwo("uninstall");
    // The Router is a Durable Object too; forgetting a workspace only purges it.
    const purge = vi.fn(async () => {});
    await forgetInstallation(
      { ...env, ROUTER: { getByName: () => ({ purge }) } as unknown as Env["ROUTER"] },
      createDb(env.DB),
      own.workspace.installationId,
    );
    expect(purge).toHaveBeenCalledOnce();
    expect(await verifyMachineToken(createDb(env.DB), enrolled.token)).not.toBeNull();
    expect(link(enrolled.machine.id).revoke).not.toHaveBeenCalled();

    const { machines } = (await (await call("/machines", team.cookie)).json()) as {
      machines: { id: string }[];
    };

    expect(machines.map((machine) => machine.id)).toEqual([enrolled.machine.id]);
  });
});

describe("choosing a machine's workspaces (#363)", () => {
  // Someone who owns `own` and only joined `team`, with `own` active.
  async function ownAndJoined(slug: string) {
    const team = await owner(`${slug}-team`);
    const user = await testing.joinWorkspace(env, team.workspace.id, "member");
    const own = await testing.createWorkspace(env, user.cookie, `${slug}-own`, `${slug}-own`);

    const teamCookie = testing.withSetCookies(
      own.cookie,
      await call("/auth/organization/set-active", own.cookie, {
        organizationId: team.workspace.id,
      }),
    );

    return { team, user, own, teamCookie };
  }

  const machineIds = async (cookie: string) =>
    (
      (await (await call("/machines", cookie)).json()) as { machines: { id: string }[] }
    ).machines.map((machine) => machine.id);

  const others = async (cookie: string) =>
    (
      (await (await call("/machines", cookie)).json()) as {
        others: { id: string; workspaces: string[] }[];
      }
    ).others;

  const startAsCli = (token: string, workspace: string) =>
    app.request(
      `/api/machines/me/evaluations?workspace=${workspace}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          repositoryId: 5,
          workflowPath: ".github/workflows/ci.yml",
          provider: "depot",
          vcpus: 4,
        }),
      },
      env,
    );

  const send = (method: string, path: string, init: { cookie?: string; token?: string }) =>
    app.request(
      `/api${path}`,
      {
        method,
        headers: init.token
          ? { authorization: `Bearer ${init.token}` }
          : init.cookie
            ? { cookie: init.cookie, origin: env.BETTER_AUTH_URL }
            : {},
      },
      env,
    );

  test("/device lists your workspaces and which ones you only joined", async () => {
    const { team, own } = await ownAndJoined("device-list");
    const { body: code } = await requestCode();
    const response = await call(`/machines/device?user_code=${code.user_code}`, own.cookie);
    const body = (await response.json()) as { workspaces: { id: string; joined: boolean }[] };
    expect(body.workspaces).toEqual([
      expect.objectContaining({ id: team.workspace.id, joined: true }),
      expect.objectContaining({ id: own.workspace.id, joined: false }),
    ]);
  });

  test("approving with no pick puts it only in the workspaces you own", async () => {
    const { team, own, teamCookie } = await ownAndJoined("default-pick");
    const { body: code } = await requestCode();

    const approved = await call("/machines/approve", own.cookie, {
      userCode: code.user_code,
      name: "laptop",
    });

    expect(approved.status).toBe(200);
    const { body: token } = await pollToken(code.device_code);

    const claimed = (await (
      await claim(token.access_token, { deviceCode: code.device_code, os: "macos", arch: "arm64" })
    ).json()) as { machine: { id: string }; workspaces: { id: string }[] };

    expect(claimed.workspaces.map((w) => w.id)).toEqual([own.workspace.id]);
    expect(await machineIds(own.cookie)).toEqual([claimed.machine.id]);
    // Not in the team's Runners, nor its owner's.
    expect(await machineIds(teamCookie)).toEqual([]);
    expect(await machineIds(team.cookie)).toEqual([]);
  });

  test("approve only takes workspaces you're in, and needs one when you have any", async () => {
    const { own } = await ownAndJoined("approve-checks");
    const outsider = await owner("approve-checks-outsider");

    for (const [workspaceIds, status] of [
      [[outsider.workspace.id], 403],
      [[], 400],
    ] as const) {
      const { body: code } = await requestCode();

      const response = await call("/machines/approve", own.cookie, {
        userCode: code.user_code,
        name: "laptop",
        workspaceIds,
      });

      expect(response.status).toBe(status);
    }
  });

  test("your other machines show only to you, and you add them here", async () => {
    const { team, own, teamCookie } = await ownAndJoined("others");
    const { machine } = await enrollAs(own.cookie, own.workspace.id, "studio");
    expect(await others(own.cookie)).toEqual([]);
    expect(await others(teamCookie)).toEqual([
      expect.objectContaining({ id: machine.id, workspaces: [own.workspace.name] }),
    ]);
    // The team's owner doesn't see it at all.
    expect(await others(team.cookie)).toEqual([]);
    expect(await machineIds(team.cookie)).toEqual([]);

    // Someone else can't add it.
    const stranger = await call("/machines/workspace", team.cookie, { machineIds: [machine.id] });
    expect(await stranger.json()).toEqual({ added: [] });

    const added = await call("/machines/workspace", teamCookie, { machineIds: [machine.id] });
    expect(await added.json()).toEqual({ added: [machine.id] });
    expect(await others(teamCookie)).toEqual([]);
    expect(await machineIds(team.cookie)).toEqual([machine.id]);
    const { items } = (await (await call("/activity", team.cookie)).json()) as ActivityPage;
    expect(items[0]).toMatchObject({
      type: "machine.workspace_added",
      machine: { id: machine.id },
    });
  });

  test("only the owner takes a machine out of a workspace, and it stays in the others", async () => {
    const { team, own, teamCookie } = await ownAndJoined("remove");

    const { machine } = await enrollAs(own.cookie, own.workspace.id, "studio", [
      own.workspace.id,
      team.workspace.id,
    ]);

    expect(
      (await send("DELETE", `/machines/${machine.id}/workspace`, { cookie: team.cookie })).status,
    ).toBe(403);
    expect(
      (await send("DELETE", `/machines/${machine.id}/workspace`, { cookie: teamCookie })).status,
    ).toBe(200);
    expect(await machineIds(team.cookie)).toEqual([]);
    expect(await machineIds(own.cookie)).toEqual([machine.id]);
    const { items } = (await (await call("/activity", team.cookie)).json()) as ActivityPage;
    expect(items[0]).toMatchObject({
      type: "machine.workspace_removed",
      machine: { id: machine.id },
    });
  });

  test("the CLI lists and changes its machine's workspaces", async () => {
    const { team, own } = await ownAndJoined("cli");
    const { token } = await enrollAs(own.cookie, own.workspace.id, "studio");

    const read = async (response: Response) =>
      (await response.json()) as {
        workspaces: { id: string }[];
        others: { id: string; joined: boolean }[];
      };

    const ids = (list: { id: string }[]) => list.map((w) => w.id);

    let body = await read(await send("GET", "/machines/me/workspaces", { token }));
    expect(ids(body.workspaces)).toEqual([own.workspace.id]);
    expect(body.others).toEqual([expect.objectContaining({ id: team.workspace.id, joined: true })]);
    expect(body.others[0]).toHaveProperty("logo");

    body = await read(await send("PUT", `/machines/me/workspaces/${team.workspace.id}`, { token }));
    expect(ids(body.workspaces)).toEqual([team.workspace.id, own.workspace.id]);
    expect(await machineIds(team.cookie)).toHaveLength(1);

    body = await read(
      await send("DELETE", `/machines/me/workspaces/${own.workspace.id}`, { token }),
    );
    expect(ids(body.workspaces)).toEqual([team.workspace.id]);
    expect(await machineIds(own.cookie)).toEqual([]);

    // Not a workspace the owner is in, and no token.
    const outsider = await owner("cli-outsider");
    expect(
      (await send("PUT", `/machines/me/workspaces/${outsider.workspace.id}`, { token })).status,
    ).toBe(404);
    expect((await send("GET", "/machines/me/workspaces", {})).status).toBe(401);
  });

  test("the CLI connects Blacksmith for the workspace on its org, as an owner or admin", async () => {
    const { team, own, user } = await ownAndJoined("bs");
    const { token } = await enrollAs(own.cookie, own.workspace.id, "studio");
    const runs: { workspaceId: string; organization: string }[] = [];
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

    const withBlacksmith = {
      ...env,
      PROVIDER_TOKEN_KEY: { get: async () => key },
      INSTALLATION_TASKS: { sendBatch: async () => {} },
      BLACKSMITH_SYNCER: {
        idFromName: (name: string) => name,
        get: (workspaceId: string) => ({
          run: async (request: { organization: string }) => {
            runs.push({ workspaceId, organization: request.organization });

            return {
              ok: true,
              usage: { installation: { installation_name: request.organization } },
              jobPages: [],
            };
          },
        }),
      },
    } as unknown as Env;

    const put = (body: unknown, bearer = token) =>
      app.request(
        "/api/machines/me/providers/blacksmith/connection",
        {
          method: "PUT",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        withBlacksmith,
      );

    // The org printed with the token picks the workspace installed on it; the user only joined
    // the team one as a member, so that one isn't theirs to connect.
    const response = await put({ token: "1234|secret-part", options: { organization: "bs-own" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      workspace: { id: own.workspace.id, slug: "bs-own" },
      connection: { provider: "blacksmith", connected: true, accountName: "bs-own" },
    });
    expect(runs).toEqual([{ workspaceId: own.workspace.id, organization: "bs-own" }]);

    const named = await put({
      token: "1234|secret-part",
      options: { organization: "someone-else" },
      workspace: team.workspace.slug,
    });

    expect(named.status).toBe(404);

    // Promoted to admin of the team, an org that matches neither workspace needs one named.
    await env.DB.prepare(
      "update workspace_member set role = 'admin' where workspace_id = ? and user_id = ?",
    )
      .bind(team.workspace.id, user.user.id)
      .run();
    const unclear = await put({ token: "1234|secret-part", options: { organization: "nope" } });
    expect(unclear.status).toBe(409);
    expect(await unclear.json()).toMatchObject({
      error: { code: "PROVIDER_WORKSPACE_UNCLEAR", details: { workspaces: expect.any(Array) } },
    });

    // Naming a workspace doesn't get a token for another organization in.
    const mismatched = await put({
      token: "1234|secret-part",
      options: { organization: "nope" },
      workspace: team.workspace.id,
    });

    expect(await mismatched.json()).toMatchObject({
      error: { code: "PROVIDER_ORGANIZATION_MISMATCH" },
    });

    const picked = await put({
      token: "1234|secret-part",
      options: { organization: "bs-team" },
      workspace: team.workspace.slug,
    });

    expect(await picked.json()).toMatchObject({ workspace: { id: team.workspace.id } });
    expect((await put({ token: "1234|secret-part" }, "rrm_nope")).status).toBe(401);
  });

  test("`kinhin-relay eval` reads the same evaluations as the dashboard, as the machine's owner", async () => {
    const { team, own, user } = await ownAndJoined("eval");
    const { token } = await enrollAs(own.cookie, own.workspace.id, "studio");
    await createDb(env.DB).insert(schema.evaluation).values({
      id: "eval-cli-1",
      workspaceId: own.workspace.id,
      installationId: 8,
      repositoryId: 5,
      repositoryFullName: "eval-own/web",
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      provider: "depot",
      vcpus: 4,
      label: "depot-ubuntu-24.04-4",
      ref: "main",
      runs: 5,
      runId: 100,
      state: "running",
      startedById: user.user.id,
    });

    const ids = async (response: Response) =>
      ((await response.json()) as { evaluations: { id: string }[] }).evaluations.map((e) => e.id);

    // Two workspaces and nothing to pick one by: the CLI is told to name one.
    const unclear = await send("GET", "/machines/me/evaluations", { token });
    expect(unclear.status).toBe(409);
    expect(await unclear.json()).toMatchObject({
      error: { code: "EVALUATION_WORKSPACE_UNCLEAR" },
    });

    // Named, it lists what the dashboard lists in that workspace.
    const fromCli = await send("GET", `/machines/me/evaluations?workspace=${own.workspace.slug}`, {
      token,
    });

    expect(fromCli.status).toBe(200);
    expect(await ids(fromCli)).toEqual(["eval-cli-1"]);
    expect(await ids(await send("GET", "/evaluations", { cookie: own.cookie }))).toEqual([
      "eval-cli-1",
    ]);
    expect(
      await ids(
        await send("GET", `/machines/me/evaluations?workspace=${team.workspace.id}`, { token }),
      ),
    ).toEqual([]);

    // The provider step says who can start one: the owner can in their own workspace, a member
    // can't in the team's, and starting there is refused as on the dashboard.
    const providerApp = async (workspace: string) =>
      (await (
        await send(
          "GET",
          `/machines/me/evaluations/provider-app?provider=depot&workspace=${workspace}`,
          {
            token,
          },
        )
      ).json()) as { canStart: boolean; workspace: { id: string } };

    expect(await providerApp(own.workspace.slug)).toMatchObject({
      canStart: true,
      workspace: { id: own.workspace.id },
    });
    expect(await providerApp(team.workspace.slug)).toMatchObject({ canStart: false });
    const start = await startAsCli(token, team.workspace.slug);
    expect(start.status).toBe(403);

    // Someone else's evaluation stays theirs, and so does an unknown workspace.
    expect(
      (
        await send("GET", "/machines/me/evaluations/eval-cli-1?workspace=" + team.workspace.slug, {
          token,
        })
      ).status,
    ).toBe(404);
    expect((await send("GET", "/machines/me/evaluations?workspace=nope", { token })).status).toBe(
      404,
    );
    expect((await send("GET", "/machines/me/evaluations", {})).status).toBe(401);
  });
});

describe("the machine WebSocket", () => {
  const connect = (headers: Record<string, string>) =>
    app.request("/api/machines/connect", { headers }, env);

  test("needs a WebSocket upgrade", async () => {
    const { token } = await enroll("ws-upgrade");
    expect((await connect({ authorization: `Bearer ${token}` })).status).toBe(426);
  });

  test("rejects a missing, unknown or revoked token before upgrading", async () => {
    const { token, machine, cookie } = await enroll("ws-auth");
    const upgrade = { upgrade: "websocket" };
    expect((await connect(upgrade)).status).toBe(401);
    expect((await connect({ ...upgrade, authorization: "Bearer rrm_nope" })).status).toBe(401);
    // A user session isn't a machine token.
    expect((await connect({ ...upgrade, cookie })).status).toBe(401);

    await app.request(
      `/api/machines/${machine.id}`,
      { method: "DELETE", headers: { cookie, origin: env.BETTER_AUTH_URL } },
      env,
    );
    expect((await connect({ ...upgrade, authorization: `Bearer ${token}` })).status).toBe(401);
    // The CLI's check after a failed upgrade: a plain GET, which Cloudflare passes through.
    expect((await connect({ authorization: `Bearer ${token}` })).status).toBe(401);
    expect(link(machine.id).fetch).not.toHaveBeenCalled();
  });

  test("hands the socket to the machine's MachineLink, without the token", async () => {
    const { token, machine } = await enroll("ws-ok");

    const response = await connect({
      upgrade: "websocket",
      authorization: `Bearer ${token}`,
      "cf-connecting-ip": "203.0.113.9",
    });

    expect(await response.text()).toBe("upgraded");
    const forwarded = link(machine.id).fetch.mock.calls[0]![0];
    expect(forwarded.headers.get("x-kinhin-relay-machine-id")).toBe(machine.id);
    expect(forwarded.headers.get("authorization")).toBeNull();
    // Where it came from, for MachineLink's takeover check.
    expect(JSON.parse(forwarded.headers.get("x-kinhin-relay-machine-origin")!)).toEqual({
      ip: "203.0.113.9",
      country: null,
      city: null,
    });
  });
});

describe("rotating the machine token", () => {
  const db = () => createDb(env.DB);

  const connect = (token: string) =>
    app.request(
      "/api/machines/connect",
      { headers: { upgrade: "websocket", authorization: `Bearer ${token}` } },
      env,
    );

  test("the old token works until the CLI saves the new one, then only the new one", async () => {
    const { token, machine } = await enroll("rotate-saved");
    const issued = (await issuePendingToken(db(), machine.id))!;
    expect(issued.token).toMatch(/^rrm_/);
    expect(await verifyMachineToken(db(), token)).toMatchObject({ id: machine.id });

    await promotePendingToken(db(), machine.id, issued.hash);
    expect(await verifyMachineToken(db(), token)).toBeNull();
    expect(await verifyMachineToken(db(), issued.token)).toMatchObject({ id: machine.id });
    expect((await connect(token)).status).toBe(401);
  });

  test("using the new token finishes a rotation whose token_saved was lost", async () => {
    const { token, machine } = await enroll("rotate-lost-ack");
    const issued = (await issuePendingToken(db(), machine.id))!;
    expect((await connect(issued.token)).status).toBe(200);
    expect((await connect(token)).status).toBe(401);
  });

  test("a pending token replaced by a newer rotation no longer works", async () => {
    const { machine } = await enroll("rotate-replaced");
    const first = (await issuePendingToken(db(), machine.id))!;
    await issuePendingToken(db(), machine.id);
    expect(await verifyMachineToken(db(), first.token)).toBeNull();
    expect(await promotePendingToken(db(), machine.id, first.hash)).toBe(false);
  });

  test("a stale token_saved can't undo a newer rotation", async () => {
    const { machine } = await enroll("rotate-stale");
    const first = (await issuePendingToken(db(), machine.id))!;
    const second = (await issuePendingToken(db(), machine.id))!;
    await promotePendingToken(db(), machine.id, first.hash);
    expect(await verifyMachineToken(db(), first.token)).toBeNull();
    expect(await verifyMachineToken(db(), second.token)).toMatchObject({ id: machine.id });
  });

  test("revoking kills the pending token too", async () => {
    const { machine, cookie } = await enroll("rotate-revoke");
    const issued = (await issuePendingToken(db(), machine.id))!;
    await app.request(
      `/api/machines/${machine.id}`,
      { method: "DELETE", headers: { cookie, origin: env.BETTER_AUTH_URL } },
      env,
    );
    expect(await verifyMachineToken(db(), issued.token)).toBeNull();
    expect(await issuePendingToken(db(), machine.id)).toBeNull();
  });
});

describe("sharing a machine (#242)", () => {
  const share = (id: string, cookie: string, sharing: unknown) =>
    app.request(
      `/api/machines/${id}/sharing`,
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json", origin: env.BETTER_AUTH_URL },
        body: JSON.stringify({ sharing }),
      },
      env,
    );

  type SharedMachine = { machine: { sharing: string } };

  test("a new machine runs only its owner's jobs", async () => {
    const { cookie, machine } = await enroll("share-default");

    const { machines } = (await (await call("/machines", cookie)).json()) as {
      machines: { id: string; sharing: string }[];
    };

    expect(machines).toEqual([expect.objectContaining({ id: machine.id, sharing: "only_me" })]);
  });

  test("the owner shares it with anyone and back, each change logged once", async () => {
    const { cookie, machine } = await enroll("share-owner", "studio");
    const shared = await share(machine.id, cookie, "anyone");
    expect(shared.status).toBe(200);
    expect(((await shared.json()) as SharedMachine).machine.sharing).toBe("anyone");
    // Setting what's already the case logs nothing.
    expect((await share(machine.id, cookie, "anyone")).status).toBe(200);
    expect((await share(machine.id, cookie, "only_me")).status).toBe(200);

    const { items } = (await (await call("/activity", cookie)).json()) as ActivityPage;
    const changes = items.filter((item) => item.type === "machine.sharing_changed");
    expect(changes).toMatchObject([
      { data: { machineName: "studio", sharing: "only_me", via: "dashboard" }, actor: {} },
      { data: { machineName: "studio", sharing: "anyone", via: "dashboard" }, actor: {} },
    ]);
    expect(changes[0].actor).not.toBeNull();
  });

  test("only the owner can change it, not an admin or a member", async () => {
    const { machine, workspaceId, cookie } = await enroll("share-others");
    const admin = await testing.joinWorkspace(env, workspaceId, "admin");
    const member = await testing.joinWorkspace(env, workspaceId, "member");

    for (const other of [admin, member]) {
      const response = await share(machine.id, other.cookie, "anyone");
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "MACHINE_NOT_OWNED" } });
    }

    expect((await share(machine.id, cookie, "anyone")).status).toBe(200);
  });

  test("the list says whose machine it is, for the card's owner row (#243)", async () => {
    const { machine, workspaceId, cookie } = await enroll("share-owner-row");
    const member = await testing.joinWorkspace(env, workspaceId, "member");

    type Listed = { machines: { id: string; owner: string; ownerImage: unknown; mine: boolean }[] };

    const mine = (await (await call("/machines", cookie)).json()) as Listed;
    expect(mine.machines).toEqual([
      expect.objectContaining({ id: machine.id, owner: expect.any(String), mine: true }),
    ]);
    expect(mine.machines[0]).toHaveProperty("ownerImage");
    const theirs = (await (await call("/machines", member.cookie)).json()) as Listed;
    expect(theirs.machines).toEqual([expect.objectContaining({ id: machine.id, mine: false })]);
  });

  test("another workspace gets not found, and a bad value is rejected", async () => {
    const { machine, cookie } = await enroll("share-mine");
    const other = await owner("share-other");
    expect((await share(machine.id, other.cookie, "anyone")).status).toBe(404);
    expect((await share(machine.id, cookie, "people")).status).toBe(400);
  });
});

describe("sharing from the machine's own CLI (#244)", () => {
  const fromCli = (token: string, sharing: unknown) =>
    app.request(
      "/api/machines/me/sharing",
      {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ sharing }),
      },
      env,
    );

  const me = async (token: string) =>
    (await (
      await app.request("/api/machines/me", { headers: { authorization: `Bearer ${token}` } }, env)
    ).json()) as { machine: { sharing: string }; workspace: { memberCount: number } };

  test("claim reports the workspace's member count, for the connect prompt", async () => {
    const { workspace } = await enroll("cli-share-count");
    expect(workspace).toMatchObject({ memberCount: 1 });
    const { workspaceId } = await enroll("cli-share-count-2");
    const member = await testing.joinWorkspace(env, workspaceId, "member");
    const second = await enrollAs(member.cookie, workspaceId, "teammate-mbp");
    expect(second.workspace).toMatchObject({ memberCount: 2 });
  });

  test("the token changes sharing, logged as the machine's owner", async () => {
    const { token, cookie } = await enroll("cli-share", "studio");
    expect((await me(token)).machine.sharing).toBe("only_me");
    const response = await fromCli(token, "anyone");
    expect(response.status).toBe(200);
    expect(((await response.json()) as { machine: { sharing: string } }).machine.sharing).toBe(
      "anyone",
    );
    expect((await me(token)).machine.sharing).toBe("anyone");

    const { items } = (await (await call("/activity", cookie)).json()) as ActivityPage;
    const [change] = items.filter((item) => item.type === "machine.sharing_changed");
    expect(change).toMatchObject({
      data: { machineName: "studio", sharing: "anyone", via: "cli" },
    });
    expect(change.actor).not.toBeNull();
  });

  test("needs a valid machine token and a known value", async () => {
    const { token, cookie } = await enroll("cli-share-auth");
    expect((await fromCli("rrm_nope", "anyone")).status).toBe(401);

    const asUser = await app.request(
      "/api/machines/me/sharing",
      {
        method: "PUT",
        headers: { cookie, origin: env.BETTER_AUTH_URL, "content-type": "application/json" },
        body: JSON.stringify({ sharing: "anyone" }),
      },
      env,
    );

    expect(asUser.status).toBe(401);
    expect((await fromCli(token, "team")).status).toBe(400);
  });
});

describe("pausing a machine", () => {
  const fromCli = (token: string, action: "pause" | "resume") =>
    app.request(
      `/api/machines/me/${action}`,
      { method: "POST", headers: { authorization: `Bearer ${token}` } },
      env,
    );

  test("pausing from the dashboard keeps the machine listed, marked paused by its user", async () => {
    const { cookie, machine, token } = await enroll("pause-ok", "studio");
    const response = await call(`/machines/${machine.id}/pause`, cookie, {});
    expect(response.status).toBe(200);

    const { machine: paused } = (await response.json()) as {
      machine: { paused: { at: string; by: string | null } | null };
    };

    expect(paused.paused).toEqual({ at: expect.any(String), by: expect.any(String) });
    // Still enrolled: the token works and the machine is listed.
    expect(await verifyMachineToken(createDb(env.DB), token)).not.toBeNull();

    const { machines } = (await (await call("/machines", cookie)).json()) as {
      machines: { id: string; paused: unknown }[];
    };

    expect(machines).toEqual([expect.objectContaining({ id: machine.id, paused: paused.paused })]);
    // Its open connection hears about it, with who did it.
    expect(link(machine.id).notifyPaused).toHaveBeenCalledWith(true, paused.paused!.by);
  });

  test("resume clears it, and both are logged in Activity once", async () => {
    const { cookie, machine } = await enroll("pause-log", "studio");
    await call(`/machines/${machine.id}/pause`, cookie, {});
    // Pausing a paused machine changes nothing and logs nothing.
    await call(`/machines/${machine.id}/pause`, cookie, {});
    const resumed = await call(`/machines/${machine.id}/resume`, cookie, {});
    expect(resumed.status).toBe(200);
    expect(((await resumed.json()) as { machine: { paused: unknown } }).machine.paused).toBeNull();
    expect(link(machine.id).notifyPaused.mock.calls).toEqual([
      [true, expect.any(String)],
      [false, null],
    ]);

    const { items } = (await (await call("/activity", cookie)).json()) as ActivityPage;
    expect(items.slice(0, 2)).toMatchObject([
      { type: "machine.resumed", data: { machineName: "studio", via: "dashboard" }, actor: {} },
      { type: "machine.paused", data: { machineName: "studio", via: "dashboard" }, actor: {} },
    ]);
    expect(items[0].actor).not.toBeNull();
    expect(items.filter((item) => item.type === "machine.paused")).toHaveLength(1);
  });

  test("the machine's own CLI can pause and resume it, logged without a user", async () => {
    const { cookie, machine, token } = await enroll("pause-cli");
    const paused = await fromCli(token, "pause");
    expect(paused.status).toBe(200);
    expect(
      ((await paused.json()) as { machine: { paused: { by: string | null } } }).machine.paused.by,
    ).toBeNull();
    expect(link(machine.id).notifyPaused).toHaveBeenCalledWith(true, null);
    expect((await fromCli(token, "resume")).status).toBe(200);

    const { items } = (await (await call("/activity", cookie)).json()) as ActivityPage;
    expect(items.slice(0, 2)).toMatchObject([
      { type: "machine.resumed", data: { via: "cli" }, actor: null },
      { type: "machine.paused", data: { via: "cli" }, actor: null },
    ]);
  });

  test("the CLI needs a valid machine token", async () => {
    const { cookie } = await enroll("pause-cli-auth");
    expect((await fromCli("rrm_nope", "pause")).status).toBe(401);

    const asUser = await app.request(
      "/api/machines/me/pause",
      { method: "POST", headers: { cookie, origin: env.BETTER_AUTH_URL } },
      env,
    );

    expect(asUser.status).toBe(401);
  });

  test("only its owner pauses it, not a member or admin of a workspace it's in (#318)", async () => {
    const { machine, workspaceId } = await enroll("pause-member");

    for (const role of ["member", "admin"] as const) {
      const other = await testing.joinWorkspace(env, workspaceId, role);
      expect((await call(`/machines/${machine.id}/pause`, other.cookie, {})).status).toBe(403);
    }

    expect(link(machine.id).notifyPaused).not.toHaveBeenCalled();
  });

  test("another workspace can't pause the machine", async () => {
    const { machine } = await enroll("pause-mine");
    const other = await owner("pause-other");
    const response = await call(`/machines/${machine.id}/pause`, other.cookie, {});
    expect(response.status).toBe(404);
    expect(link(machine.id).notifyPaused).not.toHaveBeenCalled();
  });

  test("whoami shows that the machine is paused", async () => {
    const { token } = await enroll("pause-me");
    await fromCli(token, "pause");

    const response = await app.request(
      "/api/machines/me",
      { headers: { authorization: `Bearer ${token}` } },
      env,
    );

    const body = (await response.json()) as { machine: { paused: unknown } };
    expect(body.machine.paused).toEqual({ at: expect.any(String), by: null });
  });
});

describe("a machine looking itself up", () => {
  const me = (headers: Record<string, string> = {}) =>
    app.request("/api/machines/me", { headers }, env);

  test("returns the machine, its workspace, who enrolled it and its live status", async () => {
    const { token, machine, workspaceId } = await enroll("me-ok", "build-box");
    link(machine.id).status.mockResolvedValue({
      online: true,
      state: "idle",
      connectedAt: 5,
    } as never);
    const response = await me({ authorization: `Bearer ${token}` });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, Record<string, unknown>>;
    expect(body.machine).toMatchObject({
      id: machine.id,
      name: "build-box",
      os: "macos",
      arch: "arm64",
      revokedAt: null,
      status: { online: true, state: "idle", connectedAt: 5 },
    });
    expect(body.machine).not.toHaveProperty("tokenHash");
    expect(body.workspace).toEqual({
      id: workspaceId,
      name: "me-ok",
      slug: "me-ok",
      logo: null,
      memberCount: 1,
    });
    expect(body.enrolledBy).toMatchObject({ name: expect.any(String), email: expect.any(String) });
  });

  test("rejects a missing, unknown, user or revoked token", async () => {
    const { token, machine, cookie } = await enroll("me-auth");
    expect((await me()).status).toBe(401);
    expect((await me({ authorization: "Bearer rrm_nope" })).status).toBe(401);
    expect((await me({ cookie })).status).toBe(401);

    await app.request(
      `/api/machines/${machine.id}`,
      { method: "DELETE", headers: { cookie, origin: env.BETTER_AUTH_URL } },
      env,
    );
    expect((await me({ authorization: `Bearer ${token}` })).status).toBe(401);
  });
});

describe("feedback from the machine's own CLI", () => {
  const feedback = (token: string, body: unknown, withEnv: Env = env) =>
    app.request(
      "/api/machines/me/feedback",
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      withEnv,
    );

  test("stores it as the owner's, redacted, and emails it naming the machine", async () => {
    const { token, machine } = await enroll("cli-feedback", "studio");
    const send = vi.fn(async () => ({ messageId: "m1" }));
    const withEmail = { ...env, EMAIL: { send } as unknown as SendEmail };

    const response = await feedback(
      token,
      {
        category: "bug",
        message:
          "Kinhin Relay for Mac 0.6.0 crashed: EXC_BAD_ACCESS (SIGSEGV)\n\nMessage: token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      },
      withEmail,
    );

    expect(response.status, await response.clone().text()).toBe(201);
    const body = (await response.json()) as { id: string; redacted: number };
    expect(body).toEqual({ id: expect.any(String), redacted: 1 });

    const row = await env.DB.prepare("SELECT * FROM feedback WHERE id = ?")
      .bind(body.id)
      .first<Record<string, unknown>>();

    expect(row).toMatchObject({
      source: "machine",
      category: "bug",
      workspace_id: null,
      summary: "Kinhin Relay for Mac 0.6.0 crashed: EXC_BAD_ACCESS (SIGSEGV)",
      details: expect.stringContaining("token=[redacted]"),
    });

    const [owner] = await createDb(env.DB)
      .select({ userId: schema.machine.userId })
      .from(schema.machine)
      .where(eq(schema.machine.id, machine.id));

    expect(row?.user_id).toBe(owner.userId);

    expect(send).toHaveBeenCalledOnce();
    const message = (send.mock.calls[0] as unknown[])[0] as { subject: string; text: string };
    expect(message.subject).toBe(
      "[feedback] bug: Kinhin Relay for Mac 0.6.0 crashed: EXC_BAD_ACCESS (SIGSEGV)",
    );
    expect(message.text).toContain("Machine: studio");
  });

  test("an anonymous report keeps only the machine, and its email has no contact details", async () => {
    const { token, machine } = await enroll("cli-feedback-anon", "studio");
    const send = vi.fn(async () => ({ messageId: "m1" }));
    const withEmail = { ...env, EMAIL: { send } as unknown as SendEmail };

    const response = await feedback(
      token,
      { category: "bug", message: "Kinhin Relay for Mac 0.6.0 crashed", contact: false },
      withEmail,
    );

    expect(response.status, await response.clone().text()).toBe(201);
    const { id } = (await response.json()) as { id: string };

    const row = await env.DB.prepare("SELECT * FROM feedback WHERE id = ?")
      .bind(id)
      .first<Record<string, unknown>>();

    expect(row).toMatchObject({ user_id: null, machine_id: machine.id, source: "machine" });

    const message = (send.mock.calls[0] as unknown[])[0] as { replyTo?: string; text: string };
    expect(message.replyTo).toBeUndefined();
    expect(message.text).toContain("From: anonymous");
    expect(message.text).not.toContain("@");
  });

  test("refuses a bad body, an unknown category and no token", async () => {
    const { token } = await enroll("cli-feedback-bad");
    expect((await feedback(token, { message: "" })).status).toBe(400);
    expect((await feedback(token, { message: "hi", category: "angry" })).status).toBe(400);
    expect((await feedback("rrm_not-a-real-token-at-all", { message: "hi" })).status).toBe(401);
  });
});
