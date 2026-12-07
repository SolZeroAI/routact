// PostHog in the dashboard. The landing site (apps/site/src/lib/analytics.ts) sends to the same
// project.
//
// Nothing is stored in the browser, so there's no cookie banner: PostHog keeps its ID in memory,
// and each page load starts anonymous until identify() ties it to the signed-in user's id.
//
// Autocapture is off: the dashboard sends pageviews and a few named events (track()). The funnel steps
// (signup, App install, machine connected, routed jobs, settings changes) come from the API, which
// knows they happened even when the tab is closed (apps/api/src/operator/product-events.ts).
//
// Events carry ids, never names: identify() and group() send no person, workspace or repo names.
// Events go to /ingest on this origin (worker/index.ts forwards them). It only runs in production
// builds on our own domains (@kinhin-relay/posthog-proxy/hosts), so a copy of this repo deployed
// elsewhere sends nothing. Nothing is sent when the browser asks with Global Privacy Control, for
// operators, or for anyone who turned analytics off in Settings › Profile.
import type { CaptureResult, PostHog } from "posthog-js";
import { analyticsEnabled } from "@kinhin-relay/posthog-proxy/hosts";
import { useRouter } from "@tanstack/react-router";
import type { Session } from "@/lib/auth-client";

/** The project's public token. It only lets a client send events, so it's fine in the bundle. */
export const POSTHOG_TOKEN = "phc_rKhrH8DbYLh3TKrdXtZjP5agS5a8xmj8tsEn6EJhQpCE";

// URL parameters whose values never name a repo, workflow, branch, person or machine. Every other
// parameter keeps its name with the value dropped, so a page view still says a filter was on.
const SAFE_PARAMS = new Set([
  "range",
  "days",
  "view",
  "metric",
  "chart",
  "ran",
  "by",
  "per",
  "sort",
  "result",
  "type",
  "provider",
  "p",
]);

/** A dashboard URL with only SAFE_PARAMS' values kept, so no repo or people names leave it. */
export function scrubUrl(href: string): string {
  let url: URL;

  try {
    url = new URL(href);
  } catch {
    return href;
  }

  for (const key of new Set(url.searchParams.keys())) {
    if (!SAFE_PARAMS.has(key)) url.searchParams.set(key, "");
  }

  url.hash = "";

  return url.toString();
}

function scrub(event: CaptureResult | null): CaptureResult | null {
  if (!event) return event;

  for (const key of ["$current_url", "$referrer", "$prev_pageview_url"]) {
    const value = event.properties[key];

    if (typeof value === "string") event.properties[key] = scrubUrl(value);
  }

  return event;
}

// posthog-js is about a quarter of the dashboard's JavaScript, so it loads once the page is idle
// instead of before the first render. Calls made before then queue on this promise and run in
// order once it's ready.
let ready: Promise<PostHog> | undefined;
let identified: string | undefined;

// Global Privacy Control, or a signed-in operator or person who turned analytics off.
const gpc = () =>
  typeof navigator !== "undefined" &&
  (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true;

let blocked = gpc();
let grouped: string | undefined;

function whenIdle() {
  return new Promise<void>((resolve) => {
    if ("requestIdleCallback" in window) requestIdleCallback(() => resolve(), { timeout: 3000 });
    else setTimeout(resolve, 1000);
  });
}

function withPostHog(fn: (posthog: PostHog) => void) {
  void ready?.then(fn);
}

export function startAnalytics() {
  if (ready || !analyticsEnabled(location.hostname, import.meta.env.PROD)) return;
  ready = whenIdle()
    .then(() => import("posthog-js"))
    .then(({ default: posthog }) => {
      posthog.init(POSTHOG_TOKEN, {
        api_host: "/ingest",
        ui_host: "https://us.posthog.com",
        defaults: "2026-08-30",
        autocapture: false,
        persistence: "memory",
        person_profiles: "identified_only",
        disable_session_recording: true,
        disable_surveys: true,
        // Checked per event, so turning analytics off stops them at once.
        before_send: (event) => (blocked ? null : scrub(event)),
      });
      posthog.register({ app: "dashboard" });

      return posthog;
    });
}

/**
 * Ties this page's events to the signed-in user by id alone (once per user and choice, though the
 * guards call it on every navigation). Operators, so our own clicking around stays out of the data,
 * and anyone who turned analytics off in Settings › Profile send nothing instead.
 */
export function identifyUser(user: Session["user"]) {
  const off = user.role === "operator" || Boolean(user.analyticsOffAt);
  const key = `${user.id}:${off}`;

  if (!ready || identified === key) return;
  identified = key;

  if (off) {
    blocked = true;

    return;
  }

  if (gpc()) return;
  blocked = false;
  withPostHog((posthog) => posthog.identify(user.id));
}

/** Puts the user's events in their active workspace's group (by id), for workspace analytics. */
export function setWorkspace(workspace: { id: string }) {
  withPostHog((posthog) => {
    if (grouped === workspace.id || blocked) return;
    grouped = workspace.id;
    posthog.group("workspace", workspace.id);
  });
}

/** Stops sending right away, when someone turns analytics off in Settings › Profile. */
export function stopAnalytics() {
  identified = undefined;
  blocked = true;
}

/** On sign-out: the next person in this browser starts as a new anonymous visitor. */
export function resetAnalytics() {
  if (!ready) return;
  identified = undefined;
  grouped = undefined;
  blocked = gpc();
  withPostHog((posthog) => posthog.reset());
}

/**
 * A named product event, in snake_case like the API's (`usage_image_shared`). Properties are ids,
 * enums and counts: never repo, runner, workflow or people names.
 */
export function track(event: string, properties?: Record<string, string | number>) {
  withPostHog((posthog) => posthog.capture(event, properties));
}

/**
 * The page an event happened on, by its route rather than its URL, so no workspace or repo name
 * comes with it: "/usage", "/providers/$provider".
 */
export function usePage(): () => string {
  const router = useRouter();

  return () =>
    (router.state.matches.at(-1)?.routeId ?? "").replace(/^\/_authed(\/_workspace)?/, "") || "/";
}
