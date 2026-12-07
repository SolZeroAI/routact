import { machineRunnerName } from "@kinhin-relay/machine-protocol";
import {
  relayInputs,
  type RunnerKey,
  type RunnerOrder,
  runnerOrderSchema,
} from "@kinhin-relay/runner-order";
import type { AccountUsage } from "../providers/minutes/actions-billing.ts";
import type { MinutesUsage } from "./minutes-rule.ts";
import { describe, expect, test, vi } from "vitest";
import {
  admits,
  canClaim,
  mayReroute,
  chooseAndHold,
  chooseMachine,
  decideRoute,
  noRunnerPage,
  noRunnerReason,
  retryOrder,
  holdsMachine,
  jobContext,
  hasLabels,
  lastPicked,
  machineLabels,
  needsOwnerAccess,
  newRouteId,
  parseLabels,
  pausedMatches,
  ROUTE_HOLD_MS,
  routeIdFromLabels,
  routeLabel,
  takeHold,
  type MachineHold,
  notSharedText,
  fullMachines,
  fullText,
  heldSlots,
  unavailableMachines,
  type Route,
  fits,
  machineCpus,
  runsIsolated,
  placeNow,
  waitingDecision,
  waitingLine,
  waitsForMachine,
  ROUTE_TTL_MS,
} from "./routing.ts";

const route: Route = {
  id: "0123456789ab",
  machineId: "m1",
  machineName: "Atticus's MacBook",
  installationId: 7,
  repo: "kinhin-relay/kinhin-relay-ci-tests",
  repositoryId: 100,
  runId: 9,
  createdAt: 1_000,
  state: "reserved",
};

describe("route labels", () => {
  test("a new route's label reads back as its id", () => {
    const id = newRouteId();
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(routeIdFromLabels(["self-hosted", routeLabel(id)])).toBe(id);
  });

  test("ignores case, and anything that isn't a route label, including rr-test", () => {
    expect(routeIdFromLabels(["RR-0123456789AB"])).toBe("0123456789ab");
    expect(routeIdFromLabels(["rr-test", "kinhin-relay", "ubuntu-latest", "rr-0123"])).toBeNull();
  });
});

describe("chooseMachine", () => {
  const machine = (
    id: string,
    online: boolean,
    state: "idle" | "busy" | null,
    labels = ["self-hosted", "macOS", "ARM64"],
  ) => ({ id, name: id, online, state, labels });

  test("never picks a paused machine", () => {
    const paused = { ...machine("paused", true, "idle"), paused: true };
    expect(chooseMachine([paused], new Map())).toBeNull();
    expect(chooseMachine([paused, machine("free", true, "idle")], new Map())?.id).toBe("free");
  });

  test("picks an online, idle machine no route holds", () => {
    const picked = chooseMachine(
      [
        machine("offline", false, null),
        machine("busy", true, "busy"),
        machine("held", true, "idle"),
        machine("free", true, "idle"),
      ],
      new Map([["held", 1]]),
    );

    expect(picked?.id).toBe("free");
  });

  test("returns null when no machine is free", () => {
    expect(chooseMachine([machine("busy", true, "busy")], new Map())).toBeNull();
    expect(chooseMachine([machine("held", true, "idle")], new Map([["held", 1]]))).toBeNull();
    expect(chooseMachine([], new Map())).toBeNull();
  });

  test("prefers a machine never picked, then the least recently picked", () => {
    const candidates = [
      machine("a", true, "idle"),
      machine("b", true, "idle"),
      machine("c", true, "idle"),
    ];

    const picked = new Map([
      ["a", 3_000],
      ["b", 1_000],
    ]);

    expect(chooseMachine(candidates, new Map(), picked)?.id).toBe("c");
    expect(chooseMachine(candidates.slice(0, 2), new Map(), picked)?.id).toBe("b");
  });

  test("skips held, busy and offline machines even when picked longest ago", () => {
    const picked = new Map([
      ["held", 1],
      ["busy", 1],
      ["offline", 1],
      ["free", 5_000],
    ]);

    const candidates = [
      machine("held", true, "idle"),
      machine("busy", true, "busy"),
      machine("offline", false, null),
      machine("free", true, "idle"),
    ];

    expect(chooseMachine(candidates, new Map([["held", 1]]), picked)?.id).toBe("free");
  });

  test("ties keep the candidates' order", () => {
    const candidates = [machine("a", true, "idle"), machine("b", true, "idle")];
    expect(chooseMachine(candidates, new Map())?.id).toBe("a");

    const picked = new Map([
      ["a", 2_000],
      ["b", 2_000],
    ]);

    expect(chooseMachine(candidates, new Map(), picked)?.id).toBe("a");
  });

  test("only machines with every wanted label, before the least recently picked", () => {
    const candidates = [
      machine("linux", true, "idle", machineLabels({ os: "linux", arch: "x64" })),
      machine("mac", true, "idle", machineLabels({ os: "macos", arch: "arm64" })),
      machine("mac-busy", true, "busy", machineLabels({ os: "macos", arch: "arm64" })),
    ];

    // The Linux box was never picked, so it would win without labels.
    const picked = new Map([["mac", 5_000]]);
    expect(chooseMachine(candidates, new Map(), picked)?.id).toBe("linux");
    expect(chooseMachine(candidates, new Map(), picked, ["self-hosted"])?.id).toBe("linux");
    expect(chooseMachine(candidates, new Map(), picked, ["macOS", "ARM64"])?.id).toBe("mac");
    expect(chooseMachine(candidates, new Map(), picked, ["linux", "x64"])?.id).toBe("linux");
    // A free machine without every label is never picked.
    expect(chooseMachine(candidates, new Map(), picked, ["macOS", "X64"])).toBeNull();
    expect(chooseMachine(candidates, new Map([["mac", 1]]), picked, ["macOS"])).toBeNull();
  });
});

describe("machine slots (#179)", () => {
  const machine = (id: string, slots: number, running: number, online = true) => ({
    id,
    name: id,
    online,
    state: (running > 0 ? "busy" : "idle") as "idle" | "busy",
    slots,
    running,
    labels: ["self-hosted"],
  });

  test("a busy machine with a free slot is still picked", () => {
    expect(chooseMachine([machine("m", 2, 1)], new Map())?.id).toBe("m");
  });

  test("this Router's held routes count against the slots", () => {
    expect(chooseMachine([machine("m", 2, 1)], new Map([["m", 1]]))).toBeNull();
    expect(chooseMachine([machine("m", 3, 1)], new Map([["m", 1]]))?.id).toBe("m");
    expect(chooseMachine([machine("m", 2, 0)], new Map([["m", 2]]))).toBeNull();
  });

  test("partly full machines keep least-recently-picked order", () => {
    const candidates = [machine("a", 2, 1), machine("b", 2, 2), machine("c", 4, 3)];

    const picked = new Map([
      ["a", 5_000],
      ["c", 1_000],
    ]);

    expect(chooseMachine(candidates, new Map(), picked)?.id).toBe("c");
    expect(chooseMachine(candidates, new Map([["c", 1]]), picked)?.id).toBe("a");
  });

  test("heldSlots counts each machine's live routes", () => {
    const at = 1_000;

    const routes: Route[] = [
      { ...route, id: "a", createdAt: at },
      { ...route, id: "b", createdAt: at },
      { ...route, id: "c", createdAt: at, state: "done" },
      { ...route, id: "d", machineId: "m2", createdAt: at },
    ];

    expect(heldSlots(routes, at + 1)).toEqual(
      new Map([
        ["m1", 2],
        ["m2", 1],
      ]),
    );
    expect(heldSlots(routes, at + ROUTE_HOLD_MS).size).toBe(0);
  });

  test("fullMachines names every online machine that fits when all are full", () => {
    const candidates = [machine("mbp", 2, 2), machine("mini", 1, 0), machine("off", 2, 0, false)];
    expect(fullMachines(candidates, new Map([["mini", 1]]))).toEqual([
      { machine: "mbp", running: 2, slots: 2 },
      { machine: "mini", running: 1, slots: 1 },
    ]);
    // One with a free slot means it isn't full (chooseMachine would have picked it).
    expect(fullMachines(candidates, new Map())).toBeNull();
    // Only offline machines fit: that's no_machine, not full.
    expect(fullMachines([machine("off", 2, 0, false)], new Map())).toBeNull();
    // A machine another workspace filled (its MachineLink refused) reads as all slots in use.
    expect(fullMachines([machine("m", 2, 0)], new Map([["m", Infinity]]))).toEqual([
      { machine: "m", running: 2, slots: 2 },
    ]);
  });

  test("fullMachines leaves out paused, unshared and unlabelled machines", () => {
    const candidates = [
      machine("mbp", 1, 1),
      { ...machine("paused", 1, 0), paused: true },
      { ...machine("mine", 1, 0), sharing: "only_me" as const, ownerGithubId: 9 },
      { ...machine("linux", 1, 0), labels: ["self-hosted", "Linux"] },
    ];

    expect(fullMachines(candidates, new Map(), ["self-hosted"])).toEqual(null);
    expect(fullMachines(candidates.slice(0, 3), new Map())).toEqual([
      { machine: "mbp", running: 1, slots: 1 },
    ]);
  });

  test("the reason text", () => {
    expect(fullText([{ machine: "atticus-mbp", running: 2, slots: 2 }])).toBe(
      "atticus-mbp is full (2 of 2 running)",
    );
    expect(
      fullText([
        { machine: "a", running: 2, slots: 2 },
        { machine: "b", running: 1, slots: 1 },
      ]),
    ).toBe("every machine that fits is full (a 2 of 2, b 1 of 1 running)");
  });
});

describe("machine labels", () => {
  test("are GitHub's self-hosted defaults from the stored os and arch", () => {
    expect(machineLabels({ os: "macos", arch: "arm64" })).toEqual([
      "self-hosted",
      "macOS",
      "ARM64",
    ]);
    expect(machineLabels({ os: "linux", arch: "x64" })).toEqual(["self-hosted", "Linux", "X64"]);
    expect(machineLabels({ os: "windows", arch: "arm" })).toEqual([
      "self-hosted",
      "Windows",
      "ARM",
    ]);
    expect(machineLabels({ os: null, arch: null })).toEqual(["self-hosted"]);
  });

  test("match when the machine has every wanted label, ignoring case", () => {
    const mac = machineLabels({ os: "macos", arch: "arm64" });
    expect(hasLabels(mac, ["self-hosted", "macOS", "ARM64"])).toBe(true);
    expect(hasLabels(mac, ["macos", "arm64"])).toBe(true);
    expect(hasLabels(mac, ["SELF-HOSTED"])).toBe(true);
    expect(hasLabels(mac, ["macOS", "X64"])).toBe(false);
    expect(hasLabels(mac, ["linux"])).toBe(false);
    expect(hasLabels(mac, ["gpu"])).toBe(false);
  });

  test("self-hosted matches every machine", () => {
    for (const os of ["linux", "macos", "windows", null])
      expect(hasLabels(machineLabels({ os, arch: "x64" }), ["self-hosted"])).toBe(true);
  });

  test("relay inputs are comma-separated, trimmed, empties dropped", () => {
    expect(parseLabels("self-hosted, macOS ,ARM64")).toEqual(["self-hosted", "macOS", "ARM64"]);
    expect(parseLabels(" macOS,, ,ARM64, ")).toEqual(["macOS", "ARM64"]);
    expect(parseLabels("")).toEqual([]);
    expect(parseLabels("  ")).toEqual([]);
    expect(parseLabels(undefined)).toEqual([]);
  });
});

test("lastPicked keeps each machine's newest route", () => {
  const picked = lastPicked([
    { ...route, machineId: "m1", createdAt: 1_000 },
    { ...route, machineId: "m1", createdAt: 3_000 },
    { ...route, machineId: "m2", createdAt: 2_000 },
    { ...route, machineId: "m1", createdAt: 2_500 },
  ]);

  expect(picked).toEqual(
    new Map([
      ["m1", 3_000],
      ["m2", 2_000],
    ]),
  );
});

test("a route holds its machine until the job starts or the hold lapses", () => {
  expect(holdsMachine(route, 1_000)).toBe(true);
  expect(holdsMachine({ ...route, state: "dispatched" }, 1_000)).toBe(true);
  expect(holdsMachine({ ...route, state: "done" }, 1_000)).toBe(false);
  expect(holdsMachine(route, 1_000 + ROUTE_HOLD_MS)).toBe(false);
});

describe("a machine with a VM as a second place for jobs", () => {
  const mac = {
    id: "m1",
    name: "mac",
    online: true,
    state: "idle" as const,
    labels: ["self-hosted", "macOS", "ARM64"],
    isolatedLabels: ["self-hosted", "Linux", "ARM64"],
  };

  test("fits a job that either place has the labels for", () => {
    expect(fits(mac, ["Linux"])).toBe(true);
    expect(fits(mac, ["macOS"])).toBe(true);
    expect(fits(mac, ["Windows"])).toBe(false);
    expect(fits({ labels: mac.labels }, ["Linux"])).toBe(false);
    expect(chooseMachine([mac], new Map(), new Map(), ["self-hosted", "linux"])).toBe(mac);
  });

  test("with cpus, the place must have at least that many, and unknown counts as enough", () => {
    const sized = { ...mac, cpus: 12, isolatedCpus: 4 };
    expect(fits(sized, { labels: ["Linux"], cpus: 4 })).toBe(true);
    expect(fits(sized, { labels: ["Linux"], cpus: 8 })).toBe(false);
    expect(fits(sized, { labels: ["self-hosted"], cpus: 8 })).toBe(true);
    expect(runsIsolated(sized, { labels: ["self-hosted"], cpus: 8 }, ["ubuntu-latest"])).toBe(
      false,
    );
    expect(fits({ ...mac, cpus: null }, { labels: ["macOS"], cpus: 64 })).toBe(true);
    expect(chooseMachine([sized], new Map(), new Map(), { labels: ["Linux"], cpus: 8 })).toBeNull();
  });

  test("machineCpus: the machine's cores, or its VM's size where jobs run in VMs", () => {
    expect(machineCpus({ cpuCores: 12, vmCpus: 4, isolatedOs: "linux" })).toEqual({
      cpus: 12,
      isolatedCpus: 4,
    });
    expect(machineCpus({ cpuCores: 16, vmCpus: 4, isolatedOs: null })).toEqual({ cpus: 4 });
    expect(machineCpus({ cpuCores: 16, vmCpus: null, isolatedOs: null })).toEqual({ cpus: 16 });
  });

  test("runs a job in the place that has its labels", () => {
    expect(runsIsolated(mac, ["Linux"], [])).toBe(true);
    expect(runsIsolated(mac, ["macOS"], ["ubuntu-latest"])).toBe(false);
    expect(runsIsolated({ labels: mac.labels }, ["self-hosted"], ["ubuntu-latest"])).toBe(false);
  });

  test("a job routed to the VM is never sent to the machine itself", () => {
    const both = { os: "macos", isolated: { os: "linux" } };
    expect(placeNow({ os: "linux", isolated: true }, both)).toBe("vm");
    // Reconnected without the VM, or as a machine that is all VM and says so as its own OS.
    expect(placeNow({ os: "linux", isolated: true }, { os: "macos" })).toBeNull();
    expect(placeNow({ os: "linux", isolated: true }, { os: "linux" })).toBeNull();
    // A route from before routes said their OS still never falls back to the machine.
    expect(placeNow({ isolated: true }, { os: "macos" })).toBeNull();
  });

  test("a job routed to the machine itself follows its OS when the machine reconnects", () => {
    const both = { os: "macos", isolated: { os: "linux" } };
    expect(placeNow({ os: "macos" }, both)).toBe("host");
    // It was all VM (reporting Linux) when the job was routed, and now offers both.
    expect(placeNow({ os: "linux" }, both)).toBe("vm");
    expect(placeNow({ os: "linux" }, { os: "macos" })).toBeNull();
    expect(placeNow({ os: "macos" }, { os: "linux" })).toBeNull();
    // A runner added from GitHub, or a route from before routes said their OS.
    expect(placeNow({}, { os: "macos" })).toBe("host");
  });

  test("lets the GitHub fallback decide when both places fit", () => {
    expect(runsIsolated(mac, ["self-hosted"], ["ubuntu-latest"])).toBe(true);
    expect(runsIsolated(mac, ["self-hosted", "ARM64"], ["Ubuntu-24.04"])).toBe(true);
    expect(runsIsolated(mac, ["self-hosted"], ["macos-15"])).toBe(false);
    expect(runsIsolated(mac, ["self-hosted"], [])).toBe(false);
  });

  test("counts as paused or full through either place", () => {
    expect(pausedMatches([{ ...mac, paused: true }], ["Linux"])).toEqual(["mac"]);
    expect(fullMachines([{ ...mac, state: "busy" as const }], new Map(), ["Linux"])).toEqual([
      { machine: "mac", running: 1, slots: 1 },
    ]);
  });
});

describe("canClaim", () => {
  const job = { jobId: 42, repositoryId: 100, runId: 9 };

  test("only a job from the route's repo and run", () => {
    expect(canClaim(route, job)).toBe(true);
    expect(canClaim(route, { ...job, repositoryId: 101 })).toBe(false);
    expect(canClaim(route, { ...job, runId: 10 })).toBe(false);
  });

  test("once claimed, only by the same job again", () => {
    const claimed = { ...route, jobId: 42, state: "dispatched" as const };
    expect(canClaim(claimed, job)).toBe(true);
    expect(canClaim(claimed, { ...job, jobId: 43 })).toBe(false);
  });
});

describe("mayReroute", () => {
  const rerun = {
    routeId: route.id,
    jobId: 50,
    repositoryId: 100,
    runId: 9,
    runAttempt: 2,
    pickedAttempt: 1,
  };

  const done = { ...route, jobId: 42, state: "done" as const };

  test("a later attempt of the same run takes the route again, or makes it once expired", () => {
    expect(mayReroute(done, rerun)).toBe(true);
    expect(mayReroute(undefined, rerun)).toBe(true);
    expect(mayReroute({ ...done, runAttempt: 2, jobId: 51 }, { ...rerun, runAttempt: 3 })).toBe(
      true,
    );
  });

  test("never another repo or run, an added runner, or a job of the same attempt", () => {
    expect(mayReroute({ ...done, repositoryId: 101 }, rerun)).toBe(false);
    expect(mayReroute({ ...done, runId: 10 }, rerun)).toBe(false);
    expect(mayReroute({ ...done, routingLabel: "rr-runner-0a1b2c3d" }, rerun)).toBe(false);
    expect(mayReroute(done, { ...rerun, runAttempt: 1 })).toBe(false);
    // Another job of attempt 2 got there first.
    expect(mayReroute({ ...done, runAttempt: 2, jobId: 51 }, rerun)).toBe(false);
  });
});

test("runner names start with the machine's name and stay valid", () => {
  expect(machineRunnerName("Atticus's MacBook Pro", "0123456789ab")).toBe(
    "Atticus-s-MacBook-Pro-0123456789ab",
  );
  expect(machineRunnerName("  !!  ", "0123456789ab")).toBe("machine-0123456789ab");
  // A re-run's runner names its attempt, ahead of the route id the CLI checks for.
  expect(machineRunnerName("mini", "0123456789ab", 2)).toBe("mini-2-0123456789ab");
  expect(machineRunnerName("mini", "0123456789ab", 1)).toBe("mini-0123456789ab");
  expect(machineRunnerName("x".repeat(100), "0123456789ab")).toHaveLength(53);
});

describe("jobContext", () => {
  const github = (entries: [string, unknown][]) => ({
    github: { t: 2, d: entries.map(([k, v]) => ({ k, v })) },
  });

  test("reads the run's commit, for a branch evaluation's push run", () => {
    const of = (sha: unknown) =>
      jobContext(
        github([
          ["repository", "a/b"],
          ["run_id", "5"],
          ["sha", sha],
        ]),
      )?.sha;

    expect(of("0123456789ABCDEF0123456789abcdef01234567")).toBe(
      "0123456789abcdef0123456789abcdef01234567",
    );
    expect(of("abc")).toBeUndefined();
    expect(of(7)).toBeUndefined();
  });

  test("reads the repo and run id from the job's github context", () => {
    expect(
      jobContext(
        github([
          ["repository", "kinhin-relay/kinhin-relay-ci-tests"],
          ["run_id", "41902043823"],
          ["run_attempt", "2"],
          ["workflow", "Kinhin Relay dev"],
          ["event_name", "workflow_dispatch"],
        ]),
      ),
    ).toEqual({
      repo: "kinhin-relay/kinhin-relay-ci-tests",
      runId: 41902043823,
      runAttempt: 2,
      workflow: "Kinhin Relay dev",
      workflowPath: null,
      ...relayInputs({ machine: [], github: [] }),
      startedBy: null,
      triggeredBy: null,
    });
    expect(
      jobContext(
        github([
          ["repository", { s: "a/b" }],
          ["run_id", { t: 4, n: 5 }],
        ]),
      ),
    ).toEqual({
      repo: "a/b",
      runId: 5,
      runAttempt: 1,
      workflow: null,
      workflowPath: null,
      ...relayInputs({ machine: [], github: [] }),
      startedBy: null,
      triggeredBy: null,
    });
  });

  test("reads the workflow file from workflow_ref", () => {
    const context = jobContext(
      github([
        ["repository", "acme/app"],
        ["run_id", "5"],
        ["workflow_ref", "acme/app/.github/workflows/ci.yml@refs/pull/12/merge"],
      ]),
    );

    expect(context?.workflowPath).toBe(".github/workflows/ci.yml");
  });

  test("tells a run on the default branch from a branch or pull request run", () => {
    const on = (ref: string, defaultBranch?: string) =>
      jobContext(
        github([
          ["repository", "a/b"],
          ["run_id", "5"],
          ["ref", ref],
          ...(defaultBranch
            ? [
                [
                  "event",
                  {
                    t: 2,
                    d: [
                      {
                        k: "repository",
                        v: { t: 2, d: [{ k: "default_branch", v: defaultBranch }] },
                      },
                    ],
                  },
                ] as [string, unknown],
              ]
            : []),
        ]),
      )?.onDefaultBranch ?? false;

    expect(on("refs/heads/main", "main")).toBe(true);
    expect(on("refs/heads/feature", "main")).toBe(false);
    expect(on("refs/pull/12/merge", "main")).toBe(false);
    expect(on("refs/heads/main")).toBe(false);
  });

  test("reads who started the run and this attempt", () => {
    const run = (extra: [string, unknown][]) =>
      jobContext(github([["repository", "a/b"], ["run_id", "5"], ...extra]));

    // A first attempt: the triggering actor is the actor, so it shares the id.
    expect(
      run([
        ["actor", "atticoos"],
        ["actor_id", "656630"],
        ["triggering_actor", "Atticoos"],
      ]),
    ).toMatchObject({
      startedBy: { id: 656630, login: "atticoos" },
      triggeredBy: { id: 656630, login: "Atticoos" },
    });
    // A re-run by someone else: the context has only their login.
    expect(
      run([
        ["actor", "atticoos"],
        ["actor_id", "656630"],
        ["triggering_actor", "dependabot[bot]"],
      ]),
    ).toMatchObject({
      startedBy: { id: 656630, login: "atticoos" },
      triggeredBy: { id: null, login: "dependabot[bot]" },
    });
    // No triggering_actor reads as the actor; no actor_id keeps the login.
    expect(run([["actor", "zach"]])).toMatchObject({
      startedBy: { id: null, login: "zach" },
      triggeredBy: { id: null, login: "zach" },
    });
  });

  // From a claimed relay job (relay v1.0.0-beta.2, kinhin-relay-ci-tests run 42078905012): the
  // `inputs` entry exactly as logged. The `github` context is cut down to what we read, because
  // the real one carries the job's token.
  const claimed = {
    github: {
      t: 2,
      d: [
        { k: "repository", v: "kinhin-relay/kinhin-relay-ci-tests" },
        { k: "run_id", v: "42078905012" },
      ],
    },
    inputs: {
      d: [
        { k: "machine", v: "self-hosted" },
        { k: "github", v: "ubuntu-latest" },
      ],
      t: 2,
    },
  };

  test("reads the relay's machine and github inputs", () => {
    expect(jobContext(claimed)).toEqual({
      repo: "kinhin-relay/kinhin-relay-ci-tests",
      runId: 42078905012,
      runAttempt: 1,
      workflow: null,
      workflowPath: null,
      ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
      startedBy: null,
      triggeredBy: null,
    });
  });

  test("reads the relay's blacksmith input", () => {
    const inputs = { t: 2, d: [{ k: "blacksmith", v: " blacksmith-2vcpu-ubuntu-2404 " }] };
    expect(jobContext({ ...claimed, inputs })).toMatchObject({
      machine: [],
      github: [],
      blacksmith: ["blacksmith-2vcpu-ubuntu-2404"],
    });
  });

  test("an empty machine input means no machine labels", () => {
    const inputs = {
      t: 2,
      d: [
        { k: "machine", v: "" },
        { k: "github", v: "ubuntu-latest" },
      ],
    };

    expect(jobContext({ ...claimed, inputs })?.machine).toEqual([]);
    expect(jobContext({ ...claimed, inputs: { t: 2, d: [] } })?.machine).toEqual([]);
  });

  test("reads the relay's os, arch and cpus, dropping values it can't mean", () => {
    const inputs = {
      t: 2,
      d: [
        { k: "os", v: " macOS " },
        { k: "arch", v: "ARM64" },
        { k: "cpus", v: { n: 8 } },
      ],
    };

    expect(jobContext({ ...claimed, inputs })?.shape).toEqual({
      os: "macos",
      arch: "arm64",
      cpus: 8,
    });

    const bad = {
      t: 2,
      d: [
        { k: "os", v: "beos" },
        { k: "arch", v: "" },
        { k: "cpus", v: 0 },
      ],
    };

    expect(jobContext({ ...claimed, inputs: bad })?.shape).toBeUndefined();
    expect(jobContext({ ...claimed, inputs: { t: 2, d: [{ k: "cpus", v: "4" }] } })?.shape).toEqual(
      { cpus: 4 },
    );
  });

  test("returns null when either is missing", () => {
    expect(jobContext(undefined)).toBeNull();
    expect(jobContext({})).toBeNull();
    expect(jobContext(github([["repository", "a/b"]]))).toBeNull();
    expect(jobContext(github([["run_id", "5"]]))).toBeNull();
  });
});

describe("decideRoute", () => {
  const machineFirst: RunnerOrder = { steps: [{ key: "machine" }, { key: "github" }] };
  const githubFirst: RunnerOrder = { steps: [{ key: "github" }, { key: "machine" }] };

  const both = {
    ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
    private: true,
  };

  const free = async () => "rr-0123456789ab";
  const none = async () => null;

  test("machine first: a free machine answers", async () => {
    expect(await decideRoute(machineFirst, both, free)).toEqual({
      runner: "rr-0123456789ab",
      step: "machine",
      skipped: [],
      notInOrder: [],
    });
  });

  test("machine first: no free machine falls to github", async () => {
    expect(await decideRoute(machineFirst, both, none)).toEqual({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "machine", reason: "no_machine" }],
      notInOrder: [],
    });
  });

  test("personal runners, then GitHub, then shared runners: each step picks only its kind", async () => {
    const split: RunnerOrder = {
      steps: [
        { key: "machine", runners: "personal" },
        { key: "github" },
        { key: "machine", runners: "shared" },
      ],
    };

    const limited = { ...both, github: [] };

    const pick = vi.fn(async (_ignoreHealth?: boolean, runners?: string) =>
      runners === "shared" ? "rr-0123456789ab" : null,
    );

    expect(await decideRoute(split, limited, pick)).toEqual({
      runner: "rr-0123456789ab",
      step: "machine",
      skipped: [
        { key: "machine", runners: "personal", reason: "no_machine" },
        { key: "github", reason: "not_configured" },
      ],
      notInOrder: [],
    });
    expect(pick.mock.calls.map((call) => call[1])).toEqual(["personal", "shared"]);
  });

  test("a step for shared runners only never asks for personal ones", async () => {
    const pick = vi.fn(none);

    const decision = await decideRoute(
      { steps: [{ key: "machine", runners: "shared" }, { key: "github" }] },
      both,
      pick,
    );

    expect(decision).toMatchObject({ step: "github" });
    expect(pick).toHaveBeenCalledWith(false, "shared");
  });

  test("a narrowed step names its runners when nothing fits", async () => {
    const decision = await decideRoute(
      { steps: [{ key: "machine", runners: "personal" }] },
      both,
      none,
    );

    expect(decision.runner === null && decision.reason).toContain(
      "no personal runner is online and idle",
    );
  });

  test("machine first: GitHub's API limit falls to github and says why", async () => {
    expect(await decideRoute(machineFirst, both, async () => ({ rateLimited: true }))).toEqual({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "machine", reason: "github_rate_limited" }],
      notInOrder: [],
    });
  });

  test("github first: github answers without looking at machines", async () => {
    const pick = vi.fn(free);
    expect(await decideRoute(githubFirst, both, pick)).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
    });
    expect(pick).not.toHaveBeenCalled();
  });

  test("a step the job didn't configure is skipped", async () => {
    expect(await decideRoute(githubFirst, { ...both, github: [] }, free)).toEqual({
      runner: "rr-0123456789ab",
      step: "machine",
      skipped: [{ key: "github", reason: "not_configured" }],
      notInOrder: [],
    });
  });

  test("a provider the order leaves out is never picked", async () => {
    const pick = vi.fn(free);

    const decision = await decideRoute(
      { steps: [{ key: "github" }] },
      { ...both, github: [] },
      pick,
    );

    expect(pick).not.toHaveBeenCalled();
    expect(decision).toMatchObject({ runner: null, notInOrder: ["machine"] });
    expect(decision.runner === null && decision.reason).toBe(
      "No runner available: `github` isn't set on this relay.",
    );
  });

  test("nothing fits: the reached limit leads and repeats drop", () => {
    const reason = noRunnerReason(
      { ...both, github: ["auto"], blacksmith: ["blacksmith-4vcpu-ubuntu-2404"] },
      [
        { key: "machine", reason: "public_repo" },
        {
          key: "blacksmith",
          reason: "minutes_limit",
          minutes: {
            account: "acme",
            usedMinutes: 3153,
            quotaMinutes: 3000,
            percent: 90,
            burnRatePerHour: null,
          },
        },
        { key: "github", reason: "no_size", vcpus: 4 },
        { key: "github", reason: "no_size", vcpus: 4 },
      ],
    );

    expect(reason).toBe(
      "No runner available: acme has used 3,153 of its 3,000 free Blacksmith minutes (105%), past the 90% limit; " +
        "public repos never run on self-hosted machines; GitHub-hosted has no runner with 4 vCPU or more.",
    );
  });

  test("a provider the relay doesn't set comes after every other reason", () => {
    expect(
      noRunnerReason({ ...both, machine: [], github: ["auto"] }, [
        { key: "machine", reason: "not_configured" },
        { key: "github", reason: "no_size", vcpus: 4 },
      ]),
    ).toBe(
      "No runner available: GitHub-hosted has no runner with 4 vCPU or more; `machine` isn't set on this relay.",
    );
  });

  test("noRunnerPage points at the page that fixes the leading reason", () => {
    expect(
      noRunnerPage([
        { key: "github", reason: "no_size", vcpus: 4 },
        { key: "blacksmith", reason: "minutes_limit" },
      ]),
    ).toBe("usage");
    expect(noRunnerPage([{ key: "machine", reason: "machine_full" }])).toBe("runners");
    expect(noRunnerPage([{ key: "github", reason: "no_size", vcpus: 4 }])).toBe("router");
  });

  test("a provider the order leaves out is reported even when another step answers", async () => {
    expect(await decideRoute({ steps: [{ key: "machine" }] }, both, free)).toEqual({
      runner: "rr-0123456789ab",
      step: "machine",
      skipped: [],
      notInOrder: ["github"],
    });
  });

  test("nothing fits: fails with the reason for each provider", async () => {
    const decision = await decideRoute(
      { steps: [{ key: "machine" }] },
      { ...both, machine: ["macOS", "ARM64"] },
      none,
    );

    expect(decision).toMatchObject({
      runner: null,
      skipped: [{ key: "machine", reason: "no_machine" }],
      notInOrder: ["github"],
    });
    expect(decision.runner === null && decision.reason).toBe(
      "No runner available: no self-hosted machine with macOS, ARM64 is online and idle.",
    );
  });

  test("a public repo never gets a machine", async () => {
    const pick = vi.fn(free);
    expect(await decideRoute(machineFirst, { ...both, private: false }, pick)).toEqual({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "machine", reason: "public_repo" }],
      notInOrder: [],
    });
    expect(pick).not.toHaveBeenCalled();
    const decision = await decideRoute(machineFirst, { ...both, github: [], private: false }, pick);
    expect(decision.runner === null && decision.reason).toBe(
      "No runner available: public repos never run on self-hosted machines; `github` isn't set on this relay.",
    );
  });

  test("github takes one label", async () => {
    const decision = await decideRoute(
      { steps: [{ key: "github" }] },
      { ...relayInputs({ github: ["ubuntu-latest", "macos-latest"] }), private: true },
      none,
    );

    expect(decision).toMatchObject({
      runner: null,
      skipped: [{ key: "github", reason: "too_many_labels" }],
    });
  });

  test("no machine that fits takes the job's starter: says whose they are, and falls to github", async () => {
    const notShared = async () => ({ notShared: [{ machine: "atticus-mbp", owner: "Atticus" }] });
    expect(await decideRoute(machineFirst, both, notShared)).toEqual({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [
        {
          key: "machine",
          reason: "machine_not_shared",
          notShared: [{ machine: "atticus-mbp", owner: "Atticus" }],
        },
      ],
      notInOrder: [],
    });
    const failed = await decideRoute(machineFirst, { ...both, github: [] }, notShared);
    expect(failed.runner === null && failed.reason).toBe(
      "No runner available: atticus-mbp only runs Atticus's jobs; `github` isn't set on this relay.",
    );
  });

  test("every machine that fits is paused: says so, and falls to github", async () => {
    const paused = async () => ({ paused: ["atticus-mbp"] });
    expect(await decideRoute(machineFirst, both, paused)).toEqual({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "machine", reason: "machine_paused", paused: ["atticus-mbp"] }],
      notInOrder: [],
    });
    const one = await decideRoute(machineFirst, { ...both, github: [] }, paused);
    expect(one.runner === null && one.reason).toBe(
      "No runner available: the only machine that fits, atticus-mbp, is paused; `github` isn't set on this relay.",
    );

    const full = await decideRoute(machineFirst, { ...both, github: [] }, async () => ({
      full: [{ machine: "atticus-mbp", running: 2, slots: 2 }],
    }));

    expect(full).toMatchObject({
      skipped: [
        {
          key: "machine",
          reason: "machine_full",
          full: [{ machine: "atticus-mbp", running: 2, slots: 2 }],
        },
        { key: "github", reason: "not_configured" },
      ],
    });
    expect(full.runner === null && full.reason).toBe(
      "No runner available: atticus-mbp is full (2 of 2 running); `github` isn't set on this relay.",
    );

    const two = await decideRoute(machineFirst, { ...both, github: [] }, async () => ({
      paused: ["a", "b"],
    }));

    expect(two.runner === null && two.reason).toBe(
      "No runner available: every machine that fits is paused (a, b); `github` isn't set on this relay.",
    );
  });

  test("a shaped relay's no_size skip names the platform, and the size when the provider sells it", async () => {
    const order: RunnerOrder = { steps: [{ key: "blacksmith" }, { key: "ubicloud" }] };

    const job = {
      ...relayInputs({ blacksmith: ["auto"], ubicloud: ["auto"] }),
      private: true,
      size: 8,
      platform: "macos" as const,
    };

    const decision = await decideRoute(order, job, none);
    expect(decision.skipped).toEqual([
      { key: "blacksmith", reason: "no_size", platform: "macos", vcpus: 8 },
      { key: "ubicloud", reason: "no_size", platform: "macos" },
    ]);
    expect(decision.runner === null && decision.reason).toBe(
      "No runner available: Blacksmith has no macOS runner with 8 vCPU or more; Ubicloud has no macOS runner.",
    );
  });

  test("no machine that fits a shaped relay names its labels and CPUs", async () => {
    const job = {
      ...relayInputs({ machine: ["self-hosted", "Linux"] }),
      private: true,
      cpus: 4,
    };

    const decision = await decideRoute({ steps: [{ key: "machine" }] }, job, none);
    expect(decision.runner === null && decision.reason).toBe(
      "No runner available: no self-hosted machine with Linux, 4+ CPUs is online and idle.",
    );
  });

  test("a relay with neither input fails", async () => {
    const decision = await decideRoute(machineFirst, { ...relayInputs({}), private: true }, free);
    expect(decision.runner === null && decision.reason).toBe(
      "No runner available: the relay sets no provider, such as `machine` or `github`.",
    );
  });

  describe("blacksmith", () => {
    const label = "blacksmith-2vcpu-ubuntu-2404";
    const all = { ...both, blacksmith: [label] };

    const order = (...keys: RunnerKey[]): RunnerOrder => ({
      steps: keys.map((key) => ({ key })),
    });

    test("answers the job's Blacksmith label, public repo or not", async () => {
      for (const isPrivate of [true, false]) {
        expect(
          await decideRoute(order("blacksmith", "github"), { ...all, private: isPrivate }, free),
        ).toEqual({ runner: label, step: "blacksmith", skipped: [], notInOrder: ["machine"] });
      }
    });

    test("takes the job when no machine is free, before github", async () => {
      expect(await decideRoute(order("machine", "blacksmith", "github"), all, none)).toEqual({
        runner: label,
        step: "blacksmith",
        skipped: [{ key: "machine", reason: "no_machine" }],
        notInOrder: [],
      });
    });

    test("is skipped when the relay doesn't set it, and reported when the order leaves it out", async () => {
      expect(await decideRoute(order("blacksmith", "github"), both, free)).toEqual({
        runner: "ubuntu-latest",
        step: "github",
        skipped: [{ key: "blacksmith", reason: "not_configured" }],
        notInOrder: ["machine"],
      });
      expect(await decideRoute(order("github"), all, free)).toMatchObject({
        notInOrder: ["machine", "blacksmith"],
      });
    });

    test("takes one label, and only a Blacksmith one", async () => {
      const two = await decideRoute(
        order("blacksmith"),
        { ...both, github: [], machine: [], blacksmith: [label, "blacksmith-4vcpu-ubuntu-2404"] },
        free,
      );

      expect(two).toMatchObject({ skipped: [{ key: "blacksmith", reason: "too_many_labels" }] });
      expect(two.runner === null && two.reason).toBe(
        "No runner available: `blacksmith` takes one label, not blacksmith-2vcpu-ubuntu-2404, blacksmith-4vcpu-ubuntu-2404.",
      );

      const wrong = await decideRoute(
        order("blacksmith", "github"),
        { ...both, blacksmith: ["ubuntu-latest"] },
        free,
      );

      expect(wrong).toEqual({
        runner: "ubuntu-latest",
        step: "github",
        skipped: [{ key: "blacksmith", reason: "not_provider_label" }],
        notInOrder: ["machine"],
      });
    });

    test("matches the label prefix ignoring case", async () => {
      expect(
        await decideRoute(
          order("blacksmith"),
          { ...all, blacksmith: ["Blacksmith-4vcpu-ubuntu-2404"] },
          free,
        ),
      ).toMatchObject({ runner: "Blacksmith-4vcpu-ubuntu-2404", step: "blacksmith" });
    });
  });

  describe("other hosted providers", () => {
    const order = (...keys: RunnerKey[]): RunnerOrder => ({
      steps: keys.map((key) => ({ key })),
    });

    test("each answers its own label, in order", async () => {
      const job = {
        ...both,
        machine: [],
        depot: ["depot-ubuntu-24.04"],
        "runs-on": ["runs-on=123/runner=2cpu-linux-x64"],
      };

      expect(await decideRoute(order("namespace", "depot", "runs-on"), job, free)).toEqual({
        runner: "depot-ubuntu-24.04",
        step: "depot",
        skipped: [{ key: "namespace", reason: "not_configured" }],
        notInOrder: ["github"],
      });
      expect(await decideRoute(order("runs-on", "depot"), job, free)).toMatchObject({
        runner: "runs-on=123/runner=2cpu-linux-x64",
        step: "runs-on",
      });
    });

    test("a label that isn't the provider's is skipped with an example", async () => {
      const decision = await decideRoute(
        order("ubicloud"),
        { ...both, machine: [], github: [], ubicloud: ["ubuntu-latest"] },
        free,
      );

      expect(decision.runner === null && decision.reason).toBe(
        "No runner available: `ubicloud` takes a Ubicloud label such as ubicloud-standard-2, not ubuntu-latest.",
      );
    });

    test("Boat takes private repos' jobs and skips public ones", async () => {
      const job = { ...both, machine: [], boat: ["boat-large/debug"] };
      expect(await decideRoute(order("boat", "github"), job, free)).toMatchObject({
        runner: "boat-large/debug",
        step: "boat",
      });
      expect(await decideRoute(order("boat", "github"), { ...job, private: false }, free)).toEqual({
        runner: "ubuntu-latest",
        step: "github",
        skipped: [{ key: "boat", reason: "public_repo" }],
        notInOrder: [],
      });
      const alone = await decideRoute(order("boat"), { ...job, github: [], private: false }, free);
      expect(alone.runner === null && alone.reason).toBe(
        "No runner available: Boat doesn't run public repos.",
      );
    });

    test("BerryBox skips public repos too", async () => {
      const job = {
        ...both,
        machine: [],
        berrybox: ["berrybox-2vcpu-ubuntu-2404"],
        private: false,
      };

      expect(await decideRoute(order("berrybox", "github"), job, free)).toMatchObject({
        step: "github",
        skipped: [{ key: "berrybox", reason: "public_repo" }],
      });
    });

    test("org-only runner clouds skip a personal account's jobs", async () => {
      const job = { ...both, machine: [], starsling: ["starsling-ubuntu-24.04-2"] };
      expect(await decideRoute(order("starsling", "github"), job, free)).toMatchObject({
        runner: "starsling-ubuntu-24.04-2",
        step: "starsling",
      });
      expect(
        await decideRoute(order("starsling", "github"), { ...job, personal: true }, free),
      ).toEqual({
        runner: "ubuntu-latest",
        step: "github",
        skipped: [{ key: "starsling", reason: "personal_account" }],
        notInOrder: [],
      });

      const alone = await decideRoute(
        order("starsling"),
        { ...job, github: [], personal: true },
        free,
      );

      expect(alone.runner === null && alone.reason).toBe(
        "No runner available: StarSling only runs organizations' repos.",
      );
      // Runloft serves personal accounts.
      const runloft = { ...both, machine: [], runloft: ["runloft-ubuntu-24.04"], personal: true };
      expect(await decideRoute(order("runloft"), runloft, free)).toMatchObject({ step: "runloft" });
    });

    describe("a runner type that isn't picking up jobs", () => {
      const job = { ...both, machine: [], depot: ["depot-ubuntu-24.04"] };
      const unhealthy = { misses: 3, retryAt: 1_000 };
      const depotDown = async (key: string) => (key === "depot" ? unhealthy : null);

      test("is skipped for the next step", async () => {
        expect(
          await decideRoute(order("depot", "github"), job, free, undefined, depotDown),
        ).toEqual({
          runner: "ubuntu-latest",
          step: "github",
          skipped: [{ key: "depot", reason: "provider_unhealthy", unhealthy }],
          notInOrder: [],
        });
      });

      test("still takes the job when nothing else can", async () => {
        expect(
          await decideRoute(
            order("depot", "github"),
            { ...job, github: [] },
            free,
            undefined,
            depotDown,
          ),
        ).toEqual({ runner: "depot-ubuntu-24.04", step: "depot", skipped: [], notInOrder: [] });
      });
    });

    describe("a machine whose jobs keep failing in setup", () => {
      const unhealthy = [
        { machine: "mac-mini", cause: "disk_full" as const, failures: 1, retryAt: 1_000 },
      ];

      // Skipped while health counts; the machine's label once it doesn't.
      const sick = async (ignoreHealth?: boolean) =>
        ignoreHealth ? "rr-runner-0123abcd" : { unhealthy };

      test("is skipped for the next step", async () => {
        expect(await decideRoute(machineFirst, both, sick)).toEqual({
          runner: "ubuntu-latest",
          step: "github",
          skipped: [{ key: "machine", reason: "machine_unhealthy", unhealthyMachines: unhealthy }],
          notInOrder: [],
        });
      });

      test("still takes the job when nothing else can", async () => {
        expect(await decideRoute(machineFirst, { ...both, github: [] }, sick)).toEqual({
          runner: "rr-runner-0123abcd",
          step: "machine",
          skipped: [],
          notInOrder: [],
        });
      });

      test("says why when it can't take it either", async () => {
        const gone = async (ignoreHealth?: boolean) => (ignoreHealth ? null : { unhealthy });
        const decision = await decideRoute(machineFirst, { ...both, github: [] }, gone);
        expect(decision.runner === null && decision.reason).toBe(
          "No runner available: mac-mini is skipped because its disk is full; `github` isn't set on this relay.",
        );
      });
    });
  });
});

describe("pausedMatches", () => {
  const mac = ["self-hosted", "macOS", "ARM64"];
  const linux = ["self-hosted", "Linux", "X64"];

  test("names the machines when every one with the labels is paused", () => {
    const machines = [
      { name: "mbp", labels: mac, paused: true },
      { name: "box", labels: linux, paused: false },
    ];

    expect(pausedMatches(machines, ["macOS"])).toEqual(["mbp"]);
    expect(pausedMatches(machines, ["linux"])).toEqual([]);
    // Any machine: one isn't paused.
    expect(pausedMatches(machines, ["self-hosted"])).toEqual([]);
  });

  test("a mix of paused and other machines, or none that fit, isn't paused", () => {
    expect(
      pausedMatches(
        [
          { name: "a", labels: mac, paused: true },
          { name: "b", labels: mac },
        ],
        ["macOS"],
      ),
    ).toEqual([]);
    expect(pausedMatches([{ name: "a", labels: mac, paused: true }], ["Windows"])).toEqual([]);
    expect(pausedMatches([], [])).toEqual([]);
  });
});

describe("decideRoute for an auto relay", () => {
  const order: RunnerOrder = { steps: [{ key: "github" }, { key: "blacksmith" }] };

  test("a provider with no runner of the job's size is skipped with why", async () => {
    const job = {
      ...relayInputs({ github: ["auto"], blacksmith: ["blacksmith-8vcpu-ubuntu-2404"] }),
      private: true,
      size: 8,
    };

    expect(await decideRoute(order, job, async () => null)).toEqual({
      runner: "blacksmith-8vcpu-ubuntu-2404",
      step: "blacksmith",
      skipped: [{ key: "github", reason: "no_size", vcpus: 8 }],
      notInOrder: [],
    });
  });

  test("the relay fails naming the size when nothing has it", async () => {
    const job = { ...relayInputs({ github: ["auto"] }), private: true, size: 8 };
    const decision = await decideRoute({ steps: [{ key: "github" }] }, job, async () => null);
    expect(decision.runner === null && decision.reason).toContain(
      "GitHub-hosted has no runner with 8 vCPU or more",
    );
  });
});

describe("decideRoute with a minutes limit", () => {
  const job = {
    ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
    private: true,
  };

  // GitHub while under 80%, then machines, then GitHub always.
  const order: RunnerOrder = {
    steps: [{ key: "github", limit: { percent: 80 } }, { key: "machine" }, { key: "github" }],
  };

  const usage = (fields: Partial<AccountUsage> = {}): AccountUsage => ({
    installationId: 1,
    accountLogin: "acme",
    accountType: "Organization",
    status: "ok",
    reason: null,
    plan: "free",
    quotaMinutes: 2000,
    usedMinutes: 1000,
    grossAmount: 6,
    netAmount: 0,
    burnRatePerHour: 30,
    budget: null,
    cycleStart: "2026-11-01T00:00:00.000Z",
    readAt: "2026-11-09T18:00:00.000Z",
    spendApp: true,
    enterprise: null,
    ...fields,
  });

  const free = async () => "rr-0123456789ab";
  const none = async () => null;

  test("under the limit, the limited GitHub step takes the job", async () => {
    const decision = await decideRoute(order, job, free, async () => usage());
    expect(decision).toMatchObject({ runner: "ubuntu-latest", step: "github", skipped: [] });
  });

  test("at the limit, the job goes to a machine with the numbers recorded", async () => {
    const decision = await decideRoute(order, job, free, async () => usage({ usedMinutes: 1640 }));
    expect(decision).toMatchObject({
      runner: "rr-0123456789ab",
      step: "machine",
      skipped: [
        {
          key: "github",
          reason: "minutes_limit",
          minutes: { account: "acme", usedMinutes: 1640, quotaMinutes: 2000, percent: 80 },
        },
      ],
    });
  });

  test("with no machine free, the unlimited GitHub step takes it past the limit", async () => {
    const decision = await decideRoute(order, job, none, async () => usage({ usedMinutes: 1900 }));
    expect(decision).toMatchObject({ runner: "ubuntu-latest", step: "github" });
    expect(decision.skipped.map((s) => s.reason)).toEqual(["minutes_limit", "no_machine"]);
  });

  test("a GitHub spend cap passes the job on once GitHub has billed the cap", async () => {
    const capped: RunnerOrder = {
      steps: [{ key: "github", spendLimit: { usd: 100 } }, { key: "machine" }],
    };

    const under = await decideRoute(capped, job, free, async () => usage({ netAmount: 99 }));
    expect(under).toMatchObject({ runner: "ubuntu-latest", step: "github", skipped: [] });
    const over = await decideRoute(capped, job, free, async () => usage({ netAmount: 120 }));
    expect(over).toMatchObject({
      runner: "rr-0123456789ab",
      step: "machine",
      skipped: [
        {
          key: "github",
          reason: "spend_limit",
          spend: { account: "acme", spentUsd: 120, limitUsd: 100 },
        },
      ],
    });
  });

  test("a GitHub spend cap takes the job when billing can't be read", async () => {
    const capped: RunnerOrder = { steps: [{ key: "github", spendLimit: { usd: 100 } }] };

    for (const read of [async () => null, async () => usage({ netAmount: 500, readAt: null })]) {
      const decision = await decideRoute(capped, job, none, read);
      expect(decision).toMatchObject({ runner: "ubuntu-latest", step: "github" });
    }
  });

  test("the same provider can come back with a higher cap", async () => {
    const twice: RunnerOrder = {
      steps: [
        { key: "github", limit: { percent: 50 } },
        { key: "machine" },
        { key: "github", limit: { percent: 90 } },
      ],
    };

    const decision = await decideRoute(twice, job, none, async () => usage({ usedMinutes: 1400 }));
    expect(decision).toMatchObject({ runner: "ubuntu-latest", step: "github" });
    expect(decision.skipped.map((s) => s.reason)).toEqual(["minutes_limit", "no_machine"]);
  });

  test("under the limit but burning fast, it stops early", async () => {
    // 1,400 of 2,000 used (70%): 600 left, but 400 an hour would use it in 1.5 hours.
    const decision = await decideRoute(order, job, free, async () =>
      usage({ usedMinutes: 1400, burnRatePerHour: 400 }),
    );

    expect(decision.skipped[0]).toMatchObject({ reason: "minutes_runway" });
  });

  test("unknown usage never blocks", async () => {
    for (const read of [
      async () => null,
      async () => usage({ status: "not_available", reason: "enterprise", quotaMinutes: null }),
      async () => usage({ status: "not_available", reason: "error", usedMinutes: 5000 }),
    ]) {
      const decision = await decideRoute(order, job, none, read);
      expect(decision).toMatchObject({ step: "github", skipped: [] });
    }
  });

  test("usage is read once per pick, and only when a limited step is reached", async () => {
    const read = vi.fn(async () => usage({ usedMinutes: 1900 }));

    const twoLimited: RunnerOrder = {
      steps: [{ key: "machine" }, { key: "github", limit: { percent: 80 } }],
    };

    await decideRoute(twoLimited, job, free, read);
    expect(read).not.toHaveBeenCalled();
    const failed = await decideRoute(twoLimited, job, none, read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(failed.runner).toBeNull();
    expect(failed.runner === null && failed.reason).toContain(
      "acme has used 1,900 of its 2,000 included minutes (95%), past the 80% limit",
    );
  });
});

describe("machine sharing (#242)", () => {
  const atticus = { id: 1, login: "atticoos" };
  const zach = { id: 2, login: "zach" };
  const bot = { id: 49699333, login: "dependabot[bot]" };

  const by = (startedBy: typeof atticus | null, triggeredBy = startedBy) => ({
    startedBy,
    triggeredBy,
  });

  const mine = { sharing: "only_me" as const, ownerGithubId: 1 };
  const shared = { sharing: "anyone" as const, ownerGithubId: 2 };

  test("only_me takes a first attempt only when its owner started both the run and the attempt", () => {
    expect(admits(mine, by(atticus))).toBe(true);
    expect(admits(mine, by(zach))).toBe(false);
    expect(admits(mine, by(bot))).toBe(false);
    // Someone else's attempt of the owner's run, or the owner's attempt of someone else's run.
    expect(admits(mine, by(atticus, zach))).toBe(false);
    expect(admits(mine, by(zach, atticus))).toBe(false);
    expect(admits(mine, { ...by(atticus, zach), runAttempt: 1 })).toBe(false);
    // An id GitHub didn't give, or a run with no actor, matches nobody.
    expect(admits(mine, by({ id: null, login: "atticoos" } as never))).toBe(false);
    expect(admits(mine, by(null))).toBe(false);
    // An owner with no GitHub account matches nobody either.
    expect(admits({ sharing: "only_me", ownerGithubId: null }, by(atticus))).toBe(false);
  });

  test("only_me takes any re-run of its owner's run, whoever re-ran it", () => {
    const rerun = (startedBy: typeof atticus | null, triggeredBy: typeof atticus | null) => ({
      ...by(startedBy, triggeredBy),
      runAttempt: 2,
    });

    expect(admits(mine, rerun(atticus, atticus))).toBe(true);
    // A teammate's re-run, an automatic retry credited to the App, or a re-runner not known yet.
    expect(admits(mine, rerun(atticus, zach))).toBe(true);
    expect(admits(mine, rerun(atticus, bot))).toBe(true);
    expect(admits(mine, rerun(atticus, null))).toBe(true);
    expect(admits(mine, { ...rerun(atticus, zach), runAttempt: 7 })).toBe(true);
    // A re-run of a run someone else, a bot or a schedule started, even by the owner.
    expect(admits(mine, rerun(zach, atticus))).toBe(false);
    expect(admits(mine, rerun(bot, atticus))).toBe(false);
    expect(admits(mine, rerun(null, atticus))).toBe(false);
    expect(admits(mine, rerun({ id: null, login: "atticoos" } as never, atticus))).toBe(false);
    expect(admits({ sharing: "only_me", ownerGithubId: null }, rerun(atticus, atticus))).toBe(
      false,
    );
    // anyone is unchanged.
    expect(admits(shared, rerun(bot, zach))).toBe(true);
  });

  test("anyone takes every job, bots and schedules included, as before sharing", () => {
    for (const starters of [by(atticus), by(zach), by(bot), by(null)])
      expect(admits(shared, starters)).toBe(true);
    // Left out means anyone.
    expect(admits({}, by(null))).toBe(true);
  });

  test("anyone checks its owner's repo access, except for the owner's own jobs", () => {
    // Someone else's run or attempt, a bot, a schedule: the owner must be able to read the repo.
    for (const starters of [by(atticus), by(bot), by(null), by(zach, atticus), by(atticus, zach)])
      expect(needsOwnerAccess(shared, starters)).toBe(true);
    // The owner's own run and attempt.
    expect(needsOwnerAccess(shared, by(zach))).toBe(false);
    // Left out means anyone; an owner with no GitHub account can't be checked, so always asks.
    expect(needsOwnerAccess({}, by(zach))).toBe(true);
    expect(needsOwnerAccess({ sharing: "anyone", ownerGithubId: null }, by(zach))).toBe(true);
    // only_me only takes the owner's own jobs.
    expect(needsOwnerAccess(mine, by(zach))).toBe(false);
  });

  const free = (id: string, sharing: "only_me" | "anyone", ownerGithubId: number) => ({
    id,
    name: id,
    online: true,
    state: "idle" as const,
    labels: ["self-hosted", "macOS", "ARM64"],
    sharing,
    ownerGithubId,
  });

  test("chooseMachine skips machines that won't take the job's starter", () => {
    const candidates = [free("atticus-mbp", "only_me", 1), free("mini", "anyone", 3)];
    expect(chooseMachine(candidates, new Map(), new Map(), [], by(zach))?.id).toBe("mini");
    expect(chooseMachine(candidates.slice(0, 1), new Map(), new Map(), [], by(zach))).toBeNull();
    expect(chooseMachine(candidates.slice(0, 1), new Map(), new Map(), [], by(bot))).toBeNull();
  });

  test("chooseMachine tries the starter's own machine first, then the least recently picked", () => {
    const candidates = [
      free("mini", "anyone", 3),
      free("zach-mbp", "anyone", 2),
      free("atticus-mbp", "only_me", 1),
    ];

    // Atticus's own machine wins although it was picked most recently.
    const picked = new Map([["atticus-mbp", 5_000]]);
    expect(chooseMachine(candidates, new Map(), picked, [], by(atticus))?.id).toBe("atticus-mbp");
    // Zach's own `anyone` machine wins for Zach.
    expect(chooseMachine(candidates, new Map(), picked, [], by(zach))?.id).toBe("zach-mbp");
    // Whoever started this attempt counts as the starter.
    expect(chooseMachine(candidates, new Map(), picked, [], by(atticus, zach))?.id).toBe(
      "zach-mbp",
    );
    // Nobody's own: least recently picked, as before.
    expect(chooseMachine(candidates, new Map(), new Map([["mini", 1]]), [], by(bot))?.id).toBe(
      "zach-mbp",
    );

    // A busy own machine gives way to the rest.
    const busy = candidates.map((c) =>
      c.id === "atticus-mbp" ? { ...c, state: "busy" as const } : c,
    );

    expect(chooseMachine(busy, new Map(), picked, [], by(atticus))?.id).toBe("mini");
  });

  const pool = [
    { name: "atticus-mbp", labels: ["self-hosted", "macOS"], ...mine, ownerName: "Atticus" },
    {
      name: "zach-mbp",
      labels: ["self-hosted", "macOS"],
      sharing: "only_me" as const,
      ownerGithubId: 2,
      ownerName: "Zach",
    },
    {
      name: "linux-box",
      labels: ["self-hosted", "Linux"],
      ...shared,
      ownerName: "Zach",
      paused: true,
    },
  ];

  test("unavailableMachines names the machines that won't take the starter", () => {
    expect(unavailableMachines(pool, ["macOS"], by(bot))).toEqual({
      notShared: [
        { machine: "atticus-mbp", owner: "Atticus" },
        { machine: "zach-mbp", owner: "Zach" },
      ],
    });
    // One takes the job but is busy: that's just no machine.
    expect(unavailableMachines(pool, ["macOS"], by(atticus))).toBeNull();
    // Every machine that takes it is paused.
    expect(unavailableMachines(pool, ["Linux"], by(bot))).toEqual({ paused: ["linux-box"] });
    // No machine has the labels.
    expect(unavailableMachines(pool, ["Windows"], by(atticus))).toBeNull();
  });

  test("notSharedText names the owner", () => {
    expect(notSharedText([{ machine: "atticus-mbp", owner: "Atticus" }])).toBe(
      "atticus-mbp only runs Atticus's jobs",
    );
    expect(notSharedText([{ machine: "old-mini", owner: null }])).toBe(
      "old-mini only runs its owner's jobs",
    );
    expect(
      notSharedText([
        { machine: "a", owner: "A" },
        { machine: "b", owner: "B" },
        { machine: "c", owner: "C" },
      ]),
    ).toBe("a, b and c only run their owners' jobs");
  });
});

describe("takeHold", () => {
  const want = { routeId: "r2", workspaceId: "w2" };
  const one = { slots: 1, running: 0 };

  test("takes a free machine until ROUTE_HOLD_MS from now", () => {
    expect(takeHold([], want, one, 1_000)).toEqual({ ...want, until: 1_000 + ROUTE_HOLD_MS });
  });

  test("refuses while another route holds a one-slot machine", () => {
    const current: MachineHold = { routeId: "r1", workspaceId: "w1", until: 5_000 };
    expect(takeHold([current], want, one, 4_999)).toBeNull();
  });

  test("takes it once the other route's hold lapses", () => {
    const current: MachineHold = { routeId: "r1", workspaceId: "w1", until: 5_000 };
    expect(takeHold([current], want, one, 5_000)).toEqual({
      ...want,
      until: 5_000 + ROUTE_HOLD_MS,
    });
  });

  test("renews the same route's hold, even when the machine is otherwise full", () => {
    const current: MachineHold = { ...want, until: 5_000 };
    expect(takeHold([current], want, { slots: 1, running: 1 }, 4_000)).toEqual({
      ...want,
      until: 4_000 + ROUTE_HOLD_MS,
    });
  });

  test("an old CLI that says busy has no free slot", () => {
    expect(takeHold([], want, { slots: 1, running: 1 }, 1_000)).toBeNull();
  });

  test("holds and running jobs add up against the slots", () => {
    const hold = (routeId: string, until = 9_000): MachineHold => ({
      routeId,
      workspaceId: "w1",
      until,
    });

    // 3 slots: 1 hold + 1 running leaves one.
    expect(takeHold([hold("a")], want, { slots: 3, running: 1 }, 1_000)).not.toBeNull();
    // 2 slots: 1 hold + 1 running fills it (the "lower of both" rule would have let this through).
    expect(takeHold([hold("a")], want, { slots: 2, running: 1 }, 1_000)).toBeNull();
    // 2 slots, 2 holds, nothing running yet: full.
    expect(takeHold([hold("a"), hold("b")], want, { slots: 2, running: 0 }, 1_000)).toBeNull();
  });

  test("one lapsed hold among several frees just its slot", () => {
    const holds: MachineHold[] = [
      { routeId: "a", workspaceId: "w1", until: 2_000 },
      { routeId: "b", workspaceId: "w1", until: 9_000 },
    ];

    const capacity = { slots: 2, running: 0 };
    expect(takeHold(holds, want, capacity, 1_999)).toBeNull();
    expect(takeHold(holds, want, capacity, 2_000)).not.toBeNull();
    // With one running too, the live hold and the job fill both slots.
    expect(takeHold(holds, want, { slots: 2, running: 1 }, 2_000)).toBeNull();
  });
});

describe("one machine in two workspaces", () => {
  // A machine's MachineLink: one call at a time, as a Durable Object's input gate runs them, with
  // the storage reads and write awaited like the real ones.
  function machineLink(capacity = { slots: 1, running: 0 }) {
    const stored = new Map<string, MachineHold>();
    let queue = Promise.resolve();

    const reserve = vi.fn((want: { routeId: string; workspaceId: string }) => {
      const result = queue.then(async () => {
        const current = await Promise.resolve([...stored.values()]);
        const hold = takeHold(current, want, capacity, Date.now());

        if (!hold) return false;
        stored.set(want.routeId, await Promise.resolve(hold));

        return true;
      });

      queue = result.then(() => undefined);

      return result;
    });

    return { reserve, held: () => [...stored.values()] };
  }

  const candidate = (id: string, slots = 1) => ({
    id,
    name: id,
    online: true,
    state: "idle" as "idle" | "busy",
    slots,
    running: 0,
    labels: ["self-hosted"],
    sharing: "anyone" as const,
    ownerGithubId: 1,
  });

  // What a workspace's Router does under its own lock: choose among its candidates, then take the
  // chosen machine's hold. A machine whose MachineLink refused counts as full.
  function pick(
    workspaceId: string,
    routeId: string,
    candidates: ReturnType<typeof candidate>[],
    links: Map<string, ReturnType<typeof machineLink>>,
  ) {
    return chooseAndHold(
      (taken) =>
        chooseMachine(candidates, new Map([...taken].map((id) => [id, Infinity] as const))),
      (machine) => links.get(machine.id)!.reserve({ routeId, workspaceId }),
    );
  }

  test("two simultaneous picks: only one gets the machine", async () => {
    const shared = machineLink();
    const links = new Map([["m1", shared]]);

    const [a, b] = await Promise.all([
      pick("w1", "r1", [candidate("m1")], links),
      pick("w2", "r2", [candidate("m1")], links),
    ]);

    expect([a?.id, b?.id].filter(Boolean)).toEqual(["m1"]);
    expect(shared.held()).toMatchObject([
      { routeId: a ? "r1" : "r2", workspaceId: a ? "w1" : "w2" },
    ]);
  });

  test("the pick that loses the race takes its next machine", async () => {
    const links = new Map([
      ["m1", machineLink()],
      ["m2", machineLink()],
    ]);

    const first = await pick("w1", "r1", [candidate("m1")], links);
    const second = await pick("w2", "r2", [candidate("m1"), candidate("m2")], links);
    expect(first?.id).toBe("m1");
    expect(second?.id).toBe("m2");
    expect(links.get("m1")!.reserve).toHaveBeenCalledTimes(2);
  });

  test("three workspaces racing for a two-slot machine: two get it", async () => {
    const shared = machineLink({ slots: 2, running: 0 });
    const links = new Map([["m1", shared]]);

    const picks = await Promise.all(
      ["w1", "w2", "w3"].map((w, i) => pick(w, `r${i}`, [candidate("m1", 2)], links)),
    );

    expect(picks.filter(Boolean)).toHaveLength(2);
    expect(shared.held()).toHaveLength(2);
  });

  test("the last slot goes to one workspace when a job is already running", async () => {
    const shared = machineLink({ slots: 2, running: 1 });
    const links = new Map([["m1", shared]]);
    const busy = { ...candidate("m1", 2), state: "busy" as const, running: 1 };

    const [a, b] = await Promise.all([
      pick("w1", "r1", [busy], links),
      pick("w2", "r2", [busy], links),
    ]);

    expect([a, b].filter(Boolean)).toHaveLength(1);
  });
});

describe("retryOrder", () => {
  const order: RunnerOrder = {
    steps: [{ key: "machine" }, { key: "github" }, { key: "depot" }],
  };

  const keys = (o: RunnerOrder) => o.steps.map((step) => step.key);

  test("same tries the failed step first, other tries it last", () => {
    expect(keys(retryOrder(order, { runner: "same", failedStep: "github" }))).toEqual([
      "github",
      "machine",
      "depot",
    ]);
    expect(keys(retryOrder(order, { runner: "other", failedStep: "machine" }))).toEqual([
      "github",
      "depot",
      "machine",
    ]);
  });

  test("any, or no retry, keeps the order", () => {
    expect(retryOrder(order, { runner: "any", failedStep: "github" })).toBe(order);
    expect(retryOrder(order, null)).toBe(order);
  });
});

describe("waiting for a machine slot", () => {
  const order: RunnerOrder = { steps: [{ key: "machine" }, { key: "github" }] };

  const machineOnly = {
    ...relayInputs({ machine: ["self-hosted"] }),
    private: true,
  };

  const full = async () => ({ full: [{ machine: "ci-runner", running: 3, slots: 3 }] });

  test("a full machine with nowhere else to go waits, answering the machine step", async () => {
    const decision = await decideRoute(order, machineOnly, full);
    expect(waitsForMachine(decision)).toBe(true);

    if (!waitsForMachine(decision)) return;
    expect(waitingDecision(decision, "rr-0123456789ab")).toEqual({
      runner: "rr-0123456789ab",
      step: "machine",
      skipped: [],
      notInOrder: [],
      waited: true,
    });
  });

  test("keeps the steps skipped before the machine step", async () => {
    const githubFirst: RunnerOrder = { steps: [{ key: "github" }, { key: "machine" }] };
    const decision = await decideRoute(githubFirst, machineOnly, full);
    expect(waitsForMachine(decision) && waitingDecision(decision, "rr-0123456789ab")).toEqual({
      runner: "rr-0123456789ab",
      step: "machine",
      skipped: [{ key: "github", reason: "not_configured" }],
      notInOrder: [],
      waited: true,
    });
  });

  test("a fallback takes the job instead, and offline or paused machines don't wait", async () => {
    const withGithub = { ...machineOnly, github: ["ubuntu-latest"] };
    expect(waitsForMachine(await decideRoute(order, withGithub, full))).toBe(false);
    expect(waitsForMachine(await decideRoute(order, machineOnly, async () => null))).toBe(false);
    expect(
      waitsForMachine(await decideRoute(order, machineOnly, async () => ({ paused: ["a"] }))),
    ).toBe(false);
  });

  test("the line is longest waiting first, without jobs past a day", () => {
    const now = 10 * ROUTE_TTL_MS;
    const at = (id: string, queuedAt: number) => ({ id, queuedAt, repositoryId: 1, runId: 1 });
    expect(
      waitingLine([at("b", now - 5), at("old", now - ROUTE_TTL_MS - 1), at("a", now - 9)], now).map(
        (entry) => entry.id,
      ),
    ).toEqual(["a", "b"]);
  });
});

describe("decideRoute with a spend limit", () => {
  const job = {
    ...relayInputs({ depot: ["depot-ubuntu-24.04"], github: ["ubuntu-latest"] }),
    private: true,
  };

  // Depot while under $200 a month, then GitHub.
  const order: RunnerOrder = {
    steps: [{ key: "depot", spendLimit: { usd: 200 } }, { key: "github" }],
  };

  const none = async () => null;
  const spent = (spentUsd: number) => async () => ({ account: "acme", spentUsd });

  test("under the limit, the provider takes the job", async () => {
    const decision = await decideRoute(order, job, none, undefined, undefined, spent(120));
    expect(decision).toMatchObject({ runner: "depot-ubuntu-24.04", step: "depot", skipped: [] });
  });

  test("at the limit, the job moves on with the numbers recorded", async () => {
    const decision = await decideRoute(order, job, none, undefined, undefined, spent(200));
    expect(decision).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [
        {
          key: "depot",
          reason: "spend_limit",
          spend: { account: "acme", spentUsd: 200, limitUsd: 200 },
        },
      ],
    });
  });

  test("spend is only read for a step with a limit, and says why when nothing else fits", async () => {
    const read = vi.fn(spent(250));
    await decideRoute({ steps: [{ key: "depot" }] }, job, none, undefined, undefined, read);
    expect(read).not.toHaveBeenCalled();

    const failed = await decideRoute(
      { steps: [{ key: "depot", spendLimit: { usd: 200 } }] },
      job,
      none,
      undefined,
      undefined,
      read,
    );

    expect(read).toHaveBeenCalledWith("depot");
    expect(failed.runner === null && failed.reason).toContain(
      "acme has spent $250 on Depot this month, past its $200 limit",
    );
  });

  test("only providers with list prices take a spend limit", () => {
    expect(
      runnerOrderSchema.safeParse({ steps: [{ key: "depot", spendLimit: { usd: 50 } }] }).success,
    ).toBe(true);

    const unpriced = runnerOrderSchema.safeParse({
      steps: [{ key: "namespace", spendLimit: { usd: 50 } }],
    });

    expect(unpriced.success).toBe(false);
  });
});

describe("decideRoute with Blacksmith's free minutes", () => {
  const job = {
    ...relayInputs({
      machine: ["self-hosted"],
      blacksmith: ["blacksmith-4vcpu-ubuntu-2404"],
      github: ["ubuntu-latest"],
    }),
    private: true,
  };

  // Blacksmith while under 80% of its free minutes, then GitHub.
  const order: RunnerOrder = {
    steps: [{ key: "blacksmith", limit: { percent: 80 } }, { key: "github" }],
  };

  const none = async () => null;

  const minutes = (usedMinutes: number, fields: Partial<MinutesUsage> = {}) =>
    vi.fn(async (): Promise<MinutesUsage> => ({
      status: "ok",
      accountLogin: "acme",
      quotaMinutes: 3000,
      usedMinutes,
      burnRatePerHour: 20,
      ...fields,
    }));

  const decide = (read: () => Promise<MinutesUsage | null>, steps = order) =>
    decideRoute(steps, job, none, undefined, undefined, undefined, read);

  test("under the limit, Blacksmith takes the job", async () => {
    const decision = await decide(minutes(1200));
    expect(decision).toMatchObject({ runner: "blacksmith-4vcpu-ubuntu-2404", skipped: [] });
  });

  test("at the limit, the job moves on with the numbers recorded", async () => {
    const decision = await decide(minutes(2450));
    expect(decision).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [
        {
          key: "blacksmith",
          reason: "minutes_limit",
          minutes: { account: "acme", usedMinutes: 2450, quotaMinutes: 3000, percent: 80 },
        },
      ],
    });
  });

  test("without a connection the count is unknown, so Blacksmith keeps taking jobs", async () => {
    const decision = await decide(minutes(2900, { status: "not_available" }));
    expect(decision).toMatchObject({ step: "blacksmith", skipped: [] });
  });

  test("Blacksmith twice: free minutes first, then Blacksmith past them", async () => {
    const twice: RunnerOrder = {
      steps: [
        { key: "blacksmith", limit: { percent: 80 } },
        { key: "machine" },
        { key: "blacksmith" },
      ],
    };

    const read = minutes(2900);
    const decision = await decide(read, twice);
    expect(decision).toMatchObject({ step: "blacksmith" });
    expect(decision.skipped.map((s) => s.reason)).toEqual(["minutes_limit", "no_machine"]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("a step turned off passes every job on, keeping its limit", async () => {
    const read = minutes(100);

    const decision = await decide(read, {
      steps: [{ key: "blacksmith", limit: { percent: 80 }, skipped: true }, { key: "machine" }],
    });

    expect(decision.skipped.map((s) => s.reason)).toEqual(["turned_off", "no_machine"]);
    expect(read).not.toHaveBeenCalled();
    expect(decision.runner === null && decision.reason).toContain(
      "Blacksmith is turned off in the runner order",
    );
  });

  test("minutes are only read for a step with a limit, and say why when nothing else fits", async () => {
    const read = minutes(2900);
    await decide(read, { steps: [{ key: "blacksmith" }] });
    expect(read).not.toHaveBeenCalled();
    const failed = await decide(read, { steps: [{ key: "blacksmith", limit: { percent: 80 } }] });
    expect(failed.runner === null && failed.reason).toContain(
      "acme has used 2,900 of its 3,000 free Blacksmith minutes (96%), past the 80% limit.",
    );
  });
});

describe("decideRoute with a provider out of job starts", () => {
  const job = {
    ...relayInputs({ boat: ["boat"], github: ["ubuntu-latest"] }),
    private: true,
  };

  const order: RunnerOrder = { steps: [{ key: "boat" }, { key: "github" }] };
  const none = async () => null;

  test("with starts left, Boat takes the job", async () => {
    const decision = await decideRoute(order, job, none);
    expect(decision).toMatchObject({ runner: "boat", step: "boat", skipped: [] });
  });

  test("out of starts, the job moves on with the window recorded", async () => {
    const asked: string[] = [];

    const decision = await decideRoute(
      order,
      job,
      none,
      undefined,
      undefined,
      undefined,
      undefined,
      async (key) => {
        asked.push(key);

        return { window: "hour", limit: 60 };
      },
    );

    expect(decision).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "boat", reason: "start_limit", starts: { window: "hour", limit: 60 } }],
    });
    expect(asked).toEqual(["boat"]);
  });

  test("with nowhere else to go, the reason says which window ran out", async () => {
    const decision = await decideRoute(
      { steps: [{ key: "boat" }] },
      job,
      none,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => ({ window: "day", limit: 200 }),
    );

    expect(decision.runner).toBeNull();
    expect(decision.runner === null && decision.reason).toContain(
      "Boat has used all the job starts its plan allows (200 a day)",
    );
  });
});

describe("decideRoute with a Groundbox step", () => {
  const job = {
    ...relayInputs({ groundbox: ["groundbox-4vcpu"], github: ["ubuntu-latest"] }),
    private: true,
  };

  const none = async () => null;

  const freeMinutes = (used: number) => ({
    status: "ok" as const,
    accountLogin: "acme",
    quotaMinutes: 3000,
    usedMinutes: used,
    burnRatePerHour: null,
  });

  test("a minutes limit reads Groundbox's free minutes, not Blacksmith's", async () => {
    const asked: string[] = [];

    const decision = await decideRoute(
      { steps: [{ key: "groundbox", limit: { percent: 90 } }, { key: "github" }] },
      job,
      none,
      undefined,
      undefined,
      undefined,
      async (key) => {
        asked.push(key);

        return freeMinutes(2800);
      },
    );

    expect(asked).toEqual(["groundbox"]);
    expect(decision).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [
        {
          key: "groundbox",
          reason: "minutes_limit",
          minutes: { account: "acme", usedMinutes: 2800, quotaMinutes: 3000, percent: 90 },
        },
      ],
    });
  });

  test("under the limit, or without a count, Groundbox takes the job", async () => {
    const order: RunnerOrder = { steps: [{ key: "groundbox", limit: { percent: 90 } }] };

    for (const read of [async () => freeMinutes(1000), async () => null]) {
      const decision = await decideRoute(order, job, none, undefined, undefined, undefined, read);
      expect(decision).toMatchObject({ runner: "groundbox-4vcpu", step: "groundbox" });
    }
  });

  test("a job Groundbox would hold moves on, and says why when nothing else fits", async () => {
    const held = async () => ({ reason: "spend_cap" as const });
    const args = [none, undefined, undefined, undefined, undefined, undefined, held] as const;

    const moved = await decideRoute(
      { steps: [{ key: "groundbox" }, { key: "github" }] },
      job,
      ...args,
    );

    expect(moved).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [{ key: "groundbox", reason: "provider_held", held: { reason: "spend_cap" } }],
    });
    const stuck = await decideRoute({ steps: [{ key: "groundbox" }] }, job, ...args);
    expect(stuck.runner === null && stuck.reason).toContain(
      "Groundbox is at the spend cap set in its dashboard",
    );
  });

  test("a provider that can't see the repo moves on, and says why when nothing else fits", async () => {
    const asked: string[] = [];

    const access = async (key: string) => {
      asked.push(key);

      return { cause: "missed" as const, retryAt: 1 };
    };

    const args = [none, undefined, undefined, undefined, undefined, undefined, undefined] as const;

    const moved = await decideRoute(
      { steps: [{ key: "groundbox" }, { key: "github" }] },
      job,
      ...args,
      access,
    );

    expect(moved).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [
        { key: "groundbox", reason: "provider_no_access", access: { cause: "missed", retryAt: 1 } },
      ],
    });
    // Only hosted providers are asked.
    expect(asked).toEqual(["groundbox"]);

    const stuck = await decideRoute({ steps: [{ key: "groundbox" }] }, job, ...args, async () => ({
      cause: "not_installed" as const,
    }));

    expect(stuck.runner === null && stuck.reason).toContain(
      "Groundbox's GitHub App isn't installed on this account",
    );
  });

  test("a provider that only missed the repo lately takes the job when nothing else fits", async () => {
    const access = async () => ({ cause: "missed" as const, retryAt: 1 });
    const args = [none, undefined, undefined, undefined, undefined, undefined, undefined] as const;
    expect(
      await decideRoute(
        { steps: [{ key: "groundbox" }, { key: "blacksmith" }] },
        job,
        ...args,
        access,
      ),
    ).toMatchObject({ runner: job.groundbox[0], step: "groundbox", skipped: [] });

    // Its spend limit still holds.
    const capped = await decideRoute(
      { steps: [{ key: "groundbox", spendLimit: { usd: 1 } }] },
      job,
      none,
      undefined,
      undefined,
      async () => ({ account: "acme", spentUsd: 5 }),
      undefined,
      undefined,
      undefined,
      access,
    );

    expect(capped).toMatchObject({
      runner: null,
      skipped: [{ key: "groundbox", reason: "spend_limit" }],
    });
  });

  test("the limit's skip names Groundbox's free minutes", async () => {
    const failed = await decideRoute(
      { steps: [{ key: "groundbox", limit: { percent: 80 } }] },
      job,
      none,
      undefined,
      undefined,
      undefined,
      async () => freeMinutes(2900),
    );

    expect(failed.runner === null && failed.reason).toContain(
      "acme has used 2,900 of its 3,000 free Groundbox minutes (96%), past the 80% limit",
    );
  });
});
