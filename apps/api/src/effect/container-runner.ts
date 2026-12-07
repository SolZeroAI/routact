import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type { Fields } from "@kinhin-relay/log";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { installationRunnerScope } from "../github/installations.ts";
import {
  DEFAULT_RUNNER_GROUP_ID,
  deleteRunner,
  generateJitConfig,
  listOrgRunnerGroups,
  runnerBusy,
  runnerScope,
  type RunnerScope,
} from "../github/runners-api.ts";
import { log } from "../log.ts";
import {
  CONTAINER_LABEL,
  containerLabels,
  containerRunnerGroupId,
  INSTANCE,
  MAX_LIFETIME_MS,
  WATCH_INTERVAL_MS,
  watchStep,
  type RunnerState,
} from "../routing/container-runner.ts";
import type { PickWork } from "../durable-objects/pick-runner.ts";
import { forget, store, stored, wakeAt } from "./durable-storage.ts";
import { WorkerEnv } from "./worker-env.ts";

// The same work a pick gets: the job id, its installation, and owner/repo (the org the runner
// registers in, or the repo itself for a personal account).
export type ContainerWork = PickWork;

export interface Launched extends ContainerWork {
  runnerId: number;
  startedAt: number;
  // Where the runner registered. Missing on containers launched before personal accounts: org.
  scope?: RunnerScope;
}

type Container = NonNullable<DurableObjectState["container"]>;

/** What the ContainerRunner object hands its Effect work: its container, waitUntil and token. */
export class ContainerHost extends Context.Service<
  ContainerHost,
  {
    readonly container: Container | undefined;
    readonly waitUntil: (promise: Promise<void>) => void;
    /** An installation token, reused while the object is awake. */
    readonly token: (installationId: number) => Promise<string>;
  }
>()("api/ContainerHost") {}

type Step = "error" | "exited" | "started" | "status unavailable" | "finished";

// Through an async function, so a call that hands back a plain value still settles as a promise.
const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise(async () => run());

function logStep(step: Step, work: ContainerWork, fields: Fields) {
  const write = Match.value(step).pipe(
    Match.when("error", () => log.error),
    Match.when("status unavailable", () => log.warn),
    Match.orElse(() => log.info),
  );

  write("container.step", `container ${step}`, {
    step: step.replace(" ", "_"),
    jobId: work.jobId,
    repo: work.repo,
    installationId: work.installationId,
    ...fields,
  });
}

function logged(step: Step, work: ContainerWork, fields: Fields) {
  return Effect.succeed(fields).pipe(Effect.map((logFields) => logStep(step, work, logFields)));
}

function loggedFailure(step: Step, work: ContainerWork) {
  return (cause: Cause.Cause<unknown>) =>
    logged(step, work, { error: errorMessage(Cause.squash(cause)) });
}

function orgRunnerGroup(token: string, org: string) {
  return attempt(() => listOrgRunnerGroups(token, org)).pipe(
    Effect.map((groups) => containerRunnerGroupId(groups, DEFAULT_RUNNER_GROUP_ID)),
  );
}

// Only an org has runner groups to pick from.
function runnerGroupFor(token: string, scope: RunnerScope) {
  return Match.value(scope).pipe(
    Match.when({ kind: "org" }, (org) => orgRunnerGroup(token, org.org)),
    Match.orElse(() => Effect.succeed(undefined)),
  );
}

// Boots the runner's container. Logs how it ends while the object is awake (up to 15 minutes);
// the alarm covers the rest.
const startContainer = Effect.fnUntraced(function* (
  container: Container,
  work: ContainerWork,
  jitConfig: string,
  startedAt: number,
) {
  const host = yield* ContainerHost;

  yield* Effect.try(() =>
    container.start({
      image: container.images.runner,
      instance: INSTANCE,
      enableInternet: true,
      env: { RUNNER_JIT_CONFIG: jitConfig },
      labels: containerLabels(work),
    }),
  );

  yield* attempt(() => container.setInactivityTimeout(MAX_LIFETIME_MS));

  const exited = () => logStep("exited", work, { lifetimeMs: Date.now() - startedAt });

  const stopped = (error: Error) =>
    logStep("error", work, {
      error: `container stopped: ${errorMessage(error)}`,
      lifetimeMs: Date.now() - startedAt,
    });

  yield* Effect.try(() => host.waitUntil(container.monitor().then(exited, stopped)));
});

// Mints a one-job JIT runner on the container label and boots a container that runs it. A runner
// whose container didn't start is removed again.
const boot = Effect.fnUntraced(function* (
  container: Container,
  work: ContainerWork,
  startedAt: number,
) {
  const host = yield* ContainerHost;
  const env: Env = yield* WorkerEnv;
  const token = yield* attempt(() => host.token(work.installationId));

  const scope = yield* attempt(() =>
    installationRunnerScope(createDb(env.DB), work.installationId, work.repo),
  );

  const runnerGroupId = yield* runnerGroupFor(token, scope);

  const jit = yield* attempt(() =>
    generateJitConfig(token, scope, {
      name: `kinhin-relay-container-${work.jobId}`,
      labels: [CONTAINER_LABEL],
      runnerGroupId,
    }),
  );

  const removeRunner = attempt(() => deleteRunner(token, scope, jit.runnerId)).pipe(Effect.ignore);

  yield* startContainer(container, work, jit.encodedJitConfig, startedAt).pipe(
    Effect.onError(() => removeRunner),
  );

  const launched: Launched = { ...work, runnerId: jit.runnerId, startedAt, scope };

  yield* store({ launched });

  yield* wakeAt(Date.now() + WATCH_INTERVAL_MS);

  yield* logged("started", work, { runnerId: jit.runnerId, launchMs: Date.now() - startedAt });
});

const launch = Effect.fnUntraced(function* (work: ContainerWork) {
  const host = yield* ContainerHost;
  const startedAt = Date.now();

  yield* forget("work");

  const unconfigured = logged("error", work, { error: "no container is configured" });

  const booted = (container: Container) =>
    boot(container, work, startedAt).pipe(Effect.catchCause(loggedFailure("error", work)));

  return yield* Option.fromNullishOr(host.container).pipe(
    Option.match({ onNone: () => unconfigured, onSome: booted }),
  );
});

const runnerState = (busy: boolean | null): RunnerState =>
  Match.value(busy).pipe(
    Match.when(Match.null, () => "gone" as const),
    Match.when(true, () => "busy" as const),
    Match.orElse(() => "idle" as const),
  );

// The runner's state on GitHub. An exited container needs no status, only the runner's cleanup;
// with GitHub unreachable, the container stays until the lifetime limit.
function runnerStatus(token: string, launched: Launched, scope: RunnerScope, running: boolean) {
  const busy = attempt(() => runnerBusy(token, scope, launched.runnerId)).pipe(
    Effect.map(runnerState),
    Effect.tapCause(loggedFailure("status unavailable", launched)),
    Effect.orElseSucceed((): RunnerState => "idle"),
  );

  return Match.value(running).pipe(
    Match.when(true, () => busy),
    Match.orElse(() => Effect.succeed<RunnerState>("idle")),
  );
}

const watch = Effect.fnUntraced(function* (launched: Launched) {
  const host = yield* ContainerHost;
  const container = host.container;
  const scope = launched.scope ?? runnerScope("Organization", launched.repo);
  const now = Date.now();
  const lifetimeMs = now - launched.startedAt;
  const running = container?.running ?? false;

  const token = yield* attempt(() => host.token(launched.installationId)).pipe(
    Effect.tapCause(loggedFailure("status unavailable", launched)),
    Effect.option,
  );

  const runner = yield* Option.match(token, {
    onNone: () => Effect.succeed<RunnerState>("idle"),
    onSome: (value) => runnerStatus(value, launched, scope, running),
  });

  const step = watchStep({ running, runner, startedAt: launched.startedAt, now });

  const removeRunner = Option.match(
    Option.filter(token, () => runner !== "gone"),
    {
      onNone: () => Effect.void,
      onSome: (value) =>
        attempt(() => deleteRunner(value, scope, launched.runnerId)).pipe(Effect.ignore),
    },
  );

  // Stops the container unless it already exited, and removes the runner unless GitHub already
  // did. `started` stays, so a late redelivery of the `queued` webhook doesn't launch again.
  const finish = Effect.fnUntraced(function* (ended: Exclude<typeof step, "wait">) {
    const destroy = attempt(async () => container?.destroy(ended)).pipe(Effect.ignore);
    const stops = Effect.succeed(ended !== "done");

    yield* destroy.pipe(Effect.when(stops));

    yield* removeRunner;

    yield* forget("launched");

    yield* logged("finished", launched, { result: ended, runner, lifetimeMs });
  });

  return yield* Match.value(step).pipe(
    Match.when("wait", () => wakeAt(now + WATCH_INTERVAL_MS)),
    Match.orElse(finish),
  );
});

/**
 * The ContainerRunner's alarm: launches the container for the stored work, or checks on the one
 * it launched every minute, stopping one that never got a job or ran too long, and deleting the
 * runner if it's still registered.
 */
export const containerAlarm = Effect.fn("container.alarm")(function* () {
  const launched = yield* stored<Launched>("launched");
  const work = yield* stored<ContainerWork>("work");

  const next = Match.value({ launched, work }).pipe(
    Match.when({ launched: Match.defined }, (found) => watch(found.launched)),
    Match.when({ work: Match.defined }, (found) => launch(found.work)),
    Match.option,
  );

  return yield* Effect.transposeOption(next);
});
