import { DurableObject } from "cloudflare:workers";
import { LINT_PORT, type LintResult, type LintTool } from "@kinhin-relay/lint-runner/protocol";
import { containerRunnerAllowed } from "../routing/container-runner.ts";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { recordRepoCheck } from "../checks/free-checks.ts";
import { GitHubAccessError } from "../github/github-api.ts";
import {
  completeCheckRun,
  pullRequestFiles,
  repoTarball,
  startCheckRun,
  type CheckRunOutput,
} from "../github/repos-api.ts";
import type { CheckResult } from "../checks/native-checks.ts";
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
import { loadRepoConfig } from "../checks/repo-config.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";

// ½ vCPU, 4 GiB, like the container runners: the smallest size the durable_object scheduling
// policy offers that fits Node and the linters.
const INSTANCE = "standard-1";

// How long the container's server gets to come up.
const BOOT_TIMEOUT_MS = 60_000;

// Longer than the container gives all its tools together, so the container answers first.
const LINT_TIMEOUT_MS = 12 * 60_000;

// One per commit to lint (see lintTarget for the name), or per native lint job (`job:<id>`). Reads the repo's `checks.lint`, opens a
// check run per tool, boots the lint container without internet access, streams the commit's
// tarball into it, finishes each check run with its tool's result, and stops the container.
// Everything happens in the alarm, so a redelivered webhook never opens the runs twice.
export class LintRunner extends DurableObject<Env> {
  // Idempotent: a second start for the same commit does nothing.
  async start(work: LintWork): Promise<void> {
    if (await this.ctx.storage.get("started")) return;
    await this.ctx.storage.put({ started: true, work });
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const work = await this.ctx.storage.get<LintWork>("work");

    if (!work) return;
    // One attempt: a failed run reports itself on the check runs instead of retrying.
    await this.ctx.storage.delete("work");
    const token = await checksAppToken(this.env, work.installationId);
    // Read alongside the config and the lint, since only the finished check runs need it.
    const changed = this.changed(work, token);
    const config = await loadRepoConfig(token, work.repo);

    // An invalid file fails the main App's PR title check with the reason; nothing to add here.
    if (config.kind !== "config" || !config.lint) return;

    const results = await this.run(
      work,
      { checks: token },
      config.lint.tools,
      config.lint.paths,
      changed,
    );

    // For the Usage and Activity savings: a lint run that reported stands in for one Actions job.
    // A native `checks/lint` job is counted by its PickRunner instead, once per job. A failure here
    // only loses the count.
    if (Array.isArray(results))
      await recordRepoCheck(createDb(this.env.DB), work.repo, {
        check: "Lint",
        pullRequest: work.pullRequest ?? null,
        headSha: work.headSha,
        conclusion: lintJobResult(results).ok ? "success" : "failure",
        url: null,
      }).catch((error) =>
        logStep("error", work, { error: `saving not recorded: ${errorMessage(error)}` }),
      );
  }

  /**
   * For a native `checks/lint` workflow job (src/checks/native-checks.ts): lints a commit now with the
   * job's own tools, whatever kinhin-relay.yml says, and returns the job's verdict.
   *
   * The commit is read with `jobToken`, the job's own GITHUB_TOKEN, so the repo needs no App that
   * can read its code. The token is used for that one download and never stored. Where the Checks
   * App is installed the check runs are posted as usual; elsewhere the problems come back as
   * annotations for the job. `log` is what happened, for the caller's own log line, and `lines`
   * is the step's log.
   */
  async lintJob(
    target: { repo: string; headSha: string },
    tools: LintTool[],
    paths: string[],
    jobToken?: string,
  ): Promise<{ result: CheckResult; log?: Record<string, unknown>; lines?: string[] }> {
    // Each container is billed to us, like the webhook path in startLintChecks.
    if (!containerRunnerAllowed(this.env.CONTAINER_RUNNER_ORGS, target.repo.split("/")[0]))
      return {
        result: { ok: false, reason: "Kinhin Relay doesn't run lint containers for this org yet." },
      };
    const startedAt = Date.now();

    const installationId = await checksAppInstallationId(this.env, target.repo).catch((error) => {
      if (!jobToken) throw error;

      return null;
    });

    if (!installationId && !jobToken)
      return {
        result: {
          ok: false,
          reason: `Install the Kinhin Relay Checks App on ${target.repo} to run lint there.`,
        },
      };
    const checks = installationId ? await checksAppToken(this.env, installationId) : undefined;
    const timing: LintTiming = {};

    const results = await this.run(
      { installationId: installationId ?? undefined, ...target },
      { checks, job: jobToken },
      tools,
      paths,
      Promise.resolve(null),
      timing,
    );

    // The caller logs this with the job: this object's own log lines don't reliably show for a
    // run that another object called.
    const log = {
      checksApp: Boolean(checks),
      ...timing,
      durationMs: Date.now() - startedAt,
      ...(Array.isArray(results) ? resultsLog(results) : {}),
    };

    return {
      result: lintJobResult(results, checks ? "checks" : "job"),
      log,
      // What the tools printed, for the job's step log.
      lines: Array.isArray(results) ? lintJobLog(results) : undefined,
    };
  }

  // The lines a pull request changes, to mark the other problems as likely pre-existing. Without
  // them every problem reads as plain, which loses only the hint.
  private async changed(work: LintWork, token: string): Promise<ChangedLines | null> {
    if (!work.pullRequest) return null;

    try {
      const files = await pullRequestFiles(token, work.repo, work.pullRequest);

      return files && changedLines(files);
    } catch (error) {
      logStep("error", work, { error: `changed lines not read: ${errorMessage(error)}` });

      return null;
    }
  }

  // Lints in the container and stops it. With the Checks App's token it opens a check run per
  // tool and finishes them. The commit is read with a job's own token when there is one.
  private async run(
    work: LintTarget,
    tokens: { checks?: string; job?: string },
    tools: LintTool[],
    paths: string[],
    changed: Promise<ChangedLines | null>,
    timing: LintTiming = {},
  ): Promise<LintResult[] | { error: string }> {
    const startedAt = Date.now();
    const token = tokens.checks;
    // The job's own token first. A job without `contents: read` falls back to the Checks App.
    const codeTokens: CodeToken[] = [];

    if (tokens.job) codeTokens.push({ from: "job", token: tokens.job });

    if (token) codeTokens.push({ from: "checks", token });

    const checkRuns = new Map(
      token
        ? await Promise.all(
            tools.map(
              async (tool) =>
                [
                  tool,
                  await startCheckRun(token, work.repo, lintCheckName(tool), work.headSha),
                ] as const,
            ),
          )
        : [],
    );

    const finish = (output: (tool: LintTool) => CheckRunOutput) =>
      Promise.all(
        [...checkRuns].map(([tool, id]) =>
          completeCheckRun(token!, work.repo, id, output(tool)).catch((error) =>
            logStep("error", work, {
              tool,
              error: `check run not finished: ${errorMessage(error)}`,
            }),
          ),
        ),
      );

    let results: LintResult[];

    try {
      results = await this.lint(work, codeTokens, tools, paths, timing);
    } catch (error) {
      // GitHub refuses, or answers 404 for a private repo, when the job's token can't read code.
      const hint =
        tokens.job && error instanceof GitHubAccessError
          ? ". Give the job `permissions: contents: read`."
          : "";

      const reason = errorMessage(error) + hint;
      logStep("error", work, { error: reason, durationMs: Date.now() - startedAt, ...timing });
      await finish(() => lintUnavailableOutput(reason));

      return { error: reason };
    } finally {
      // A run that failed before the container started has nothing to stop.
      if (this.ctx.container?.running) await this.ctx.container.destroy().catch(() => undefined);
    }

    const byTool = new Map(results.map((result) => [result.tool, result]));
    const context = { repo: work.repo, headSha: work.headSha, changed: await changed };
    await finish((tool) => {
      const result = byTool.get(tool);

      return result
        ? lintCheckOutput(result, context)
        : lintUnavailableOutput("the container skipped it");
    });
    logStep("finished", work, {
      durationMs: Date.now() - startedAt,
      ...timing,
      ...resultsLog(results),
    });

    return results;
  }

  // Reads the commit first, so a token GitHub refuses fails the run at once, before any container
  // starts. The tarball's body then waits while the container boots.
  private async lint(
    work: LintTarget,
    tokens: CodeToken[],
    tools: LintTool[],
    paths: string[],
    timing: LintTiming,
  ): Promise<LintResult[]> {
    const container = this.ctx.container;

    if (!container) throw new Error("no container is configured");
    const startedAt = Date.now();
    const tarball = await readCommit(work, tokens, timing);
    timing.readMs = Date.now() - startedAt;

    if (!container.running)
      container.start({ image: container.images.lint, instance: INSTANCE, enableInternet: false });
    const port = container.getTcpPort(LINT_PORT);
    await waitForHealth(port);
    timing.bootMs = Date.now() - startedAt - timing.readMs;
    const query = new URLSearchParams({ tools: tools.join(",") });

    for (const path of paths) query.append("path", path);

    const response = await port.fetch(`http://lint/lint?${query}`, {
      method: "POST",
      body: tarball,
      signal: AbortSignal.timeout(LINT_TIMEOUT_MS),
    });

    const body = (await response.json()) as { results?: LintResult[]; error?: string };

    if (!response.ok || !body.results)
      throw new Error(body.error ?? `the container answered ${response.status}`);

    return body.results;
  }
}

// What a run reports about itself: which token read the commit, and how long the read and the
// container's boot took.
export interface LintTiming {
  codeRead?: "job" | "checks";
  readMs?: number;
  bootMs?: number;
}

// Tries each token in order, the next one only when GitHub refuses one.
async function readCommit(work: LintTarget, tokens: CodeToken[], timing: LintTiming) {
  for (const [index, { from, token }] of tokens.entries()) {
    try {
      const tarball = await repoTarball(token, work.repo, work.headSha);
      timing.codeRead = from;

      return tarball;
    } catch (error) {
      if (!(error instanceof GitHubAccessError) || index === tokens.length - 1) throw error;
    }
  }

  throw new Error("no token to read the commit with");
}

async function waitForHealth(port: Fetcher) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;

  for (;;) {
    try {
      if ((await port.fetch("http://lint/health")).ok) return;
    } catch {
      // Not listening yet.
    }

    if (Date.now() > deadline) throw new Error("the lint container didn't start");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

type CodeToken = { from: NonNullable<LintTiming["codeRead"]>; token: string };

// A commit to lint. A native job without the Checks App has no installation.
type LintTarget = Pick<LintWork, "repo" | "headSha"> & { installationId?: number };

const resultsLog = (results: LintResult[]) => ({
  results: results.map(({ tool, status, total, durationMs }) => ({
    tool,
    status,
    total,
    durationMs,
  })),
});

function logStep(step: "error" | "finished", work: LintTarget, fields: Record<string, unknown>) {
  (step === "error" ? log.error : log.info)("lint.step", `lint runner ${step}`, {
    step: step.replace(" ", "_"),
    repo: work.repo,
    headSha: work.headSha,
    installationId: work.installationId,
    ...fields,
  });
}
