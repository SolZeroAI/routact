import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * Deploy-time settings. The hosted stages and a self-host deploy read the same names, from the
 * shell, an env file passed to `alchemy deploy --env-file`, or the alchemy.new deploy form
 * (alchemy.new.jsonc lists them).
 */
export const deployConfig = Effect.gen(function* () {
  // A custom domain, such as relay.example.com. Without one, every Worker serves on workers.dev.
  const domain = yield* Config.option(Config.String("KINHIN_RELAY_DOMAIN"));

  // The dashboard's origin, for OAuth callbacks and links in email: the domain itself, since one
  // host serves the site, dashboard and API by path. A workers.dev deploy sets it after the first
  // deploy prints the dashboard URL.
  const dashboardUrl = yield* Option.match(domain, {
    onSome: (host) => Effect.succeed(`https://${host}`),
    onNone: () => Config.String("KINHIN_RELAY_DASHBOARD_URL").pipe(Config.withDefault("")),
  });

  return {
    domain,
    dashboardUrl,
    githubAppId: yield* Config.String("GITHUB_APP_ID"),
    githubAppSlug: yield* Config.String("GITHUB_APP_SLUG"),
    githubAppClientId: yield* Config.String("GITHUB_APP_CLIENT_ID"),
    githubAppClientSecret: yield* Config.Redacted("GITHUB_APP_CLIENT_SECRET"),
    githubAppPrivateKey: yield* Config.Redacted("GITHUB_APP_PRIVATE_KEY"),
    githubWebhookSecret: yield* Config.Redacted("GITHUB_WEBHOOK_SECRET"),
    // The optional Checks and Spend Apps, each with its own webhook secret.
    githubCheckWebhookSecret: yield* Config.option(Config.Redacted("GITHUB_CHECK_WEBHOOK_SECRET")),
    githubSpendWebhookSecret: yield* Config.option(Config.Redacted("GITHUB_SPEND_WEBHOOK_SECRET")),
    betterAuthSecret: yield* Config.Redacted("BETTER_AUTH_SECRET"),
    providerTokenKey: yield* Config.option(Config.Redacted("PROVIDER_TOKEN_KEY")),
    // Billing is for the hosted offering. A self-host deploy leaves both unset.
    stripeSecretKey: yield* Config.option(Config.Redacted("STRIPE_SECRET_KEY")),
    stripeWebhookSecret: yield* Config.option(Config.Redacted("STRIPE_WEBHOOK_SECRET")),
    emailFrom: yield* Config.option(Config.String("EMAIL_FROM")),
  };
}).pipe(Effect.orDie);

export type DeployConfig = Effect.Success<typeof deployConfig>;

/** The host a Worker serves on: `<prefix>.<domain>`, or the apex for the site. */
export const hostFor = (config: DeployConfig, prefix: string) =>
  Option.map(config.domain, (domain) => (prefix === "" ? domain : `${prefix}.${domain}`));
