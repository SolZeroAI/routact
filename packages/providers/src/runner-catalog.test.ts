import { describe, expect, test } from "vitest";
import { BASE_BOOK, BASE_PRICES, hasListPrices, labelRate, priceBook, rateName } from "./prices.ts";
import { runnerCatalog } from "./runner-catalog.ts";
import { RUNNER_TABLE_ROWS } from "./runner-table.ts";

describe("runnerCatalog", () => {
  test("lists GitHub's larger runners next to its standard ones", () => {
    const rows = runnerCatalog(BASE_BOOK, "github");
    expect(rows.map((row) => row.name)).toEqual([
      "Linux x64",
      "Linux Arm",
      "Windows",
      "Windows Arm",
      "macOS",
      "GPU",
    ]);
    const linux = rows[0]!.runners;
    expect(linux[1]).toMatchObject({
      name: "ubuntu-latest",
      size: { vcpus: 2, memoryGb: 8 },
      larger: false,
    });
    expect(linux.at(-1)).toMatchObject({
      name: null,
      size: { vcpus: 96, memoryGb: 384 },
      larger: true,
    });
    expect(rows.flatMap((row) => row.runners)).toHaveLength(32);
  });

  // GitHub's catalog lists rates rather than labels, so only its prices are checked.
  test("prices every runner it lists at the rate and size its label says", () => {
    for (const { id } of RUNNER_TABLE_ROWS)
      for (const row of runnerCatalog(BASE_BOOK, id))
        for (const runner of row.runners) {
          const what = `${id} ${runner.label}`;
          expect(runner.usd, what).toBeGreaterThan(0);
          expect(runner.size?.vcpus, what).toBeGreaterThan(0);

          if (hasListPrices(id))
            expect(labelRate(id, runner.label)?.vcpus, what).toBe(runner.size!.vcpus);
        }
  });

  test("sizes per-vCPU runners from the label and follows price rows", () => {
    const book = priceBook([
      ...BASE_PRICES,
      { provider: "depot", rate: "linux", usd: 0.004, from: "2026-11-15" },
    ]);

    const linux = runnerCatalog(book, "depot", Date.parse("2026-11-16"))[0]!.runners;
    expect(linux.map((runner) => runner.size?.vcpus)).toEqual([2, 4, 8, 16, 32, 64]);
    expect(linux[1]).toMatchObject({ label: "depot-ubuntu-24.04-4", usd: 0.016 });
  });

  test("lists nothing for a provider without list prices", () => {
    expect(runnerCatalog(BASE_BOOK, "namespace")).toEqual([]);
  });
});

test("names GitHub's larger runner rates by size", () => {
  expect(rateName("linux-arm-8-core")).toBe("Linux Arm 8-core");
  expect(rateName("windows-4-core-gpu")).toBe("Windows GPU 4-core");
  expect(rateName("linux-2-core")).toBe("ubuntu-latest");
});
