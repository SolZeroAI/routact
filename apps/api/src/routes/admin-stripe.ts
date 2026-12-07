import type { RequestContext } from "../request-context.ts";
/**
 * Operator check that Stripe is wired up (docs/stripe.md): which mode the key is in, whether the
 * key works, whether the webhook secret is set, and the latest events the webhook recorded.
 */
import { desc } from "drizzle-orm";
import Stripe from "stripe";
import { createDb, schema } from "../db/index.ts";
import { readStripeSecret, stripeClient, stripeMode } from "../stripe/client.ts";

export interface AdminStripeStatus {
  // From the key's prefix; null when STRIPE_SECRET_KEY is unset or isn't a Stripe key.
  mode: "test" | "live" | null;
  // The API version the SDK sends; the webhook endpoint should use the same one.
  apiVersion: string;
  // Whether a call with the key worked, and Stripe's message when it didn't.
  keyWorks: boolean;
  keyError: string | null;
  webhookSecretSet: boolean;
  recentEvents: {
    id: string;
    type: string;
    livemode: boolean;
    receivedAt: number;
    processed: boolean;
    error: string | null;
  }[];
}

export const adminStripeRoutes = {
  list: async (c: RequestContext) => {
    const key = await readStripeSecret(c.env.STRIPE_SECRET_KEY);
    const mode = stripeMode(key);
    let keyWorks = false;
    let keyError: string | null = null;

    if (mode) {
      try {
        // The cheapest call a restricted key with Customers access can make.
        await (await stripeClient(c.env)).customers.list({ limit: 1 });
        keyWorks = true;
      } catch (error) {
        keyError = error instanceof Error ? error.message : String(error);
      }
    } else {
      keyError = key ? "Not a Stripe secret key." : "STRIPE_SECRET_KEY isn't set.";
    }

    const events = await createDb(c.env.DB)
      .select()
      .from(schema.stripeEvent)
      .orderBy(desc(schema.stripeEvent.receivedAt))
      .limit(20);

    return {
      mode,
      apiVersion: Stripe.API_VERSION,
      keyWorks,
      keyError,
      webhookSecretSet: Boolean(await readStripeSecret(c.env.STRIPE_WEBHOOK_SECRET)),
      recentEvents: events.map((event) => ({
        id: event.id,
        type: event.type,
        livemode: event.livemode,
        receivedAt: event.receivedAt.getTime(),
        processed: event.processedAt !== null,
        error: event.error,
      })),
    } satisfies AdminStripeStatus;
  },
};
