import type { RequestContext } from "../../request-context.ts";
import type { RequestInput } from "../../effect/request.ts";
import { withStatus } from "../../web-response.ts";
/**
 * Operator admin for providers: the code list with operators' rows on top (provider-catalog.ts),
 * editing any provider's text and links, and adding providers by their label prefixes. Needs
 * Cloudflare Access (app.ts) and an operator session (admin.ts). A change applies at once, with no
 * deploy. Removing a row puts a provider in code back as it was, or removes an added one. Status
 * and Featured decide what the Providers page offers; a new provider starts Hidden.
 */
import { isProviderId } from "@kinhin-relay/providers";
import {
  PROVIDER_STATUSES,
  prefixProblem,
  providerIdProblem,
} from "@kinhin-relay/providers/catalog";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { createDb, schema } from "../../db/index.ts";
import { audit } from "../../middleware/admin.ts";
import { forgetCatalog, readCatalog } from "../catalog/provider-catalog.ts";
import {
  fieldsOf,
  optionalText,
  type ProviderFields,
  providerWorkspaces,
  saveProvider,
  url,
} from "../catalog/provider-listing.ts";
import { AppError } from "@kinhin-relay/errors";

const text = (max: number) => z.string().trim().min(1).max(max);
const status = z.enum(PROVIDER_STATUSES);

const ProviderBody = z.object({
  name: text(60),
  summary: text(200),
  labels: text(200),
  prefixes: z
    .array(z.string().trim().toLowerCase())
    .max(10)
    .transform((list) => [...new Set(list.filter(Boolean))])
    .default([]),
  example: optionalText(200),
  setup: optionalText(500),
  dashboardUrl: url,
  docsUrl: url,
  logoUrl: url,
  priceUrl: url,
  // Left out: a new provider starts Hidden, and a saved one keeps what it had.
  status: status.optional(),
  featured: z.boolean().optional(),
});

const WorkspaceBody = z.object({ workspace: z.string().trim().toLowerCase().max(100).nullable() });

const NewProviderBody = ProviderBody.extend({ id: z.string().trim().toLowerCase() });

// What the table changes in place.
const ProviderFlags = z
  .object({ status: status.optional(), featured: z.boolean().optional() })
  .refine((body) => body.status !== undefined || body.featured !== undefined);

// Saves a provider's row, replacing any it had, and logs who did it.
async function save(c: RequestContext, id: string, fields: ProviderFields, msg: string) {
  const status = await saveProvider(createDb(c.env.DB), id, fields, c.var.user!.email);
  audit(c, msg, { id, status });
}

// Mounted under adminRoutes, which requires an operator session.
export const adminProviderRoutes = {
  // Read fresh, so the page shows what was just saved.
  list: async (c: RequestContext) => {
    const db = createDb(c.env.DB);
    const [providers, workspaces] = await Promise.all([readCatalog(db), providerWorkspaces(db)]);

    return { providers, workspaces };
  },
  // Links a provider to the workspace that speaks for it, by the workspace's slug, or unlinks it.
  putByIdWorkspace: async (c: RequestContext, input: RequestInput) => {
    const id = input.params.id ?? "";
    const parsed = WorkspaceBody.safeParse(input.body);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const db = createDb(c.env.DB);

    if (!(await readCatalog(db)).some((p) => p.id === id)) throw new AppError("NOT_FOUND");
    const link = schema.providerWorkspace;
    const slug = parsed.data.workspace;

    if (!slug) {
      await db.delete(link).where(eq(link.provider, id));
      audit(c, "provider unlinked", { id });

      return { ok: true };
    }

    const [workspace] = await db
      .select({ id: schema.workspace.id })
      .from(schema.workspace)
      .where(eq(schema.workspace.slug, slug));

    if (!workspace) throw new AppError("WORKSPACE_UNKNOWN");

    const [taken] = await db
      .select({ provider: link.provider })
      .from(link)
      .where(and(eq(link.workspaceId, workspace.id), ne(link.provider, id)));

    if (taken) throw new AppError("PROVIDER_WORKSPACE_TAKEN");
    const values = { workspaceId: workspace.id, linkedBy: c.var.user!.email, linkedAt: new Date() };
    await db
      .insert(link)
      .values({ provider: id, ...values })
      .onConflictDoUpdate({ target: link.provider, set: values });
    audit(c, "provider linked", { id, workspaceId: workspace.id });

    return { ok: true };
  },
  postList: async (c: RequestContext, input: RequestInput) => {
    const parsed = NewProviderBody.safeParse(input.body);

    if (!parsed.success) throw new AppError("PROVIDER_INVALID");
    const { id, status = "hidden", featured = false, ...fields } = parsed.data;
    const catalog = await readCatalog(createDb(c.env.DB));
    const problem = providerIdProblem(catalog, id) ?? prefixProblem(catalog, id, fields.prefixes);

    if (problem) throw new AppError(problem);
    await save(c, id, { ...fields, status, featured }, "provider added");

    return withStatus(input.response, 201, { ok: true });
  },
  putById: async (c: RequestContext, input: RequestInput) => {
    const id = input.params.id ?? "";
    const parsed = ProviderBody.safeParse(input.body);

    if (!parsed.success) throw new AppError("PROVIDER_INVALID");
    const catalog = await readCatalog(createDb(c.env.DB));
    const provider = catalog.find((p) => p.id === id);

    if (!provider) throw new AppError("NOT_FOUND");

    if (!isProviderId(id)) {
      const problem = prefixProblem(catalog, id, parsed.data.prefixes);

      if (problem) throw new AppError(problem);
    }

    const kept = fieldsOf(provider);
    const { status = kept.status, featured = kept.featured, ...fields } = parsed.data;
    await save(c, id, { ...fields, status, featured }, "provider saved");

    return { ok: true };
  },
  // Status and Featured, from the table.
  patchById: async (c: RequestContext, input: RequestInput) => {
    const id = input.params.id ?? "";
    const parsed = ProviderFlags.safeParse(input.body);

    if (!parsed.success) throw new AppError("PROVIDER_INVALID");
    const provider = (await readCatalog(createDb(c.env.DB))).find((p) => p.id === id);

    if (!provider) throw new AppError("NOT_FOUND");
    const { status, featured } = parsed.data;
    const fields = fieldsOf(provider);
    await save(
      c,
      id,
      { ...fields, status: status ?? fields.status, featured: featured ?? fields.featured },
      status ? `provider ${status}` : featured ? "provider featured" : "provider unfeatured",
    );

    return { ok: true };
  },
  deleteById: async (c: RequestContext, input: RequestInput) => {
    const id = input.params.id ?? "";

    const [row] = await createDb(c.env.DB)
      .delete(schema.provider)
      .where(eq(schema.provider.id, id))
      .returning();

    if (!row) throw new AppError("NOT_FOUND");
    forgetCatalog();
    audit(c, isProviderId(id) ? "provider reset" : "provider removed", { id });

    return { ok: true };
  },
};
