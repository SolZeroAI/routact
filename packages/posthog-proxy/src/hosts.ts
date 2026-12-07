/**
 * Where the site and dashboard send analytics from: production builds on Kinhin Relay's own
 * domains and their subdomains. Anyone else running a copy of this repo, on their own domain,
 * sends nothing to our PostHog project, and neither do localhost and workers.dev previews.
 */
export const ANALYTICS_DOMAINS = ["relayrunner.dev", "relayrunner.app"];

/** Whether a page on `host` should send analytics, given whether it's a production build. */
export function analyticsEnabled(host: string, prod: boolean): boolean {
  if (!prod) return false;

  return ANALYTICS_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}
