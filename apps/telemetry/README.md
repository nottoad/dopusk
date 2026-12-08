# Telemetry receiver

The Cloudflare Worker accepts usage reports at `POST /v1/report` on
`telemetry.dopusk.dev`. Send a UTF-8 JSON object with `Content-Type:
application/json` and `Content-Length`. Both the declared size and the body are
limited to 4096 bytes. The [receiver schema](src/schema.ts) is a local copy of
the [v1 report schema from the telemetry client branch for #183](https://github.com/nottoad/dopusk/blob/668e31f282a60c78d4ff2bd4e1e78bd19cb8365ec7980670513fa9fe6fe49f96/packages/contract/src/schemas/telemetry.ts).
The [v1 example](test/fixtures/report.v1.json)
copies the client settings preview fixture that the receiver verifies in its
integration test. Update the schema and example together when the client
report format changes.

A successful request returns an empty `204` and replaces any earlier report
from the same installation on that UTC day. The Worker rate limits each
installation ID to five reports per minute at each Cloudflare location.
Requests beyond the limit get an empty `429`. Other empty responses include
`404` for the wrong path, `405` for the wrong method, `415` for the wrong media
type, `411` for a missing length, `413` for an oversized body, `400` for an
invalid report, and `503` if a binding fails.

## Storage and retention

D1 stores the random installation ID, the UTC day of receipt, the schema
version, the validated payload, and the country from `request.cf.country`.
Unknown countries are stored as SQL `NULL`. The ID is stored in the dedicated
column only. The receiver neither reads nor stores the IP address,
forwarding headers, User-Agent, or exact arrival time. Workers observability
is disabled. Keep invocation logs disabled and avoid live request tailing in
production.

At 00:20 UTC, the scheduled handler rebuilds yesterday's metrics and fills
missed rollups from the retained reports. It recovers daily counts for the
previous 90 UTC days. It can recover 30-day counts for the previous 61 UTC
days, whose entire 30-day windows are still within the retention period.
The rollup and deletion of raw rows older than 90 days run in one D1 batch.
If the batch fails, the next successful run can recover the missed day from
reports still within those limits.

Daily metrics have no installation IDs and are kept indefinitely. The
rolling active count includes installations with reports on at least two
distinct UTC days in the 30 days ending on the metric's day. Reports are
unsigned, so treat the counts as usage estimates.

### Site and demo statistics rollup

The same 00:20 UTC scheduled handler queries the Cloudflare Workers Analytics
Engine dataset `dopusk_site` (written by `apps/site/src/worker.ts`) for the
previous 30 complete UTC days and idempotently upserts daily totals into the D1
table `site_daily_metric` (`(day, metric, value) -> count`), keeping only
allowlisted `page_view` and `demo_screen` codes. When the optional rollup
credentials (`ANALYTICS_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`) are not set on
the Worker, this step skips cleanly without failing the cron run.

## Private statistics

The English (`/`) and Russian (`/ru/`) pages show reporting installations for
1, 7, and 30 complete UTC days, daily reporting counts, and daily version
counts and shares. Weekly new installations are based on the first report
still in retention. Deployment, connector, country, user range, and active
grant range use each installation's latest report in the 30-day window.
Counts are aggregated across installations. A **Site & Demo** section below the
installation breakdowns shows 1-, 7-, 30-day, and all-time totals from
`site_daily_metric` for landing page loads and opened demo screens.

1. Create a self-hosted Cloudflare Access application for `<statistics-host>`.
   Add an **Allow** policy that includes only the email addresses of maintainers
   such as `<maintainer-email>`.
2. Create a separate self-hosted application for `<statistics-host>/v1/report`
   with a **Bypass** policy that includes **Everyone**. Access applies the more
   specific path policy so clients can submit reports without signing in.
3. In the GitHub `cloudflare` environment, set the variables `ACCESS_TEAM_DOMAIN` to
   `https://<team-name>.cloudflareaccess.com` and `ACCESS_AUD` to the
   `<application-aud-tag>` of the statistics application.

The Worker validates the [Access assertion](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
for each statistics request and returns `404` when authentication fails or
configuration is missing. Statistics responses use `private, no-store` and
`noindex`.

Maintainers can run ad hoc queries in the D1 dashboard or from this directory.

```sh
bunx wrangler d1 execute '<db>' --remote --command "<sql>"
```

Count distinct installations with a report in the last 30 complete UTC days.

```sql
SELECT count(DISTINCT installation_id) AS installations
FROM report
WHERE day >= date('now', '-30 days') AND day < date('now');
```

Inspect historical daily counts for user and active grant ranges.

```sql
SELECT day, metric, value, installations
FROM daily_metric
WHERE metric IN ('size.people', 'size.activeGrants')
  AND day >= date('now', '-90 days')
ORDER BY day DESC, metric, value;
```

## Development

Run `bun install --frozen-lockfile` and `bun run test:telemetry` from the
repository root. The tests use Node's built-in runner and Wrangler's local
Workers and D1 harness. They need no Cloudflare credentials or Internet
connection once dependencies are installed.

## Deployment

The [deployment workflow](../../.github/workflows/telemetry.yml) runs on
pushes to `main` that change the receiver, the workflow, or its pinned inputs.
It also runs manually on `main`. It tests the receiver, finds the D1 database
named `dopusk-telemetry`, applies pending migrations, and deploys the Worker.
A routine deploy stops before migrations if the database is missing, its name
is ambiguous, or the Access variables are missing or invalid.

1. In the Cloudflare account that owns the active `dopusk.dev` zone, create a
   Worker named `dopusk-telemetry` in **Workers & Pages** if it is missing.
   Create a dedicated receiver API token scoped to that account with
   **Account → D1 → Edit** and **Account → Workers Scripts → Edit**.
2. In GitHub **Settings → Environments → cloudflare**, allow deployments from
   `main` and add the environment secrets `CLOUDFLARE_TELEMETRY_API_TOKEN`
   (the receiver token) and `CLOUDFLARE_ACCOUNT_ID` (the Cloudflare account ID).
   Add `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` as environment variables using the
   values from [Private statistics](#private-statistics). Wrangler uses those
   values on deploy, and `keep_vars` preserves other dashboard variables.
3. In GitHub **Actions → Deploy telemetry receiver → Run workflow**, select
   `main`. Enable `create_database` if the database is missing. The workflow
   reuses the database when it already exists and resolves the UUID on every run.
4. In the `dopusk.dev` zone, configure a [WAF rate-limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/create-zone-dashboard/)
   matching the path `/v1/report` across the zone. Count by IP with a threshold
   of ten requests in ten seconds and a ten-second **Block** action.
5. In the Worker dashboard under **Settings → Domains & Routes**, verify or add
   the Custom Domain `telemetry.dopusk.dev`. Verify that Workers logs are
   disabled and that the 00:20 UTC cron trigger is active.
6. *(Optional — enables daily Site & Demo rollup)* Create an API token scoped to
   **Account → Account Analytics → Read** and set `ANALYTICS_API_TOKEN` (secret)
   and `CLOUDFLARE_ACCOUNT_ID` (variable or secret) on the `dopusk-telemetry`
   Worker (`keep_vars = true` preserves dashboard variables across deploys;
   optionally override `SITE_ANALYTICS_DATASET`, which defaults to `dopusk_site`).

The maintainer can smoke-test the deployment from this directory. Remove the
fixture row in D1 after confirming the `204`.

```sh
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H 'Content-Type: application/json' --data-binary @test/fixtures/report.v1.json \
  https://telemetry.dopusk.dev/v1/report
```
