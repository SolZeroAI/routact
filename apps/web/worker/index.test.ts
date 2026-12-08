import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { DASHBOARD_PAGES, destination } from "./index.ts";

describe("destination", () => {
  test.each([
    ["/", "site"],
    ["/docs/get-started/overview", "site"],
    ["/integrations/depot", "site"],
    ["/favicon.png", "site"],
    ["/assets/hero.png", "site"],
    ["/.well-known/mcp-registry-auth", "site"],
    ["/.well-known/oauth-authorization-server", "site"],
    ["/ingest/flags/", "posthog"],
    ["/api/webhooks/github", "webhooks"],
    ["/api/runners", "api"],
    ["/api/auth/callback/github", "api"],
    ["/.well-known/oauth-authorization-server/api/auth", "api"],
    ["/.well-known/openid-configuration/api/auth", "api"],
    ["/mcp", "agents"],
    ["/mcp/server-card", "agents"],
    ["/.well-known/oauth-protected-resource/mcp", "agents"],
    ["/runners", "dashboard"],
    ["/settings/github", "dashboard"],
    ["/evaluate/depot", "dashboard"],
    ["/_app/index-abc123.js", "dashboard"],
    ["/dev/jobs", "dashboard"],
  ])("%s goes to %s", (path, to) => {
    expect(destination(path)).toBe(to);
  });

  test("every dashboard page is listed", () => {
    const tree = readFileSync(new URL("../src/routeTree.gen.ts", import.meta.url), "utf8");
    const firsts = [...tree.matchAll(/path: '\/([^/']+)/g)].map((match) => match[1]);

    for (const first of new Set(firsts)) expect(DASHBOARD_PAGES, first).toContain(first);
  });
});
