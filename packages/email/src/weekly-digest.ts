import {
  EMAIL_STYLE,
  escapeHtml,
  renderEmailCard,
  type RenderedEmail,
  withUnsubscribe,
} from "./card.ts";
import { githubMinutesFix, type UnreadGitHubMinutes } from "./workspace-problem.ts";

const { SANS, LINE, INK, BODY, MUTED, GO } = EMAIL_STYLE;

/** A provider's share of the week, for the chart and its rows. */
export type DigestProvider = {
  /** Provider id: "machine" for the workspace's own machines, "github", "blacksmith" and so on. */
  id: string;
  name: string;
  minutes: number;
  /** Minutes on each of the digest's days. */
  perDay: number[];
  /** USD at list price, or null when none of its jobs has a known price. */
  spend: number | null;
};

/** A provider's included minutes this month so far: GitHub's quota or a provider's free minutes. */
export type DigestAllowance = {
  /** "GitHub", or "GitHub · acme" with several GitHub accounts. */
  name: string;
  used: number;
  included: number;
  /** Past the included minutes, so the provider bills what runs there now. */
  billed: boolean;
};

/** Jobs that went past a provider last week because a limit in the runner order was reached. */
export type DigestLimit = {
  name: string;
  /** Which limit: the step's minutes or spend limit, or the plan's job starts. */
  kind: "minutes" | "spend" | "starts";
  jobs: number;
};

/** One line under "What changed": a bold lead, the detail, and where to look. */
export type DigestChange = { lead: string; detail: string; url: string };

export type WeeklyDigestInput = {
  workspace: string;
  /** The week, such as "Nov 23 – 29". */
  period: string;
  minutes: number;
  runs: number;
  /** Share of jobs that didn't fail, 0 to 100, or null without jobs. */
  passed: number | null;
  /** USD at list prices. */
  spend: number;
  /** The same figures the week before, or null when there's nothing to compare with. */
  prior: { minutes: number; runs: number; passed: number | null; spend: number } | null;
  /** One letter per day, such as "M", for the chart's axis. */
  dayLabels: string[];
  providers: DigestProvider[];
  /** Included minutes this month, for the providers that have them. */
  allowances: DigestAllowance[];
  /**
   * GitHub accounts whose minutes can't be read while a GitHub step has a minutes limit, so the
   * limit isn't being applied.
   */
  unreadMinutes: UnreadGitHubMinutes[];
  limits: DigestLimit[];
  changes: DigestChange[];
  /** The busiest workflows, in order; the email lists every one it gets. */
  workflows: { name: string; repository: string; minutes: number }[];
  usageUrl: string;
  settingsUrl: string;
  unsubscribeUrl: string;
};

// Bar colors after the dashboard's: own machines in green, GitHub gray, then the job type hues.
const PROVIDER_COLORS: Record<string, string> = { machine: GO, github: "#8b949e" };
const OTHER_COLORS = ["#2a78d6", "#eda100", "#e87ba4", "#6250d6", "#1baf7a"];
const CHART_HEIGHT = 96;

// A meter past its included minutes, in the chart's amber.
const BILLED = "#eda100";

// 950, 12.4K, 1.2M, as the dashboard's counts (apps/web/src/lib/utils.ts): CI time stays in
// minutes, so big numbers get short.
const compactFormat = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export const compact = (n: number) => compactFormat.format(n);

export function usd(n: number): string {
  if (n >= 1000) return `$${compact(n)}`;

  return n > 0 && n < 10 ? `$${n.toFixed(2)}` : `$${Math.round(n)}`;
}

const percent = (n: number) => `${Math.round(n)}%`;

/** Whole percent change from `before`, or null with nothing to compare. */
const pctChange = (now: number, before: number | undefined) =>
  before ? Math.round(((now - before) / before) * 100) : null;

function change(now: number, before: number | undefined) {
  const pct = pctChange(now, before);

  if (pct === null) return null;

  return pct === 0 ? "same as last week" : `${pct > 0 ? "+" : "−"}${Math.abs(pct)}%`;
}

function subtitle(input: WeeklyDigestInput) {
  const pct = pctChange(input.minutes, input.prior?.minutes);

  if (pct === null) return "Here's where your CI time went.";

  if (Math.abs(pct) < 5) return "About as busy as the week before.";

  return pct > 0
    ? `Busier than the week before, up ${pct}% in minutes.`
    : `Quieter than the week before, down ${-pct}% in minutes.`;
}

const td = (style: string, body: string, attrs = "") =>
  `<td${attrs} style="font-family:${SANS};${style}">${body}</td>`;

function stats(input: WeeklyDigestInput) {
  const { prior } = input;

  const cell = (value: string, label: string, note: string | null) =>
    td(
      "padding:0 10px 16px 0;vertical-align:top;",
      `<div style="font-size:28px;font-weight:600;letter-spacing:-.01em;color:${INK};white-space:nowrap;">${value}</div>
<div style="font-size:14px;color:${MUTED};">${label}${note ? ` · ${note}` : ""}</div>`,
      ' width="50%"',
    );

  const passed = input.passed === null ? "–" : percent(input.passed);

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr>${cell(compact(input.minutes), "CI minutes", change(input.minutes, prior?.minutes))}${cell(input.runs.toLocaleString("en-US"), "runs", change(input.runs, prior?.runs))}</tr>
<tr>${cell(passed, "of jobs passed", prior?.passed != null ? `was ${percent(prior.passed)}` : null)}${cell(usd(input.spend), "spend at list prices", prior ? `was ${usd(prior.spend)}` : null)}</tr>
</table>`;
}

const heading = (title: string) =>
  `<div style="font-family:${SANS};font-size:15px;font-weight:600;color:${INK};padding:22px 0 10px;">${escapeHtml(title)}</div>`;

const spacer = (height: number, color?: string) =>
  `<tr><td height="${height}" style="height:${height}px;${color ? `background-color:${color};` : ""}font-size:0;line-height:0;">&nbsp;</td></tr>`;

/** Minutes a day stacked by provider: table cells, so it draws without images in every client. */
function chart(input: WeeklyDigestInput, colors: Map<string, string>) {
  const totals = input.dayLabels.map((_, i) =>
    input.providers.reduce((sum, p) => sum + (p.perDay[i] ?? 0), 0),
  );

  const max = Math.max(...totals, 1);

  const columns = input.dayLabels.map((label, i) => {
    // Bottom to top in the order the rows list them, so the busiest sits on the axis.
    const parts = input.providers
      .filter((p) => (p.perDay[i] ?? 0) > 0)
      .map((p) => ({
        color: colors.get(p.id)!,
        height: Math.max(2, Math.round((p.perDay[i]! / max) * CHART_HEIGHT)),
      }))
      .reverse();

    const used = parts.reduce((sum, part) => sum + part.height, 0);
    const bars = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${CHART_HEIGHT - used > 0 ? spacer(CHART_HEIGHT - used) : ""}${parts.map((part) => spacer(part.height, part.color)).join("")}</table>`;

    return td(
      "padding:0 4px;text-align:center;vertical-align:bottom;",
      `<div style="font-size:12px;color:${MUTED};padding-bottom:4px;">${totals[i] ? compact(totals[i]!) : "&nbsp;"}</div>${bars}
<div style="font-size:12px;color:${MUTED};padding-top:6px;">${escapeHtml(label)}</div>`,
      ' valign="bottom" align="center"',
    );
  });

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${columns.join("")}</tr></table>`;
}

const row = (cells: string[]) => `<tr>${cells.join("")}</tr>`;
const cellStyle = `padding:7px 0;border-top:1px solid ${LINE};font-size:14px;`;

function providerRows(input: WeeklyDigestInput, colors: Map<string, string>) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;">${input.providers
    .map((p) =>
      row([
        td(
          `${cellStyle}color:${INK};`,
          `<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background-color:${colors.get(p.id)};"></span>&nbsp; ${escapeHtml(p.name)}`,
        ),
        td(
          `${cellStyle}padding-left:10px;color:${BODY};white-space:nowrap;`,
          `${compact(p.minutes)} min`,
          ' align="right"',
        ),
        td(
          `${cellStyle}padding-left:10px;color:${MUTED};white-space:nowrap;`,
          p.spend === null ? "–" : usd(p.spend),
          ' align="right" width="64"',
        ),
      ]),
    )
    .join("")}</table>`;
}

/** A GitHub account whose minutes limit isn't being applied, and what fixes it. */
const unreadText = (account: UnreadGitHubMinutes) =>
  `${account.account}'s GitHub minutes couldn't be read, so the GitHub step's minutes limit wasn't applied. ${githubMinutesFix(account)}`;

function unreadRows(lines: string[]) {
  return lines
    .map(
      (line) =>
        `<div style="font-family:${SANS};font-size:14px;line-height:1.6;color:${BODY};padding-top:8px;">${escapeHtml(line)}</div>`,
    )
    .join("");
}

/** Each allowance as a name, a thin meter, and used of included. */

function allowanceRows(allowances: DigestAllowance[]) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${allowances
    .map((a) => {
      const share = Math.min(100, Math.max(1, Math.round((a.used / a.included) * 100)));
      const color = a.billed ? BILLED : GO;
      const meter = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:6px;"><tr><td width="${share}%" height="4" style="height:4px;background-color:${color};font-size:0;line-height:0;">&nbsp;</td>${share < 100 ? `<td height="4" style="height:4px;background-color:${LINE};font-size:0;line-height:0;">&nbsp;</td>` : ""}</tr></table>`;

      return row([
        td(`${cellStyle}color:${INK};`, `${escapeHtml(a.name)}${meter}`),
        td(
          `${cellStyle}padding-left:12px;color:${BODY};white-space:nowrap;vertical-align:top;`,
          `${allowanceMinutes(a.used)} of ${allowanceMinutes(a.included)} min`,
          ' align="right"',
        ),
        td(
          `${cellStyle}padding-left:10px;color:${a.billed ? BILLED : MUTED};white-space:nowrap;vertical-align:top;`,
          a.billed ? "Billed now" : percent((a.used / a.included) * 100),
          ' align="right" width="72"',
        ),
      ]);
    })
    .join("")}</table>`;
}

// Exact under 10K, so 3,150 of 3,000 still reads as past the line; compact above, like 10K of 50K.
const allowanceMinutes = (n: number) =>
  n < 10_000 ? Math.round(n).toLocaleString("en-US") : compact(n);

const jobs = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "job" : "jobs"}`;

/** "Blacksmith hit its minutes limit, so 42 jobs went to the next runner." */
export function limitText(limit: DigestLimit) {
  const moved = `${jobs(limit.jobs)} went to the next runner`;

  if (limit.kind === "starts")
    return `${limit.name} had no job starts left on its plan, so ${moved}.`;

  return `${limit.name} hit its ${limit.kind} limit, so ${moved}.`;
}

function limitRows(limits: DigestLimit[]) {
  return limits
    .map(
      (l) =>
        `<div style="font-family:${SANS};font-size:14px;line-height:1.55;color:${BODY};padding:7px 0;border-top:1px solid ${LINE};">${escapeHtml(limitText(l))}</div>`,
    )
    .join("");
}

function changeRows(changes: DigestChange[]) {
  return changes
    .map(
      (c) =>
        `<div style="font-family:${SANS};font-size:15px;line-height:1.55;color:${BODY};padding:8px 0;border-top:1px solid ${LINE};"><a href="${escapeHtml(c.url)}" style="color:${INK};font-weight:600;text-decoration:none;">${escapeHtml(c.lead)}</a> ${escapeHtml(c.detail)}</div>`,
    )
    .join("");
}

function providerColors(providers: DigestProvider[]) {
  let next = 0;

  return new Map(
    providers.map((p) => [
      p.id,
      PROVIDER_COLORS[p.id] ?? OTHER_COLORS[next++ % OTHER_COLORS.length]!,
    ]),
  );
}

/** Monday's summary of a workspace's CI last week, to its owners and admins. */
export function renderWeeklyDigestEmail(input: WeeklyDigestInput): RenderedEmail {
  const colors = providerColors(input.providers);
  const passed = input.passed === null ? null : `${percent(input.passed)} passed`;
  const top = input.workflows.map((w) => `${w.name} ${compact(w.minutes)} min`).join(", ");
  const sub = subtitle(input);
  const unread = input.unreadMinutes.map(unreadText);
  const included = input.allowances.length > 0 || unread.length > 0;

  const bodyHtml = [
    `<div style="padding-bottom:20px;">${escapeHtml(sub)}</div>`,
    stats(input),
    input.providers.length
      ? heading("Minutes by day") + chart(input, colors) + providerRows(input, colors)
      : "",
    included
      ? heading("Included minutes this month") +
        (input.allowances.length ? allowanceRows(input.allowances) : "") +
        unreadRows(unread)
      : "",
    input.limits.length ? heading("Limits reached") + limitRows(input.limits) : "",
    input.changes.length ? heading("What changed") + changeRows(input.changes) : "",
    top
      ? `<div style="font-family:${SANS};font-size:14px;line-height:1.6;color:${MUTED};padding-top:16px;">Most minutes: ${escapeHtml(top)}.</div>`
      : "",
  ].join("\n");

  const text = [
    `${input.workspace}, ${input.period}`,
    sub,
    "",
    `${compact(input.minutes)} CI minutes, ${input.runs.toLocaleString("en-US")} runs${passed ? `, ${passed}` : ""}, ${usd(input.spend)} spend at list prices.`,
    ...(input.providers.length
      ? [
          "",
          ...input.providers.map(
            (p) =>
              `${p.name}: ${compact(p.minutes)} min${p.spend === null ? "" : `, ${usd(p.spend)}`}`,
          ),
        ]
      : []),
    ...(included
      ? [
          "",
          "Included minutes this month:",
          ...input.allowances.map(
            (a) =>
              `${a.name}: ${allowanceMinutes(a.used)} of ${allowanceMinutes(a.included)} min${a.billed ? ", billed now" : ""}`,
          ),
          ...unread,
        ]
      : []),
    ...(input.limits.length ? ["", "Limits reached:", ...input.limits.map(limitText)] : []),
    ...(input.changes.length
      ? ["", "What changed:", ...input.changes.map((c) => `- ${c.lead} ${c.detail}`)]
      : []),
    ...(top ? ["", `Most minutes: ${top}.`] : []),
    "",
    `Open usage: ${input.usageUrl}`,
    "",
    `Unsubscribe from this workspace's digest: ${input.unsubscribeUrl}`,
  ].join("\n");

  const email = renderEmailCard({
    subject: `Your CI, ${input.period}: ${compact(input.minutes)} minutes${passed ? `, ${passed}` : ""} (${input.workspace})`,
    preheader: input.changes.length ? input.changes.map((c) => c.lead).join(" ") : sub,
    overline: `${input.workspace} · ${input.period}`,
    title: "Your CI last week",
    bodyHtml,
    text,
    cta: { url: input.usageUrl, label: "Open usage →" },
    footNoteHtml: `You get this because you own or admin ${escapeHtml(input.workspace)} on Kinhin Relay. <a href="${escapeHtml(input.unsubscribeUrl)}" style="color:${BODY};text-decoration:underline;">Unsubscribe from this workspace's digest</a> · <a href="${escapeHtml(input.settingsUrl)}" style="color:${BODY};text-decoration:underline;">Email settings</a>`,
  });

  return withUnsubscribe(email, input.unsubscribeUrl);
}
