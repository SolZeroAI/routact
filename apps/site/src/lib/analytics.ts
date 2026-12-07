/**
 * PostHog on the landing pages and docs. The dashboard (apps/web/src/lib/analytics.ts) sends to the
 * same project.
 *
 * It's cookieless: PostHog stores nothing in the browser and counts visitors with a hash its
 * servers make from the IP address and browser, with a salt that changes daily. So there's no
 * cookie banner, and a visitor counts once a day rather than once ever. Nothing is sent when the
 * browser asks with Global Privacy Control.
 *
 * Events go to `/ingest` on whatever host serves the page (worker/index.ts forwards them to
 * PostHog), so nothing here names a domain.
 *
 * It only runs on the real site, on our own domains (@kinhin-relay/posthog-proxy/hosts): not in
 * `astro dev`, not on localhost or preview URLs, and not on a copy of this repo deployed elsewhere.
 */
import { analyticsEnabled } from "@kinhin-relay/posthog-proxy/hosts";
import posthog from "posthog-js";

/** The project's public token. It only lets a client send events, so it's fine in the bundle. */
export const POSTHOG_TOKEN = "phc_rKhrH8DbYLh3TKrdXtZjP5agS5a8xmj8tsEn6EJhQpCE";

/** The dashboard's link text for a click on a sign-up link, or null for any other link. */
function dashboardLink(target: EventTarget | null): HTMLAnchorElement | null {
  const link = (target as Element | null)?.closest?.("a[href]");

  if (!(link instanceof HTMLAnchorElement)) return null;
  const { hostname, pathname } = new URL(link.href);

  // app.<this site's root>, and only its front door: API reference links don't count as sign-ups.
  if (!hostname.startsWith("app.") || pathname.startsWith("/api")) return null;

  return link;
}

export function startAnalytics() {
  if (!analyticsEnabled(location.hostname, import.meta.env.PROD)) return;

  if ((navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true) return;
  posthog.init(POSTHOG_TOKEN, {
    api_host: "/ingest",
    ui_host: "https://us.posthog.com",
    defaults: "2026-08-30",
    // Needs "Cookieless server hash mode" on in the PostHog project's settings, or events drop.
    cookieless_mode: "always",
    person_profiles: "never",
    disable_session_recording: true,
    disable_surveys: true,
  });
  posthog.register({ app: "site" });

  // The conversion: a click through to the dashboard, with which button and where it was.
  document.addEventListener("click", (event) => {
    const link = dashboardLink(event.target);

    if (!link) return;
    posthog.capture("cta_clicked", {
      label: link.textContent?.trim().replace(/\s+/g, " ") ?? "",
      href: link.href,
      section: link.closest("header") ? "header" : (link.closest("section[id]")?.id ?? null),
    });
  });
  // The install command and other copy buttons on the landing pages (main.ts).
  document.addEventListener("click", (event) => {
    const button = (event.target as Element | null)?.closest?.<HTMLElement>(
      "[data-copy], [data-copy-inline]",
    );

    if (!button) return;
    posthog.capture("copy_clicked", {
      text: button.dataset.copy ?? button.dataset.copyInline ?? "",
    });
  });
}
