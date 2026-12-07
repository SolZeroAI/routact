/**
 * Shared runners that need someone: offline, low on disk, or gone from GitHub. The 15-minute cron
 * looks at every shared runner (sweepRunners) and keeps one health issue per runner, problem and
 * workspace (src/operator/health-issues.ts); two sweeps in a row open the alert, and the health
 * alert sweep tells the workspace's owners and admins (src/alerts/workspace-alerts.ts).
 *
 * Only shared runners count: a personal runner only ever waits on its owner's own jobs. Offline
 * also skips laptops (and machines whose CLI doesn't say what they are), which go to sleep every
 * night; a runner added from GitHub is the org's, so it always counts.
 */
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { LOW_DISK_MB } from "@kinhin-relay/api-types";
import type { WorkspaceProblem } from "@kinhin-relay/email";
import { addedRunnerScope, runnerListKey } from "../github/github-runners.ts";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  type HealthAlert,
  type HealthIssueKind,
  type Outcome,
  recordSweep,
  type WorkspaceAlert,
} from "../operator/health-issues.ts";

// A runner list read in the last few minutes is fresh enough for a 15-minute sweep, and saves
// GitHub calls when the dashboard read it recently.
const LIST_MAX_AGE_MS = 5 * 60_000;

// Devices that stay on: a laptop sleeps when its lid closes.
const ALWAYS_ON = new Set(["server", "desktop", "vm"]);

const RUNNER_KINDS = ["offline", "low-disk", "removed"] as const satisfies HealthIssueKind[];

type RunnerKind = (typeof RUNNER_KINDS)[number];

const issueKey = (kind: RunnerKind, workspaceId: string, machineId: string) =>
  `${kind}:${workspaceId}:${machineId}`;

function parseKey(key: string) {
  const [kind, workspaceId, machineId] = key.split(":");

  return kind && workspaceId && machineId ? { workspaceId, machineId } : null;
}

const m = schema.machine;

/** A shared runner in one workspace. */
type SharedRunner = {
  workspaceId: string;
  machine: typeof m.$inferSelect;
  org: string | null;
  repo: string | null;
};

/** Every shared runner, once per workspace it takes jobs in. */
async function sharedRunners(db: Db): Promise<SharedRunner[]> {
  const live = and(isNotNull(m.os), isNull(m.revokedAt), eq(m.sharing, "anyone"));

  const [added, connected] = await Promise.all([
    db
      .select({
        workspaceId: m.workspaceId,
        machine: m,
        org: schema.githubInstallation.accountLogin,
        repo: schema.githubRepository.fullName,
      })
      .from(m)
      .leftJoin(schema.githubInstallation, eq(schema.githubInstallation.id, m.installationId))
      .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, m.githubRepositoryId))
      .where(and(live, eq(m.source, "github"), isNotNull(m.workspaceId))),
    // A connected machine is in a workspace while it has a row there and its owner is a member.
    db
      .select({ workspaceId: schema.machineWorkspace.workspaceId, machine: m })
      .from(m)
      .innerJoin(schema.machineWorkspace, eq(schema.machineWorkspace.machineId, m.id))
      .innerJoin(
        schema.workspaceMember,
        and(
          eq(schema.workspaceMember.workspaceId, schema.machineWorkspace.workspaceId),
          eq(schema.workspaceMember.userId, m.userId),
        ),
      )
      .where(and(live, eq(m.source, "connect"))),
  ]);

  return [
    ...added.map((row) => ({ ...row, workspaceId: row.workspaceId! })),
    ...connected.map((row) => ({ ...row, org: null, repo: null })),
  ];
}

/** What a runner's status says now: online (with its free disk, if known), offline, or gone. */
type Seen = { online: true; freeMb?: number } | { online: false } | { removed: true } | null;

/**
 * Each runner's status: a connected machine's from its MachineLink (once, however many
 * workspaces it's in), a runner added from GitHub's from its workspace's Router, which caches the
 * org's runner list. Null when GitHub couldn't be asked, so nothing changes for it.
 */
async function statuses(env: Env, runners: SharedRunner[]): Promise<Seen[]> {
  // Each read once, however many runners share it.
  const reads = new Map<string, Promise<unknown>>();

  const once = <T>(key: string, read: () => Promise<T>): Promise<T | null> => {
    if (!reads.has(key))
      reads.set(
        key,
        read().catch(() => null),
      );

    return reads.get(key) as Promise<T | null>;
  };

  return Promise.all(
    runners.map(async ({ workspaceId, machine, org, repo }): Promise<Seen> => {
      if (machine.source !== "github") {
        const status = await once(machine.id, async () =>
          env.MACHINE_LINK.getByName(machine.id).status(),
        );

        if (!status) return null;

        return status.online ? { online: true, freeMb: status.disk?.freeMb } : { online: false };
      }

      const installationId = machine.installationId;
      const scope = installationId && org ? addedRunnerScope(machine, org, repo) : null;

      if (!scope || !installationId) return null;

      const list = await once(`${workspaceId}:${runnerListKey(installationId, scope)}`, async () =>
        env.ROUTER.getByName(workspaceId).githubRunners(installationId, scope, LIST_MAX_AGE_MS),
      );

      if (!list) return null;
      const runner = list.runners.find((r) => r.id === machine.githubRunnerId);

      if (!runner) return { removed: true };

      return runner.status === "online" ? { online: true } : { online: false };
    }),
  );
}

/**
 * One runner's outcomes for this sweep: each kind failing with why, fine (null), or left as it is
 * (left out), such as its disk while it's offline, or everything while GitHub can't be asked.
 */
function runnerOutcomes({ workspaceId, machine }: SharedRunner, seen: Seen): Outcome[] {
  if (!seen) return [];
  let found: Partial<Record<RunnerKind, string | null>>;

  if ("removed" in seen) found = { removed: "removed on GitHub", offline: null, "low-disk": null };
  else if (!seen.online) {
    const counts = machine.source === "github" || ALWAYS_ON.has(machine.deviceKind ?? "");
    found = { offline: counts ? "offline" : null, removed: null };
  } else {
    const freeMb = seen.freeMb;
    const low = freeMb !== undefined && freeMb < LOW_DISK_MB;
    found = {
      offline: null,
      removed: null,
      "low-disk": low ? `${Math.floor(freeMb / 1024)} GB free` : null,
    };
  }

  return RUNNER_KINDS.flatMap((kind) => {
    const error = found[kind];

    if (error === undefined) return [];
    const key = issueKey(kind, workspaceId, machine.id);

    return [error === null ? { key, kind } : { key, kind, error }];
  });
}

/**
 * The 15-minute check: records each shared runner's problems, and clears the issues of runners
 * that stopped counting (revoked, no longer shared, out of the workspace).
 */
export async function sweepRunners(env: Env, db: Db, now = new Date()) {
  const runners = await sharedRunners(db);
  const seen = await statuses(env, runners);

  // A runner whose status couldn't be read still counts, so its issues stay as they are.
  const checked = new Set(
    runners.flatMap(({ workspaceId, machine }) =>
      RUNNER_KINDS.map((kind) => issueKey(kind, workspaceId, machine.id)),
    ),
  );

  const outcomes = runners.flatMap((runner, i) => runnerOutcomes(runner, seen[i]!));
  await recordSweep(db, [...RUNNER_KINDS], outcomes, checked, now);
}

/**
 * The runner problems due to be told (from sendHealthAlerts), with each runner's name. A runner
 * revoked or unshared since stays quiet.
 */
export async function runnerAlerts(db: Db, alerts: HealthAlert[]): Promise<WorkspaceAlert[]> {
  const due = alerts.flatMap((alert) => {
    if (alert.state !== "failing" || !(RUNNER_KINDS as readonly string[]).includes(alert.kind))
      return [];
    const named = parseKey(alert.key);

    return named ? [{ ...alert, ...named, kind: alert.kind as RunnerKind }] : [];
  });

  if (!due.length) return [];

  const machines = await db
    .select({ id: m.id, name: m.name, lastSeenAt: m.lastSeenAt, source: m.source })
    .from(m)
    .where(
      and(
        inArray(
          m.id,
          due.map((alert) => alert.machineId),
        ),
        isNull(m.revokedAt),
        or(eq(m.sharing, "anyone"), eq(m.source, "github")),
      ),
    );

  const byId = new Map(machines.map((machine) => [machine.id, machine]));

  return due.flatMap(({ workspaceId, machineId, kind, reminder, since, error }) => {
    const machine = byId.get(machineId);

    if (!machine) return [];
    let problem: WorkspaceProblem;
    const runner = { machine: machine.name, machineId };

    switch (kind) {
      case "offline":
        // A connected machine's last connection is when it went; a GitHub runner's status is
        // only read each sweep.
        problem = {
          kind: "runner-offline",
          ...runner,
          since: (machine.source === "connect" && machine.lastSeenAt) || since,
        };
        break;
      case "low-disk":
        problem = { kind: "runner-low-disk", ...runner, freeGb: Number.parseInt(error, 10) || 0 };
        break;
      case "removed":
        problem = { kind: "runner-removed", ...runner };
    }

    return [{ workspaceId, reminder, problem }];
  });
}
