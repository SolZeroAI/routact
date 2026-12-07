import { describe, expect, test } from "vitest";
import { BASE_PRICES, isRate, labelRate, listRate, priceBook, RATES } from "./prices.ts";

// These tests check which rate a label is priced at, never the price itself: prices change through
// price files and Admin › Prices without a code change, and the tests shouldn't need one either.

describe("labelRate", () => {
  test.each([
    ["blacksmith", "blacksmith-4vcpu-ubuntu-2404", "linux", 4],
    ["blacksmith", "blacksmith-2vcpu-ubuntu-2404-arm", "arm", 2],
    ["blacksmith", "blacksmith-8vcpu-windows-2025", "windows", 8],
    ["depot", "depot-ubuntu-24.04", "linux", 2],
    ["depot", "depot-ubuntu-24.04-arm-8", "arm", 8],
    ["depot", "depot-windows-2025", "windows", 2],
    ["depot", "depot-macos-15", "macos", 8],
    ["warpbuild", "warp-ubuntu-latest-x64-4x", "linux", 4],
    ["warpbuild", "warp-ubuntu-latest-arm64-2x", "arm", 2],
    ["warpbuild", "warp-macos-15-arm64-6x", "macos", 6],
    ["warpbuild", "warp-ubuntu-2604-arm64-12x-xfast", "xfast", 12],
    // New Ubicloud accounts run x64 on premium by default, whatever the label says.
    ["ubicloud", "ubicloud", "premium", 2],
    ["ubicloud", "ubicloud-standard-4", "premium", 4],
    ["ubicloud", "ubicloud-standard-8-arm", "standard", 8],
    ["runloft", "runloft-windows-2025", "windows", 2],
    ["runloft", "runloft-ubuntu-24.04-arm-8cpu", "arm", 8],
    ["boat", "boat", "boat", 4],
    ["boat", "boat-large/debug", "boat-large", 8],
    ["groundbox", "groundbox-macos", "macos", 12],
    ["groundbox", "groundbox-windows", "groundbox-windows-4vcpu", 4],
    ["groundbox", "groundbox-windows-16vcpu", "groundbox-windows-16vcpu", 16],
    ["groundbox", "groundbox-arm", "groundbox-4vcpu-arm", 4],
    ["groundbox", "groundbox-8vcpu-ubuntu-2404-arm", "groundbox-8vcpu-arm", 8],
  ] as const)("%s %s is priced at %s, %d vCPU", (provider, label, rate, vcpus) => {
    expect(labelRate(provider, label)).toEqual({ rate, vcpus });
  });

  test("labels that don't say their size have no rate", () => {
    expect(labelRate("namespace", "namespace-profile-default")).toBeNull();
    expect(labelRate("runs-on", "2cpu-linux-x64")).toBeNull();
    expect(labelRate("ubicloud", "ubicloud-gpu")).toBeNull();
    expect(labelRate("groundbox", "groundbox")).toBeNull();
  });
});

test("a per-vCPU rate is multiplied by the label's vCPUs, a per-runner rate isn't", () => {
  const book = priceBook([
    { provider: "depot", rate: "linux", usd: 0.001, from: "2026-01-01" },
    { provider: "boat", rate: "boat-large", usd: 0.01, from: "2026-01-01" },
  ]);

  expect(listRate(book, "depot", "depot-ubuntu-24.04-8")).toBeCloseTo(0.008, 6);
  expect(listRate(book, "boat", "boat-large")).toBeCloseTo(0.01, 6);
  expect(listRate(book, "depot", "depot-macos-15")).toBeNull();
});

describe("every provider", () => {
  const rates = Object.entries(RATES).flatMap(([provider, each]) =>
    Object.keys(each).map((rate) => `${provider} ${rate}`),
  );

  const priced = new Set(BASE_PRICES.map((row) => `${row.provider} ${row.rate}`));

  test("has a base price for each of its rates", () => {
    expect(rates.filter((rate) => !priced.has(rate))).toEqual([]);
  });

  test("prices only rates it has", () => {
    const unknown = BASE_PRICES.filter((row) => !isRate(row.provider, row.rate));
    expect(unknown.map((row) => `${row.provider} ${row.rate}`)).toEqual([]);
  });
});
