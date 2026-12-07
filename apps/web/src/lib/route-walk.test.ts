import { RouteWalk as RouteWalkSchema } from "@kinhin-relay/activity";
import { relayInputs } from "@kinhin-relay/runner-order";
import { describe, expect, test } from "vitest";
import { failureText, jobNames, walkLines, walkSummary, type RouteWalk } from "./route-walk.ts";

const walk = (rest: Partial<RouteWalk>): RouteWalk => ({
  step: "github",
  skipped: [],
  notInOrder: [],
  ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
  ...rest,
});

describe("walkSummary", () => {
  test("says nothing when the first step took the job", () => {
    expect(walkSummary(walk({ step: "machine" }))).toBeNull();
    // Leaving a provider out of the relay isn't news.
    expect(
      walkSummary(walk({ skipped: [{ key: "machine", reason: "not_configured" }], machine: [] })),
    ).toBeNull();
  });

  test("names what blocked a machine", () => {
    expect(
      walkSummary(
        walk({ skipped: [{ key: "machine", reason: "no_machine" }], machine: ["macOS", "ARM64"] }),
      ),
    ).toEqual({ text: "no idle machine with macOS, ARM64", tone: "fallback" });
    expect(walkSummary(walk({ skipped: [{ key: "machine", reason: "no_machine" }] }))).toEqual({
      text: "no idle machine",
      tone: "fallback",
    });
    expect(walkSummary(walk({ skipped: [{ key: "machine", reason: "public_repo" }] }))).toEqual({
      text: "public repo",
      tone: "info",
    });
  });

  test("names whose jobs the machines that fit only run (#242)", () => {
    const notShared = (machines: { machine: string; owner: string | null }[]) =>
      walk({ skipped: [{ key: "machine", reason: "machine_not_shared", notShared: machines }] });

    const one = notShared([{ machine: "atticus-mbp", owner: "Atticus" }]);
    expect(walkSummary(one)).toEqual({
      text: "atticus-mbp only runs Atticus's jobs",
      tone: "fallback",
    });
    expect(walkLines(one, "ubuntu-latest")[0]?.text).toBe("atticus-mbp only runs Atticus's jobs");

    const two = notShared([
      { machine: "atticus-mbp", owner: "Atticus" },
      { machine: "zach-mini", owner: null },
    ]);

    expect(walkSummary(two)?.text).toBe("2 machines only run their owners' jobs");
    expect(walkLines(two, "ubuntu-latest")[0]?.text).toBe(
      "atticus-mbp and zach-mini only run their owners' jobs",
    );
  });

  test("names the paused machines", () => {
    const paused = (names: string[]) =>
      walk({
        skipped: [{ key: "machine", reason: "machine_paused", paused: names }],
        machine: ["macOS", "ARM64"],
      });

    expect(walkSummary(paused(["atticus-mbp"]))).toEqual({
      text: "atticus-mbp is paused",
      tone: "fallback",
    });
    expect(walkSummary(paused(["a", "b"]))?.text).toBe("a and b are paused");
    expect(walkSummary(paused(["a", "b", "c"]))?.text).toBe("3 machines are paused");
    expect(walkLines(paused(["atticus-mbp"]), "ubuntu-latest")[0]?.text).toBe(
      "the only machine with macOS, ARM64, atticus-mbp, is paused",
    );
    expect(walkLines(paused(["a", "b"]), "ubuntu-latest")[0]?.text).toBe(
      "every machine with macOS, ARM64 is paused (a, b)",
    );
  });

  test("names the full machines and their slots", () => {
    const full = (machines: { machine: string; running: number; slots: number }[]) =>
      walk({ skipped: [{ key: "machine", reason: "machine_full", full: machines }] });

    const one = full([{ machine: "atticus-mbp", running: 2, slots: 2 }]);
    expect(walkSummary(one)).toEqual({
      text: "atticus-mbp is full (2 of 2 running)",
      tone: "fallback",
    });

    const two = full([
      { machine: "a", running: 2, slots: 2 },
      { machine: "b", running: 1, slots: 1 },
    ]);

    expect(walkSummary(two)?.text).toBe("2 machines are full");
    expect(walkLines(two, "ubuntu-latest")[0]?.text).toBe(
      "every machine that fits is full (a 2 of 2, b 1 of 1 running)",
    );
  });

  test("names GitHub's API limit when it kept machines out", () => {
    const limited = walk({ skipped: [{ key: "machine", reason: "github_rate_limited" }] });
    expect(walkSummary(limited)).toEqual({ text: "GitHub API limit reached", tone: "fallback" });
    expect(walkLines(limited, "ubuntu-latest")[0]?.text).toBe(
      "GitHub's API limit for this org was reached, so no machine could be checked",
    );
  });

  test("explains a hosted provider step that couldn't take the job", () => {
    const depot = walk({
      skipped: [{ key: "depot", reason: "not_provider_label" }],
      depot: ["ubuntu-latest"],
    });

    expect(walkSummary(depot)).toEqual({ text: "not a Depot label", tone: "fallback" });
    expect(walkLines(depot, "ubuntu-latest")[0]?.text).toBe(
      "depot takes a Depot label such as depot-ubuntu-24.04, not ubuntu-latest",
    );

    // Walks kept before other providers name the Blacksmith-only reason.
    const bad = RouteWalkSchema.parse({
      ...walk({ blacksmith: ["ubuntu-latest"] }),
      skipped: [{ key: "blacksmith", reason: "not_blacksmith_label" }],
    });

    expect(walkSummary(bad)).toEqual({ text: "not a Blacksmith label", tone: "fallback" });
    expect(walkLines(bad, "ubuntu-latest")[0]?.text).toBe(
      "blacksmith takes a Blacksmith label such as blacksmith-4vcpu-ubuntu-2404, not ubuntu-latest",
    );

    const two = walk({
      skipped: [{ key: "blacksmith", reason: "too_many_labels" }],
      blacksmith: ["blacksmith-2vcpu-ubuntu-2404", "blacksmith-4vcpu-ubuntu-2404"],
    });

    expect(walkSummary(two)?.text).toBe("blacksmith takes one label");
    expect(walkLines(two, "ubuntu-latest")[0]?.text).toBe(
      "blacksmith takes one label, not blacksmith-2vcpu-ubuntu-2404, blacksmith-4vcpu-ubuntu-2404",
    );
  });

  test("explains a GitHub step past its minutes limit", () => {
    const minutes = {
      account: "acme",
      usedMinutes: 1640,
      quotaMinutes: 2000,
      percent: 80,
      burnRatePerHour: 30,
    };

    const limited = walk({
      step: "machine",
      skipped: [{ key: "github", reason: "minutes_limit", minutes }],
    });

    expect(walkSummary(limited)).toEqual({
      text: "acme at 82% of GitHub minutes",
      tone: "fallback",
    });
    expect(walkLines(limited, "rr-0123456789ab")[0]?.text).toBe(
      "acme has used 1,640 of 2,000 included minutes (82%), past the 80% limit",
    );

    const runway = walk({
      step: "machine",
      skipped: [
        {
          key: "github",
          reason: "minutes_runway",
          minutes: { ...minutes, usedMinutes: 1400, burnRatePerHour: 400 },
        },
      ],
    });

    expect(walkLines(runway, "rr-0123456789ab")[0]?.text).toBe(
      "acme has used 1,400 of 2,000 included minutes (70%); at 400 min/hour it could run out before billing catches up",
    );
  });

  test("never hides a provider the order leaves out", () => {
    expect(walkSummary(walk({ step: "machine", notInOrder: ["github"] }))).toEqual({
      text: "github is set but not in your order",
      tone: "info",
    });
    expect(
      walkSummary(walk({ step: "machine", notInOrder: ["github"], ownOrder: true }))?.text,
    ).toBe("github is set but not in this repo's order");
  });
});

test("walkLines walks the order, then the providers outside it when nothing ran", () => {
  expect(
    walkLines(
      walk({
        step: "machine",
        skipped: [{ key: "github", reason: "not_configured" }],
        notInOrder: [],
        github: [],
      }),
      "studio",
    ),
  ).toEqual([
    { position: 1, key: "github", state: "skipped", text: "the relay doesn't set github" },
    { position: 2, key: "machine", state: "ran", text: "on studio" },
  ]);
  expect(
    walkLines(
      walk({
        step: null,
        skipped: [{ key: "machine", reason: "no_machine" }],
        notInOrder: ["github"],
        machine: ["Windows"],
      }),
      null,
    ),
  ).toEqual([
    {
      position: 1,
      key: "machine",
      state: "skipped",
      text: "no machine with Windows was online and idle",
    },
    { position: null, key: "github", state: "not_tried", text: "not in your runner order" },
  ]);
  expect(
    walkLines(walk({ step: null, notInOrder: ["machine"], ownOrder: true }), null)[0],
  ).toMatchObject({ text: "not in this repo's own runner order" });
  // Once a runner took it, the providers outside the order are left out.
  expect(
    walkLines(walk({ step: "github", notInOrder: ["machine", "depot"] }), "ubuntu-latest"),
  ).toEqual([{ position: 1, key: "github", state: "ran", text: "on ubuntu-latest" }]);
});

test("failureText drops the prefix GitHub shows", () => {
  expect(
    failureText(
      "No runner available: public repos never run on self-hosted machines; `github` isn't set on this relay.",
    ),
  ).toBe("public repos never run on self-hosted machines; github isn't set on this relay");
});

describe("jobNames", () => {
  test("reads as a phrase", () => {
    expect(jobNames([])).toBeNull();
    expect(jobNames(["build"])).toBe("build");
    expect(jobNames(["build", "test"])).toBe("build and test");
    expect(jobNames(["build", "test", "deploy"])).toBe("build, test and deploy");
    expect(jobNames(["a", "b", "c", "d", "e"])).toBe("a, b and 3 more");
  });
});
