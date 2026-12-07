# @kinhin-relay/providers

What Kinhin Relay knows about each place a job can run, as plain data and pure functions with no database or network. The API ([`apps/api`](../../apps/api)), the dashboard ([`apps/web`](../../apps/web)), the site ([`apps/site`](../../apps/site)) and the MCP server ([`apps/agents`](../../apps/agents)) all read it, so it holds nothing that only one of them needs.

## What's in it

- **Providers** (`index.ts`): the code list of providers, their runs-on labels and how a job's labels name one. `catalog.ts` lays the rows operators save in Admin › Providers on top of it.
- **Runner sizes** (`auto-sizes.ts`, `runner-catalog.ts`, `runner-table.ts`): the label each provider uses for a platform and size, and the runner grid and table that provider pages and the site show.
- **Prices** (`prices.ts`, `plans.ts`): list prices per runner label and the plans each provider sells.
- **Price files and sources** (`price-file.ts`, `price-sources.ts`): the format a provider publishes its own prices in, and where the daily price check reads each provider's prices.
- **Billing connections** (`billing.ts`): which providers a workspace can connect with a read-only token.

## Where the rest lives

The API's provider code, which reads and writes D1 and calls provider APIs, is in [`apps/api/src/providers`](../../apps/api/src/providers). Add code here only when more than one app needs it.

Tests check how labels map to rates and vCPUs, never the prices themselves, so a price change doesn't need a test change.
