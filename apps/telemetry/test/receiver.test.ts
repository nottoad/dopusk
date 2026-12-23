import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createTestHarness } from "wrangler";
import handler from "../src/index.ts";
import example from "./fixtures/report.v1.json" with { type: "json" };

const server = createTestHarness({
  workers: [{ configPath: new URL("../wrangler.toml", import.meta.url) }],
});
const receiver = server.getWorker<Env>();
let env: Env;

const reportUrl = "https://telemetry.dopusk.dev/v1/report";
const secondId = "e32037c7-8fbd-4461-a936-33c674433175";
const thirdId = "8003a888-8a4c-4c46-ab14-22f1e7a9ce63";
const { installationId, ...body } = example;

before(async () => {
  await server.listen();
  await receiver.applyD1Migrations("DB");
  env = await receiver.getEnv();
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM report"),
    env.DB.prepare("DELETE FROM daily_metric"),
  ]);
});

after(async () => {
  await server.close();
});

function post(payload: string, country = "DE") {
  return receiver.fetch(reportUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
      "cf-connecting-ip": "192.0.2.1",
      "x-forwarded-for": "192.0.2.2",
      "user-agent": "example-client",
      "cf-ipcountry": "FR",
    },
    body: payload,
    cf: { country: country as Iso3166Alpha2Code },
  });
}

test("stores the client v1 example with the edge country and no request metadata", async () => {
  const response = await post(JSON.stringify(example));

  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  const row = await env.DB.prepare("SELECT * FROM report").first<{
    installation_id: string;
    day: string;
    schema: number;
    body: string;
    country: string;
  }>();
  assert.ok(row);
  assert.deepEqual(
    { ...row, body: JSON.parse(row.body) },
    {
      installation_id: installationId,
      day: new Date().toISOString().slice(0, 10),
      schema: 1,
      body,
      country: "DE",
    },
  );
  const columns = await env.DB.prepare("PRAGMA table_info(report)").all<{ name: string }>();
  assert.deepEqual(
    columns.results.map((column) => column.name),
    ["installation_id", "day", "schema", "body", "country"],
  );
});

test("rejects malformed or out-of-contract reports without writing rows", async () => {
  for (const payload of [
    "{",
    JSON.stringify({ ...example, schema: 2 }),
    JSON.stringify({ ...example, revision: "92d327887afc" }),
    JSON.stringify({ ...example, email: "someone@example.com" }),
    JSON.stringify({ ...example, size: { ...example.size, people: "12" } }),
    JSON.stringify({ ...example, size: { ...example.size, email: "someone@example.com" } }),
    JSON.stringify({ ...example, connectors: { internal: "1-10" } }),
  ]) {
    const response = await post(payload);
    assert.equal(response.status, 400);
    assert.equal(await response.text(), "");
  }
  assert.equal(await env.DB.prepare("SELECT count(*) FROM report").first("count(*)"), 0);
});

test("checks path, method, content type, length, and the 4096-byte boundary", async () => {
  assert.equal((await receiver.fetch("https://telemetry.dopusk.dev/missing")).status, 404);
  const wrongMethod = await receiver.fetch(reportUrl);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
  assert.equal((await receiver.fetch(reportUrl, { method: "POST", body: "{}" })).status, 415);

  const missingLength = new Request(reportUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal((await handler.fetch(missingLength, env)).status, 411);

  const multibyte = JSON.stringify({ ...example, extra: "é".repeat(2400) });
  assert.ok(multibyte.length < 4096);
  assert.equal((await post(multibyte)).status, 413);

  const understatedLength = new Request(reportUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "32" },
    body: multibyte,
  });
  assert.equal((await handler.fetch(understatedLength, env)).status, 413);
  assert.equal(await env.DB.prepare("SELECT count(*) FROM report").first("count(*)"), 0);

  const payload = JSON.stringify(example);
  assert.equal((await post(payload.padEnd(4097))).status, 413);
  const understatedBoundary = new Request(reportUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "4096" },
    body: payload.padEnd(4097),
  });
  assert.equal((await handler.fetch(understatedBoundary, env)).status, 413);
  assert.equal(await env.DB.prepare("SELECT count(*) FROM report").first("count(*)"), 0);
  assert.equal((await post(payload.padEnd(4096))).status, 204);
});

test("rejects report writes when D1 fails", async () => {
  await env.DB.prepare("ALTER TABLE report RENAME TO unavailable_report").run();
  try {
    const report = await post(JSON.stringify({ ...example, installationId: crypto.randomUUID() }));
    assert.equal(report.status, 503);
    assert.equal(await report.text(), "");
  } finally {
    await env.DB.prepare("ALTER TABLE unavailable_report RENAME TO report").run();
  }
});

test("replaces a report on the UTC day and clears an unknown country", async () => {
  const original = { ...example, installationId: secondId, version: "2026.12.3" };
  assert.equal((await post(JSON.stringify(original))).status, 204);
  assert.equal(
    (
      await post(
        JSON.stringify({ ...original, installationId: secondId.toUpperCase(), version: null }),
        "XX",
      )
    ).status,
    204,
  );
  const reports = await env.DB.prepare(
    "SELECT installation_id, country, json_extract(body, '$.version') AS version FROM report",
  ).all();
  assert.deepEqual(reports.results, [{ installation_id: secondId, country: null, version: null }]);
});

test("rate limits the installation before writing another report", async () => {
  const payload = JSON.stringify({ ...example, installationId: thirdId });
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await post(payload)).status, 204);
  }
  const response = await post(
    JSON.stringify({ ...example, installationId: thirdId, version: "2026.12.3" }),
  );
  assert.equal(response.status, 429);
  assert.equal(await response.text(), "");
  assert.equal(
    await env.DB.prepare("SELECT json_extract(body, '$.version') AS version FROM report").first(
      "version",
    ),
    example.version,
  );
});

test("cron rebuilds yesterday's metrics, counts repeat installations, and prunes old reports", async () => {
  const scheduledTime = new Date("2026-12-03T00:20:00.000Z");
  const insert = env.DB.prepare(
    "INSERT INTO report (installation_id, day, schema, body, country) VALUES (?, ?, 1, ?, ?)",
  );
  const stored = JSON.stringify({
    ...body,
    size: { ...body.size, people: "51-200" },
    connectors: { "google-workspace": "1-10" },
  });
  await env.DB.batch([
    insert.bind(installationId, "2026-09-03", stored, "DE"),
    insert.bind(installationId, "2026-09-04", stored, "DE"),
    insert.bind(installationId, "2026-11-03", stored, "DE"),
    insert.bind(installationId, "2026-12-02", stored, "DE"),
    insert.bind(secondId, "2026-11-02", stored, "DE"),
    insert.bind(secondId, "2026-12-02", stored, null),
    insert.bind(secondId, "2026-12-03", stored, "DE"),
    env.DB.prepare("INSERT INTO daily_metric VALUES ('2026-09-03', 'country', 'DE', 1)"),
  ]);

  for (let run = 0; run < 2; run++) {
    const event = await receiver.scheduled({ cron: "20 0 * * *", scheduledTime });
    assert.equal(event.outcome, "ok");
  }

  const days = await env.DB.prepare("SELECT DISTINCT day FROM report ORDER BY day").all();
  assert.deepEqual(days.results, [
    { day: "2026-09-04" },
    { day: "2026-11-02" },
    { day: "2026-11-03" },
    { day: "2026-12-02" },
    { day: "2026-12-03" },
  ]);

  const metrics = await env.DB.prepare(`
      SELECT day, metric, value, installations FROM daily_metric
      WHERE day IN ('2026-09-03', '2026-12-02')
        AND metric IN ('connectors.google-workspace', 'country', 'installations.active30d', 'size.people')
      ORDER BY day, metric, value
    `).all();
  assert.deepEqual(metrics.results, [
    { day: "2026-09-03", metric: "country", value: "DE", installations: 1 },
    { day: "2026-12-02", metric: "connectors.google-workspace", value: "1-10", installations: 2 },
    { day: "2026-12-02", metric: "country", value: "DE", installations: 1 },
    { day: "2026-12-02", metric: "country", value: "unknown", installations: 1 },
    { day: "2026-12-02", metric: "installations.active30d", value: "all", installations: 1 },
    { day: "2026-12-02", metric: "size.people", value: "51-200", installations: 2 },
  ]);
});

test("cron recovers missed days from retained reports, with rolling counts only for complete windows", async () => {
  const scheduledTime = new Date("2026-12-03T00:20:00.000Z");
  const insert = env.DB.prepare("INSERT INTO report VALUES (?, ?, 1, ?, 'DE')");
  const stored = JSON.stringify(body);
  await env.DB.batch([
    insert.bind(installationId, "2026-09-03", stored),
    insert.bind(installationId, "2026-09-04", stored),
    insert.bind(secondId, "2026-10-02", stored),
    insert.bind(installationId, "2026-10-03", stored),
    insert.bind(thirdId, "2026-11-29", stored),
    insert.bind(thirdId, "2026-11-30", stored),
  ]);

  for (let run = 0; run < 2; run++) {
    const event = await receiver.scheduled({ cron: "20 0 * * *", scheduledTime });
    assert.equal(event.outcome, "ok");
  }

  const metrics = await env.DB.prepare(`
    SELECT day, metric, installations FROM daily_metric
    WHERE day IN ('2026-09-03', '2026-09-04', '2026-10-02', '2026-10-03', '2026-12-01')
      AND metric IN ('country', 'installations.active30d')
    ORDER BY day, metric
  `).all();
  assert.deepEqual(metrics.results, [
    { day: "2026-09-04", metric: "country", installations: 1 },
    { day: "2026-10-02", metric: "country", installations: 1 },
    { day: "2026-10-03", metric: "country", installations: 1 },
    { day: "2026-10-03", metric: "installations.active30d", installations: 1 },
    { day: "2026-12-01", metric: "installations.active30d", installations: 1 },
  ]);
});

test("an obsolete cron replay preserves rolling counts after a newer run prunes their input", async () => {
  const insert = env.DB.prepare("INSERT INTO report VALUES (?, ?, 1, ?, 'DE')");
  const stored = JSON.stringify(body);
  await env.DB.batch([
    insert.bind(installationId, "2026-11-04", stored),
    insert.bind(installationId, "2026-11-08", stored),
    insert.bind(secondId, "2026-11-04", stored),
  ]);

  for (const date of ["2026-12-03", "2027-02-05", "2026-12-03"]) {
    const scheduledTime = new Date(`${date}T00:20:00.000Z`);
    const event = await receiver.scheduled({ cron: "20 0 * * *", scheduledTime });
    assert.equal(event.outcome, "ok");
  }

  const metrics = await env.DB.prepare(`
    SELECT metric, installations FROM daily_metric
    WHERE day = '2026-12-02' AND metric = 'installations.active30d'
    ORDER BY metric
  `).all();
  assert.deepEqual(metrics.results, [{ metric: "installations.active30d", installations: 1 }]);
});
