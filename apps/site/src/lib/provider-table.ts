// The runner table on /integrations. Its rows come from @kinhin-relay/providers/runner-table, the same
// table the dashboard's Providers page shows; this adds the site's links and logos.
import {
  RUNNER_TABLE_ROWS,
  type RunnerTableRow,
  UNPRICED_TABLE_ROWS,
} from "@kinhin-relay/providers/runner-table";
import { integrationPath, type IntegrationId } from "./integrations";

export {
  cellKey,
  hourText,
  minuteText,
  TABLE_PLATFORMS,
  TABLE_SIZES,
  type TablePlatform,
  type TableSize,
} from "@kinhin-relay/providers/runner-table";

export interface TableRow extends RunnerTableRow {
  href: string;
  logo: string;
}

/** Every priced provider, by name. */
export const TABLE_ROWS: TableRow[] = RUNNER_TABLE_ROWS.map((row) => ({
  ...row,
  href: integrationPath(row.id as IntegrationId),
  logo: `/providers/${row.id}.svg`,
}));

/** Providers the table can't price per runner, and why. */
export const UNPRICED_ROWS = UNPRICED_TABLE_ROWS.map((row) => ({
  ...row,
  id: row.id as IntegrationId,
}));
