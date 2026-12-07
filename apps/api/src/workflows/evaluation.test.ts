import { eq } from "drizzle-orm";
import { beforeEach, expect, test, vi } from "vitest";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { FinishedAttempt } from "../reports/evaluations.ts";
import * as testing from "../testing.ts";
import { type EvaluationParams, EvaluationWorkflow } from "./evaluation.ts";

vi.mock("../github/github-app.ts", async (original) => ({
  ...(await original<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));

let env: Env;
let db: Db;

beforeEach(async () => {
  env = await testing.createTestEnv();
  db = createDb(env.DB);
  const now = Date.now();

  for (const statement of [
    "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (8, 11, 'acme', 'Organization', ?1, ?1)",
    "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 8, 'W1', 'w1', ?1)",
  ])
    await env.DB.prepare(statement).bind(now).run();
  vi.unstubAllGlobals();
});

async function evaluation(rest: Partial<typeof schema.evaluation.$inferInsert> = {}) {
  await db.insert(schema.evaluation).values({
    id: "e1",
    workspaceId: "w1",
    installationId: 8,
    repositoryId: 5,
    repositoryFullName: "acme/web",
    workflowPath: ".github/workflows/ci.yml",
    workflowName: "CI",
    provider: "namespace",
    vcpus: 4,
    label: "nscloud-ubuntu-24.04-amd64-4x16",
    ref: "main",
    runs: 3,
    runId: 100,
    state: "running",
    ...rest,
  });
}

const state = () => db.select().from(schema.evaluation).where(eq(schema.evaluation.id, "e1")).get();

/**
 * Runs the Workflow with a stand-in step: `do` runs its callback (retrying as configured), `sleep`
 * records how long, and `waitForEvent` hands out `events` in order, timing out once they run out.
 * `onSleep` lets a test change the row while the Workflow waits.
 */
async function run(events: FinishedAttempt[], onSleep: () => Promise<void> = async () => {}) {
  const sleeps: number[] = [];

  const step = {
    do: async (_name: string, ...args: unknown[]) => {
      const fn = args.at(-1) as () => Promise<unknown>;

      const limit =
        (args[1] ? (args[0] as { retries: { limit: number } }) : null)?.retries.limit ?? 0;

      for (let attempt = 0; ; attempt += 1) {
        try {
          return await fn();
        } catch (error) {
          if (attempt >= limit) throw error;
        }
      }
    },
    sleep: async (_name: string, ms: number) => {
      sleeps.push(ms);
      await onSleep();
    },
    waitForEvent: async () => {
      const next = events.shift();

      if (!next) throw new Error("timed out");

      return { payload: next, type: "attempt_finished", timestamp: new Date() };
    },
  } as unknown as WorkflowStep;

  const workflow = new EvaluationWorkflow({} as never, env);
  await workflow.run(
    { payload: { evaluationId: "e1" } } as unknown as WorkflowEvent<EvaluationParams>,
    step,
  );

  return { sleeps };
}

test("re-runs each finished attempt until the last one, then finishes", async () => {
  await evaluation();
  const fetch = vi.fn(async () => new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  await run([
    { runAttempt: 1, conclusion: "success" },
    // A redelivered event for an attempt that isn't running now changes nothing.
    { runAttempt: 1, conclusion: "success" },
    { runAttempt: 2, conclusion: "success" },
    { runAttempt: 3, conclusion: "success" },
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await state()).toMatchObject({ state: "done", attempt: 3 });
});

test("retries a re-run GitHub refuses, then fails the evaluation", async () => {
  await evaluation();
  const fetch = vi.fn(async () => Response.json({ message: "Server Error" }, { status: 500 }));
  vi.stubGlobal("fetch", fetch);
  await run([{ runAttempt: 1, conclusion: "success" }]);
  expect(fetch).toHaveBeenCalledTimes(6);
  expect((await state())?.state).toBe("failed");
  expect((await state())?.error).toMatch(/^GitHub didn't start run 2: /);
});

test("ends an evaluation whose attempt never finishes", async () => {
  await evaluation({ attempt: 2 });
  await run([]);
  expect(await state()).toMatchObject({
    state: "failed",
    error: "Run 2 didn't finish within a day.",
  });
});

test("waits for a branch push's run, and gives up once the wait is over", async () => {
  await evaluation({
    state: "waiting",
    runId: null,
    headSha: "a".repeat(40),
    createdAt: new Date(Date.now() - 14 * 60_000),
  });

  const { sleeps } = await run([], async () => {
    await db
      .update(schema.evaluation)
      .set({ createdAt: new Date(Date.now() - 16 * 60_000) })
      .where(eq(schema.evaluation.id, "e1"));
  });

  expect(sleeps).toHaveLength(1);
  expect(sleeps[0]).toBeLessThanOrEqual(60_000);
  expect(await state()).toMatchObject({
    state: "failed",
    error: "The push never started the workflow.",
  });
});

test("moves on once a waiting evaluation has its run", async () => {
  await evaluation({ state: "waiting", runId: null, error: "no_dispatch" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 201 })),
  );
  await run([{ runAttempt: 1, conclusion: "failure" }], async () => {
    await db
      .update(schema.evaluation)
      .set({ state: "running", runId: 100, error: null })
      .where(eq(schema.evaluation.id, "e1"));
  });
  expect(await state()).toMatchObject({ state: "failed", error: "Run 1 failed." });
});

test("stops at once for an evaluation that already ended", async () => {
  await evaluation({ state: "cancelled" });
  const { sleeps } = await run([{ runAttempt: 1, conclusion: "success" }]);
  expect(sleeps).toEqual([]);
  expect((await state())?.state).toBe("cancelled");
});
