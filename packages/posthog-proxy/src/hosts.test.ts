import { describe, expect, test } from "vitest";
import { analyticsEnabled } from "./hosts.ts";

describe("analyticsEnabled", () => {
  test("sends from production builds on our own domains and their subdomains", () => {
    expect(analyticsEnabled("relay.kinhin.dev", true)).toBe(true);
  });

  test("stays off in dev builds, on localhost, previews and anyone else's domain", () => {
    expect(analyticsEnabled("relay.kinhin.dev", false)).toBe(false);
    expect(analyticsEnabled("localhost", true)).toBe(false);
    expect(analyticsEnabled("feat-x-kinhin-relay-app.relayrun.workers.dev", true)).toBe(false);
    expect(analyticsEnabled("ci.example.com", true)).toBe(false);
    expect(analyticsEnabled("notkinhin.dev", true)).toBe(false);
  });
});
