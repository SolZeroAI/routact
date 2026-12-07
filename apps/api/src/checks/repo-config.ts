// A repo's Kinhin Relay settings: `kinhin-relay.yml` in `.github/` or at the repo root, read from the
// default branch so a pull request can't change the checks it gets. The App can read only these
// two files (single-file Contents permission). No file means no checks.
//
// Both GitHub Apps read this one file: the main App runs `pr-title` and `pr-description`, the
// opt-in Checks App runs `lint`. The schema stays strict and knows every key, so a typo is reported instead of ignored.
//
//   checks:
//     pr-title: true            # or { types: [feat, fix, docs] } to narrow the allowed types
//     pr-description: true      # or { min-length: 50 } to ask for more than a line
//     lint: [oxlint, oxfmt]     # or { tools: [oxlint], paths: ["apps/**"] } to scope it
//   retry: true                 # or { runner: other, max: 2 }, or false to turn it off here
//   comments:
//     failing-tests: false      # no pull request comment listing failing tests (on by default)

import { parse } from "yaml";
import { z } from "zod";
import { LINT_TOOLS, type LintTool } from "@kinhin-relay/lint-runner/protocol";
import { retrySettingsSchema, type RetrySettings } from "@kinhin-relay/runner-order";
import { repoFile } from "../github/repos-api.ts";

// The first one found wins.
export const CONFIG_PATHS = [".github/kinhin-relay.yml", "kinhin-relay.yml"] as const;

const typeList = z
  .union([z.array(z.string()), z.string()])
  .transform((value) =>
    (Array.isArray(value) ? value : value.split(/[,\n]/))
      .map((type) => type.trim())
      .filter(Boolean),
  );

const lintTools = z.array(z.enum(LINT_TOOLS)).min(1);

const schema = z
  .object({
    checks: z
      .object({
        "pr-title": z
          .union([z.boolean(), z.object({ types: typeList.optional() }).strict()])
          .optional(),
        "pr-description": z
          .union([
            z.boolean(),
            z.object({ "min-length": z.number().int().positive().optional() }).strict(),
          ])
          .optional(),
        lint: z
          .union([
            lintTools,
            z.object({ tools: lintTools, paths: z.array(z.string()).optional() }).strict(),
          ])
          .optional(),
      })
      .strict()
      .optional(),
    retry: z
      .union([z.boolean(), retrySettingsSchema.omit({ enabled: true }).partial().strict()])
      .optional(),
    comments: z.object({ "failing-tests": z.boolean().optional() }).strict().optional(),
  })
  .strict()
  .nullable();

export interface LintConfig {
  tools: LintTool[];
  // Glob patterns of the files to lint. Empty lints the whole repo.
  paths: string[];
}

// `prTitle`, `prDescription` and `lint` are null when that check is off. `retry` is null when the file leaves it to
// the workspace, false when it turns retries off for the repo, and the settings it sets otherwise.
export type ConfigResult =
  | { kind: "none" }
  | {
      kind: "config";
      path: string;
      prTitle: { types: string[] } | null;
      // The fewest characters the description needs, not counting comments and spaces.
      prDescription: { minLength: number } | null;
      lint: LintConfig | null;
      retry: Partial<RetrySettings> | false | null;
      // The pull request comment listing failing tests. On unless the file turns it off.
      failingTestsComment: boolean;
    }
  | { kind: "invalid"; path: string; error: string };

/** Parses a kinhin-relay.yml. An empty file is valid and turns everything off. */
export function parseRepoConfig(path: string, text: string): ConfigResult {
  let data: unknown;

  try {
    data = parse(text);
  } catch (error) {
    return { kind: "invalid", path, error: error instanceof Error ? error.message : String(error) };
  }

  const result = schema.safeParse(data ?? null);

  if (!result.success)
    return {
      kind: "invalid",
      path,
      error: result.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; "),
    };
  const prTitle = result.data?.checks?.["pr-title"];
  const prDescription = result.data?.checks?.["pr-description"];
  const lint = result.data?.checks?.lint;
  const retry = result.data?.retry;

  return {
    kind: "config",
    path,
    prTitle: !prTitle ? null : { types: prTitle === true ? [] : (prTitle.types ?? []) },
    prDescription: !prDescription
      ? null
      : { minLength: (prDescription !== true && prDescription["min-length"]) || 1 },
    lint: !lint
      ? null
      : Array.isArray(lint)
        ? { tools: dedupe(lint), paths: [] }
        : { tools: dedupe(lint.tools), paths: lint.paths ?? [] },
    retry: retry === true ? {} : (retry ?? null),
    failingTestsComment: result.data?.comments?.["failing-tests"] !== false,
  };
}

function dedupe<T>(values: T[]) {
  return [...new Set(values)];
}

/** The repo's config from its default branch. */
export async function loadRepoConfig(token: string, repo: string): Promise<ConfigResult> {
  // Both at once: most repos have neither file, and every pull request event reads them.
  const texts = await Promise.all(CONFIG_PATHS.map((path) => repoFile(token, repo, path)));
  const found = texts.findIndex((text) => text !== null);

  return found === -1
    ? { kind: "none" }
    : parseRepoConfig(CONFIG_PATHS[found], texts[found] as string);
}
