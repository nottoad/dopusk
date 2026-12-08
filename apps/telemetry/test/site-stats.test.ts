import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createTestHarness } from "wrangler";
import { aggregateSiteAnalytics, type FetchLike } from "../src/site-rollup.ts";
import { statisticsPage } from "../src/statistics-page.ts";

const configPath = new URL("../wrangler.toml", import.meta.url);
const server = createTestHarness({
  workers: [{ configPath }],
});
const receiver = server.getWorker<Env>();
let env: Env;

before(async () => {
  await server.listen();
  await receiver.applyD1Migrations("DB");
  env = await receiver.getEnv();
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM report"),
    env.DB.prepare("DELETE FROM daily_metric"),
    env.DB.prepare("DELETE FROM site_daily_metric"),
  ]);
});

after(async () => {
  await server.close();
});

test("migration 0002_site_stats creates site_daily_metric with primary key (day, metric, value)", async () => {
  const columns = await env.DB.prepare("PRAGMA table_info(site_daily_metric)").all<{
    name: string;
    pk: number;
  }>();
  assert.deepEqual(
    columns.results.map((col) => [col.name, col.pk]),
    [
      ["day", 1],
      ["metric", 2],
      ["value", 3],
      ["count", 0],
    ],
  );
});

test("aggregateSiteAnalytics skips cleanly when Cloudflare Analytics credentials are absent", async () => {
  let called = 0;
  const fetchStub: FetchLike = async () => {
    called += 1;
    return Response.json({ data: [] });
  };

  assert.deepEqual(
    await aggregateSiteAnalytics({ DB: env.DB }, Date.UTC(2026, 11, 8, 0, 20), fetchStub),
    { skipped: true },
  );
  assert.deepEqual(
    await aggregateSiteAnalytics(
      { DB: env.DB, CLOUDFLARE_ACCOUNT_ID: "acct-123" },
      Date.UTC(2026, 11, 8, 0, 20),
      fetchStub,
    ),
    { skipped: true },
  );
  assert.deepEqual(
    await aggregateSiteAnalytics(
      { DB: env.DB, ANALYTICS_API_TOKEN: "tok-123" },
      Date.UTC(2026, 11, 8, 0, 20),
      fetchStub,
    ),
    { skipped: true },
  );
  assert.equal(called, 0);
});

test("aggregateSiteAnalytics rejects invalid dataset names before calling fetch", async () => {
  let called = 0;
  const fetchStub: FetchLike = async () => {
    called += 1;
    return Response.json({ data: [] });
  };

  await assert.rejects(
    aggregateSiteAnalytics(
      {
        DB: env.DB,
        CLOUDFLARE_ACCOUNT_ID: "acct_123",
        ANALYTICS_API_TOKEN: "tok_test",
        SITE_ANALYTICS_DATASET: "dopusk_site; DROP TABLE site_daily_metric",
      },
      Date.UTC(2026, 11, 8, 0, 20),
      fetchStub,
    ),
    /Invalid SITE_ANALYTICS_DATASET/u,
  );
  assert.equal(called, 0);
});

test("aggregateSiteAnalytics queries WAE SQL FORMAT JSON, filters invalid rows, and upserts idempotently", async () => {
  const requests: Array<{ url: string; auth: string | null; body: string }> = [];
  let run = 0;

  const fetchStub: FetchLike = async (input, init) => {
    const authHeader =
      init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)
        ? ((init.headers as Record<string, string>).Authorization ??
          (init.headers as Record<string, string>).authorization ??
          null)
        : init?.headers instanceof Headers
          ? init.headers.get("authorization")
          : null;
    const body = typeof init?.body === "string" ? init.body : "";
    requests.push({ url: input, auth: authHeader, body });
    run += 1;

    return Response.json({
      data: [
        { day: "2026-12-07", metric: "page_view", value: "home_en", total: run === 1 ? "42" : 50 },
        { day: "2026-12-07", metric: "page_view", value: "home_ru", total: 17.6 },
        { day: "2026-12-07", metric: "demo_screen", value: "catalog_detail", total: "11" },
        // Invalid rows that must be dropped:
        { day: "2026-12-08", metric: "page_view", value: "home_en", total: 99 }, // incomplete today
        { day: "2026-11-07", metric: "page_view", value: "home_en", total: 5 }, // before 30d window
        { day: "2026-12-07", metric: "page_view", value: "unknown_page", total: 3 },
        { day: "2026-12-07", metric: "demo_screen", value: "__kit", total: 4 },
        { day: "2026-12-07", metric: "other_metric", value: "home_en", total: 2 },
        { day: "2026-12-07", metric: "demo_screen", value: "dashboard", total: -1 },
        { day: "2026-12-07", metric: "demo_screen", value: "audit", total: "NaN" },
      ],
    });
  };

  const rollupEnv = {
    DB: env.DB,
    CLOUDFLARE_ACCOUNT_ID: "acct_demo_01",
    ANALYTICS_API_TOKEN: "token_placeholder",
  };
  const scheduledTime = Date.UTC(2026, 11, 8, 0, 20);

  const first = await aggregateSiteAnalytics(rollupEnv, scheduledTime, fetchStub);
  assert.deepEqual(first, { skipped: false, upserted: 3, dropped: 7 });

  assert.equal(requests.length, 1);
  assert.equal(
    requests[0]?.url,
    "https://api.cloudflare.com/client/v4/accounts/acct_demo_01/analytics_engine/sql",
  );
  assert.equal(requests[0]?.auth, "Bearer token_placeholder");
  assert.match(requests[0]?.body ?? "", /FROM dopusk_site\b/u);
  assert.match(requests[0]?.body ?? "", /toDate\(timestamp\) AS day/u);
  assert.match(requests[0]?.body ?? "", /SUM\(_sample_interval \* double1\) AS total/u);
  assert.match(requests[0]?.body ?? "", /2026-11-08 00:00:00/u);
  assert.match(requests[0]?.body ?? "", /2026-12-08 00:00:00/u);
  assert.match(requests[0]?.body ?? "", /FORMAT JSON\s*$/u);

  const second = await aggregateSiteAnalytics(rollupEnv, scheduledTime, fetchStub);
  assert.deepEqual(second, { skipped: false, upserted: 3, dropped: 7 });

  const stored = await env.DB.prepare(
    "SELECT day, metric, value, count FROM site_daily_metric ORDER BY day, metric, value",
  ).all();
  assert.deepEqual(stored.results, [
    { day: "2026-12-07", metric: "demo_screen", value: "catalog_detail", count: 11 },
    { day: "2026-12-07", metric: "page_view", value: "home_en", count: 50 },
    { day: "2026-12-07", metric: "page_view", value: "home_ru", count: 18 },
  ]);
});

test("statistics pages render empty Site & Demo state gracefully in both languages", async () => {
  const enResponse = await statisticsPage(env.DB, "en");
  assert.equal(enResponse.status, 200);
  const enHtml = await enResponse.text();
  assert.match(enHtml, /<h2 id="site-demo">Site & Demo<\/h2>/u);
  assert.match(enHtml, /<dt>Site loads \(all time\)<\/dt><dd>0<\/dd>/u);
  assert.match(enHtml, /<dt>Demo screens \(all time\)<\/dt><dd>0<\/dd>/u);
  assert.match(enHtml, /<h3 id="site-pages">Page loads<\/h3>\s*<p>No data reported<\/p>/u);
  assert.match(enHtml, /<h3 id="demo-screens">Demo screens<\/h3>\s*<p>No data reported<\/p>/u);

  const ruResponse = await statisticsPage(env.DB, "ru");
  assert.equal(ruResponse.status, 200);
  const ruHtml = await ruResponse.text();
  assert.match(ruHtml, /<h2 id="site-demo">Сайт и демо<\/h2>/u);
  assert.match(ruHtml, /<dt>Загрузки сайта \(всего\)<\/dt><dd>0<\/dd>/u);
  assert.match(ruHtml, /<h3 id="demo-screens">Экраны демо<\/h3>\s*<p>Нет данных<\/p>/u);
});

test("statistics pages aggregate 1d, 7d, 30d, and all-time totals from site_daily_metric", async () => {
  const insert = env.DB.prepare(
    "INSERT INTO site_daily_metric (day, metric, value, count) VALUES (date('now', ?), ?, ?, ?)",
  );
  await env.DB.batch([
    insert.bind("-1 days", "page_view", "home_en", 10),
    insert.bind("-5 days", "page_view", "home_en", 20),
    insert.bind("-20 days", "page_view", "home_en", 30),
    insert.bind("-45 days", "page_view", "home_en", 40),
    insert.bind("-2 days", "page_view", "demo", 7),
    insert.bind("-1 days", "demo_screen", "catalog", 15),
    insert.bind("-10 days", "demo_screen", "approvals", 9),
    insert.bind("-60 days", "demo_screen", "approvals", 25),
  ]);

  const enResponse = await statisticsPage(env.DB, "en");
  assert.equal(enResponse.status, 200);
  const enHtml = await enResponse.text();
  assert.match(enHtml, /<dt>Site loads \(1d\)<\/dt><dd>10<\/dd>/u);
  assert.match(enHtml, /<dt>Site loads \(7d\)<\/dt><dd>37<\/dd>/u);
  assert.match(enHtml, /<dt>Site loads \(30d\)<\/dt><dd>67<\/dd>/u);
  assert.match(enHtml, /<dt>Site loads \(all time\)<\/dt><dd>107<\/dd>/u);
  assert.match(enHtml, /<dt>Demo screens \(1d\)<\/dt><dd>15<\/dd>/u);
  assert.match(enHtml, /<dt>Demo screens \(7d\)<\/dt><dd>15<\/dd>/u);
  assert.match(enHtml, /<dt>Demo screens \(30d\)<\/dt><dd>24<\/dd>/u);
  assert.match(enHtml, /<dt>Demo screens \(all time\)<\/dt><dd>49<\/dd>/u);
  assert.match(
    enHtml,
    /<th scope="row">Home \(\/\)<\/th><td>10<\/td><td>30<\/td><td>60<\/td><td>100<\/td>/u,
  );
  assert.match(
    enHtml,
    /<th scope="row">Demo \(\/demo\/\)<\/th><td>0<\/td><td>7<\/td><td>7<\/td><td>7<\/td>/u,
  );
  assert.match(
    enHtml,
    /<th scope="row">Catalog<\/th><td>15<\/td><td>15<\/td><td>15<\/td><td>15<\/td>/u,
  );
  assert.match(
    enHtml,
    /<th scope="row">Approvals<\/th><td>0<\/td><td>0<\/td><td>9<\/td><td>34<\/td>/u,
  );

  const ruResponse = await statisticsPage(env.DB, "ru");
  assert.equal(ruResponse.status, 200);
  const ruHtml = await ruResponse.text();
  assert.match(
    ruHtml,
    /<th scope="row">Главная \(\/\)<\/th><td>10<\/td><td>30<\/td><td>60<\/td><td>100<\/td>/u,
  );
  assert.match(
    ruHtml,
    /<th scope="row">Согласования<\/th><td>0<\/td><td>0<\/td><td>9<\/td><td>34<\/td>/u,
  );
});
