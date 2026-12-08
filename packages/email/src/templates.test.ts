import { describe, expect, it } from "vitest";
import {
  renderDeadLetterAlertEmail,
  renderFeedbackEmail,
  renderHealthAlertEmail,
  renderWorkspaceProblemEmail,
  renderPriceCheckEmail,
  renderMachineConnectedEmail,
  renderMachineTakenOverEmail,
  renderWelcomeEmail,
  renderWeeklyDigestEmail,
  type WeeklyDigestInput,
} from "./index.ts";
import { compact, limitText, usd } from "./weekly-digest.ts";

describe("templates", () => {
  it("feedback from an agent names who sent it and escapes every agent-written field", () => {
    const email = renderFeedbackEmail({
      id: "f1",
      category: "bug",
      summary: "<img src=x onerror=alert(1)>",
      details: "line one\n<script>bad()</script>",
      tool: "list_runs",
      redacted: 2,
      user: { name: "Ada", email: "ada@example.com" },
      workspaceName: "Acme & Co",
      agent: { name: "Claude" },
      sentAt: new Date("2026-11-11T00:00:00Z"),
    });

    expect(email.subject).toBe("[feedback] bug: <img src=x onerror=alert(1)>");
    expect(email.html.match(/<img\b[^>]*>/g)).toEqual([
      expect.stringContaining('src="https://relay.kinhin.dev/favicon.png"'),
    ]);
    expect(email.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(email.html).not.toContain("<script>");
    expect(email.text).toContain("From: Ada <ada@example.com>");
    expect(email.text).toContain("Redacted: 2 secret-like value(s)");
    expect(email.text).toContain("line one\n<script>bad()</script>");
  });

  it("feedback from the dashboard leaves out the agent fields and names the page", () => {
    const email = renderFeedbackEmail({
      id: "f2",
      category: null,
      summary: "The router page is great",
      details: "The router page is great",
      page: "/router",
      redacted: 0,
      user: { name: "Ada", email: "ada@example.com" },
      workspaceName: "Acme",
      agent: null,
      sentAt: new Date("2026-11-11T00:00:00Z"),
    });

    expect(email.subject).toBe("[feedback] The router page is great");
    expect(email.text).toContain("Page: /router");
    expect(email.text).not.toContain("Agent:");
    expect(email.text).not.toContain("Category:");
    expect(email.text.trimEnd().endsWith("The router page is great")).toBe(true);
  });

  it("welcome links the dashboard in both bodies", () => {
    const email = renderWelcomeEmail({ name: "Ada", dashboardUrl: "https://app.example/" });
    expect(email.subject).toBe("Welcome to Kinhin Relay");
    expect(email.text).toContain("Hi Ada,");
    expect(email.text).toContain("Dashboard: https://app.example");
    expect(email.html).toContain('href="https://app.example"');
  });

  it("machine-taken-over names both places and escapes the machine name", () => {
    const email = renderMachineTakenOverEmail({
      machineName: "<b>mbp</b>",
      was: { ip: "198.51.100.1", country: "US", city: "Boston" },
      now: { ip: "203.0.113.9", country: "PT", city: null },
      at: new Date("2026-11-10T00:00:00Z"),
      machinesUrl: "https://app.example/runners",
    });

    expect(email.subject).toBe("<b>mbp</b> connected from another address");
    expect(email.html).not.toContain("<b>mbp</b>");
    expect(email.text).toContain("online from Boston, US when a new connection from PT took over");
    expect(email.text).toContain("(198.51.100.1 → 203.0.113.9)");
    expect(email.text).toContain("https://app.example/runners");
  });

  it("machine-connected lists every workspace and escapes user-chosen names in HTML", () => {
    const email = renderMachineConnectedEmail({
      machineName: "<script>alert(1)</script>",
      os: "macos",
      arch: "arm64",
      workspaceNames: ["Acme & Co", "atticoos"],
      connectedAt: new Date("2026-11-05T00:00:00Z"),
      machinesUrl: "https://app.example/runners",
      settingsUrl: "https://app.example/settings/notifications",
    });

    expect(email.subject).toBe("New machine connected to Acme & Co and atticoos");
    expect(email.html).not.toContain("<script>alert(1)</script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.html).toContain("Acme &amp; Co</strong> and <strong");
    expect(email.text).toContain("(macos arm64)");
    expect(email.text).toContain("It can now run CI jobs in Acme & Co and atticoos");
    expect(email.text).toContain("Not you? Revoke it: https://app.example/runners");
    expect(email.text).toContain(
      "Turn off these emails: https://app.example/settings/notifications",
    );
  });

  it("machine-connected still reads right with no workspace yet", () => {
    const email = renderMachineConnectedEmail({
      machineName: "mbp",
      workspaceNames: [],
      connectedAt: new Date("2026-11-05T00:00:00Z"),
      machinesUrl: "https://app.example/runners",
      settingsUrl: "https://app.example/settings/notifications",
    });

    expect(email.subject).toBe("New machine connected to Kinhin Relay");
    expect(email.text).toContain("once you install Kinhin Relay on a GitHub account");
  });

  it("dead-letter alert counts deliveries", () => {
    const email = renderDeadLetterAlertEmail({
      count: 12,
      threshold: 10,
      inspectorUrl: "https://app.example/admin/webhooks",
    });

    expect(email.subject).toBe("[webhooks] 12 deliveries dead-lettered in the past hour");
    expect(email.text).toContain("https://app.example/admin/webhooks");
  });

  it("health alert shows the lines it's given", () => {
    const email = renderHealthAlertEmail({
      failing: 1,
      lines: [
        "cron:syncRunnerReleases failed 3 times in a row",
        "task:signals:1 is working again.",
      ],
    });

    expect(email.subject).toBe("[health] 1 thing keeps failing");
    expect(email.text).toContain("cron:syncRunnerReleases failed 3 times in a row");
  });

  it("integration problem names the provider and links to its fix, escaping the workspace", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "provider-token",
          providerName: "Depot",
        },
      ],
      workspace: "<Acme>",
      dashboardUrl: "https://app.example",
    });

    expect(email.subject).toBe("Depot rejected its API token (<Acme>)");
    expect(email.text).toContain("https://app.example/settings/providers");
    expect(email.html).not.toContain("<Acme>");

    const reminder = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "telemetry-paused",
        },
      ],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
      reminder: true,
    });

    expect(reminder.subject).toBe("Reminder: Your telemetry export paused (Acme)");
  });

  it("integration problem says a GitHub minutes limit is off and what fixes it", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "github-minutes-unread",
          account: "acme",
          accountType: "Organization",
          reason: "missing_permission",
        },
      ],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });

    expect(email.subject).toBe("Your GitHub minutes limit isn't being applied (Acme)");
    expect(email.text).toContain(
      "Install the Kinhin Relay Spend App on acme to share its billing.",
    );
    expect(email.text).toContain("https://app.example/settings/github");
  });

  it("machine problem says why jobs skip it and links to its runner panel", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "machine-unhealthy",
          machine: "build-box",
          machineId: "m1",
          cause: "disk_full",
          failures: 1,
          skipping: true,
        },
      ],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });

    expect(email.subject).toBe("build-box's disk is full (Acme)");
    expect(email.text).toContain("sending its jobs to the next runner in your order");
    expect(email.text).toContain("https://app.example/runners?runner=machine%3Am1");

    const off = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "machine-unhealthy",
          machine: "build-box",
          machineId: "m1",
          cause: "setup_failed",
          failures: 3,
          skipping: false,
        },
      ],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });

    expect(off.subject).toBe("Jobs keep failing in setup on build-box (Acme)");
    expect(off.text).toContain("build-box's last 3 jobs failed");
    expect(off.text).toContain("jobs keep going to it");
  });

  it("runner problems batch into one email per workspace, with a one-click unsubscribe", () => {
    const now = Date.now();

    const one = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "runner-offline",
          machine: "build-box",
          machineId: "m1",
          since: new Date(now - 40 * 60_000),
        },
      ],
      workspace: "Acme",
      slug: "acme",
      dashboardUrl: "https://app.example",
      unsubscribeUrl: "https://app.example/api/unsubscribe/t",
    });

    expect(one.subject).toBe("build-box is offline (Acme)");
    expect(one.text).toContain("offline for 40 minutes");
    expect(one.text).toContain("https://app.example/runners?runner=machine%3Am1&workspace=acme");
    expect(one.headers?.["List-Unsubscribe"]).toBe("<https://app.example/api/unsubscribe/t>");

    const many = renderWorkspaceProblemEmail({
      problems: [
        { kind: "runner-low-disk", machine: "build-box", machineId: "m1", freeGb: 3.2 },
        { kind: "runner-removed", machine: "old-box", machineId: "m2" },
      ],
      workspace: "Acme",
      dashboardUrl: "http://localhost:5173",
      unsubscribeUrl: "http://localhost:5173/api/unsubscribe/t",
    });

    expect(many.subject).toBe("2 things need a look (Acme)");
    expect(many.text).toContain("build-box has 3.2 GB of disk left");
    expect(many.text).toContain("GitHub no longer lists old-box");
    // Email Sending only takes https unsubscribe links.
    expect(many.headers).toBeUndefined();
  });

  it("unroutable jobs link to the Router page", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [{ kind: "jobs-unroutable", count: 4 }],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });

    expect(email.subject).toBe("4 jobs couldn't be routed (Acme)");
    expect(email.text).toContain("https://app.example/router");
  });

  it("price check lists changes and unreadable pages", () => {
    const email = renderPriceCheckEmail({
      changes: [{ name: "Depot linux", price: "$0.0035/min", from: "2026-11-20" }],
      applied: [],
      failures: [{ name: "Blacksmith", error: "answered 404" }],
      pricesUrl: "https://app.example/admin/prices",
    });

    expect(email.subject).toBe("[prices] 1 price changed");
    expect(email.text).toContain("Depot linux: $0.0035/min from 2026-11-20");
    expect(email.text).toContain("Blacksmith: couldn't read prices (answered 404)");
    expect(email.text).toContain("https://app.example/admin/prices");
  });

  it("price check separates prices that already apply from ones waiting", () => {
    const email = renderPriceCheckEmail({
      changes: [],
      applied: [{ name: "Groundbox groundbox-4vcpu", price: "$0.007/min", from: "2026-12-01" }],
      failures: [],
      pricesUrl: "https://app.example/admin/prices",
    });

    expect(email.subject).toBe("[prices] 1 price changed");
    expect(email.text).toContain("Applied from the providers' own price files:");
    expect(email.text).not.toContain("Waiting for your approval");
  });

  describe("weekly digest", () => {
    const digest: WeeklyDigestInput = {
      workspace: "Acme <&> Co",
      period: "Nov 23 – 29",
      minutes: 12_400,
      runs: 1284,
      passed: 94,
      spend: 35,
      prior: { minutes: 10_900, runs: 1211, passed: 96, spend: 58 },
      dayLabels: ["M", "T", "W", "T", "F", "S", "S"],
      providers: [
        {
          id: "machine",
          name: "Your machines",
          minutes: 6900,
          perDay: [1150, 1240, 1310, 1190, 1080, 420, 510],
          spend: 0,
        },
        {
          id: "blacksmith",
          name: "Blacksmith",
          minutes: 2200,
          perDay: [380, 410, 430, 400, 360, 100, 120],
          spend: 35,
        },
      ],
      allowances: [
        { name: "GitHub", used: 10_000, included: 50_000, billed: false },
        { name: "Blacksmith", used: 3_150, included: 3_000, billed: true },
      ],
      unreadMinutes: [],
      limits: [{ name: "Blacksmith", kind: "minutes", jobs: 42 }],
      changes: [
        {
          lead: "e2e fails more often.",
          detail: "31 failed jobs, up from 9.",
          url: "https://app.example/history",
        },
      ],
      workflows: [{ name: "ci", repository: "acme/web", minutes: 4100 }],
      usageUrl: "https://app.example/usage?workspace=acme",
      settingsUrl: "https://app.example/settings/notifications",
      unsubscribeUrl: "https://app.example/api/unsubscribe/t",
    };

    it("leads with the numbers and what changed, escaping the workspace name", () => {
      const email = renderWeeklyDigestEmail(digest);
      expect(email.subject).toBe("Your CI, Nov 23 – 29: 12.4K minutes, 94% passed (Acme <&> Co)");
      expect(email.html).toContain("Acme &lt;&amp;&gt; Co · Nov 23 – 29");
      expect(email.html).not.toContain("Acme <&> Co");
      expect(email.html).toContain("+14%");
      expect(email.html).toContain("was $58");
      expect(email.html).toContain("Minutes by day");
      expect(email.text).toContain("- e2e fails more often. 31 failed jobs, up from 9.");
      expect(email.html).toContain("Included minutes this month");
      expect(email.text).toContain(
        "GitHub: 10K of 50K min\nBlacksmith: 3,150 of 3,000 min, billed now",
      );
      expect(email.html).toContain("Billed now");
      expect(email.text).toContain(
        "Blacksmith hit its minutes limit, so 42 jobs went to the next runner.",
      );
      expect(email.text).toContain(
        "Unsubscribe from this workspace's digest: https://app.example/api/unsubscribe/t",
      );
      expect(email.headers).toEqual({
        "List-Unsubscribe": "<https://app.example/api/unsubscribe/t>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      });
    });

    it("hides empty sections and leaves the headers off a local http link", () => {
      const email = renderWeeklyDigestEmail({
        ...digest,
        prior: null,
        allowances: [],
        limits: [],
        changes: [],
        unsubscribeUrl: "http://localhost:5173/api/unsubscribe/t",
      });

      expect(email.html).not.toContain("What changed");
      expect(email.html).not.toContain("Included minutes");
      expect(email.html).not.toContain("Limits reached");
      expect(email.html).not.toContain("was $");
      expect(email.headers).toBeUndefined();
    });

    it("says when a GitHub minutes limit wasn't applied, and how to fix it", () => {
      const email = renderWeeklyDigestEmail({
        ...digest,
        allowances: [],
        unreadMinutes: [{ account: "octo", accountType: "User", reason: "sign_in_needed" }],
      });

      expect(email.html).toContain("Included minutes this month");
      expect(email.text).toContain(
        "octo's GitHub minutes couldn't be read, so the GitHub step's minutes limit wasn't applied. GitHub only shows a personal account's minutes to its owner, so octo needs to sign in to Kinhin Relay again.",
      );
    });

    it("keeps numbers short", () => {
      expect([950, 1000, 12_400, 999_999, 1_250_000].map(compact)).toEqual([
        "950",
        "1K",
        "12.4K",
        "1M",
        "1.3M",
      ]);
      expect([0, 3.4, 35.2, 1234].map(usd)).toEqual(["$0", "$3.40", "$35", "$1.2K"]);
      expect(limitText({ name: "GitHub", kind: "spend", jobs: 1 })).toBe(
        "GitHub hit its spend limit, so 1 job went to the next runner.",
      );
      expect(limitText({ name: "Blacksmith", kind: "starts", jobs: 3 })).toBe(
        "Blacksmith had no job starts left on its plan, so 3 jobs went to the next runner.",
      );
    });
  });
});
