import Stripe from "stripe";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { app } from "./app.ts";
import { createDb } from "./db/index.ts";
import type { Env } from "./env.ts";
import type { AdminStripeStatus } from "./routes/admin-stripe.ts";
import { stripeClient, stripeMode, webhookCrypto } from "./stripe/client.ts";
import { handleStripeEvent, type StripeHandler } from "./stripe/webhook.ts";
import * as testing from "./testing.ts";
import { accessEnv, accessJwt } from "./testing-access.ts";

const KEY = "rk_test_123";
const SECRET = "whsec_test";

// A Secrets Store binding holding `value`, or one whose secret was never created.
const secret = (value?: string) =>
  ({
    get: async () => {
      if (value === undefined) throw new Error("Secret not found");

      return value;
    },
  }) as SecretsStoreSecret;

let env: Env;

beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    ...accessEnv,
    STRIPE_SECRET_KEY: secret(KEY),
    STRIPE_WEBHOOK_SECRET: secret(SECRET),
  };
});

afterEach(() => vi.unstubAllGlobals());

let events = 0;

function event(type = "customer.created", object: object = { id: "cus_1", object: "customer" }) {
  events += 1;

  return {
    id: `evt_${events}`,
    object: "event",
    type,
    livemode: false,
    created: 1764892800,
    api_version: Stripe.API_VERSION,
    data: { object },
  };
}

async function deliver(body: object, opts: { secret?: string; env?: Env } = {}) {
  const payload = JSON.stringify(body);

  const signature = await (
    await stripeClient(env)
  ).webhooks.generateTestHeaderStringAsync({
    payload,
    secret: opts.secret ?? SECRET,
    cryptoProvider: webhookCrypto,
  });

  return app.request(
    "/api/stripe/webhook",
    { method: "POST", body: payload, headers: { "stripe-signature": signature } },
    opts.env ?? env,
  );
}

const row = (id: string) =>
  env.DB.prepare("select * from stripe_event where id = ?").bind(id).first<{
    type: string;
    object_id: string | null;
    processed_at: number | null;
    error: string | null;
  }>();

describe("stripeMode", () => {
  test("reads the mode from the key's prefix", () => {
    expect(stripeMode("sk_test_abc")).toBe("test");
    expect(stripeMode("rk_test_abc")).toBe("test");
    expect(stripeMode("rk_live_abc")).toBe("live");
    expect(stripeMode("pk_test_abc")).toBeNull();
    expect(stripeMode(undefined)).toBeNull();
  });

  test("no client without a key", async () => {
    await expect(stripeClient({})).rejects.toMatchObject({ code: "STRIPE_NOT_CONFIGURED" });
    await expect(stripeClient({ STRIPE_SECRET_KEY: secret() })).rejects.toMatchObject({
      code: "STRIPE_NOT_CONFIGURED",
    });
  });
});

describe("POST /api/stripe/webhook", () => {
  test("records a signed event and acknowledges it", async () => {
    const body = event();
    const response = await deliver(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true, duplicate: false });
    expect(await row(body.id)).toMatchObject({
      type: "customer.created",
      object_id: "cus_1",
      error: null,
    });
    expect((await row(body.id))?.processed_at).toBeGreaterThan(0);
  });

  test("acknowledges a redelivery without processing it again", async () => {
    const body = event();
    await deliver(body);
    const response = await deliver(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true, duplicate: true });
  });

  test("refuses a wrong signature", async () => {
    const response = await deliver(event(), { secret: "whsec_other" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "STRIPE_SIGNATURE_INVALID" } });
  });

  test("refuses a missing signature", async () => {
    const response = await app.request(
      "/api/stripe/webhook",
      { method: "POST", body: JSON.stringify(event()) },
      env,
    );

    expect(response.status).toBe(400);
  });

  test("answers 503 until the signing secret is set, so Stripe keeps retrying", async () => {
    const response = await deliver(event(), {
      env: { ...env, STRIPE_WEBHOOK_SECRET: secret() },
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "STRIPE_NOT_CONFIGURED" } });
  });
});

describe("handleStripeEvent", () => {
  test("a failing handler leaves the event unprocessed so the retry runs it", async () => {
    const db = createDb(env.DB);
    const body = event("checkout.session.completed", { id: "cs_1" }) as unknown as Stripe.Event;
    let calls = 0;

    const handler: StripeHandler = async () => {
      calls += 1;

      if (calls === 1) throw new Error("D1 blip");
    };

    const handlers = { "checkout.session.completed": handler };

    await expect(handleStripeEvent(db, env, body, handlers)).rejects.toThrow("D1 blip");
    expect(await row(body.id)).toMatchObject({ processed_at: null, error: "D1 blip" });

    expect(await handleStripeEvent(db, env, body, handlers)).toBe("processed");
    expect(await row(body.id)).toMatchObject({ error: null });
    expect(await handleStripeEvent(db, env, body, handlers)).toBe("duplicate");
    expect(calls).toBe(2);
  });
});

describe("GET /api/admin/stripe", () => {
  async function status(e: Env) {
    const op = await testing.signInOperator(e);
    const headers = new Headers({ cookie: op.cookie });
    headers.set("Cf-Access-Jwt-Assertion", await accessJwt());
    const response = await app.request("/api/admin/stripe", { headers }, e);
    expect(response.status).toBe(200);

    return (await response.json()) as AdminStripeStatus;
  }

  test("says the key works and lists recent events", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ object: "list", data: [], has_more: false, url: "/v1/customers" }),
    );

    vi.stubGlobal("fetch", fetchMock);
    const body = event();
    await deliver(body);
    const result = await status(env);
    expect(result).toMatchObject({
      mode: "test",
      apiVersion: Stripe.API_VERSION,
      keyWorks: true,
      keyError: null,
      webhookSecretSet: true,
    });
    expect(result.recentEvents.map((e) => e.id)).toContain(body.id);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("api.stripe.com/v1/customers");
  });

  test("passes on Stripe's message when the key is refused", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { error: { type: "invalid_request_error", message: "Invalid API Key provided" } },
        { status: 401 },
      ),
    );
    expect(await status(env)).toMatchObject({
      keyWorks: false,
      keyError: "Invalid API Key provided",
    });
  });

  test("says when the key isn't set", async () => {
    expect(await status({ ...env, STRIPE_SECRET_KEY: secret() })).toMatchObject({
      mode: null,
      keyWorks: false,
      keyError: "STRIPE_SECRET_KEY isn't set.",
    });
  });
});
