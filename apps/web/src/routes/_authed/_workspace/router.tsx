import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { RotateCwIcon, Settings2Icon, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RunnerLink } from "@/components/runner-link";
import { SectionBoundary } from "@/components/error-boundary";
import { PageHeader } from "@/components/page-header";
import { RetrySettingsCard } from "@/components/retry-settings";
import { RunnerOrderEditor } from "@/components/runner-order-editor";
import { RepoOrderScope } from "@/components/repo-order-scope";
import { RouteOutcomesCard } from "@/components/route-outcomes";
import { UnroutableCard } from "@/components/unroutable-reasons";
import { RouterJobs } from "@/components/router-jobs";
import { RouteRepoSheet, type RouteStart, SetupCard } from "@/components/route-repo";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { getActionsUsage, type AccountUsage } from "@/lib/actions-usage";
import { type AutoJob, type AutoJobs, getAutoJobs, setAutoJob, setAutoSize } from "@/lib/auto-jobs";
import { AUTO_SIZES } from "@relayrunner/providers";
import type { RunnerKey } from "@relayrunner/runner-order";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { listMachines, type Machine } from "@/lib/machines";
import { useProviderApps } from "@/lib/provider-apps";
import {
  getRouterSetup,
  getRunnerGroupCheck,
  planSizes,
  type RouterSetup,
  type RunnerGroupCheck,
} from "@/lib/router-setup";
import { repoProgress } from "@/lib/route-repo";
import {
  clearUnhealthyRunner,
  getProviderHealth,
  setSkipUnhealthy,
  type ProviderHealth,
  type UnhealthyRunner,
} from "@/lib/provider-health";
import { useLiveRefresh } from "@/lib/live-refresh";
import { canManage } from "@/lib/roles";
import { cn } from "@/lib/utils";
import { getRepoRunnerOrder, getRunnerOrder } from "@/lib/runner-order";
import { textParam, useSetSearch } from "@/lib/search-params";
import { allFreeMinutesQuery } from "@/lib/free-minutes";
import { queryClient } from "@/lib/query";
import { formatTime } from "@/lib/time-zone";
import { getProviderSpend } from "@/lib/provider-spend";
import { listConnections } from "@/lib/provider-connections";

// `?repo=owner/name` shows and edits that repo's order instead of the workspace's.
type RouterSearch = { repo?: string };

export const Route = createFileRoute("/_authed/_workspace/router")({
  validateSearch: (search: Record<string, unknown>): RouterSearch => ({
    repo: textParam(search.repo),
  }),
  loaderDeps: ({ search }) => ({ repo: search.repo }),
  loader: async ({ context, deps }) => {
    // Runner status isn't awaited here: a runner added from GitHub reads its status from GitHub,
    // so the page loads first and the Self-hosted step's badge fills in after (RouterPage).
    // Free minutes aren't either: Groundbox's are read from its API, so they fill in after.
    void queryClient.prefetchQuery(allFreeMinutesQuery);
    const workspaceId = context.current.workspace.id;
    const [workspaceOrder, repoOrder, accounts, spend, boatConnected] = await Promise.all([
      getRunnerOrder(workspaceId),
      // A repo that isn't in the workspace (an old link) shows the workspace's order.
      deps.repo ? getRepoRunnerOrder(workspaceId, deps.repo).catch(() => null) : null,
      // The minutes only explain the GitHub step's limit, so the page still loads without them.
      getActionsUsage()
        .then((usage) => usage.accounts)
        .catch((): AccountUsage[] => []),
      // And this month's spend per provider, for the spend caps' bars.
      getProviderSpend().catch(() => null),
      // And whether Boat is connected, so its step passes jobs on at its start limits.
      listConnections()
        .then(({ connections }) =>
          connections.some((c) => c.provider === "boat" && c.connected && !c.failure),
        )
        .catch(() => false),
    ]);
    return {
      workspaceOrder,
      repoOrder,
      machines: null as Machine[] | null,
      accounts,
      spend,
      boatConnected,
    };
  },
  component: RouterPage,
});

// Where jobs go: the runner order. The runners themselves live on the Runners page.
function RouterPage() {
  const loaded = Route.useLoaderData();
  // Blacksmith's and Groundbox's free minutes, for their steps' limits.
  const freeMinutes = useQuery(allFreeMinutesQuery).data;
  const { current } = Route.useRouteContext();
  // Owners and admins change the order (#134); members read it. The API refuses a member's save.
  const editable = canManage(current.role);
  // With `?repo=`, that repo's order: its own, which its pushers can change too, or the workspace's,
  // shown read-only until someone gives the repo its own.
  const { workspaceOrder, repoOrder } = loaded;
  const setSearch = useSetSearch<RouterSearch>();
  const pickRepo = (repo: string | undefined) => setSearch({ repo });
  const orderEditable = repoOrder
    ? repoOrder.scope === "repository" && !!repoOrder.canEdit
    : editable;
  const ownOrders = new Set((workspaceOrder.ownOrders ?? []).map((own) => own.repository));
  // The order on show: the repo's, or the workspace's.
  const shown = repoOrder ?? workspaceOrder;
  // The machines' live status, for the Self-hosted step's badge. Null until it arrives.
  const [machines, setMachines] = useState<Machine[] | null>(loaded.machines);
  useEffect(() => {
    if (loaded.machines) return;
    let live = true;
    listMachines().then(
      ({ machines }) => live && setMachines(machines),
      // Without it the badge stays off; the order itself is still right.
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [loaded.machines]);

  const health = useProviderHealth(current.workspace.id);
  const installedApps = useProviderApps(current.workspace.id);
  // The "Route a repo" sheet, open from the setup card or a repo's Add to router under Jobs. Once it
  // copies a prompt, setup reloads every 20 seconds while it stays open, to catch the first run.
  const [routeStart, setRouteStart] = useState<RouteStart | null>(null);
  const [watching, setWatching] = useState(false);
  const setup = useRouterSetup(current.workspace.id, watching);
  const groupCheck = useRunnerGroupCheck(current.workspace.id, routeStart !== null);
  const auto = useAutoJobs(current.workspace.id);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const progress = useMemo(() => repoProgress(setup), [setup]);
  // The runners a job can try first (the saved order's), and the rest shown as unavailable.
  const steps = [
    ...new Set(shown.order.steps.filter((step) => !step.skipped).map((step) => step.key)),
  ];
  const installed: RunnerKey[] = ["machine", "github", ...(installedApps ?? [])];
  // A repo's order shows only its jobs: they're the ones it routes.
  const inRepo = (id: number) => !repoOrder || id === repoOrder.repositoryId;
  const repoNames = [
    ...new Set([
      ...(setup?.repos ?? []).map((repo) => repo.fullName),
      ...ownOrders,
      ...(repoOrder ? [repoOrder.repository] : []),
    ]),
  ].sort((a, b) => a.localeCompare(b));

  return (
    <section>
      <PageHeader
        className="max-w-5xl"
        title="Router"
        action={
          <div className="flex items-center gap-2">
            {shown.isDefault && !repoOrder && <Badge variant="outline">Default</Badge>}
            <Button variant="outline" size="sm" onClick={() => setSettingsOpen(true)}>
              <Settings2Icon aria-hidden />
              Settings
            </Button>
          </div>
        }
      >
        Where jobs go. Each job takes the first step that can run it.
        {!editable && !repoOrder && " Owners and admins can change the order."}
      </PageHeader>
      <div className="grid max-w-5xl gap-4">
        <SectionBoundary>
          <UnhealthyRunners health={health} editable={editable} />
        </SectionBoundary>
        <SectionBoundary>
          <RunnerOrderEditor
            // The page can first show cached data, then fresh: remount when the saved order changes.
            key={`${repoOrder?.repository}:${shown.version}`}
            workspaceId={current.workspace.id}
            repo={repoOrder?.scope === "repository" ? repoOrder.repository : undefined}
            order={shown.order}
            isDefault={shown.isDefault}
            editable={orderEditable}
            machines={machines}
            accounts={loaded.accounts}
            freeMinutes={freeMinutes}
            installedApps={installedApps}
            spend={loaded.spend}
            boatConnected={loaded.boatConnected ?? false}
            above={
              repoNames.length > 0 && (
                <RepoOrderScope
                  workspaceId={current.workspace.id}
                  repos={repoNames}
                  ownOrders={ownOrders}
                  repo={repoOrder}
                  onPick={pickRepo}
                />
              )
            }
            below={
              <SectionBoundary>
                <RouterJobs
                  setup={
                    setup && {
                      ...setup,
                      workflows: setup.workflows.filter((w) => inRepo(w.repositoryId)),
                    }
                  }
                  jobs={(auto.jobs?.jobs ?? []).filter((job) => inRepo(job.repositoryId))}
                  ownOrders={repoOrder ? undefined : ownOrders}
                  onOrder={pickRepo}
                  steps={steps}
                  installed={installed}
                  onChange={auto.setJob}
                  toRoute={new Set(progress.left.map((repo) => repo.id))}
                  onSetUp={(repoId) => setRouteStart({ repoId })}
                />
              </SectionBoundary>
            }
            aside={
              <div className="grid min-w-0 flex-[1_1_300px] content-start gap-3">
                <SectionBoundary>
                  <RouteOutcomesCard workspaceId={current.workspace.id} />
                </SectionBoundary>
                <SectionBoundary>
                  <UnroutableCard workspaceId={current.workspace.id} />
                </SectionBoundary>
                <SetupCard
                  progress={progress}
                  onRoute={() => setRouteStart({ repoId: null })}
                  className="flex-none"
                />
              </div>
            }
          />
        </SectionBoundary>
      </div>
      <RouteRepoSheet
        start={routeStart}
        onClose={() => {
          setRouteStart(null);
          setWatching(false);
        }}
        progress={progress}
        context={{
          accessUrl: setup?.accessUrl ?? null,
          groupCheck,
          steps,
          installed,
          onPlanSizes: (repoId, jobs) => planSizes(current.workspace.id, repoId, jobs),
          onCopied: () => setWatching(true),
        }}
      />
      <Sheet open={settingsOpen} onOpenChange={setSettingsOpen}>
        <SheetContent aria-describedby={undefined} className="sm:max-w-md">
          <div className="grid gap-4 px-5 py-5 sm:px-6">
            <SheetTitle>Router settings</SheetTitle>
            {!editable && (
              <p className="text-sm text-muted-foreground">Owners and admins can change these.</p>
            )}
            <SectionBoundary>
              <SkipUnhealthyToggle health={health} editable={editable} />
            </SectionBoundary>
            <SectionBoundary>
              <AutoSizeSetting auto={auto} editable={editable} />
            </SectionBoundary>
            <SectionBoundary>
              <RetrySettingsCard workspaceId={current.workspace.id} editable={editable} />
            </SectionBoundary>
          </div>
        </SheetContent>
      </Sheet>
    </section>
  );
}

const clock = (at: number) => formatTime(at, { hour: "numeric", minute: "2-digit" });

type HealthState = ReturnType<typeof useProviderHealth>;

// Whether the Router skips hosted runner types that stop picking up jobs, and the ones it skips now.
// Null until it loads, and when it can't be read: the page still works without it.
function useProviderHealth(workspaceId: string) {
  const [health, setHealth] = useState<ProviderHealth | null>(null);
  useEffect(() => {
    let live = true;
    // In the dev preview, `?sample=unhealthy` shows one skipped runner type (lib/sample).
    getProviderHealth(workspaceId).then(
      (loaded) => live && setHealth(loaded),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [workspaceId]);

  async function tryAgain(runner: UnhealthyRunner) {
    await clearUnhealthyRunner(workspaceId, runner);
    setHealth((h) => h && { ...h, unhealthy: h.unhealthy.filter((r) => r !== runner) });
  }

  async function setEnabled(enabled: boolean) {
    await setSkipUnhealthy(workspaceId, enabled);
    setHealth((h) => h && { ...h, enabled });
  }

  return { health, tryAgain, setEnabled };
}

// Hosted runner types the Router is skipping because their last jobs weren't picked up, each with
// "Try again now". Nothing when every one is healthy or skipping is off.
function UnhealthyRunners({ health: state, editable }: { health: HealthState; editable: boolean }) {
  const [clearing, setClearing] = useState<UnhealthyRunner | null>(null);
  const { health, tryAgain } = state;
  if (!health?.enabled || health.unhealthy.length === 0) return null;

  async function clear(runner: UnhealthyRunner) {
    setClearing(runner);
    try {
      await tryAgain(runner);
    } finally {
      setClearing(null);
    }
  }

  return (
    <ul className="grid gap-2" aria-label="Skipped runners">
      {health.unhealthy.map((runner) => (
        <li
          key={`${runner.key}:${runner.label}`}
          className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border px-4 py-3 text-sm"
        >
          <TriangleAlert aria-hidden className="size-4 shrink-0 text-destructive" />
          <p className="min-w-0 flex-1">
            <span className="font-medium">
              Skipping{" "}
              <RunnerLink
                runner={{
                  key: `${runner.key}:${runner.label}`,
                  label: runner.label,
                }}
              />
              .
            </span>{" "}
            <span className="text-muted-foreground">
              The last {runner.misses} jobs on it weren't picked up.{" "}
              {runner.retryAt > Date.now()
                ? `The Router tries it again at ${clock(runner.retryAt)}.`
                : "The Router sends it the next job to see if it's back."}
            </span>
          </p>
          {editable && (
            <Button
              size="sm"
              variant="outline"
              disabled={clearing === runner}
              onClick={() => void clear(runner)}
            >
              <RotateCwIcon aria-hidden />
              Try again now
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

// The workspace's switch for skipping runner types that stop picking up jobs. Saves on change.
function SkipUnhealthyToggle({
  health: state,
  editable,
}: {
  health: HealthState;
  editable: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const { health, setEnabled } = state;
  if (!health) return null;

  async function toggle(enabled: boolean) {
    setSaving(true);
    setFailed(false);
    try {
      await setEnabled(enabled);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <label
      className={cn("flex gap-3 rounded-xl border px-4 py-3 text-sm", editable && "cursor-pointer")}
    >
      <input
        type="checkbox"
        className="mt-0.5 size-4 accent-[var(--color-go)]"
        checked={health.enabled}
        disabled={!editable || saving}
        onChange={(event) => void toggle(event.target.checked)}
      />
      <span className="grid gap-1">
        <span className="font-medium">Skip runners that stop picking up jobs</span>
        <span className="text-muted-foreground">
          When 3 jobs in a row on a hosted provider's runner wait 10 minutes and none starts, or a
          machine's jobs keep failing in setup (such as with a full disk), the Router sends jobs to
          the next step until that runner works again. Turn this off to keep sending jobs there.
        </span>
        {failed && <span className="text-destructive">Couldn't save. Try again.</span>}
      </span>
    </label>
  );
}

// Recent workflows and their jobs, the repos the App sees, and the hosted labels jobs ran on. Null
// until it loads, and when it can't be read: the page still works without it.
// With `poll`, it reloads every 20 seconds while the tab is visible and in use.
function useRouterSetup(workspaceId: string, poll: boolean) {
  const [setup, setSetup] = useState<RouterSetup | null>(null);
  const load = useCallback(
    () => getRouterSetup(workspaceId).then(setSetup, () => undefined),
    [workspaceId],
  );
  useEffect(() => {
    void load();
  }, [load]);
  useLiveRefresh(load, { intervalMs: 20_000, enabled: poll });
  return setup;
}

// The repos the org's Default runner group leaves out, read from GitHub the first time the "Route
// a repo" sheet opens. Null until then, for a personal account, and when GitHub can't be read.
function useRunnerGroupCheck(workspaceId: string, open: boolean) {
  const [check, setCheck] = useState<RunnerGroupCheck | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (!open || asked.current) return;
    asked.current = true;
    getRunnerGroupCheck(workspaceId).then(setCheck, () => undefined);
  }, [workspaceId, open]);
  return check;
}

// The workspace's auto jobs (a relay set to `auto`) and their default size. Null until they load,
// and when they can't be read: the page still works without them. Changes save as they're made.
function useAutoJobs(workspaceId: string) {
  const [jobs, setJobs] = useState<AutoJobs | null>(null);
  useEffect(() => {
    let live = true;
    getAutoJobs(workspaceId).then(
      (loaded) => live && setJobs(loaded),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [workspaceId]);

  async function setJob(job: AutoJob, setting: Pick<AutoJob, "size" | "first">) {
    const update = (value: Pick<AutoJob, "size" | "first">) =>
      setJobs(
        (j) =>
          j && {
            ...j,
            jobs: j.jobs.map((each) => (each.id === job.id ? { ...each, ...value } : each)),
          },
      );
    update(setting);
    try {
      await setAutoJob(workspaceId, job.id, setting);
    } catch {
      update(job);
    }
  }

  async function setSize(size: number) {
    await setAutoSize(workspaceId, size);
    setJobs((j) => j && { ...j, size });
  }

  return { jobs, setJob, setSize };
}

// The size auto jobs get when nobody picked one for the job. Saves on change.
function AutoSizeSetting({
  auto,
  editable,
}: {
  auto: ReturnType<typeof useAutoJobs>;
  editable: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (!auto.jobs) return null;
  return (
    <div className="grid gap-2 rounded-xl border px-4 py-3 text-sm">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">Default size</span>
        <Select
          value={String(auto.jobs.size)}
          disabled={!editable}
          onValueChange={(value) => {
            setFailed(false);
            auto.setSize(Number(value)).catch(() => setFailed(true));
          }}
        >
          <SelectTrigger size="sm" aria-label="Default size">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {AUTO_SIZES.map((size) => (
              <SelectItem key={size} value={String(size)}>
                {size} vCPU
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <span className="text-muted-foreground">
        The size jobs get when their relay says <code className="font-mono">auto</code> and you
        haven't picked one for the job under Jobs. A provider without that size gets the next size
        up, or is skipped.
      </span>
      {failed && <span className="text-destructive">Couldn't save. Try again.</span>}
    </div>
  );
}
