// Which tests failed in a job, from GitHub's annotations and the end of its log, and the pull
// request comment that lists them (src/checks/failing-tests-comment.ts posts and edits it). Pure,
// so it's tested without GitHub.

import type { Annotation } from "../github/actions-api.ts";
import type { schema } from "../db/index.ts";
import { ANSI, TIMESTAMP } from "../reports/job-failures.ts";

/** A failed test: its name as the runner printed it, the job that ran it and the job's page. */
export type FailingTest = (typeof schema.pullRequestTestFailures.$inferSelect)["failing"][number];

// Tests one job lists at most: past this a run is broken in a way the log says better.
const MAX_TESTS_PER_JOB = 20;
const MAX_NAME_CHARS = 200;

const TEST_FILE =
  /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb|exs?)$|(^|\/)test_[^/]+\.py$|_spec\.rb$/;

const clean = (name: string) => {
  const trimmed = name.replace(/\s+/g, " ").trim();

  return trimmed.length > MAX_NAME_CHARS ? `${trimmed.slice(0, MAX_NAME_CHARS - 1)}…` : trimmed;
};

/**
 * A test's name from a failure annotation on a test file, such as Vitest's and Jest's GitHub
 * reporters write ("test/a.spec.ts > suite > case"), or null for an annotation about something
 * else (a lint problem, "Process completed with exit code 1").
 */
export function testFromAnnotation(annotation: Annotation): string | null {
  if (annotation.annotation_level !== "failure") return null;
  const path = annotation.path ?? "";

  if (!TEST_FILE.test(path)) return null;
  const title = annotation.title?.trim();

  if (title) return clean(title.includes(path) ? title : `${path} > ${title}`);

  return annotation.start_line ? `${path}:${annotation.start_line}` : path;
}

// Where a Go test failed, from its own messages ("    math_test.go:7: want 2"): right after its
// "--- FAIL" line, or before it under `go test -v`, back to its "=== RUN" line.
const GO_LOCATION = /^\s+(\S+_test\.go):\d+:/;

function goTestFile(lines: string[], index: number, test: string) {
  const after = lines[index + 1]?.match(GO_LOCATION);

  if (after) return after[1];
  // Under -v, only between this test's own "=== RUN" line and its result, so a test with no
  // messages doesn't borrow the file of the test before it.
  let location: string | null = null;

  for (let i = index - 1; i >= Math.max(0, index - 50); i--) {
    if (lines[i]!.trimEnd() === `=== RUN   ${test}`) return location;
    location ??= lines[i]!.match(GO_LOCATION)?.[1] ?? null;
  }

  return null;
}

// One pattern per test runner's way of naming a failed test in its output. Each returns the name,
// given the file the runner last named (Jest names it on a line of its own) and the log's lines.
// Names leave out line numbers, so a test is still the same test after an edit moves it.
type Context = { file: string; lines: string[]; index: number };

const LOG_PATTERNS: { pattern: RegExp; name: (match: RegExpMatchArray, at: Context) => string }[] =
  [
    // Vitest: " FAIL  test/a.spec.ts > suite > case", with an optional "|project| " first.
    {
      pattern: /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+\s+>\s+.+)$/,
      name: (m) => m[1]!,
    },
    // Jest: "  ● suite › case" under " FAIL  src/a.test.ts".
    {
      pattern: /^\s*● (.+ › .+)$/,
      name: (m, { file }) => (file ? `${file} › ${m[1]}` : m[1]!),
    },
    // pytest's short summary: "FAILED tests/test_a.py::test_case - AssertionError".
    { pattern: /^FAILED (\S+::\S+)/, name: (m) => m[1]! },
    // go test: "--- FAIL: TestCase (0.01s)", named with its file when its messages say it.
    {
      pattern: /^\s*--- FAIL: (\S+)/,
      name: (m, { lines, index }) => {
        const file = goTestFile(lines, index, m[1]!);

        return file ? `${file} > ${m[1]}` : m[1]!;
      },
    },
    // cargo test: "test module::case ... FAILED".
    { pattern: /^test (\S+) \.\.\. FAILED$/, name: (m) => m[1]! },
    // RSpec's summary: "rspec ./spec/a_spec.rb:12 # Thing does it".
    { pattern: /^rspec (\S+) # (.+)$/, name: (m) => `${m[1]} # ${m[2]}` },
  ];

// Jest's file line: " FAIL  src/a.test.ts" or " FAIL src/a.test.ts (5 s)".
const JEST_FILE = /^\s*FAIL\s+(\S+\.[cm]?[jt]sx?)(?:\s+\(.*\))?$/;

/** The failed tests a job's log names, in the order it names them. */
export function testsFromLog(log: string): string[] {
  const names: string[] = [];

  const lines = log.split(/\r?\n/).map((raw) =>
    raw
      .replace(TIMESTAMP, "")
      .replace(ANSI, "")
      .replace(/^##\[error\]/, ""),
  );

  let file = "";
  lines.forEach((line, index) => {
    const fileMatch = line.match(JEST_FILE);

    if (fileMatch) {
      file = fileMatch[1]!;

      return;
    }

    for (const { pattern, name } of LOG_PATTERNS) {
      const match = line.match(pattern);

      if (match) {
        names.push(clean(name(match, { file, lines, index })));
        break;
      }
    }
  });

  return names;
}

/**
 * A failed job's tests: from its annotations when they name any, since a reporter wrote them on
 * purpose, else from its log, which is only read then. Each once, and at most MAX_TESTS_PER_JOB.
 */
export async function failedTests(
  annotations: Annotation[],
  readLog: () => Promise<string | null>,
) {
  let names = annotations.flatMap((a) => testFromAnnotation(a) ?? []);

  if (!names.length) {
    const log = await readLog();
    names = log ? testsFromLog(log) : [];
  }

  return [...new Set(names)].slice(0, MAX_TESTS_PER_JOB);
}

/** What one workflow's latest finished run on the pull request said. */
export interface WorkflowFailures {
  workflow: string;
  headSha: string;
  runId: number;
  runAttempt: number;
  failing: FailingTest[];
  // Tests that failed in an earlier run of this workflow and pass now.
  fixed: string[];
}

/**
 * The tests fixed since the comment started, after a newer run that fails `failing`: every earlier
 * failure that passes now.
 */
export function fixedTests(
  previous: Pick<WorkflowFailures, "failing" | "fixed"> | null,
  failing: FailingTest[],
): string[] {
  const now = new Set(failing.map((test) => test.name));

  const earlier = [
    ...(previous?.fixed ?? []),
    ...(previous?.failing.map((test) => test.name) ?? []),
  ];

  return [...new Set(earlier)].filter((name) => !now.has(name));
}

/** Whether `run` came after `than`: a later run, or a later attempt of the same run. */
export function isNewerRun(
  run: { runId: number; runAttempt: number },
  than: { runId: number; runAttempt: number },
) {
  return run.runId > than.runId || (run.runId === than.runId && run.runAttempt > than.runAttempt);
}

// Marks the comment as the App's failing tests comment for anyone reading the raw Markdown.
export const COMMENT_MARKER = "<!-- kinhin-relay:failing-tests -->";

// Rows the comment lists at most, past which it says how many more.
const MAX_ROWS = 25;

const short = (sha: string) => sha.slice(0, 7);
const code = (text: string) => `\`${text.replace(/`/g, "'").replace(/\|/g, "\\|")}\``;

/**
 * The comment's Markdown: the failing tests with a link to each job's log, then the ones fixed
 * since it was posted. Null when there's nothing to say yet (no failure was ever seen).
 */
export function failingTestsComment(workflows: WorkflowFailures[]): string | null {
  const failing = workflows.flatMap((w) => w.failing.map((test) => ({ ...test, sha: w.headSha })));
  const fixed = [...new Set(workflows.flatMap((w) => w.fixed))];

  if (!failing.length && !fixed.length) return null;
  // The newest run's commit is the pull request's head as far as finished runs know.
  const latest = workflows.reduce((a, b) => (isNewerRun(b, a) ? b : a));
  const head = latest.headSha;
  const lines = [COMMENT_MARKER];

  if (failing.length) {
    lines.push(
      `**${failing.length} failing ${failing.length === 1 ? "test" : "tests"}** as of ${short(head)}`,
      "",
      "| Test | Log |",
      "| --- | --- |",
      ...failing.slice(0, MAX_ROWS).map((test) => {
        const older = test.sha !== head ? ` (${short(test.sha)})` : "";

        return `| ${code(test.name)} | [${test.job.replace(/[|[\]]/g, " ")}](${test.url})${older} |`;
      }),
    );

    if (failing.length > MAX_ROWS) lines.push("", `And ${failing.length - MAX_ROWS} more.`);
  } else {
    lines.push(`**All tests pass** as of ${short(head)}.`);
  }

  if (fixed.length) {
    lines.push(
      "",
      `<details><summary>Fixed since the first failure (${fixed.length})</summary>`,
      "",
      "| Fixed test |",
      "| --- |",
      ...fixed.slice(0, MAX_ROWS).map((name) => `| ~~${code(name)}~~ |`),
      ...(fixed.length > MAX_ROWS ? ["", `And ${fixed.length - MAX_ROWS} more.`] : []),
      "",
      "</details>",
    );
  }

  lines.push(
    "",
    "<sub>This comment updates as runs finish. Turn it off with `comments: { failing-tests: false }` in kinhin-relay.yml.</sub>",
  );

  return lines.join("\n");
}
