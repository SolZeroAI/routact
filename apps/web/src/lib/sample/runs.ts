// Runs, jobs and steps for the dev preview (lib/sample/answers.ts), like GET /api/runs and
// /api/runs/jobs.
import {
  parseRunFilters,
  runAgent,
  type RunFilterOptions,
  runMatches,
  tallyRunFilters,
} from "@kinhin-relay/api-types";
import { relayInputs } from "@kinhin-relay/runner-order";
import type { RouteWalk } from "../route-walk";
import { SAMPLE_FAILED_JOB } from "./evaluations";
import type { Environment, TypicalTime } from "../job-times";
import type {
  HistoryJob,
  JobFailure,
  JobStep,
  JobsReport,
  Run,
  RunHeader,
  RunJob,
  RunJobs,
  RunsReport,
} from "../runs.ts";

/** A made-up commit sha for sample data, the same for the same number. */
export const sampleSha = (n: number) =>
  `${((n * 2_654_435_761) >>> 0).toString(16).padStart(8, "0")}${"0".repeat(32)}`;

/** Made-up GitHub accounts for sample data. */
export const sampleActor = (n: number) => (n % 3 === 0 ? "hubot" : "octocat");

/** An example failure for a sample job. */
export function sampleJobFailure(jobId?: number): JobFailure {
  // The provider refusing a job in its own setup (sample evaluations' `:refused-<n>`).
  if (jobId === SAMPLE_FAILED_JOB + 1)
    return {
      failedStep: "2. Set up runner",
      runnerFailed: false,
      annotations: [
        "CI on Boat VMs needs the $20/month plan or higher. Start it at https://boat.dev/dashboard (or `boat billing`), then re-run the job.",
        "Process completed with exit code 1.",
      ],
      log: [
        "Complete job name: unit tests",
        "A job started hook has been configured by the self-hosted runner administrator",
        "##[group]Run '/home/runner/actions-runner/boat-job-started.sh'",
        "shell: /usr/bin/bash --noprofile --norc -e -o pipefail {0}",
        "##[endgroup]",
        "##[error]CI on Boat VMs needs the $20/month plan or higher. Start it at https://boat.dev/dashboard (or `boat billing`), then re-run the job.",
        "##[error]Process completed with exit code 1.",
      ],
      cause: { kind: "config", confidence: 0.9, passesOnRerun: 0.05, rerun: "fails" },
    };

  return {
    failedStep: "6. Run pnpm check",
    runnerFailed: false,
    annotations: [],
    log: [
      "##[group]Run pnpm check",
      "pnpm check",
      "##[endgroup]",
      "> kinhin-relay@ check /home/runner/work/app/app",
      "> pnpm lint && pnpm typecheck",
      "",
      "src/routes/runs.ts(49,7): error TS18047: 'user' is possibly 'null'.",
      " ELIFECYCLE  Command failed with exit code 2.",
      "##[error]Process completed with exit code 2.",
    ],
    cause: { kind: "lint", confidence: 0.92, passesOnRerun: 0.04, rerun: "fails" },
  };
}

const now = Date.now();

const MIN = 60_000;

// `agents` as workflow_run.agent stores them: the agents a commit names.
const SAMPLE_PRS = [
  {
    branch: "fix-flaky-cache",
    pullRequest: 214,
    title: "Fix the flaky cache test",
    agents: "claude",
  },
  { branch: "main", pullRequest: null, title: "Bump the Node version", agents: null },
  {
    branch: "faster-builds",
    pullRequest: 211,
    title: "Build packages in parallel",
    agents: "claude,codex",
  },
  {
    branch: "claude/run-filters",
    pullRequest: 216,
    title: "Add filters to the History page",
    agents: null,
  },
];

/** A made-up branch and pull request for sample run `n`. */
const sampleBranch = (n: number) => SAMPLE_PRS[n % SAMPLE_PRS.length]!;

/** Sample run `n`'s commit, who started it, and its branch and pull request. */
export function sampleRunInfo(n: number) {
  const { agents, ...branch } = sampleBranch(n);

  return {
    sha: sampleSha(n),
    actor: sampleActor(n),
    agent: runAgent(agents, branch.branch),
    defaultBranch: "main",
    ...branch,
  };
}

function sampleRun(run: Partial<Run> & Pick<Run, "runId">): Run {
  const sample: Omit<Run, "jobMs"> = {
    repositoryId: 1,
    repository: "acme/app",
    runAttempt: 1,
    workflow: "CI",
    title: null,
    event: "push",
    actor: sampleActor(run.runId),
    sha: sampleSha(run.runId),
    branch: "main",
    defaultBranch: "main",
    pullRequest: null,
    url: "https://github.com",
    status: "completed",
    conclusion: "success",
    startedAt: now - 12 * MIN,
    updatedAt: now - 9 * MIN,
    wallMs: 161_000,
    environments: ["container", "github:linux-2-core"],
    routed: true,
    usualMs: 170_000,
    supersededBy: null,
    ...run,
    agent: run.agent ?? runAgent(null, run.branch ?? "main"),
  };

  // Jobs run side by side, so a run's CI time is usually a few times its wall time.
  return { ...sample, jobMs: run.jobMs ?? Math.round((sample.wallMs ?? 0) * 2.5) };
}

const SAMPLE_ENVIRONMENTS: Environment[] = [
  { key: "github:linux-2-core", label: "ubuntu-latest", detail: "GitHub-hosted" },
  { key: "container", label: "Cloudflare Container", detail: "standard-1" },
  { key: "machine:sample", label: "Ada's MacBook Pro", detail: "MacBook Pro · Apple M3 Max" },
];

/** Example runs for `VITE_AUTH_DISABLED=true` dev builds, which have no API. */
export function sampleRuns(): RunsReport {
  return {
    days: 14,
    environments: SAMPLE_ENVIRONMENTS,
    // Newest first, as the API lists them.
    runs: [
      sampleRun({
        runId: 6,
        title: "docs: add the runs view design",
        event: "pull_request",
        pullRequest: 216,
        branch: "claude/runs-view-design",
        status: "in_progress",
        conclusion: null,
        startedAt: now - 65_000,
        updatedAt: now - 5_000,
        wallMs: null,
      }),
      sampleRun({
        runId: 5,
        title: "feat(api,web): count lint runs in the free check savings",
        event: "pull_request",
        pullRequest: 193,
        branch: "feat/lint-savings",
      }),
      sampleRun({
        runId: 7,
        title: "feat(api,web): count lint runs in the free check savings",
        event: "pull_request",
        pullRequest: 193,
        branch: "feat/lint-savings",
        conclusion: "cancelled",
        startedAt: now - 15 * MIN,
        updatedAt: now - 12 * MIN,
        wallMs: 74_000,
        supersededBy: { runId: 5, runAttempt: 1 },
      }),
      sampleRun({
        runId: 4,
        repository: "acme/ci-tests",
        title: "fix(api): start a new pick runner when a relay job is left without one",
        event: "pull_request",
        pullRequest: 12,
        branch: "feat/fix-picks",
        conclusion: "failure",
        startedAt: now - 25 * MIN,
        updatedAt: now - 21 * MIN,
        wallMs: 231_000,
        usualMs: 120_000,
        environments: ["container", "machine:sample", "github:linux-2-core"],
      }),
      sampleRun({
        runId: 3,
        workflow: "Release",
        title: "chore: release 1.4.0",
        routed: false,
        startedAt: now - 40 * MIN,
        updatedAt: now - 39 * MIN,
        wallMs: 52_000,
        usualMs: 61_000,
        environments: ["github:linux-2-core"],
      }),
      sampleRun({
        runId: 8,
        title: "docs: add the runs view design",
        event: "pull_request",
        pullRequest: 216,
        branch: "claude/runs-view-design",
        startedAt: now - 70 * MIN,
        updatedAt: now - 67 * MIN,
        wallMs: 148_000,
      }),
      sampleRun({
        runId: 9,
        title: "docs: add the runs view design",
        event: "pull_request",
        pullRequest: 216,
        branch: "claude/runs-view-design",
        conclusion: "failure",
        startedAt: now - 2 * 60 * MIN,
        updatedAt: now - 2 * 60 * MIN + 3 * MIN,
        wallMs: 190_000,
      }),
      sampleRun({
        runId: 10,
        title: "chore: release 1.4.0",
        sha: sampleSha(3),
        startedAt: now - 41 * MIN,
        updatedAt: now - 38 * MIN,
        wallMs: 158_000,
      }),
      sampleRun({
        runId: 11,
        title: "fix(web): keep the range when switching workspaces",
        startedAt: now - 3 * 60 * MIN,
        updatedAt: now - 3 * 60 * MIN + 3 * MIN,
        wallMs: 166_000,
      }),
      sampleRun({
        runId: 12,
        title: "Build packages in parallel",
        event: "pull_request",
        pullRequest: 211,
        branch: "faster-builds",
        agent: runAgent("claude,codex", null),
        startedAt: now - 5 * 60 * MIN,
        updatedAt: now - 5 * 60 * MIN + 2 * MIN,
        wallMs: 118_000,
        usualMs: 170_000,
      }),
      sampleRun({
        runId: 13,
        title: "Build packages in parallel",
        event: "pull_request",
        pullRequest: 211,
        branch: "faster-builds",
        agent: runAgent("claude", null),
        startedAt: now - 6 * 60 * MIN,
        updatedAt: now - 6 * 60 * MIN + 3 * MIN,
        wallMs: 171_000,
      }),
      sampleRun({
        runId: 2,
        workflow: "Nightly",
        title: null,
        event: "schedule",
        actor: null,
        conclusion: "timed_out",
        routed: false,
        startedAt: now - 9 * 60 * MIN,
        updatedAt: now - 9 * 60 * MIN + 15 * MIN,
        wallMs: 15 * MIN + 12_000,
        usualMs: null,
        environments: ["github:linux-2-core"],
      }),
    ].sort((a, b) => b.updatedAt - a.updatedAt),
    truncated: false,
  };
}

// A sample run's pick: the machine was busy, so GitHub-hosted took it.
const SAMPLE_WALK: RouteWalk = {
  step: "github",
  skipped: [
    {
      key: "machine",
      reason: "machine_full",
      full: [{ machine: "MacBook Pro", running: 2, slots: 2 }],
    },
  ],
  notInOrder: [],
  ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
};

// Usual times for the sample runs' jobs, by name.
const SAMPLE_TYPICAL: Record<string, TypicalTime> = {
  Lint: { medianMs: 22_000, p90Ms: 26_000, samples: 50 },
  Test: { medianMs: 140_000, p90Ms: 170_000, samples: 44 },
  Typecheck: { medianMs: 39_000, p90Ms: 45_000, samples: 31 },
};

/** Example jobs for a sample run: one from sampleRuns, or one the sample job list names. */
export function sampleRunJobs(run: Pick<Run, "runId">): RunJobs {
  const listed = sampleRuns().runs.find((each) => each.runId === run.runId);

  const header: RunHeader = {
    repository: "acme/app",
    workflow: "CI",
    title: null,
    event: "push",
    actor: sampleActor(run.runId),
    sha: sampleSha(run.runId),
    branch: "main",
    pullRequest: null,
    url: "https://github.com",
    status: "completed",
    conclusion: "success",
    ...listed,
    agent: listed?.agent ?? null,
  };

  if (!listed) {
    const jobs = sampleJobs(14).jobs.filter((job) => job.runId === run.runId);

    return {
      run: jobs[0]
        ? { ...header, repository: jobs[0].repository, workflow: jobs[0].workflow }
        : null,
      environments: SAMPLE_ENVIRONMENTS,
      jobs: jobs.reverse().map((job) => ({ ...job, status: "completed", typical: null })),
      walk: null,
    };
  }

  const start = listed.startedAt ?? now;

  const job = (
    id: number,
    name: string,
    environment: string,
    waitS: number,
    runS: number,
    conclusion = "success",
  ): RunJob => ({
    id,
    name,
    environment,
    status: "completed",
    conclusion,
    queuedAt: start,
    startedAt: start + waitS * 1000,
    completedAt: start + (waitS + runS) * 1000,
    typical: SAMPLE_TYPICAL[name] ?? null,
  });

  if (run.runId === 6)
    return {
      run: header,
      walk: SAMPLE_WALK,
      environments: SAMPLE_ENVIRONMENTS,
      jobs: [
        job(61, "Lint", "container", 2, 21),
        {
          ...job(62, "Test", "github:linux-2-core", 6, 0),
          status: "in_progress",
          conclusion: null,
          completedAt: null,
        },
        {
          ...job(63, "Typecheck", "machine:sample", 0, 0),
          status: "queued",
          conclusion: null,
          startedAt: null,
          completedAt: null,
        },
      ],
    };

  return {
    run: header,
    walk: null,
    environments: SAMPLE_ENVIRONMENTS,
    jobs: {
      4: [
        job(41, "Lint", "container", 22, 24),
        job(42, "Typecheck", "machine:sample", 190, 41),
        job(43, "Test", "github:linux-2-core", 8, 150, "failure"),
      ],
      2: [job(21, "End-to-end", "github:linux-2-core", 12, 15 * 60, "timed_out")],
      7: [
        job(71, "Lint", "container", 20, 23),
        job(72, "Test", "github:linux-2-core", 7, 47, "cancelled"),
      ],
    }[run.runId] ?? [
      job(51, "Lint", "container", 20, 23),
      job(52, "Test", "github:linux-2-core", 7, 131),
    ],
  };
}

/** Example job list for `VITE_AUTH_DISABLED=true` dev builds. */
export function sampleJobs(days: number): JobsReport {
  const names = ["Lint", "Typecheck", "Test", "Build"];

  const environments = [
    "container",
    "machine:sample",
    "github:linux-2-core",
    "github:linux-2-core",
  ];

  const jobs = Array.from({ length: 36 }, (_, index): HistoryJob => {
    const completedAt = now - index * 37 * MIN;
    const runMs = (20 + ((index * 53) % 170)) * 1000;
    const startedAt = completedAt - runMs;
    const runId = 500 - Math.floor(index / 4);

    return {
      id: 1000 - index,
      runId,
      ...sampleRunInfo(runId),
      runAttempt: 1,
      ...(index % 9 === 4
        ? { repositoryId: 2, repository: "acme/ci-tests" }
        : { repositoryId: 1, repository: "acme/app" }),
      workflow: index % 7 === 3 ? "Release" : "CI",
      name: names[index % 4]!,
      environment: environments[index % 4]!,
      conclusion: index % 11 === 5 ? "failure" : index % 13 === 7 ? "cancelled" : "success",
      queuedAt: startedAt - ((index * 17) % 90) * 1000,
      startedAt,
      completedAt,
      // The Mac's jobs report what they used.
      ...(index % 4 === 1 && {
        usage: {
          cpuP95: 0.25 + ((index * 29) % 70) / 100,
          cpuPeak: Math.min(0.4 + ((index * 29) % 70) / 100, 1),
          memoryP95Mb: 900 + ((index * 337) % 2600),
          memoryPeakMb: 1100 + ((index * 337) % 2600),
          cpus: 4,
          memoryMb: 8192,
          samples: Math.round(runMs / 5000),
        },
      }),
    };
  });

  return { days, environments: SAMPLE_ENVIRONMENTS, jobs, truncated: false };
}

/** Example steps for a sample job, spread over its run time. */
export function sampleJobSteps(job: Pick<RunJob, "startedAt" | "completedAt" | "conclusion">) {
  const names = [
    "Set up job",
    "Run actions/checkout@v6",
    "Run pnpm/action-setup@v6",
    "Run actions/setup-node@v6",
    "Run pnpm install --frozen-lockfile",
    "Run pnpm check",
    "Post Run actions/checkout@v6",
    "Complete job",
  ];

  const shares = [0.04, 0.06, 0.05, 0.1, 0.25, 0.48, 0.01, 0.01];
  const start = job.startedAt ?? now;
  const end = job.completedAt ?? now;
  let at = start;

  return names.map((name, index): JobStep => {
    const from = at;
    at = index === names.length - 1 ? end : from + (end - start) * shares[index]!;
    const failed = job.conclusion === "failure" && name === "Run pnpm check";
    const live = job.completedAt === null && index === names.length - 1;

    return {
      number: index + 1,
      name,
      status: live ? "in_progress" : "completed",
      conclusion: live ? null : failed ? "failure" : "success",
      startedAt: from,
      completedAt: at,
    };
  });
}

/** Whether a sample run or job matches the run filters in a query, as the API would. */
export function sampleMatches(
  item: Pick<Run, "workflow" | "actor" | "branch" | "agent" | "pullRequest"> & {
    event?: string | null;
  },
  q: URLSearchParams,
) {
  return runMatches(parseRunFilters(Object.fromEntries(q)), sampleFilterable(item));
}

const sampleFilterable = (
  item: Pick<Run, "workflow" | "actor" | "branch" | "agent" | "pullRequest"> & {
    event?: string | null;
  },
) => ({
  workflow: item.workflow,
  person: item.actor,
  branch: item.branch,
  // Sample jobs don't say what triggered their run.
  event: item.event ?? (item.pullRequest ? "pull_request" : "push"),
  agent: item.agent,
});

/** What each run filter can be set to over the sample runs, like GET /api/runs/filters. */
export const sampleFilterOptions = (): RunFilterOptions =>
  tallyRunFilters(sampleRuns().runs.map(sampleFilterable));
