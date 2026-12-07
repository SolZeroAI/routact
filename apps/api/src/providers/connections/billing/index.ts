import type { BillingProviderId } from "@kinhin-relay/providers";
import { blacksmith } from "./blacksmith.ts";
import { boat } from "./boat.ts";
import { depot } from "./depot.ts";
import { groundbox } from "./groundbox.ts";
import { namespace } from "./namespace.ts";
import type { BillingAdapter } from "./types.ts";
import { warpbuild } from "./warpbuild.ts";

export const ADAPTERS: Record<BillingProviderId, BillingAdapter> = {
  blacksmith,
  boat,
  depot,
  groundbox,
  namespace,
  warpbuild,
};

export {
  type AdapterContext,
  type DailyUsage,
  type JobUsage,
  ProviderAuthError,
  type Usage,
  type UsageWindow,
} from "./types.ts";
