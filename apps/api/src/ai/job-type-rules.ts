// Job types a job's name already says, like "lint", "e2e shard 1/6" or "Deploy web". These skip
// the model and win over its answer: names like these are clear, and the model leans on the
// workflow's name ("CI / tests" in a Deploy workflow reads as deploy). Rules apply when types are
// read, so a rule added here also sorts older jobs.
import type { JobType } from "@kinhin-relay/api-types";

const RULES: [JobType, RegExp][] = [
  [
    "lint",
    /\b(lint|linters?|linting|eslint|oxlint|biome|prettier|oxfmt|fmt|format|formatting|type ?check|typecheck|typescript|types|tsc|mypy|pyright|ruff|clippy|rustfmt|stylelint|golangci|phpstan|php cs fixer|rubocop|shellcheck|actionlint|zizmor|codeql|knip|secretlint|gitleaks|secrets? scan|commitlint)\b/,
  ],
  ["e2e", /\b(e2e|end to end|playwright|cypress|selenium|webdriver|browsers?|headless|headful)\b/],
  [
    "test",
    /\b(tests?|testing|unit|integration|specs?|jest|vitest|pytest|rspec|mocha|phpunit|junit)\b/,
  ],
  [
    "build",
    /\b(builds?|building|compil(e|ing)|bundle|bake|images?|docker|wheels?)\b|\b(x86 64|aarch64|i686|arm)( unknown)? (linux|apple|pc)\b/,
  ],
  ["deploy", /\b(deploy(s|ing|ment)?|releases?|publish(ing)?|rollout|rollback)\b/],
  [
    "other",
    /\b(dependabot|notify|notification|labels?|labeler|stale|welcome|automerge|auto merge|cleanup|triage|changes|changed (paths|files)|paths filter|summary|reports?)\b/,
  ],
];

/**
 * The type a job's name clearly says, else null for the model to sort. A name that says two
 * kinds of work ("Typecheck + tests + build") is left to the model, except that deploying
 * includes building, browser tests are tests, and a named kind of work beats housekeeping words.
 * A reusable workflow's job ("caller / job") goes by its own part.
 */
export function nameType(job: string): JobType | null {
  // GitHub names matrix legs it can't expand "${{ matrix.os }}"; those say nothing.
  if (job.includes("${{")) return null;

  // A reusable workflow's job reads "caller / job": the caller's name says less.
  const name = job
    .split(" / ")
    .at(-1)!
    .toLowerCase()
    .replace(/[_\-./:()[\]—–·|+&,]+/g, " ");

  const found = new Set(RULES.filter(([, rule]) => rule.test(name)).map(([type]) => type));

  if (found.has("deploy")) found.delete("build");

  if (found.has("e2e")) found.delete("test");

  if (found.size > 1) found.delete("other");

  return found.size === 1 ? [...found][0]! : null;
}
