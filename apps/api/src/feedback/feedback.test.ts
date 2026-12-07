import { beforeAll, describe, expect, test } from "vitest";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";

let env: Env;
let cookie: string;

beforeAll(async () => {
  env = await testing.createTestEnv();
  const signedIn = await testing.signIn(env);
  const created = await testing.createWorkspace(env, signedIn.cookie, "Acme", "acme");
  cookie = created.cookie;
});

describe("POST /api/feedback", () => {
  test("stores a person's message and answers with its id, without echoing it", async () => {
    const res = await testing.call(env, "/feedback", cookie, {
      message: "The runs page is great. token ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      page: "/runs",
    });

    expect(res.status).toBe(201);

    const body = (await res.json()) as { id: string; redacted: number };
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.redacted).toBe(1);

    const row = await env.DB.prepare("select source, page from feedback where id = ?")
      .bind(body.id)
      .first();

    expect(row).toEqual({ source: "dashboard", page: "/runs" });
  });

  test("names the fields that don't fit", async () => {
    const res = await testing.call(env, "/feedback", cookie, { message: "" });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: "INVALID_REQUEST", details: { fields: ["message"] } },
    });
  });

  test("needs a signed-in person", async () => {
    const res = await testing.call(env, "/feedback", "", { message: "hi" });

    expect(res.status).toBe(401);
  });
});
