import { recordEvent } from "../ingest/activity-log.ts";
import { and, eq, inArray } from "drizzle-orm";
import type { Auth } from "../auth/auth.ts";
import { type Db, schema } from "../db/index.ts";
import { GitHubError } from "./github-api.ts";
import { type GitHubInstallation, listUserInstallations } from "./github.ts";
import {
  ensureWorkspace,
  upsertInstallation,
  userGitHubToken,
  workspaceIdForInstallation,
} from "./installations.ts";
import { addHomelessMachines, removeUserMachinesFromWorkspace } from "../machines/machines.ts";
import { log } from "../log.ts";

// Workspace membership comes from GitHub (#317): you're a member of every workspace whose
// installation your GitHub sign-in can see in GET /user/installations. That list is synced into
// workspace_member on sign-in, when the dashboard lists workspaces (at most every SYNC_INTERVAL_MS),
// by the Setup URL after an install, and before any workspace request once the last sync is older
// than RECHECK_AFTER_MS (recheckMemberships), so lost access ends even for someone who never lists
// workspaces or signs in again. Membership is for the dashboard only: routing never
// trusts it for repo access, and checks with GitHub itself.
//
// The installer is the owner: the `installation.created` webhook's sender
// (github_installation.installer_github_id), or the account's own user for a personal install.
// Everyone else joins as a member, and owners promote people in the dashboard. A role, once set,
// is left alone by later syncs.

export const SYNC_INTERVAL_MS = 5 * 60 * 1000;

/** How old memberships can get before a workspace request has GitHub confirm them first. */
export const RECHECK_AFTER_MS = 60 * 60 * 1000;

export interface SyncResult {
  /** Workspaces the user was added to. */
  joined: string[];
  /** Workspaces the user was taken out of, because GitHub no longer shows them the install. */
  removed: string[];
}

/**
 * Reads the user's installations from GitHub and syncs their memberships. Skipped (null) when they
 * synced within SYNC_INTERVAL_MS, unless `force`. Also null when GitHub can't be read (no token,
 * an expired one, or GitHub down): then nothing changes, so an outage never removes anyone.
 */
export async function syncMembershipsFromGitHub(
  auth: Auth,
  db: Db,
  userId: string,
  { force = false }: { force?: boolean } = {},
): Promise<SyncResult | null> {
  if (!force) {
    const syncedAt = await lastSynced(db, userId);

    if (syncedAt && Date.now() - syncedAt.getTime() < SYNC_INTERVAL_MS) return null;
  }

  const installations = await readInstallations(auth, db, userId);

  return Array.isArray(installations) ? syncMemberships(db, userId, installations) : null;
}

/**
 * Before a workspace request: once memberships are older than RECHECK_AFTER_MS, sync them from
 * GitHub first. "unverified" when GitHub can't vouch for the user any more (no token, or GitHub
 * refused it): the caller refuses the request until they sign in again, which syncs. A GitHub
 * outage ("unavailable") keeps the memberships as they are, and is retried after a few minutes.
 */
export async function recheckMemberships(
  auth: Auth,
  db: Db,
  userId: string,
  now = Date.now(),
): Promise<"fresh" | "synced" | "unverified" | "unavailable"> {
  const syncedAt = await lastSynced(db, userId);

  if (syncedAt && now - syncedAt.getTime() < RECHECK_AFTER_MS) return "fresh";

  if ((unavailableUntil.get(userId) ?? 0) > now) return "unavailable";
  const installations = await readInstallations(auth, db, userId);

  if (Array.isArray(installations)) {
    unavailableUntil.delete(userId);
    await syncMemberships(db, userId, installations);

    return "synced";
  }

  if (installations === "unavailable") {
    unavailableUntil.set(userId, now + SYNC_INTERVAL_MS);

    return "unavailable";
  }

  return "unverified";
}

// Users whose last recheck found GitHub down, until when to leave them be. Per isolate.
const unavailableUntil = new Map<string, number>();

async function lastSynced(db: Db, userId: string) {
  const [row] = await db
    .select({ syncedAt: schema.user.installationsSyncedAt })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
    .limit(1);

  return row?.syncedAt ?? null;
}

/**
 * The installations the user's GitHub token can see. "unverified" without a usable token or when
 * GitHub refuses it (revoked or expired), "unavailable" when GitHub doesn't answer.
 */
async function readInstallations(
  auth: Auth,
  db: Db,
  userId: string,
): Promise<GitHubInstallation[] | "unverified" | "unavailable"> {
  const token = await userGitHubToken(auth, db, userId);

  if (!token) return "unverified";

  try {
    return await listUserInstallations(token);
  } catch (error) {
    const status = error instanceof GitHubError ? error.status : null;
    // Usually the user's GitHub token expired or was revoked; they sign in again.
    log.warn(
      "github.membership_sync_skipped",
      "membership sync skipped: GitHub installations unreadable",
      { userId, status, error },
    );

    return status === 401 ? "unverified" : "unavailable";
  }
}

/**
 * Makes the user's memberships match `installations`, the list GitHub just gave for their token.
 * An installation we never recorded (a missed webhook) gets its workspace made here, since the
 * user's own token vouches for it.
 */
export async function syncMemberships(
  db: Db,
  userId: string,
  installations: GitHubInstallation[],
): Promise<SyncResult> {
  const wanted = new Map<string, number>();

  for (const installation of installations) {
    // An enterprise install has no workspace to join (src/github/enterprise.ts).
    if (!installation.account?.login || installation.account.type === "Enterprise") continue;
    let workspaceId: string | null = await workspaceIdForInstallation(db, installation.id);

    if (!workspaceId) {
      await upsertInstallation(db, installation);
      workspaceId = await ensureWorkspace(db, installation.id);
    }

    if (workspaceId) wanted.set(workspaceId, installation.id);
  }

  const current = await db
    .select({ id: schema.workspaceMember.id, workspaceId: schema.workspaceMember.workspaceId })
    .from(schema.workspaceMember)
    .where(eq(schema.workspaceMember.userId, userId));

  const have = new Set(current.map((row) => row.workspaceId));

  const [user] = await db
    .select({ name: schema.user.name, email: schema.user.email })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
    .limit(1);

  const githubId = await userGitHubId(db, userId);
  const owned = await installationsOwnedBy(db, githubId, [...wanted.values()]);

  const joined: string[] = [];

  for (const [workspaceId, installationId] of wanted) {
    if (have.has(workspaceId)) continue;
    const role = owned.has(installationId) ? "owner" : "member";

    const inserted = await db
      .insert(schema.workspaceMember)
      .values({ id: crypto.randomUUID(), workspaceId, userId, role })
      .onConflictDoNothing()
      .returning({ id: schema.workspaceMember.id });

    if (inserted.length === 0) continue;
    joined.push(workspaceId);
    await recordEvent(db, {
      workspaceId,
      actorUserId: userId,
      type: "member.joined",
      data: { name: user?.name ?? "", email: user?.email ?? "", role },
    });

    // A machine approved before they had any workspace starts taking jobs in the first one they
    // install. A workspace they only joined waits for them to add machines (#362).
    if (role === "owner") await addHomelessMachines(db, userId, workspaceId);
  }

  const removed: string[] = [];

  for (const row of current) {
    if (wanted.has(row.workspaceId)) continue;
    await db.delete(schema.workspaceMember).where(eq(schema.workspaceMember.id, row.id));
    await removeUserMachinesFromWorkspace(db, userId, row.workspaceId);
    removed.push(row.workspaceId);
    // Reads as "<name> left the workspace": they lost access to the install on GitHub.
    await recordEvent(db, {
      workspaceId: row.workspaceId,
      actorUserId: userId,
      type: "member.removed",
      data: { memberName: user?.name ?? "A member", left: true },
    });
  }

  await db
    .update(schema.user)
    .set({ installationsSyncedAt: new Date() })
    .where(eq(schema.user.id, userId));

  return { joined, removed };
}

/**
 * Records who installed the App (the `installation.created` webhook's sender) and, if they've
 * signed in to Kinhin Relay before, makes them the workspace's owner now rather than at their next
 * sync.
 */
export async function recordInstaller(db: Db, installationId: number, githubId: number) {
  await db
    .update(schema.githubInstallation)
    .set({ installerGithubId: githubId })
    .where(eq(schema.githubInstallation.id, installationId));

  const [account] = await db
    .select({ userId: schema.account.userId })
    .from(schema.account)
    .where(
      and(eq(schema.account.providerId, "github"), eq(schema.account.accountId, String(githubId))),
    )
    .limit(1);

  const workspaceId = await workspaceIdForInstallation(db, installationId);

  if (!account || !workspaceId) return;
  await db
    .insert(schema.workspaceMember)
    .values({ id: crypto.randomUUID(), workspaceId, userId: account.userId, role: "owner" })
    .onConflictDoUpdate({
      target: [schema.workspaceMember.workspaceId, schema.workspaceMember.userId],
      set: { role: "owner" },
    });
  await addHomelessMachines(db, account.userId, workspaceId);
}

/** The user's numeric GitHub id, from their GitHub sign-in. Null without one. */
export async function userGitHubId(db: Db, userId: string) {
  const [row] = await db
    .select({ accountId: schema.account.accountId })
    .from(schema.account)
    .where(and(eq(schema.account.userId, userId), eq(schema.account.providerId, "github")))
    .limit(1);

  const id = Number(row?.accountId);

  return Number.isSafeInteger(id) ? id : null;
}

/** Of `installationIds`, the ones `githubId` installed, or whose personal account they are. */
async function installationsOwnedBy(db: Db, githubId: number | null, installationIds: number[]) {
  if (githubId === null || installationIds.length === 0) return new Set<number>();

  const rows = await db
    .select({
      id: schema.githubInstallation.id,
      accountId: schema.githubInstallation.accountId,
      accountType: schema.githubInstallation.accountType,
      installerGithubId: schema.githubInstallation.installerGithubId,
    })
    .from(schema.githubInstallation)
    .where(inArray(schema.githubInstallation.id, installationIds));

  return new Set(
    rows
      .filter(
        (row) =>
          row.installerGithubId === githubId ||
          (row.accountType === "User" && row.accountId === githubId),
      )
      .map((row) => row.id),
  );
}
