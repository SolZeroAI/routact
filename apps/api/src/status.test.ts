import { describe, expect, test } from "vitest";
import { readStatusPage } from "./effect/status.ts";

const NOW = Date.parse("2026-11-25T16:00:00Z");

const page = (
  state: string,
  reports: Record<string, unknown>[] = [],
  resources: Record<string, unknown>[] = [],
) => ({
  data: { id: "273280", type: "status_page", attributes: { aggregate_state: state } },
  included: [
    { id: "1", type: "status_page_section", attributes: { name: "Job routing" } },
    ...resources.map((attributes, i) => ({
      id: `r${i}`,
      type: "status_page_resource",
      attributes,
    })),
    ...reports.map((attributes, i) => ({ id: String(i), type: "status_report", attributes })),
  ],
});

const row = (public_name: string, resource_type: string, status: string, stale?: string) => ({
  public_name,
  resource_type,
  status,
  status_not_updated_since: stale ?? null,
});

describe("readStatusPage", () => {
  test("operational has no incident", () => {
    expect(readStatusPage(page("operational"), NOW)).toEqual({
      state: "operational",
      incident: null,
      upstream: [],
    });
  });

  test("degraded takes the newest open report's title", () => {
    const body = page("degraded", [
      { title: "Old outage", aggregate_state: "resolved", starts_at: "2026-11-20T10:00:00Z" },
      { title: "Slow webhooks", aggregate_state: "degraded", starts_at: "2026-11-25T14:00:00Z" },
      {
        title: "Delayed job routing",
        aggregate_state: "degraded",
        starts_at: "2026-11-25T15:30:00Z",
      },
    ]);

    expect(readStatusPage(body, NOW)).toEqual({
      state: "degraded",
      incident: "Delayed job routing",
      upstream: [],
    });
  });

  test("skips maintenance that hasn't started or has ended", () => {
    const body = page("maintenance", [
      {
        title: "Tomorrow",
        report_type: "maintenance",
        starts_at: "2026-11-26T10:00:00Z",
        ends_at: "2026-11-26T11:00:00Z",
      },
      {
        title: "Database maintenance",
        report_type: "maintenance",
        starts_at: "2026-11-25T15:45:00Z",
        ends_at: "2026-11-25T16:30:00Z",
      },
    ]);

    expect(readStatusPage(body, NOW).incident).toBe("Database maintenance");
  });

  test("an automatic incident with no report has no title", () => {
    expect(readStatusPage(page("downtime"), NOW)).toEqual({
      state: "downtime",
      incident: null,
      upstream: [],
    });
  });

  test("an unknown state reads as unknown", () => {
    expect(readStatusPage(page("something-new"), NOW).state).toBeNull();
  });

  test("lists third-party rows with trouble while our own state stays operational", () => {
    const body = page(
      "operational",
      [],
      [
        row("API health", "Monitor", "operational"),
        row("Stripe", "ThirdPartyService", "degraded"),
        row("GitHub Actions", "ThirdPartyService", "downtime"),
        row("Cloudflare", "ThirdPartyService", "operational"),
      ],
    );

    expect(readStatusPage(body, NOW)).toEqual({
      state: "operational",
      incident: null,
      upstream: [
        { name: "GitHub Actions", state: "downtime" },
        { name: "Stripe", state: "degraded" },
      ],
    });
  });

  test("skips a third-party row whose vendor status couldn't be read", () => {
    const body = page(
      "operational",
      [],
      [row("GitHub Actions", "ThirdPartyService", "degraded", "2026-11-25T15:00:00Z")],
    );

    expect(readStatusPage(body, NOW).upstream).toEqual([]);
  });

  test("ignores a monitor that is down, which the overall state already covers", () => {
    const body = page("downtime", [], [row("API health", "Monitor", "downtime")]);
    expect(readStatusPage(body, NOW).upstream).toEqual([]);
  });
});
