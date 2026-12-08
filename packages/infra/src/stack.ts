import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Stage } from "alchemy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import { type DeployConfig, deployConfig, hostFor } from "./config.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const app = (path: string) => resolve(REPO_ROOT, path);

const COMPATIBILITY = { date: "2026-11-03", flags: ["nodejs_compat"] };

const OBSERVABILITY = {
  enabled: true,
  logs: { enabled: true, invocationLogs: true },
  traces: { enabled: true },
};

/** A custom domain when the deploy has one, else the Worker's workers.dev URL. */
const domainFor = (config: DeployConfig, prefix: string) =>
  Option.match(hostFor(config, prefix), {
    onNone: () => ({ workersDev: true }),
    onSome: (host) => ({ domain: host, workersDev: false }),
  });

/** Secrets the API reads from the Secrets Store, created from the deploy's values. */
const storeSecrets = (config: DeployConfig) =>
  Effect.gen(function* () {
    const store = yield* Cloudflare.SecretsStore.Store("secrets");

    const secret = (name: string, value: Redacted.Redacted<string>) =>
      Cloudflare.SecretsStore.Secret(name, { store, name, value });

    const optional = (name: string, value: Option.Option<Redacted.Redacted<string>>) =>
      Option.match(value, {
        onNone: () => Effect.succeed({}),
        onSome: (present) => Effect.map(secret(name, present), (bound) => ({ [name]: bound })),
      });

    const required = yield* Effect.all(
      {
        GITHUB_APP_PRIVATE_KEY: secret("GITHUB_APP_PRIVATE_KEY", config.githubAppPrivateKey),
        GITHUB_WEBHOOK_SECRET: secret("GITHUB_WEBHOOK_SECRET", config.githubWebhookSecret),
      },
      { concurrency: "unbounded" },
    );

    const extra = yield* Effect.all(
      [
        optional("PROVIDER_TOKEN_KEY", config.providerTokenKey),
        optional("STRIPE_SECRET_KEY", config.stripeSecretKey),
        optional("STRIPE_WEBHOOK_SECRET", config.stripeWebhookSecret),
        optional("GITHUB_CHECK_WEBHOOK_SECRET", config.githubCheckWebhookSecret),
        optional("GITHUB_SPEND_WEBHOOK_SECRET", config.githubSpendWebhookSecret),
      ],
      { concurrency: "unbounded" },
    );

    return { required, optional: Object.assign({}, ...extra) };
  });

/** Every queue and its consumer settings, as Kinhin Relay's wrangler.jsonc had them. */
const QUEUES = {
  WEBHOOK_QUEUE: { name: "github-webhooks", batchSize: 10, maxRetries: 6, dlq: true },
  INSTALLATION_TASKS: { name: "installation-tasks", batchSize: 10, maxRetries: 5, dlq: false },
  TELEMETRY_QUEUE: { name: "telemetry", batchSize: 100, maxRetries: 8, dlq: false },
  JOB_LOG_QUEUE: { name: "job-logs", batchSize: 4, maxRetries: 2, dlq: false },
  OPERATOR_PINGS: { name: "operator-pings", batchSize: 10, maxRetries: 6, dlq: false },
} as const;

/** The Durable Object classes apps/api exports, by binding name. */
const DURABLE_OBJECTS = {
  PICK_RUNNER: "PickRunner",
  ROUTER: "Router",
  MACHINE_LINK: "MachineLink",
  STRANDED_JOB: "StrandedJob",
  PROVIDER_TAKEOVER: "ProviderTakeover",
  CONTAINER_RUNNER: "ContainerRunner",
  LINT_RUNNER: "LintRunner",
  BLACKSMITH_SYNCER: "BlacksmithSyncer",
} as const;

export const kinhinRelay = Effect.gen(function* () {
  const stage = yield* Stage;
  const config = yield* deployConfig;
  const prefix = `kinhin-relay-${stage}`;

  const db = yield* Cloudflare.D1.Database("db", {
    name: `${prefix}`,
    migrations: app("apps/api/migrations"),
  });

  const deadLetters = yield* Cloudflare.R2.Bucket("webhook-dead-letters", {
    name: `${prefix}-webhook-dead-letters`,
  });

  const queues = yield* Effect.all(
    Object.fromEntries(
      Object.entries(QUEUES).map(([binding, queue]) => [
        binding,
        Cloudflare.Queues.Queue(queue.name, { name: `${prefix}-${queue.name}` }),
      ]),
    ),
    { concurrency: "unbounded" },
  );

  const webhookDlq = yield* Cloudflare.Queues.Queue("github-webhooks-dlq", {
    name: `${prefix}-github-webhooks-dlq`,
  });

  const flags = yield* Cloudflare.Flagship.App("flags", { name: prefix });
  const secrets = yield* storeSecrets(config);

  const durableObjects = Object.fromEntries(
    Object.entries(DURABLE_OBJECTS).map(([binding, className]) => [
      binding,
      Cloudflare.DurableObject(binding, { className }),
    ]),
  );

  const webhooks = yield* Cloudflare.Worker("webhooks", {
    name: `${prefix}-webhooks`,
    main: app("apps/webhooks/src/index.ts"),
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    ...domainFor(config, "webhooks"),
    env: {
      WEBHOOK_QUEUE: queues.WEBHOOK_QUEUE,
      GITHUB_WEBHOOK_SECRET: secrets.required.GITHUB_WEBHOOK_SECRET,
      ...secrets.optional,
    },
  });

  const api = yield* Cloudflare.Worker("api", {
    name: `${prefix}-api`,
    main: app("apps/api/src/index.ts"),
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    ...domainFor(config, "api"),
    // The 15-minute usage poll and relay sweep, the hourly dead-letter check, the daily price
    // check, and the operator digest (apps/api/src/effect/scheduled.ts tells them apart by the cron string).
    crons: ["0 * * * *", "*/15 * * * *", "30 6 * * *", "0 13 * * *"],
    env: {
      DB: db,
      DEAD_LETTERS: deadLetters,
      ...queues,
      ...durableObjects,
      GITHUB_APP_PRIVATE_KEY: secrets.required.GITHUB_APP_PRIVATE_KEY,
      ...secrets.optional,
      FLAGS: flags,
      AI: Cloudflare.Workers.AI(),
      CF_VERSION_METADATA: Cloudflare.Workers.VersionMetadata(),
      AGENT_LIMITER: Cloudflare.RateLimit("AGENT_LIMITER", {
        namespaceId: 4102,
        simple: { limit: 300, period: 60 },
      }),
      AI_LIMITER: Cloudflare.RateLimit("AI_LIMITER", {
        namespaceId: 4103,
        simple: { limit: 60, period: 60 },
      }),
      AUTH_LIMITER: Cloudflare.RateLimit("AUTH_LIMITER", {
        namespaceId: 4104,
        simple: { limit: 30, period: 60 },
      }),
      AI_GATEWAY_ID: `${prefix}-ai-gateway`,
      BETTER_AUTH_URL: config.dashboardUrl,
      DASHBOARD_URL: config.dashboardUrl,
      AGENTS_MCP_URL: Option.match(hostFor(config, "agents"), {
        onNone: () => "",
        onSome: (host) => `https://${host}/mcp`,
      }),
      BETTER_AUTH_SECRET: config.betterAuthSecret,
      GITHUB_APP_ID: config.githubAppId,
      GITHUB_APP_SLUG: config.githubAppSlug,
      GITHUB_APP_CLIENT_ID: config.githubAppClientId,
      GITHUB_APP_CLIENT_SECRET: config.githubAppClientSecret,
      DEAD_LETTER_ALERT_THRESHOLD: "10",
    },
  });

  yield* Effect.all(
    Object.entries(QUEUES).map(([binding, queue]) =>
      Cloudflare.Queues.Consumer(`${queue.name}-consumer`, {
        queueId: queues[binding].queueId,
        scriptName: api.workerName,
        deadLetterQueue: queue.dlq ? webhookDlq.queueName : undefined,
        settings: { batchSize: queue.batchSize, maxRetries: queue.maxRetries },
      }),
    ),
    { concurrency: "unbounded" },
  );

  yield* Cloudflare.Queues.Consumer("github-webhooks-dlq-consumer", {
    queueId: webhookDlq.queueId,
    scriptName: api.workerName,
    settings: { batchSize: 10, maxRetries: 10 },
  });

  const agents = yield* Cloudflare.Worker("agents", {
    name: `${prefix}-agents`,
    main: app("apps/agents/src/index.ts"),
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    ...domainFor(config, "agents"),
    env: {
      API: api,
      LIMITER: Cloudflare.RateLimit("LIMITER", {
        namespaceId: 4101,
        simple: { limit: 120, period: 60 },
      }),
    },
  });

  const web = yield* Cloudflare.Worker("web", {
    name: `${prefix}-app`,
    main: app("apps/web/worker/index.ts"),
    compatibility: COMPATIBILITY,
    observability: OBSERVABILITY,
    ...domainFor(config, "app"),
    assets: {
      directory: app("apps/web/dist"),
      config: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: [
          "/api/*",
          "/admin",
          "/admin/*",
          "/.well-known/*",
          "/ingest/*",
          "/evaluate/*",
        ],
      },
    },
    env: { API: api, WEBHOOKS: webhooks },
  });

  return {
    stage,
    api: api.url,
    webhooks: webhooks.url,
    agents: agents.url,
    dashboard: web.url,
  };
});
