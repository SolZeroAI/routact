/**
 * Receives Stripe's webhook events (POST /api/stripe/webhook): checks the signature, records each
 * event once in `stripe_event`, and hands it to the handler for its type. There are no handlers
 * yet; billing adds them (`STRIPE_HANDLERS`). Until then every event is recorded and acknowledged.
 *
 * Stripe delivers at least once, out of order, and retries a failed delivery for up to three days.
 * So a handler must be safe to run again, an event already processed is skipped, and a handler that
 * throws answers 500 to get the delivery retried.
 */
import type Stripe from "stripe";
import { eq } from "drizzle-orm";
import { AppError } from "@kinhin-relay/errors";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { readStripeSecret, stripeClient, webhookCrypto } from "./client.ts";

export type StripeHandler = (event: Stripe.Event, db: Db, env: Env) => Promise<void>;

/** What to do for each event type. A type with no handler is recorded and acknowledged. */
export const STRIPE_HANDLERS: Partial<Record<Stripe.Event.Type, StripeHandler>> = {};

/** Checks the `Stripe-Signature` header against STRIPE_WEBHOOK_SECRET and parses the event. */
export async function verifyStripeEvent(
  env: Env,
  payload: string,
  signature: string | undefined,
): Promise<Stripe.Event> {
  const secret = await readStripeSecret(env.STRIPE_WEBHOOK_SECRET);

  if (!secret) throw new AppError("STRIPE_NOT_CONFIGURED");
  const stripe = await stripeClient(env);

  if (!signature) throw new AppError("STRIPE_SIGNATURE_INVALID");

  try {
    return await stripe.webhooks.constructEventAsync(
      payload,
      signature,
      secret,
      undefined,
      webhookCrypto,
    );
  } catch (error) {
    log.warn("stripe.signature_invalid", "stripe webhook signature check failed", {
      reason: error instanceof Error ? error.message : String(error),
    });
    throw new AppError("STRIPE_SIGNATURE_INVALID");
  }
}

export type HandleResult = "processed" | "duplicate";

/**
 * Records the event and runs its handler, unless an earlier delivery already processed it.
 * Throws when the handler does, after saving the error, so the delivery is retried.
 */
export async function handleStripeEvent(
  db: Db,
  env: Env,
  event: Stripe.Event,
  handlers: Partial<Record<string, StripeHandler>> = STRIPE_HANDLERS,
  now = new Date(),
): Promise<HandleResult> {
  const object = event.data.object as { id?: unknown };
  await db
    .insert(schema.stripeEvent)
    .values({
      id: event.id,
      type: event.type,
      livemode: event.livemode,
      objectId: typeof object.id === "string" ? object.id : null,
      stripeCreatedAt: new Date(event.created * 1000),
      receivedAt: now,
    })
    .onConflictDoNothing();

  const [row] = await db
    .select({ processedAt: schema.stripeEvent.processedAt })
    .from(schema.stripeEvent)
    .where(eq(schema.stripeEvent.id, event.id));

  if (row?.processedAt) return "duplicate";

  const fields = { eventId: event.id, type: event.type, livemode: event.livemode };

  try {
    await handlers[event.type]?.(event, db, env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db
      .update(schema.stripeEvent)
      .set({ error: message.slice(0, 500) })
      .where(eq(schema.stripeEvent.id, event.id));
    log.error("stripe.event_failed", "stripe event handler failed", { ...fields, error });
    throw error;
  }

  await db
    .update(schema.stripeEvent)
    .set({ processedAt: new Date(), error: null })
    .where(eq(schema.stripeEvent.id, event.id));
  log.info("stripe.event_received", "stripe event processed", {
    ...fields,
    handled: Boolean(handlers[event.type]),
  });

  return "processed";
}
