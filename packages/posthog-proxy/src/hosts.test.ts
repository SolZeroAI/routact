import { describe, expect, test } from "vitest";
import { analyticsEnabled } from "./hosts.ts";

describe("analyticsEnabled", () => {
  test("sends from production builds on our own domains and their subdomains", () => {
    expect(analyticsEnabled("relayrunner.dev", true)).toBe(true);
    expect(analyticsEnabled("app.relayrunner.app", true)).toBe(true);
    expect(analyticsEnabled("app.relayrunner.dev", true)).toBe(true);
  });

  test("stays off in dev builds, on localhost, previews and anyone else's domain", () => {
    expect(analyticsEnabled("app.relayrunner.dev", false)).toBe(false);
    expect(analyticsEnabled("localhost", true)).toBe(false);
    expect(analyticsEnabled("feat-x-kinhin-relay-app.relayrun.workers.dev", true)).toBe(false);
    expect(analyticsEnabled("ci.example.com", true)).toBe(false);
    expect(analyticsEnabled("notrelayrunner.dev", true)).toBe(false);
  });
});
