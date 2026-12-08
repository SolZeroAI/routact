/**
 * The front door of relay.kinhin.dev: one host serves the site, the dashboard, the API, the MCP
 * server and GitHub's webhooks, split by path.
 *
 * - /ingest/* is PostHog analytics, forwarded so it stays first-party (packages/posthog-proxy).
 * - /api/webhooks/* goes to the webhook ingress Worker (apps/webhooks), which queues them for the
 *   API, so API deploys never touch the endpoint GitHub posts to.
 * - Operator admin views (/admin/* and /api/admin/*) need a Cloudflare Access JWT (see
 *   packages/access). They answer 404 wherever Access isn't configured.
 * - /mcp and its OAuth resource metadata go to the MCP server (apps/agents).
 * - /api/* and the OAuth authorization server metadata go to the API Worker (apps/api) over a
 *   service binding, so Better Auth cookies stay first-party.
 * - /evaluate/<provider> is the public Evaluate page, served with its share tags written in
 *   (evaluate-meta.ts) so link previews show the provider's share image.
 * - The dashboard's pages (DASHBOARD_PAGES) and its build output (/_app/*) come from this
 *   Worker's assets, with the SPA fallback. The old /dev/* paths redirect to /admin/*
 *   (public/_redirects).
 * - Every other path, the landing page and /docs included, goes to the site Worker (apps/site).
 *
 * `run_worker_first` in wrangler.jsonc is on for every path, so this runs before the assets layer.
 */
import { gateAdmin, isAdminPath, type AccessEnv } from "@kinhin-relay/access";
import { isPostHogPath, proxyPostHog } from "@kinhin-relay/posthog-proxy";
import { evaluatePage } from "./evaluate-meta";

interface Env extends AccessEnv {
  API: Fetcher;
  WEBHOOKS: Fetcher;
  AGENTS: Fetcher;
  SITE: Fetcher;
  ASSETS: Fetcher;
}

/**
 * The first path segment of every dashboard page (src/routes), and `dev` for the old admin paths.
 * The dashboard's `/` only redirects to /runners, so the site keeps `/`.
 */
export const DASHBOARD_PAGES = new Set([
  "activity",
  "admin",
  "agents",
  "agree",
  "dev",
  "device",
  "evaluate",
  "history",
  "job-times",
  "login",
  "performance",
  "provider",
  "providers",
  "router",
  "runners",
  "runs",
  "settings",
  "signals",
  "usage",
  "welcome",
  "workspace",
]);

/** Where vite writes the dashboard's build output (vite.config.ts `build.assetsDir`). */
export const DASHBOARD_ASSETS = "_app";

/** Which Worker answers a path on the shared host. */
export function destination(
  pathname: string,
): "posthog" | "webhooks" | "agents" | "api" | "dashboard" | "site" {
  const first = pathname.split("/")[1] ?? "";

  if (isPostHogPath(pathname)) return "posthog";

  if (pathname.startsWith("/api/webhooks/")) return "webhooks";

  if (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/.well-known/oauth-protected-resource/")
  )
    return "agents";

  if (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/.well-known/oauth-authorization-server/") ||
    pathname.startsWith("/.well-known/openid-configuration/")
  )
    return "api";

  if (DASHBOARD_PAGES.has(first) || first === DASHBOARD_ASSETS || pathname === "/runner-head.svg")
    return "dashboard";

  return "site";
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const to = destination(pathname);

    if (to === "posthog") return proxyPostHog(request);

    if (to === "webhooks") return env.WEBHOOKS.fetch(request);

    if (isAdminPath(pathname)) {
      const gate = await gateAdmin(request, env);

      if ("response" in gate) return gate.response;

      // Who Access let in: lets an agent check its service token before it drives an admin view.
      if (pathname === "/admin/access") return Response.json({ identity: gate.identity });
    }

    if (to === "agents") return env.AGENTS.fetch(request);

    if (to === "api") return env.API.fetch(request);

    if (to === "site") return env.SITE.fetch(request);

    return (await evaluatePage(request, env.ASSETS)) ?? env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
