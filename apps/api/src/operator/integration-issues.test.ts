import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { takeHealthAlerts } from "./health-issues.ts";
import { alertWorkspaces } from "../alerts/workspace-alerts.ts";
import { checkIntegrations } from "./integration-issues.ts";
import * as testing from "../testing.ts";

test("emails a workspace's owners when its App is paused, reminds on schedule, and clears when it's back", async () => {
  const base = await testing.createTestEnv();

  const send = vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
    messageId: "m",
  }));

  const env = { ...base, EMAIL: { send } as unknown as SendEmail } as Env;
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "acme-health");
  const db = createDb(env.DB);
  const installation = schema.githubInstallation;

  const suspend = (at: Date | null) =>
    db
      .update(installation)
      .set({ suspendedAt: at })
      .where(eq(installation.id, workspace.installationId));

  send.mockClear(); // The welcome email.
  const day = (days: number) => new Date(Date.UTC(2026, 10, 20) + days * 86_400_000);

  const sweep = async (at: Date) => {
    const alerts = await takeHealthAlerts(db, at);
    await alertWorkspaces(env, db, alerts);

    return alerts;
  };

  await suspend(day(0));
  expect(await checkIntegrations(env, db, day(0))).toBe(1);
  expect(send).not.toHaveBeenCalled();
  expect(await sweep(day(0))).toMatchObject([
    { key: `integration:app-suspended:${workspace.id}`, state: "failing" },
  ]);
  expect(send).toHaveBeenCalledTimes(1);
  const [message] = send.mock.calls[0]!;
  expect(message.subject).toBe("Kinhin Relay is paused on GitHub (Acme)");
  expect(message.text).toContain(
    `https://github.com/organizations/acme-health/settings/installations/${workspace.installationId}`,
  );

  // Still paused: quiet the next day, a reminder on day 2, the last on day 6, then nothing.
  await checkIntegrations(env, db, day(1));
  expect(await sweep(day(1))).toEqual([]);
  await sweep(day(2));
  await sweep(day(6));
  await sweep(day(30));
  expect(send.mock.calls.map(([message]) => message.subject)).toEqual([
    "Kinhin Relay is paused on GitHub (Acme)",
    "Reminder: Kinhin Relay is paused on GitHub (Acme)",
    "Reminder: Kinhin Relay is paused on GitHub (Acme)",
  ]);

  await suspend(null);
  expect(await checkIntegrations(env, db, day(31))).toBe(0);
  expect(await sweep(day(31))).toMatchObject([{ state: "cleared" }]);
  expect(send).toHaveBeenCalledTimes(3);
});

test("emails a workspace's owners when its GitHub minutes limit can't be applied, only while there's a limit", async () => {
  const base = await testing.createTestEnv();

  const send = vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
    messageId: "m",
  }));

  const env = { ...base, EMAIL: { send } as unknown as SendEmail } as Env;
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "acme-minutes");
  const db = createDb(env.DB);
  const at = new Date(Date.UTC(2026, 10, 20));

  const order = (limit: boolean) =>
    db
      .update(schema.workspace)
      .set({
        runnerOrder: JSON.stringify({
          steps: [{ key: "github", ...(limit ? { limit: { percent: 80 } } : {}) }],
        }),
      })
      .where(eq(schema.workspace.id, workspace.id));

  await db.insert(schema.actionsBilling).values({
    installationId: workspace.installationId,
    checkedAt: at,
    failure: "missing_permission",
    error: "refused",
  });
  send.mockClear(); // The welcome email.

  // No limit: the dashboard says what's missing, but nothing depends on it.
  await order(false);
  expect(await checkIntegrations(env, db, at)).toBe(0);

  await order(true);
  expect(await checkIntegrations(env, db, at)).toBe(1);
  await alertWorkspaces(env, db, await takeHealthAlerts(db, at));
  const [message] = send.mock.calls[0]!;
  expect(message.subject).toBe("Your GitHub minutes limit isn't being applied (Acme)");
  expect(message.text).toContain("Install the Kinhin Relay Spend App on acme-minutes");

  // Reading the minutes again clears it.
  await db
    .update(schema.actionsBilling)
    .set({ failure: null })
    .where(eq(schema.actionsBilling.installationId, workspace.installationId));
  expect(await checkIntegrations(env, db, at)).toBe(0);
});
