// Every provider, with the ones operators changed or added in the admin (GET /api/providers/catalog),
// for the pages that name, link and describe providers. The workspace layout loads it before any
// page renders; until then, and if it can't be read, it's the code list in @kinhin-relay/providers.
import { BASE_CATALOG, type CatalogProvider } from "@kinhin-relay/providers/catalog";
import { api } from "@/lib/api";

let catalog: CatalogProvider[] = BASE_CATALOG;
let byId = new Map(catalog.map((p) => [p.id, p]));
let loading: Promise<void> | undefined;

/** Reads the list once per page load. The admin calls setProviderCatalog after a change. */
export function loadProviderCatalog(): Promise<void> {
  loading ??= api<{ providers: CatalogProvider[] }>("/providers/catalog")
    .then(({ providers }) => setProviderCatalog(providers))
    .catch(() => {
      loading = undefined;
    });

  return loading;
}

export function setProviderCatalog(providers: CatalogProvider[]) {
  catalog = providers;
  byId = new Map(providers.map((p) => [p.id, p]));
}

/** Puts one provider's saved listing in place, after its own workspace changes it. */
export function updateCatalogProvider(provider: CatalogProvider) {
  setProviderCatalog(catalog.map((p) => (p.id === provider.id ? provider : p)));
}

/** Whether `id` is a provider, including ones operators added. */
export const isKnownProvider = (id: string) => byId.has(id);

/** A provider's name, text and links; Other's for an id that isn't one. */
export const providerInfo = (id: string): CatalogProvider => byId.get(id) ?? byId.get("other")!;
