import type { JobLogChoice } from "@kinhin-relay/activity";
import { changeSetting, recordChange } from "../auth/changes.ts";
import type { RequestContext } from "../request-context.ts";
import type { DestinationChange } from "./otlp.ts";

// Notes in Activity when a save or removal changed which jobs' logs go to the endpoint or the
// bucket. The settings are already saved, so there's nothing left to write.
export function logsChanged(
  c: RequestContext,
  type: "settings.job_logs" | "settings.log_bucket",
  previous: JobLogChoice,
  logs: JobLogChoice,
) {
  return changeSetting(c, c.var.workspace.id, {
    previous,
    next: logs,
    write: async () => {},
    event: { type, data: { logs } },
  });
}

// Notes in Activity what a save changed about where logs and traces go: the endpoint's host or the
// bucket's name (`place`), or the headers or access key (`key`).
export function destinationChanged(
  c: RequestContext,
  target: "endpoint" | "bucket",
  name: string,
  changes: DestinationChange[],
) {
  return Promise.all(
    changes.map((change) =>
      recordChange(c, c.var.workspace.id, {
        type: "settings.log_destination",
        data: { target, change, name },
      }),
    ),
  );
}
