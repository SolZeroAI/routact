import type { RequestContext } from "../request-context.ts";
import type { RequestInput } from "../effect/request.ts";
import { createDb } from "../db/index.ts";
import { handleStripeEvent, verifyStripeEvent } from "../stripe/webhook.ts";

// Stripe's webhook endpoint (docs/stripe.md). Public: the signature is the authentication, so this
// runs before sessions are attached and reads the raw body exactly as Stripe signed it.
export const stripeRoutes = {
  postWebhook: async (c: RequestContext, input: RequestInput) => {
    const event = await verifyStripeEvent(
      c.env,
      input.text,
      input.headers.get("stripe-signature") ?? undefined,
    );

    const result = await handleStripeEvent(createDb(c.env.DB), c.env, event);

    return { received: true, duplicate: result === "duplicate" };
  },
};
