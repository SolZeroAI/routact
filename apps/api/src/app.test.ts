import { describe, expect, test } from "vitest";
import { app } from "./app.ts";
import type { Env } from "./env.ts";

const env = {} as Env;

describe("api", () => {
  test("health responds without auth or D1", async () => {
    const response = await app.request("/api/health", {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  test("status answers unknown, briefly cached, when the status page can't be read", async () => {
    const response = await app.request("/api/status", {}, env);
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("cache-control")).toBe("public, max-age=15");
    expect(await response.json()).toEqual({ state: null, incident: null, upstream: [] });
  });
});
