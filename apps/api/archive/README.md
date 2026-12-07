# CI history archive

D1 keeps the last 62 days of jobs and runs for the dashboard, and each hour the cleanup deletes what's older. When the archive is bound, those rows go to [Basin](https://developers.cloudflare.com/basin/) streams first, which write Apache Iceberg tables to R2. Nothing reads the archive yet.

- `src/ingest/archive.ts` reads the rows about to go, a page at a time, and sends them. Jobs go one UTC day at a time, just before `rollUpJobTimings` deletes that day. Runs go just before `purgeOldWorkflowRuns` deletes them.
- Rows leave D1 only after they're sent. A failed send is logged as `archive.send_failed` and the rows wait for the next hourly run, so a stream that stays down lets D1 grow.
- Every job is archived, including skipped jobs the usage rollup leaves out, and so is every run, including imported history.
- Rows reach the archive about 62 days after they happen, so it needs no backfill: the first rows land when the oldest D1 rows age out.
- A delete that fails after its send can archive a row twice. Readers dedupe by `job_id`, or by `run_id` and `run_attempt`.
- Both bindings are optional. While they're unbound, the cleanup deletes as before.

## Tables

| Stream    | Schema                                     | Iceberg table |
| --------- | ------------------------------------------ | ------------- |
| `ci_jobs` | [ci_jobs.schema.json](ci_jobs.schema.json) | `ci.jobs`     |
| `ci_runs` | [ci_runs.schema.json](ci_runs.schema.json) | `ci.runs`     |

Times are epoch milliseconds (`*_ms`). Basin adds `__ingest_ts` and partitions by its day. `steps` (`[name, seconds]` pairs) and `usage` (CPU and memory) are JSON. Tests check that the rows match these schemas, because a stream quietly drops rows that don't.

Streams, sinks and pipelines can't be changed once created. To change a schema, create `ci_jobs_v2` and the rest beside the old ones, then switch the binding.

## Set up (once)

Basin commands are in Wrangler:

```sh
cd apps/api
# Bucket and catalog, with compaction and snapshot expiry handled by Cloudflare.
npx wrangler r2 bucket create kinhin-relay-ci-archive
npx wrangler basin catalog enable kinhin-relay-ci-archive
npx wrangler basin catalog compaction enable kinhin-relay-ci-archive --target-size 256 --token "$CLOUDFLARE_API_TOKEN"
npx wrangler basin catalog snapshot-expiration enable kinhin-relay-ci-archive --older-than-days 7 --retain-last 10 --token "$CLOUDFLARE_API_TOKEN"

# Streams, from the schemas here. Only the Worker sends to them, so no HTTP endpoint.
npx wrangler basin pipelines streams create ci_jobs --schema-file archive/ci_jobs.schema.json --http-enabled=false
npx wrangler basin pipelines streams create ci_runs --schema-file archive/ci_runs.schema.json --http-enabled=false

# Sinks write the Iceberg tables. CATALOG_TOKEN needs R2 Data Catalog and R2 storage write.
npx wrangler basin pipelines sinks create ci_jobs_sink --type r2-data-catalog \
  --bucket kinhin-relay-ci-archive --namespace ci --table jobs \
  --catalog-token "$CATALOG_TOKEN" --compression zstd --roll-interval 300
npx wrangler basin pipelines sinks create ci_runs_sink --type r2-data-catalog \
  --bucket kinhin-relay-ci-archive --namespace ci --table runs \
  --catalog-token "$CATALOG_TOKEN" --compression zstd --roll-interval 300

npx wrangler basin pipelines create ci_jobs_pipeline --sql "INSERT INTO ci_jobs_sink SELECT * FROM ci_jobs"
npx wrangler basin pipelines create ci_runs_pipeline --sql "INSERT INTO ci_runs_sink SELECT * FROM ci_runs"
```

Then add the stream ids (`npx wrangler basin pipelines streams list`) to `wrangler.jsonc` and deploy. Production's are already there:

```jsonc
"pipelines": [
  { "stream": "<ci_jobs stream id>", "binding": "CI_JOBS_ARCHIVE" },
  { "stream": "<ci_runs stream id>", "binding": "CI_RUNS_ARCHIVE" },
],
```

Files land 3 to 7 minutes after the first rows. After the first hourly run that archives anything, check the pipelines' metrics for dropped rows.

## Query

```sh
npx wrangler basin sql query kinhin-relay-ci-archive \
  "SELECT repository, count(*) AS jobs FROM ci.jobs GROUP BY repository ORDER BY jobs DESC LIMIT 20"
```

## Not done yet

- Deleting a workspace's rows when it uninstalls or deletes its account. Basin SQL is read-only, so this needs an Iceberg engine such as PyIceberg, run outside Workers, deleting by `installation_id`.
- How long the archive keeps rows.
- Reading it: ranges past 90 days on Usage and Performance.
