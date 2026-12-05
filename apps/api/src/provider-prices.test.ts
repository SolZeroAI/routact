import {
  BASE_BOOK,
  BASE_PRICES,
  githubRate,
  listRate,
  priceBook,
  type ProviderId,
} from "@relayrunner/providers";
import { describe, expect, test, vi } from "vitest";

// Prices change on set days, so pin the clock: these tests check the prices in force on this day.
// Bump it when a test needs a price that starts later.
vi.hoisted(() => vi.setSystemTime(new Date("2026-12-01T12:00:00Z")));

const rate = (provider: ProviderId, label: string, at?: number) =>
  listRate(BASE_BOOK, provider, label, at);

describe("list prices", () => {
  test.each([
    ["blacksmith", "blacksmith-4vcpu-ubuntu-2404", 0.008],
    ["blacksmith", "blacksmith-2vcpu-ubuntu-2404-arm", 0.0025],
    ["blacksmith", "blacksmith-8vcpu-windows-2025", 0.032],
    ["depot", "depot-ubuntu-24.04", 0.006],
    ["depot", "depot-ubuntu-24.04-arm-8", 0.024],
    ["depot", "depot-windows-2025", 0.008],
    ["depot", "depot-macos-15", 0.08],
    ["warpbuild", "warp-ubuntu-latest-x64-4x", 0.008],
    ["warpbuild", "warp-ubuntu-latest-arm64-2x", 0.003],
    ["warpbuild", "warp-macos-15-arm64-6x", 0.08],
    ["warpbuild", "warp-ubuntu-2604-arm64-6x-xfast", 0.08],
    ["warpbuild", "warp-ubuntu-2604-arm64-12x-xfast", 0.16],
    // New Ubicloud accounts run x64 on premium by default, whatever the label says.
    ["ubicloud", "ubicloud", 0.002],
    ["ubicloud", "ubicloud-standard-4", 0.004],
    ["ubicloud", "ubicloud-standard-8-arm", 0.005],
    ["ubicloud", "ubicloud-premium-4", 0.004],
    ["runloft", "runloft-windows-2025", 0.007],
    ["runloft", "runloft-windows-2025-4cpu", 0.014],
    ["runloft", "runloft-ubuntu-24.04-arm-8cpu", 0.0096],
    ["boat", "boat-small", 0.0003],
    ["boat", "boat", 0.0006],
    ["boat", "boat-large/debug", 0.0012],
    ["boat", "boat-xlarge", 0.2 / 60],
    ["groundbox", "groundbox-macos", 0.05],
    ["groundbox", "groundbox-windows", 0.014],
    ["groundbox", "groundbox-windows-2vcpu", 0.007],
    ["groundbox", "groundbox-windows-8vcpu", 0.026],
    ["groundbox", "groundbox-windows-16vcpu", 0.049],
    ["groundbox", "groundbox-arm", 0.006],
    ["groundbox", "groundbox-2vcpu-arm", 0.003],
    ["groundbox", "groundbox-8vcpu-ubuntu-2404-arm", 0.012],
    ["groundbox", "groundbox-16vcpu-arm", 0.024],
  ] as const)("%s %s costs $%d a minute", (provider, label, usd) => {
    expect(rate(provider, label)).toBeCloseTo(usd, 6);
  });

  test("labels that don't say their size have no price", () => {
    expect(rate("namespace", "namespace-profile-default")).toBeNull();
    expect(rate("runs-on", "2cpu-linux-x64")).toBeNull();
    expect(rate("ubicloud", "ubicloud-gpu")).toBeNull();
    expect(rate("github", "ubuntu-latest")).toBeNull();
  });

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
