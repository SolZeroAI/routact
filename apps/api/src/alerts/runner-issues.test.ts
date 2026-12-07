import { expect, test, vi } from "vitest";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { takeHealthAlerts } from "../operator/health-issues.ts";
import { sweepRunners } from "./runner-issues.ts";
import { sweepUnroutable } from "./routing-issues.ts";
import { alertWorkspaces } from "./workspace-alerts.ts";
import * as testing from "../testing.ts";

const MIN = 60_000;

async function setup() {
  const base = await testing.createTestEnv();

  const send = vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
    messageId: "m",
  }));

  const status = new Map<string, { online: boolean; disk?: { freeMb: number; totalMb: number } }>();

  const githubRunners = vi.fn(async () => ({
    runners: [] as { id: number; status: "online" | "offline" }[],
    checkedAt: 0,
  }));

  const env = {
    ...base,
    EMAIL: { send } as unknown as SendEmail,
    MACHINE_LINK: {
      getByName: (id: string) => ({ status: async () => status.get(id) ?? { online: false } }),
    },
    ROUTER: { getByName: () => ({ githubRunners }) },
  } as unknown as Env;

  const { cookie, user } = await testing.signIn(env);

  const { workspace } = await testing.createWorkspace(
    env,
    cookie,
    "Acme",
    `acme-${crypto.randomUUID().slice(0, 8)}`,
  );

  const db = createDb(env.DB);

  const connected = async (id: string, deviceKind: string, sharing = "anyone") => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "insert into machine (id, user_id, name, os, arch, source, sharing, device_kind, last_seen_at, created_at, updated_at) values (?1, ?2, ?3, 'linux', 'x64', 'connect', ?4, ?5, ?6, ?6, ?6)",
      ).bind(id, user.id, `${id}-box`, sharing, deviceKind, now),
      env.DB.prepare(
        "insert into machine_workspace (machine_id, workspace_id, created_at) values (?1, ?2, ?3)",
      ).bind(id, workspace.id, now),
    ]);
  };

  send.mockClear(); // The welcome email.

  const sweep = async (at: Date) => {
    await sweepRunners(env, db, at);
    await sweepUnroutable(db, at);
    await alertWorkspaces(env, db, await takeHealthAlerts(db, at));
  };

  return { env, db, send, status, githubRunners, workspace, connected, sweep };
}

test("emails once a shared server stays offline for two sweeps, never for a laptop or a personal runner", async () => {
  const { send, connected, sweep } = await setup();
  await connected("server", "server");
  await connected("laptop", "laptop");
  await connected("mine", "server", "only_me");
  const at = new Date();
  await sweep(at);
  expect(send).not.toHaveBeenCalled();
  await sweep(new Date(at.getTime() + 15 * MIN));
  expect(send.mock.calls.map(([message]) => message.subject)).toEqual([
    "server-box is offline (Acme)",
  ]);
  expect(send.mock.calls[0]![0].text).toContain("/api/unsubscribe/");
});

test("one email lists every runner problem due at once, and a comeback continues the schedule", async () => {
  const { send, status, connected, sweep } = await setup();
  await connected("a", "server");
  await connected("b", "desktop");
  status.set("b", { online: true, disk: { freeMb: 2048, totalMb: 100_000 } });
  const at = new Date();
  await sweep(at);
  await sweep(new Date(at.getTime() + 15 * MIN));
  // Offline and low disk are separate emails, since each has its own switch.
  expect(send.mock.calls.map(([message]) => message.subject).sort()).toEqual([
    "a-box is offline (Acme)",
    "b-box is low on disk (Acme)",
  ]);

  // Back, then gone again the next day: no fresh first alert, only the reminder two days in.
  send.mockClear();
  status.set("a", { online: true });
  await sweep(new Date(at.getTime() + 30 * MIN));
  status.delete("a");
  const day = (days: number) => new Date(at.getTime() + days * 86_400_000);
  await sweep(day(1));
  await sweep(new Date(day(1).getTime() + 15 * MIN));
  expect(send.mock.calls.filter(([message]) => message.subject.includes("a-box"))).toEqual([]);
  await sweep(day(2.1));
  expect(send.mock.calls.map(([message]) => message.subject)).toContain(
    "Reminder: a-box is offline (Acme)",
  );
});

test("emails when jobs keep failing to route in the last hour", async () => {
  const { env, send, workspace, sweep } = await setup();
  const at = new Date();

  const unroutable = () =>
    env.DB.prepare(
      "insert into activity_event (workspace_id, type, data, occurred_at) values (?1, 'job.unroutable', ?2, ?3)",
    )
      .bind(
        workspace.id,
        JSON.stringify({ walk: { skipped: [{ key: "github", reason: "minutes_limit" }] } }),
        at.getTime() - MIN,
      )
      .run();

  await unroutable();
  await unroutable();
  await sweep(at);
  expect(send).not.toHaveBeenCalled();
  await unroutable();
  await sweep(at);
  expect(send.mock.calls.map(([message]) => message.subject)).toEqual([
    "3 jobs couldn't be routed (Acme)",
  ]);
});

test("emails when GitHub stops listing a runner added from it, and stays quiet while GitHub can't be asked", async () => {
  const { env, send, githubRunners, workspace, sweep } = await setup();
  await env.DB.prepare(
    "insert into machine (id, workspace_id, name, os, arch, source, sharing, installation_id, github_runner_id, created_at, updated_at) values ('g1', ?1, 'org-runner', 'linux', 'x64', 'github', 'anyone', ?2, 42, ?3, ?3)",
  )
    .bind(workspace.id, workspace.installationId, Date.now())
    .run();
  const at = new Date();
  githubRunners.mockResolvedValue(null as never);
  await sweep(at);
  await sweep(new Date(at.getTime() + 15 * MIN));
  expect(send).not.toHaveBeenCalled();

  githubRunners.mockResolvedValue({ runners: [], checkedAt: 0 });
  await sweep(new Date(at.getTime() + 30 * MIN));
  await sweep(new Date(at.getTime() + 45 * MIN));
  expect(send.mock.calls.map(([message]) => message.subject)).toEqual([
    "org-runner was removed on GitHub (Acme)",
  ]);
});
