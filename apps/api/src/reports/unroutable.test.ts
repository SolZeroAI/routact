import { beforeAll, describe, expect, test } from "vitest";
import type { ActivityEvent } from "@kinhin-relay/activity";
import { recordEvent } from "../ingest/activity-log.ts";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { DAY_MS } from "../time.ts";
import { leadReason, setupReason, unroutableReport } from "./unroutable.ts";

let env: Env;

// The events are checked against their schema when they're written.
type UnroutableData = Extract<ActivityEvent, { type: "job.unroutable" }>["data"];

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const walk = (...skipped: [string, string][]) => ({
  reason: "No runner available: …",
  walk: { step: null, skipped: skipped.map(([key, reason]) => ({ key, reason })), notInOrder: [] },
});

describe("leadReason", () => {
  test("counts a failure under the skip most worth fixing", () => {
    expect(
      leadReason(
        walk(["machine", "not_configured"], ["github", "no_size"], ["blacksmith", "spend_limit"]),
      ),
    ).toEqual({ kind: "routing", provider: "blacksmith", reason: "spend_limit" });
    expect(leadReason(walk(["machine", "not_configured"], ["github", "no_size"]))).toEqual({
      kind: "routing",
      provider: "github",
      reason: "no_size",
    });
    expect(leadReason(walk(["machine", "not_configured"]))).toEqual({
      kind: "routing",
      provider: "machine",
      reason: "not_configured",
    });
  });

  test("names the setup problem when the pick stopped before the order", () => {
    expect(
      leadReason({ reason: "No runner available: Kinhin Relay doesn't have access to acme/app." }),
    ).toEqual({ kind: "setup", provider: null, reason: "no_repo_access" });
  });
});

describe("setupReason", () => {
  test("reads the setup problem from the failure message", () => {
    expect(setupReason("No runner available: Kinhin Relay doesn't have access to acme/app.")).toBe(
      "no_repo_access",
    );
    expect(setupReason("the org's Default runner group doesn't allow public repositories")).toBe(
      "runner_group",
    );
    expect(
      setupReason("No runner available: Kinhin Relay couldn't read this job's repository and run."),
    ).toBe("unreadable_job");
    expect(setupReason("something new")).toBe("other");
  });
});

describe("unroutable report", () => {
  test("counts the workspace's failures by reason, with the latest job for each", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Unroutable", "unroutable");
    const { workspace: other } = await testing.createWorkspace(env, cookie, "Other", "other-ws");
    const db = createDb(env.DB);
    const now = Date.now();

    const failure = (workspaceId: string, msAgo: number, runId: number, data: object) =>
      recordEvent(db, {
        workspaceId,
        type: "job.unroutable",
        occurredAt: new Date(now - msAgo),
        data: {
          repository: "acme/app",
          runId,
          runAttempt: 1,
          workflow: "CI",
          job: "test",
          ...data,
        } as UnroutableData,
      });

    await failure(workspace.id, 3 * 3_600_000, 1, walk(["machine", "machine_paused"]));
    await failure(workspace.id, 2 * 3_600_000, 2, walk(["github", "minutes_limit"]));
    await failure(workspace.id, 3_600_000, 3, walk(["machine", "machine_paused"]));
    // Too old for the window, and another workspace's.
    await failure(workspace.id, 9 * DAY_MS, 4, walk(["github", "minutes_limit"]));
    await failure(other.id, 3_600_000, 5, walk(["github", "minutes_limit"]));

    const body = await unroutableReport(db, workspace.id, { from: now - 7 * DAY_MS, to: now });
    expect(body.failed).toBe(3);
    expect(body.reasons).toMatchObject([
      { provider: "machine", reason: "machine_paused", count: 2, latest: { runId: 3 } },
      { provider: "github", reason: "minutes_limit", count: 1, latest: { runId: 2 } },
    ]);

    // Over the API, as a member reads it.
    const res = await testing.call(env, `/workspaces/${workspace.id}/unroutable?days=7`, cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ failed: 3 });
  });
});
