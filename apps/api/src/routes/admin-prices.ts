import type { RequestContext } from "../request-context.ts";
import type { RequestInput } from "../effect/request.ts";
import { withStatus } from "../web-response.ts";
/**
 * Operator admin for runner prices: each provider rate's price history, base list and recorded
 * rows together, and adding or removing recorded rows (provider_price). Needs Cloudflare Access
 * (app.ts) and an operator session (admin.ts). A change applies to reports at once, with no deploy.
 * Prices the daily check finds (price-check.ts, price_finding) wait here until an operator approves
 * one into provider_price or dismisses it.
 */
import { ADDED_RATE, dayMs, isDay, isProviderId, RATES, rateUnit } from "@kinhin-relay/providers";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { createDb, schema } from "../db/index.ts";
import { who } from "../middleware/admin.ts";
import { checkPrices } from "../providers/prices/price-check.ts";
import { forgetPriceBook, readPriceBook } from "../providers/prices/prices.ts";
import { readCatalog } from "../providers/catalog/provider-catalog.ts";
import { AppError } from "@kinhin-relay/errors";
import { log } from "../log.ts";

const PriceBody = z.object({
  provider: z.string(),
  rate: z.string(),
  // USD for a minute; anything near a dollar is a typo.
  usd: z.number().positive().max(1),
  from: z.string().refine(isDay),
  source: z.string().trim().max(500).optional(),
});

export interface AdminPriceRow {
  /** Null for a base-list row, which changes in code. */
  id: string | null;
  usd: number;
  from: string;
  source: string | null;
  createdBy: string | null;
}

export interface AdminRate {
  provider: string;
  rate: string;
  /** What a minute is per: one vCPU, or the whole runner. */
  per: "vcpu" | "runner";
  /** USD for a minute today. */
  current: number | null;
  /** Oldest first. */
  rows: AdminPriceRow[];
}

/** A price the daily check found, waiting for an operator. */
export interface PendingPrice {
  id: string;
  provider: string;
  rate: string;
  per: "vcpu" | "runner";
  usd: number;
  from: string;
  source: string | null;
  /** What jobs are priced at on that day now. */
  current: number | null;
}

/** The price check's last run on one provider's page. */
export interface PriceCheckStatus {
  provider: string;
  checkedAt: string;
  error: string | null;
}

// A price row change, for the audit log.
function logPrice(
  c: RequestContext,
  msg: string,
  row: { provider: string; rate: string; usd: number; from: string },
) {
  const { provider, rate, usd, from } = row;
  log.info("admin.change", msg, {
    byUserId: c.var.user!.id,
    accessId: who(c.var.accessIdentity),
    provider,
    rate,
    usd,
    from,
  });
}

// Every rate a price can be recorded for: the ones in RATES, then one per provider operators added.
async function allRates(c: RequestContext) {
  const added = (await readCatalog(createDb(c.env.DB)))
    .filter((p) => !isProviderId(p.id))
    .map((p) => ({ provider: p.id, rate: ADDED_RATE, per: "runner" as const }));

  const inCode = Object.entries(RATES).flatMap(([provider, rates]) =>
    Object.entries(rates).map(([rate, per]) => ({ provider, rate, per })),
  );

  return [...inCode, ...added];
}

// Records a price row; null when the rate already has one from that day.
async function recordPrice(
  c: RequestContext,
  price: { provider: string; rate: string; usd: number; from: string; source: string | null },
) {
  const [row] = await createDb(c.env.DB)
    .insert(schema.providerPrice)
    .values({ id: crypto.randomUUID(), ...price, createdBy: c.var.user!.email })
    .onConflictDoNothing()
    .returning();

  if (!row) return null;
  forgetPriceBook();
  logPrice(c, "provider price recorded", row);

  return row;
}

// Mounted under adminRoutes, which requires an operator session.
export const adminPriceRoutes = {
  list: async (c: RequestContext) => {
    // Read fresh, so the page shows what was just added.
    const db = createDb(c.env.DB);

    const [book, pendingRows, checks, priced] = await Promise.all([
      readPriceBook(db),
      db
        .select()
        .from(schema.priceFinding)
        .where(isNull(schema.priceFinding.dismissedAt))
        .orderBy(
          asc(schema.priceFinding.provider),
          asc(schema.priceFinding.rate),
          asc(schema.priceFinding.from),
        ),
      db.select().from(schema.priceCheck).orderBy(asc(schema.priceCheck.provider)),
      allRates(c),
    ]);

    const now = Date.now();

    const rates: AdminRate[] = priced.map(({ provider, rate, per }) => ({
      provider,
      rate,
      per,
      current: book.usd(provider, rate, now),
      rows: book.history(provider, rate).map(({ id, usd, from, source, createdBy }) => ({
        id: id ?? null,
        usd,
        from,
        source: source ?? null,
        createdBy: createdBy ?? null,
      })),
    }));

    const pending: PendingPrice[] = pendingRows.flatMap(
      ({ id, provider, rate, usd, from, source }) => {
        const per = rateUnit(provider, rate);

        if (!per) return [];

        return [
          {
            id,
            provider,
            rate,
            per,
            usd,
            from,
            source,
            current: book.usd(provider, rate, Math.min(dayMs(from), now)),
          },
        ];
      },
    );

    const checked: PriceCheckStatus[] = checks.map(({ provider, checkedAt, error }) => ({
      provider,
      checkedAt: checkedAt.toISOString(),
      error,
    }));

    return { rates, pending, checks: checked };
  },
  // Runs the daily price check now.
  postCheck: async (c: RequestContext) => {
    log.info("admin.price_check_run", "price check run by hand", { userId: c.var.user!.id });
    await checkPrices(c.env);

    return { ok: true };
  },
  postByIdApprove: async (c: RequestContext, input: RequestInput) => {
    const db = createDb(c.env.DB);

    const finding = await db.query.priceFinding.findFirst({
      where: and(
        eq(schema.priceFinding.id, input.params.id ?? ""),
        isNull(schema.priceFinding.dismissedAt),
      ),
    });

    if (!finding) throw new AppError("NOT_FOUND");
    const { provider, rate, usd, from, source } = finding;
    const row = await recordPrice(c, { provider, rate, usd, from, source });

    if (!row) throw new AppError("PRICE_EXISTS");
    await db.delete(schema.priceFinding).where(eq(schema.priceFinding.id, finding.id));

    return { price: row };
  },
  // Kept, so the check doesn't raise the same price again.
  postByIdDismiss: async (c: RequestContext, input: RequestInput) => {
    const [row] = await createDb(c.env.DB)
      .update(schema.priceFinding)
      .set({ dismissedAt: new Date() })
      .where(
        and(
          eq(schema.priceFinding.id, input.params.id ?? ""),
          isNull(schema.priceFinding.dismissedAt),
        ),
      )
      .returning();

    if (!row) throw new AppError("NOT_FOUND");
    logPrice(c, "price finding dismissed", row);

    return { ok: true };
  },
  postList: async (c: RequestContext, input: RequestInput) => {
    const parsed = PriceBody.safeParse(input.body);

    if (!parsed.success) throw new AppError("PRICE_INVALID");
    const { provider, rate, usd, from, source } = parsed.data;
    const known = (await allRates(c)).some((r) => r.provider === provider && r.rate === rate);

    if (!known) throw new AppError("PRICE_INVALID");
    const row = await recordPrice(c, { provider, rate, usd, from, source: source || null });

    if (!row) throw new AppError("PRICE_EXISTS");

    return withStatus(input.response, 201, { price: row });
  },
  deleteById: async (c: RequestContext, input: RequestInput) => {
    const [row] = await createDb(c.env.DB)
      .delete(schema.providerPrice)
      .where(eq(schema.providerPrice.id, input.params.id ?? ""))
      .returning();

    if (!row) throw new AppError("NOT_FOUND");
    forgetPriceBook();
    logPrice(c, "provider price removed", row);

    return { ok: true };
  },
};
