import { describe, expect, test } from "vitest";
import { type Breakdown, compactMoney, OTHER, toCardData, topSlices } from "./card-data";

const row = (key: string, minutes: number, extra = {}) => ({
  key,
  minutes,
  cost: minutes / 100,
  jobs: minutes,
  failures: 0,
  ...extra,
});

const breakdown = (rows: Breakdown["rows"], extra: Partial<Breakdown> = {}): Breakdown => ({
  total: { jobs: 100, minutes: 600, cost: 6, failures: 4 },
  rows,
  rest: null,
  ...extra,
});

describe("card data", () => {
  test("keeps the biggest slices and adds up the rest", () => {
    const slices = [row("a", 1), row("b", 5), row("c", 3), row(OTHER, 2), row("d", 0)];
    expect(topSlices(slices, 5).map((s) => s.key)).toEqual(["b", "c", "a", OTHER]);
    expect(topSlices(slices, 3)).toEqual([
      row("b", 5),
      row("c", 3),
      { key: OTHER, minutes: 3, cost: 0.03 },
    ]);
  });

  test("reads spend at a glance", () => {
    expect(compactMoney(3080)).toBe("$3.1K");
    expect(compactMoney(947.6)).toBe("$948");
    expect(compactMoney(0)).toBe("$0");
  });

  test("adds up days, keeps providers and drops unlabeled job types", () => {
    const data = toCardData(
      {
        os: breakdown([row("linux", 500), row("macos", 100)]),
        provider: breakdown(
          [
            row("github", 300, { perDay: { minutes: [100, 200] } }),
            row("machine", 300, { perDay: { minutes: [50, 250] } }),
          ],
          { days: ["2026-11-01", "2026-11-02"] },
        ),
        job_type: breakdown([row("unknown", 600)], { ai: true }),
        repository: breakdown([row("acme/web", 500)], {
          rest: { ...row("x", 100), rows: 3 },
        }),
      },
      { from: 0, to: 1 },
    );

    expect(data).toMatchObject({ from: 0, to: 1, minutes: 600, jobs: 100, passed: 0.96 });
    expect(data.daily).toEqual([
      { day: "2026-11-01", minutes: 150 },
      { day: "2026-11-02", minutes: 450 },
    ]);
    expect(data.providers.map((s) => [s.key, s.minutes])).toEqual([
      ["github", 300],
      ["machine", 300],
    ]);
    expect(data.jobTypes).toBeNull();
    expect(data.repos.map((s) => s.key)).toEqual(["acme/web", OTHER]);
  });
});
