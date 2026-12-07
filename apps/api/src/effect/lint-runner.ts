import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type { Fields } from "@kinhin-relay/log";
import { LINT_PORT, type LintResult, type LintTool } from "@kinhin-relay/lint-runner/protocol";
import { recordRepoCheck } from "../checks/free-checks.ts";
import {
  changedLines,
  checksAppInstallationId,
  checksAppToken,
  lintCheckName,
  lintCheckOutput,
  lintJobLog,
  lintJobResult,
  lintUnavailableOutput,
  type ChangedLines,
  type LintWork,
} from "../checks/lint-check.ts";
import type { CheckResult } from "../checks/native-checks.ts";
import { loadRepoConfig } from "../checks/repo-config.ts";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { GitHubAccessError } from "../github/github-api.ts";
import {
  completeCheckRun,
  pullRequestFiles,
  repoTarball,
  startCheckRun,
  type CheckRunOutput,
} from "../github/repos-api.ts";
import { log } from "../log.ts";
import { containerRunnerAllowed } from "../routing/container-runner.ts";
import { CallFailed, call } from "./call.ts";
import { timed, Unanswered, waitForServer } from "./container-server.ts";
import { forget, stored } from "./durable-storage.ts";
import { WorkerEnv } from "./worker-env.ts";

// ½ vCPU, 4 GiB, like the container runners: the smallest size the durable_object scheduling
// policy offers that fits Node and the linters.
const INSTANCE = "standard-1";

// How long the container's server gets to come up.
const BOOT_TIMEOUT_MS = 60_000;

// Longer than the container gives all its tools together, so the container answers first.
const LINT_TIMEOUT_MS = 12 * 60_000;

type Container = NonNullable<DurableObjectState["container"]>;

/** A lint run that couldn't finish: no container, no answer, or the container's own error. */
class LintFailed extends Data.TaggedError("LintFailed")<{ readonly message: string }> {}

// What a run reports about itself: which token read the commit, and how long the read and the
// container's boot took.
export interface LintTiming {
  codeRead?: "job" | "checks";
  readMs?: number;
  bootMs?: number;
}

type CodeToken = { from: NonNullable<LintTiming["codeRead"]>; token: string };

// A commit to lint. A native job without the Checks App has no installation.
type LintTarget = Pick<LintWork, "repo" | "headSha"> & { installationId?: number };

/** A run's answer: each tool's result, or why it couldn't run. */
type LintOutcome = LintResult[] | { error: string };

const attempt = call;

/** Why a lint run couldn't finish. */
type RunFailure = CallFailed | LintFailed | Unanswered;

const resultsLog = (results: LintResult[]) => ({
  results: results.map(({ tool, status, total, durationMs }) => ({
    tool,
    status,
    total,
    durationMs,
  })),
});

function logStep(step: "error" | "finished", work: LintTarget, fields: Fields) {
  const write = Match.value(step).pipe(
    Match.when("error", () => log.error),
    Match.orElse(() => log.info),
  );

  write("lint.step", `lint runner ${step}`, {
    step,
    repo: work.repo,
    headSha: work.headSha,
    installationId: work.installationId,
    ...fields,
  });
}

const isAccessError = (failure: RunFailure) =>
  Predicate.isTagged(failure, "CallFailed") && failure.error instanceof GitHubAccessError;

// Tries the job's token, then the Checks App's only when GitHub refuses the first.
function readCommit(work: LintTarget, tokens: CodeToken[], timing: LintTiming) {
  const noToken = new LintFailed({ message: "no token to read the commit with" });

  const read = ({ from, token }: CodeToken) =>
    attempt(() => repoTarball(token, work.repo, work.headSha)).pipe(
      Effect.tap(() => Effect.succeed(Object.assign(timing, { codeRead: from }))),
    );

  const [first, second] = tokens.map(read);

  const fallback = (failure: CallFailed) =>
    Option.fromNullishOr(second).pipe(
      Option.filter(() => isAccessError(failure)),
      Option.getOrElse(() => Effect.fail(failure)),
    );

  const withFallback = first?.pipe(Effect.catch(fallback));

  return Option.fromNullishOr(withFallback).pipe(Option.getOrElse(() => Effect.fail(noToken)));
}

async function healthy(port: Fetcher) {
  return (await port.fetch("http://lint/health")).ok;
}

async function postLint(port: Fetcher, tarball: ReadableStream | null, query: URLSearchParams) {
  const response = await port.fetch(`http://lint/lint?${query}`, { method: "POST", body: tarball });

  // SAFETY: the lint container's server (packages/lint-runner) answers with this shape.
  const body = (await response.json()) as { results?: LintResult[]; error?: string };

  return { status: response.status, ok: response.ok, body };
}

function lintResults(answer: Awaited<ReturnType<typeof postLint>>) {
  const failure = new LintFailed({
    message: answer.body.error ?? `the container answered ${answer.status}`,
  });

  const results = Option.fromNullishOr(answer.body.results).pipe(Option.filter(() => answer.ok));

  return Effect.fromOption(results).pipe(Effect.mapError(() => failure));
}

function startContainer(container: Container) {
  return Effect.try({
    try: () =>
      container.start({ image: container.images.lint, instance: INSTANCE, enableInternet: false }),
    catch: (error) => new CallFailed({ message: errorMessage(error), error }),
  });
}

// Reads the commit first, so a token GitHub refuses fails the run at once, before any container
// starts. The tarball's body then waits while the container boots.
const lintInContainer = Effect.fnUntraced(function* (
  container: Container,
  work: LintTarget,
  tokens: CodeToken[],
  tools: LintTool[],
  paths: string[],
  timing: LintTiming,
) {
  const startedAt = Date.now();
  const tarball = yield* readCommit(work, tokens, timing);
  const readMs = Date.now() - startedAt;
  const stopped = Effect.succeed(!container.running);

  yield* startContainer(container).pipe(Effect.when(stopped));

  const port = container.getTcpPort(LINT_PORT);

  yield* waitForServer(() => healthy(port), BOOT_TIMEOUT_MS, "the lint container didn't start");

  Object.assign(timing, { readMs, bootMs: Date.now() - startedAt - readMs });

  const query = new URLSearchParams([
    ["tools", tools.join(",")],
    ...paths.map((path) => ["path", path]),
  ]);

  const answer = yield* timed(LINT_TIMEOUT_MS, "the lint container", () =>
    postLint(port, tarball, query),
  );

  return yield* lintResults(answer);
});

const noContainer = () => Effect.fail(new LintFailed({ message: "no container is configured" }));

// GitHub refuses, or answers 404 for a private repo, when the job's token can't read code.
function failureReason(failure: RunFailure, jobToken: string | undefined) {
  const hint = Match.value(Boolean(jobToken) && isAccessError(failure)).pipe(
    Match.when(true, () => ". Give the job `permissions: contents: read`."),
    Match.orElse(() => ""),
  );

  return failure.message + hint;
}

/** The tokens a run reads the commit with: the job's own first, then the Checks App's. */
function codeTokens(tokens: { checks?: string; job?: string }): CodeToken[] {
  return Arr.getSomes([
    Option.fromNullishOr(tokens.job).pipe(Option.map((token) => ({ from: "job" as const, token }))),
    Option.fromNullishOr(tokens.checks).pipe(
      Option.map((token) => ({ from: "checks" as const, token })),
    ),
  ]);
}

function openCheckRuns(token: string | undefined, work: LintTarget, tools: LintTool[]) {
  const open = (checks: string) =>
    Effect.forEach(
      tools,
      (tool) =>
        attempt(() => startCheckRun(checks, work.repo, lintCheckName(tool), work.headSha)).pipe(
          Effect.map((id) => [tool, id] as const),
        ),
      { concurrency: "unbounded" },
    );

  return Option.fromNullishOr(token).pipe(
    Option.match({
      onNone: () => Effect.succeed<ReadonlyArray<readonly [LintTool, number]>>([]),
      onSome: open,
    }),
  );
}

/**
 * Lints in the container and stops it. With the Checks App's token it opens a check run per tool
 * and finishes them. The commit is read with a job's own token when there is one.
 */
const runLint = Effect.fnUntraced(function* (
  container: Container | undefined,
  work: LintTarget,
  tokens: { checks?: string; job?: string },
  tools: LintTool[],
  paths: string[],
  changed: Promise<ChangedLines | null>,
  timing: LintTiming,
) {
  const startedAt = Date.now();
  const checkRuns = yield* openCheckRuns(tokens.checks, work, tools);

  const finishRun =
    (output: (tool: LintTool) => CheckRunOutput) => (run: readonly [LintTool, number]) =>
      attempt(() => completeCheckRun(tokens.checks!, work.repo, run[1], output(run[0]))).pipe(
        Effect.catch((failure) =>
          Effect.succeed(failure.message).pipe(
            Effect.map((message) =>
              logStep("error", work, { tool: run[0], error: `check run not finished: ${message}` }),
            ),
          ),
        ),
      );

  const finish = (output: (tool: LintTool) => CheckRunOutput) =>
    Effect.forEach(checkRuns, finishRun(output), { concurrency: "unbounded" });

  // A run that failed before the container started has nothing to stop.
  const stop = attempt(async () => container?.running && container.destroy()).pipe(Effect.ignore);

  const linted = Option.fromNullishOr(container).pipe(
    Option.match({
      onNone: noContainer,
      onSome: (present) => lintInContainer(present, work, codeTokens(tokens), tools, paths, timing),
    }),
  );

  const failed = Effect.fnUntraced(function* (failure: RunFailure) {
    const reason = failureReason(failure, tokens.job);

    logStep("error", work, { error: reason, durationMs: Date.now() - startedAt, ...timing });

    yield* finish(() => lintUnavailableOutput(reason));

    return { error: reason } satisfies LintOutcome;
  });

  const reported = Effect.fnUntraced(function* (results: LintResult[]) {
    const byTool = new Map(results.map((result) => [result.tool, result]));

    const context = {
      repo: work.repo,
      headSha: work.headSha,
      changed: yield* attempt(() => changed),
    };

    const output = (tool: LintTool) =>
      Option.fromNullishOr(byTool.get(tool)).pipe(
        Option.match({
          onNone: () => lintUnavailableOutput("the container skipped it"),
          onSome: (result) => lintCheckOutput(result, context),
        }),
      );

    yield* finish(output);

    logStep("finished", work, {
      durationMs: Date.now() - startedAt,
      ...timing,
      ...resultsLog(results),
    });

    return results satisfies LintOutcome;
  });

  return yield* linted.pipe(
    Effect.ensuring(stop),
    Effect.matchEffect({ onFailure: failed, onSuccess: reported }),
  );
});

// The lines a pull request changes, to mark the other problems as likely pre-existing. Without
// them every problem reads as plain, which loses only the hint.
function changedFor(work: LintWork, token: string): Promise<ChangedLines | null> {
  const unread = (failure: CallFailed) =>
    Effect.succeed(failure.message).pipe(
      Effect.map((message) =>
        logStep("error", work, { error: `changed lines not read: ${message}` }),
      ),
      Effect.map(() => null),
    );

  const read = (pullRequest: number) =>
    attempt(() => pullRequestFiles(token, work.repo, pullRequest)).pipe(
      Effect.map((files) => files && changedLines(files)),
      Effect.catch(unread),
    );

  const changed = Option.fromNullishOr(work.pullRequest).pipe(
    Option.match({ onNone: () => Effect.succeed(null), onSome: read }),
  );

  return Effect.runPromise(changed);
}

const conclusionOf = (results: LintResult[]) =>
  Match.value(lintJobResult(results).ok).pipe(
    Match.when(true, () => "success" as const),
    Match.orElse(() => "failure" as const),
  );

// For the Usage and Activity savings: a lint run that reported stands in for one Actions job. A
// native `checks/lint` job is counted by its PickRunner instead, once per job. A failure here only
// loses the count.
function recordSaving(env: Env, work: LintWork, results: LintResult[]) {
  const saving = {
    check: "Lint",
    pullRequest: work.pullRequest ?? null,
    headSha: work.headSha,
    conclusion: conclusionOf(results),
    url: null,
  };

  return attempt(() => recordRepoCheck(createDb(env.DB), work.repo, saving)).pipe(
    Effect.catch((failure) =>
      Effect.succeed(failure.message).pipe(
        Effect.map((message) =>
          logStep("error", work, { error: `saving not recorded: ${message}` }),
        ),
      ),
    ),
  );
}

const lintCommit = Effect.fnUntraced(function* (container: Container | undefined, work: LintWork) {
  const env: Env = yield* WorkerEnv;

  // One attempt: a failed run reports itself on the check runs instead of retrying.
  yield* forget("work");

  const token = yield* attempt(() => checksAppToken(env, work.installationId));

  // Read alongside the config and the lint, since only the finished check runs need it.
  const changed = changedFor(work, token);
  const config = yield* attempt(() => loadRepoConfig(token, work.repo));

  // An invalid file fails the main App's PR title check with the reason; nothing to add here.
  const lint = Match.value(config).pipe(
    Match.when({ kind: "config" }, (found) => Option.fromNullishOr(found.lint)),
    Match.orElse(() => Option.none()),
  );

  const run = (wanted: { tools: LintTool[]; paths: string[] }) =>
    runLint(container, work, { checks: token }, wanted.tools, wanted.paths, changed, {}).pipe(
      Effect.flatMap((outcome) =>
        Effect.transposeOption(
          Option.liftPredicate(outcome, Array.isArray).pipe(
            Option.map((results) => recordSaving(env, work, results)),
          ),
        ),
      ),
    );

  yield* Effect.transposeOption(Option.map(lint, run));
});

/**
 * The LintRunner's alarm: lints the stored commit with the tools its repo's `checks.lint` names.
 */
export const lintAlarm = Effect.fn("lint.alarm")(function* (container: Container | undefined) {
  const work = yield* stored<LintWork>("work");

  yield* Effect.transposeOption(
    Option.fromNullishOr(work).pipe(Option.map((found) => lintCommit(container, found))),
  );
});

/** What a native lint job gets back: its verdict, what to log with it, and its step log. */
export interface LintJobAnswer {
  result: CheckResult;
  log?: Fields;
  lines?: string[];
}

const refused = (reason: string): LintJobAnswer => ({ result: { ok: false, reason } });

const lintJobWith = Effect.fnUntraced(function* (
  container: Container | undefined,
  target: { repo: string; headSha: string },
  tools: LintTool[],
  paths: string[],
  installationId: number | null,
  jobToken: string | undefined,
) {
  const env: Env = yield* WorkerEnv;
  const startedAt = Date.now();

  const checks = yield* Effect.transposeOption(
    Option.fromNullishOr(installationId).pipe(
      Option.map((id) => attempt(() => checksAppToken(env, id))),
    ),
  );

  const checksToken = Option.getOrUndefined(checks);
  const timing: LintTiming = {};
  const lintTarget = { installationId: installationId ?? undefined, ...target };
  const tokens = { checks: checksToken, job: jobToken };
  const ran = runLint(container, lintTarget, tokens, tools, paths, Promise.resolve(null), timing);
  const results = yield* ran;
  const reported = Option.liftPredicate(results, Array.isArray);

  const details = Match.value(checksToken).pipe(
    Match.when(Match.undefined, () => "job" as const),
    Match.orElse(() => "checks" as const),
  );

  // The caller logs this with the job: this object's own log lines don't reliably show for a run
  // that another object called.
  const logFields = {
    checksApp: Option.isSome(checks),
    ...timing,
    durationMs: Date.now() - startedAt,
    ...Option.getOrElse(Option.map(reported, resultsLog), () => ({})),
  };

  return {
    result: lintJobResult(results, details),
    log: logFields,
    // What the tools printed, for the job's step log.
    lines: Option.getOrUndefined(Option.map(reported, lintJobLog)),
  } satisfies LintJobAnswer;
});

/**
 * For a native `checks/lint` workflow job (src/checks/native-checks.ts): lints a commit now with
 * the job's own tools, whatever kinhin-relay.yml says, and returns the job's verdict.
 *
 * The commit is read with `jobToken`, the job's own GITHUB_TOKEN, so the repo needs no App that
 * can read its code. The token is used for that one download and never stored. Where the Checks
 * App is installed the check runs are posted as usual; elsewhere the problems come back as
 * annotations for the job.
 */
export const lintJob = Effect.fn("lint.job")(function* (
  container: Container | undefined,
  target: { repo: string; headSha: string },
  tools: LintTool[],
  paths: string[],
  jobToken: string | undefined,
) {
  const env: Env = yield* WorkerEnv;

  // Each container is billed to us, like the webhook path in startLintChecks.
  const allowed = containerRunnerAllowed(env.CONTAINER_RUNNER_ORGS, target.repo.split("/")[0]);
  const notAllowed = refused("Kinhin Relay doesn't run lint containers for this org yet.");

  const noApp = refused(`Install the Kinhin Relay Checks App on ${target.repo} to run lint there.`);

  // Without the Checks App, a job's own token still reads the commit.
  const installation = attempt(() => checksAppInstallationId(env, target.repo)).pipe(
    Effect.catchIf(
      () => jobToken !== undefined,
      () => Effect.succeed(null),
    ),
  );

  const lintWith = (installationId: number | null) =>
    Match.value({ installationId, jobToken }).pipe(
      Match.when({ installationId: Match.null, jobToken: Match.undefined }, () =>
        Effect.succeed(noApp),
      ),
      Match.orElse(() => lintJobWith(container, target, tools, paths, installationId, jobToken)),
    );

  const linted = installation.pipe(Effect.flatMap(lintWith));

  return yield* Match.value(allowed).pipe(
    Match.when(false, () => Effect.succeed(notAllowed)),
    Match.orElse(() => linted),
  );
});
