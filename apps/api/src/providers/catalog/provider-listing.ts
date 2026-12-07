/**
 * A provider's saved row (the provider table, over the code list in @kinhin-relay/providers) and the
 * workspace that speaks for it (provider_workspace). Operators edit every field in Admin ›
 * Providers (routes/admin-providers.ts); the linked workspace's owners and admins edit the listing
 * text, links and price file on its Provider page (routes/provider-account.ts).
 */
import { isProviderId } from "@kinhin-relay/providers";
import {
  type CatalogProvider,
  FIXED_STATUS,
  type ProviderStatus,
} from "@kinhin-relay/providers/catalog";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { type Db, isMissingTable, schema } from "../../db/index.ts";
import { forgetCatalog } from "./provider-catalog.ts";

// Blank or left out is null.
const optional = (field: z.ZodType<string>) => field.nullish().transform((value) => value || null);

/** Optional text up to `max` characters; blank is null. */
export const optionalText = (max: number) => optional(z.string().trim().max(max));

/** An optional https:// link; blank is null. */
export const url = optional(
  z
    .string()
    .trim()
    .max(500)
    .refine((value) => !value || value.startsWith("https://")),
);

/** Everything a provider's row holds that someone can edit. */
export interface ProviderFields {
  name: string;
  summary: string;
  labels: string;
  prefixes: string[];
  example: string | null;
  setup: string | null;
  dashboardUrl: string | null;
  docsUrl: string | null;
  logoUrl: string | null;
  priceUrl: string | null;
  status: ProviderStatus;
  /** Null keeps the code's choice for a provider in code. */
  featured: boolean | null;
}

/** A provider's fields as saved now, so a change to some of them keeps the rest. */
export const fieldsOf = (provider: CatalogProvider): ProviderFields => ({
  name: provider.name,
  summary: provider.summary,
  labels: provider.labels,
  prefixes: provider.prefixes,
  example: provider.example ?? null,
  setup: provider.setup ?? null,
  dashboardUrl: provider.dashboardUrl ?? null,
  docsUrl: provider.docsUrl ?? null,
  logoUrl: provider.logoUrl ?? null,
  priceUrl: provider.priceUrl ?? null,
  status: provider.status,
  // A provider in code keeps following the code until someone changes Featured.
  featured: provider.builtIn && !provider.updatedBy ? null : provider.featured,
});

/** Saves a provider's row, replacing any it had, and answers the status it was saved with. */
export async function saveProvider(db: Db, id: string, fields: ProviderFields, by: string) {
  const values = {
    ...fields,
    // Providers in code keep their matching in code, and can't be turned off: code matches their
    // labels in more places than the list.
    prefixes: isProviderId(id) ? [] : fields.prefixes,
    logoUrl: isProviderId(id) ? null : fields.logoUrl,
    status: FIXED_STATUS.has(id)
      ? ("live" as const)
      : isProviderId(id) && fields.status === "off"
        ? ("hidden" as const)
        : fields.status,
    updatedBy: by,
    updatedAt: new Date(),
  };

  await db
    .insert(schema.provider)
    .values({ id, ...values })
    .onConflictDoUpdate({ target: schema.provider.id, set: values });
  forgetCatalog();

  return values.status;
}

/** The provider a workspace speaks for, or null. */
export async function linkedProvider(db: Db, workspaceId: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ provider: schema.providerWorkspace.provider })
      .from(schema.providerWorkspace)
      .where(eq(schema.providerWorkspace.workspaceId, workspaceId));

    return row?.provider ?? null;
  } catch (error) {
    // Before the table's migration, no workspace speaks for a provider.
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/** The workspace linked to each provider that has one, by provider id. */
export async function providerWorkspaces(db: Db) {
  const link = schema.providerWorkspace;

  try {
    const rows = await db
      .select({
        provider: link.provider,
        id: schema.workspace.id,
        slug: schema.workspace.slug,
        name: schema.workspace.name,
      })
      .from(link)
      .innerJoin(schema.workspace, eq(schema.workspace.id, link.workspaceId));

    return Object.fromEntries(rows.map(({ provider, ...workspace }) => [provider, workspace]));
  } catch (error) {
    if (isMissingTable(error)) return {};
    throw error;
  }
}
