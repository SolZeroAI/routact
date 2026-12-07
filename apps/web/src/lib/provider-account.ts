import type { CatalogProvider } from "@kinhin-relay/providers/catalog";
import type { PriceCheckStatus, ProviderFields } from "@/lib/admin";
import { api } from "@/lib/api";

/** GET /api/provider-account: the listing of the provider this workspace speaks for. */
export type ProviderAccount = {
  provider: CatalogProvider;
  /** The price check's last run for it, or null before the first. */
  check: Omit<PriceCheckStatus, "provider"> | null;
  /** Prices the check found that wait for an operator, such as a change of more than 2x. */
  waiting: { rate: string; usd: number; from: string }[];
};

/** What an owner or admin edits about the listing. Blank links are removed. */
export type ListingFields = Pick<
  ProviderFields,
  "summary" | "setup" | "dashboardUrl" | "docsUrl" | "logoUrl" | "priceUrl"
>;

export function getProviderAccount() {
  return api<ProviderAccount>("/provider-account");
}

export function saveListing(fields: ListingFields) {
  return api<ProviderAccount>("/provider-account", { method: "PUT", body: JSON.stringify(fields) });
}

export function hideListing() {
  return api<ProviderAccount>("/provider-account/hide", { method: "POST" });
}

export function checkPriceFile() {
  return api<ProviderAccount>("/provider-account/check", { method: "POST" });
}
