import {
  BASE_BOOK,
  BASE_PRICES,
  githubRate,
  listRate,
  priceBook,
  type ProviderId,
} from "@kinhin-relay/providers";
import { describe, expect, test } from "vitest";

const rate = (provider: ProviderId, label: string, at?: number) =>
  listRate(BASE_BOOK, provider, label, at);

// Which rate each label is priced at is checked in @kinhin-relay/providers' prices.test.ts. These
// check how the price book picks a price by day, against past prices, which don't change.
describe("list prices", () => {
  test("a job is priced at what a minute cost on the day it ran", () => {
    // Ubicloud's standard 2 vCPU went from $0.001 to $0.00125 on 2026-09-01.
    const arm = "ubicloud-standard-2-arm";
    expect(rate("ubicloud", arm, Date.parse("2026-08-31T23:59:59Z"))).toBeCloseTo(0.001, 6);
    expect(rate("ubicloud", arm, Date.parse("2026-09-01T00:00:00Z"))).toBeCloseTo(0.00125, 6);
    // Groundbox's Linux and Windows prices went up on 2026-12-01; macOS didn't change.
    const nov30 = Date.parse("2026-11-30T23:59:59Z");
    const dec1 = Date.parse("2026-12-01T00:00:00Z");
    expect(rate("groundbox", "groundbox-4vcpu", nov30)).toBeCloseTo(0.006, 6);
    expect(rate("groundbox", "groundbox-4vcpu", dec1)).toBeCloseTo(0.007, 6);
    expect(rate("groundbox", "groundbox-flex-16vcpu", dec1)).toBeCloseTo(0.01225, 6);
    expect(rate("groundbox", "groundbox-windows-8vcpu", dec1)).toBeCloseTo(0.026, 6);
    expect(rate("groundbox", "groundbox-macos", dec1)).toBeCloseTo(0.05, 6);
    // Before the oldest known price, that price still holds.
    expect(rate("ubicloud", arm, Date.parse("2020-01-01"))).toBeCloseTo(0.0008, 6);
    expect(githubRate(BASE_BOOK, "linux-arm-2-core", Date.parse("2020-01-01"))).toBe(0.005);
  });

  test("price changes are listed once each, oldest first", () => {
    expect(BASE_BOOK.changes).toContain(Date.parse("2026-09-01T00:00:00Z"));
    expect(BASE_BOOK.changes).toEqual([...new Set(BASE_BOOK.changes)].sort((a, b) => a - b));
  });

  test("rows added on top of the base list take over from their day", () => {
    const book = priceBook([
      ...BASE_PRICES,
      { provider: "depot", rate: "linux", usd: 0.004, from: "2026-12-01" },
      // The same rate and day as a base row: replaces it.
      { provider: "github", rate: "macos", usd: 0.05, from: "2026-11-11" },
    ]);

    const dec = Date.parse("2026-12-02");
    expect(listRate(book, "depot", "depot-ubuntu-24.04", dec)).toBeCloseTo(0.008, 6);
    expect(listRate(book, "depot", "depot-ubuntu-24.04", Date.parse("2026-11-30"))).toBeCloseTo(
      0.006,
      6,
    );
    expect(githubRate(book, "macos", dec)).toBe(0.05);
    expect(book.changes).toContain(Date.parse("2026-12-01"));
  });
});
