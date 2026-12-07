import { defineConfig } from "oxlint";
import {
  agentToolIgnorePatterns,
  effectRules,
  observabilityRules,
  recommended,
} from "oxlint-plugin-solzero/config";

// Code that has moved to Effect v4: the Effect composition and observability rules apply in full.
const effectFiles = [
  "apps/webhooks/src/api.ts",
  "apps/webhooks/src/index.ts",
  "apps/webhooks/src/ingress.ts",
  "apps/api/src/effect/**",
];

// Every directory that came from Kinhin Relay, before the solzero rules applied.
const inheritedFiles = [
  "apps/agents/**",
  "apps/api/**",
  "apps/site/**",
  "apps/web/**",
  "apps/webhooks/**/*.test.ts",
  "packages/access/**",
  "packages/activity/**",
  "packages/api-types/**",
  "packages/blacksmith-cli/**",
  "packages/email/**",
  "packages/errors/**",
  "packages/github-webhooks/**",
  "packages/lint-runner/**",
  "packages/log/**",
  "packages/machine-protocol/**",
  "packages/posthog-proxy/**",
  "packages/providers/**",
  "packages/runner-order/**",
  "tests/**",
  "scripts/**",
];

export default defineConfig({
  extends: [recommended],
  // A disable comment that suppresses nothing fails lint, so stale suppressions cannot pile up.
  options: { reportUnusedDisableDirectives: "error" },
  plugins: ["unicorn", "typescript", "oxc", "react", "import"],
  ignorePatterns: [
    ...agentToolIgnorePatterns,
    "**/node_modules/**",
    "**/dist/**",
    "**/coverage/**",
    "**/.wrangler/**",
    "**/.alchemy/**",
    "**/*.gen.ts",
    "**/*.d.ts",
  ],
  rules: {
    "import/no-cycle": ["error", { ignoreTypes: true }],
  },
  overrides: [
    {
      // Migration debt: these modules came from Kinhin Relay before the solzero rules applied. The
      // Effect v4 rewrite (docs/routact-migration.md) replaces them module by module, and each
      // module drops out of this list as it moves. New code (packages/infra and any new package)
      // gets every rule.
      files: inheritedFiles,
      rules: {
        "anti-slop/no-array-filter-map": "off",
        "anti-slop/no-chained-type-assertions": "off",
        "anti-slop/no-conditional-empty-object-spread": "off",
        "anti-slop/no-known-value-widening": "off",
        "anti-slop/no-module-mocking": "off",
        "anti-slop/no-object-parameters": "off",
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-shape-in-symbol-names": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/no-unknown-returns": "off",
        "anti-slop/no-unknown-type-aliases": "off",
        "anti-slop/no-unsafe-dictionary-type": "off",
        "anti-slop/require-safety-comment-for-type-assertion": "off",
        "anti-slop-effect/prefer-effect-match": "off",
        "react/immutability": "off",
        "react/incompatible-library": "off",
        "react/purity": "off",
        "react/refs": "off",
        "react/set-state-in-effect": "off",
        "react/static-components": "off",
      },
    },
    {
      // Log through apps/api/src/log.ts, so every line has the same shape (docs/observability.md#logs).
      files: ["apps/api/**"],
      rules: { "no-console": "error" },
    },
    {
      files: ["apps/api/**/*.test.ts", "apps/api/scripts/**", "apps/api/container/**"],
      rules: { "no-console": "off" },
    },
    {
      // Last, so it wins over inheritedFiles: code that moved to Effect gets every rule back.
      files: effectFiles,
      rules: {
        ...recommended.rules,
        ...effectRules("error"),
        ...observabilityRules("error"),
      },
    },
  ],
});
