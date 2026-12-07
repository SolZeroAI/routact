import { beforeAll, describe, expect, test } from "vitest";
import { checklaneMinutes } from "./checklane-minutes.ts";
import { monthOf } from "../prices/provider-spend.ts";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import * as testing from "../../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const now = new Date("2026-11-20T19:00:00Z").getTime();

async function installation() {
  const { cookie } = await testing.signIn(env);
  const slug = `acme-${crypto.randomUUID().slice(0, 8)}`;
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme", slug);

  return { installationId: workspace.installationId, slug };
}

const spent = (installationId: number, provider: string, usd: number, at = now) =>
  createDb(env.DB)
    .insert(schema.providerSpendMonth)
    .values({ installationId, month: monthOf(at), provider, usdMicros: usd * 1_000_000, jobs: 1 });

describe("checklaneMinutes", () => {
  test("with no Checklane jobs, none of the 3,000 are used, and it's still counted", async () => {
    const { installationId, slug } = await installation();
    expect(await checklaneMinutes(createDb(env.DB), installationId, now)).toMatchObject({
      status: "ok",
      reason: null,
      accountLogin: slug,
      quotaMinutes: 3_000,
      usedMinutes: 0,
      cycleStart: "2026-11-01T00:00:00.000Z",
    });
  });

  test("counts this month's spend in 2-vCPU minutes ($0.002 each)", async () => {
    const { installationId } = await installation();
    await spent(installationId, "checklane", 3);
    // Last month's and another provider's don't count.
    await spent(installationId, "checklane", 5, Date.UTC(2026, 9, 20));
    await spent(installationId, "blacksmith", 7);
    const minutes = await checklaneMinutes(createDb(env.DB), installationId, now);
    expect(minutes.usedMinutes).toBeCloseTo(1_500, 6);
  });
});
