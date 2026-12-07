// The labels that send a job through Kinhin Relay, shared by routing, the reports and the webhook
// consumer.

/** The `runs-on` label that routes a job through Kinhin Relay. */
export const KINHIN_RELAY_LABEL = "kinhin-relay";

// GitHub matches runs-on labels case-insensitively, so `Kinhin Relay` counts too.
export function usesKinhinRelay(labels: string[]) {
  return labels.some((label) => label.toLowerCase() === KINHIN_RELAY_LABEL);
}
