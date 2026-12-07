import { Hono } from "hono";
import type { AppEnv } from "../app.ts";
import { createDb } from "../db/index.ts";
import { handleStripeEvent, verifyStripeEvent } from "../stripe/webhook.ts";

// Stripe's webhook endpoint (docs/stripe.md). Public: the signature is the authentication, so this
// runs before sessions are attached and reads the raw body exactly as Stripe signed it.
export const stripeRoutes = new Hono<AppEnv>().post("/webhook", async (c) => {
  const event = await verifyStripeEvent(
    c.env,
    await c.req.text(),
    c.req.header("stripe-signature"),
  );

  const result = await handleStripeEvent(createDb(c.env.DB), c.env, event);

  return c.json({ received: true, duplicate: result === "duplicate" });
});
