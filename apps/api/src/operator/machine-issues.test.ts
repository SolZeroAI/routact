import { expect, test, vi } from "vitest";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { recordOutcomes, takeHealthAlerts } from "./health-issues.ts";
import { alertWorkspaces } from "../alerts/workspace-alerts.ts";
import { machineIssue } from "./machine-issues.ts";
import * as testing from "../testing.ts";

test("emails a workspace's owners while the Router skips one of its machines, and not once it's back", async () => {
  const base = await testing.createTestEnv();

  const send = vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
    messageId: "m",
  }));

  const unhealthyMachines = vi.fn(async (): Promise<Record<string, unknown>> => ({
    m1: { cause: "disk_full", failures: 1, retryAt: 0 },
  }));

  const env = {
    ...base,
    EMAIL: { send } as unknown as SendEmail,
    ROUTER: { getByName: () => ({ unhealthyMachines }) },
  } as unknown as Env;

  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "acme-machine");
  await env.DB.prepare(
    "insert into machine (id, workspace_id, name, os, arch, source, sharing, created_at, updated_at) values ('m1', ?1, 'build-box', 'linux', 'x64', 'connect', 'anyone', ?2, ?2)",
  )
    .bind(workspace.id, Date.now())
    .run();
  const db = createDb(env.DB);
  send.mockClear(); // The welcome email.

  const at = new Date(Date.UTC(2026, 11, 3));
  await recordOutcomes(db, [machineIssue(workspace.id, "m1", "its disk is full")], at);
  const alerts = await takeHealthAlerts(db, at);
  expect(alerts).toMatchObject([{ key: `machine:${workspace.id}:m1`, state: "failing" }]);
  await alertWorkspaces(env, db, alerts);
  expect(send).toHaveBeenCalledTimes(1);
  const [message] = send.mock.calls[0]!;
  expect(message.subject).toBe("build-box's disk is full (Acme)");

  // Recovered by the time the reminder is due: nothing goes out.
  unhealthyMachines.mockResolvedValue({});
  const later = new Date(at.getTime() + 2 * 86_400_000);
  await alertWorkspaces(env, db, await takeHealthAlerts(db, later));
  expect(send).toHaveBeenCalledTimes(1);

  await recordOutcomes(db, [machineIssue(workspace.id, "m1")], later);
  expect(await takeHealthAlerts(db, later)).toMatchObject([{ state: "cleared" }]);
});
