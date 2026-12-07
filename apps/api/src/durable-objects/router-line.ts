import type { Route, Waiting } from "../routing/routing.ts";
import type { PickedJob } from "./router.ts";

// Each route a pick answered, by its id.
export const ROUTE_KEY = "route:";

// Jobs waiting for a machine slot (Router.wait), by the route id their pick answered.
export const WAIT_KEY = "wait:";

export interface WaitingJob extends Waiting {
  job: PickedJob;
  // How many times the job went back in line after a machine didn't start it (requeueSent).
  requeues?: number;
  // The machine it was last sent to, tried last.
  avoid?: string;
  // Since when no machine that could take it has been online (drain).
  noMachineSince?: number;
  // The job's name and workflow once its `queued` webhook said which job it is, for the queue its
  // machines show (tellWaiting).
  name?: string;
  workflow?: string;
}

// A route as the Router keeps it. A route to a connected machine keeps the job its pick was for,
// so the job can go back in line if it never starts on the machine (requeue, requeueSent).
export interface StoredRoute extends Route {
  job?: PickedJob;
  requeues?: number;
}
