import { HttpApiBuilder } from "effect/http-api";
import { activityRoutes } from "../routes/activity.ts";
import { usageRoutes } from "../routes/usage.ts";
import { jobTimesRoutes } from "../routes/job-times.ts";
import { signalRoutes } from "../routes/signals.ts";
import { runRoutes } from "../routes/runs.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// The workspace's reports: Activity, Usage, Performance (job-times), Signals and History (runs). The shared handlers in src/routes parse each query and read D1; requireUser and requireWorkspace run first in app.ts.

export const ActivityLive = HttpApiBuilder.group(KinhinRelayApi, "activity", (handlers) =>
  handlers
    .handle("list", fromRoute("activity.list", activityRoutes.list))
    .handle("options", fromRoute("activity.options", activityRoutes.options)),
);

export const UsageLive = HttpApiBuilder.group(KinhinRelayApi, "usage", (handlers) =>
  handlers
    .handle("list", fromRoute("usage.list", usageRoutes.list))
    .handle("flow", fromRoute("usage.flow", usageRoutes.flow))
    .handle("pullRequests", fromRoute("usage.pullRequests", usageRoutes.pullRequests))
    .handle("breakdown", fromRoute("usage.breakdown", usageRoutes.breakdown))
    .handle("checks", fromRoute("usage.checks", usageRoutes.checks))
    .handle("actions", fromRoute("usage.actions", usageRoutes.actions))
    .handle(
      "postActionsRefresh",
      fromRoute("usage.postActionsRefresh", usageRoutes.postActionsRefresh),
    ),
);

export const JobTimesLive = HttpApiBuilder.group(KinhinRelayApi, "jobTimes", (handlers) =>
  handlers
    .handle("list", fromRoute("jobTimes.list", jobTimesRoutes.list))
    .handle("runs", fromRoute("jobTimes.runs", jobTimesRoutes.runs))
    .handle("workflow", fromRoute("jobTimes.workflow", jobTimesRoutes.workflow))
    .handle("types", fromRoute("jobTimes.types", jobTimesRoutes.types))
    .handle("machines", fromRoute("jobTimes.machines", jobTimesRoutes.machines))
    .handle("runner", fromRoute("jobTimes.runner", jobTimesRoutes.runner)),
);

export const SignalsLive = HttpApiBuilder.group(KinhinRelayApi, "signals", (handlers) =>
  handlers
    .handle("list", fromRoute("signals.list", signalRoutes.list))
    .handle("runs", fromRoute("signals.runs", signalRoutes.runs)),
);

export const RunsLive = HttpApiBuilder.group(KinhinRelayApi, "runs", (handlers) =>
  handlers
    .handle("list", fromRoute("runs.list", runRoutes.list))
    .handle("filters", fromRoute("runs.filters", runRoutes.filters))
    .handle("live", fromRoute("runs.live", runRoutes.live))
    .handle("jobs", fromRoute("runs.jobs", runRoutes.jobs))
    .handle("jobsSteps", fromRoute("runs.jobsSteps", runRoutes.jobsSteps))
    .handle("jobsFailure", fromRoute("runs.jobsFailure", runRoutes.jobsFailure))
    .handle("attemptJobs", fromRoute("runs.attemptJobs", runRoutes.attemptJobs))
    .handle("attemptFailures", fromRoute("runs.attemptFailures", runRoutes.attemptFailures)),
);
