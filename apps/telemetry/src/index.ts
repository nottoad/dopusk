import { aggregateReports } from "./aggregate.ts";
import { usageReportSchema } from "./schema.ts";
import { aggregateSiteAnalytics, type SiteRollupEnv } from "./site-rollup.ts";
import { hasStatisticsAccess, type StatisticsAccessSettings } from "./statistics-access.ts";
import { statisticsPage } from "./statistics-page.ts";

const maxBodyBytes = 4096;

async function readReport(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });

  const bytes = new Uint8Array(maxBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > maxBodyBytes) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      bytes.set(value, length);
      length += value.byteLength;
    }

    const body: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
    );
    const report = usageReportSchema.safeParse(body);
    if (report.success) return report.data;
  } catch {
    return new Response(null, { status: 400 });
  } finally {
    reader.releaseLock();
  }
  return new Response(null, { status: 400 });
}

export default {
  async fetch(request: Request, env, ctx?: ExecutionContext) {
    const { pathname } = new URL(request.url);
    if (pathname === "/" || pathname === "/ru/") {
      if (!(await hasStatisticsAccess(request, env, ctx))) {
        return new Response(null, { status: 404 });
      }
      if (request.method !== "GET") {
        return new Response(null, { status: 405, headers: { Allow: "GET" } });
      }
      return statisticsPage(env.DB, pathname === "/" ? "en" : "ru");
    }
    if (pathname !== "/v1/report") return new Response(null, { status: 404 });
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }

    const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/json") return new Response(null, { status: 415 });

    const contentLength = request.headers.get("content-length");
    if (contentLength === null) return new Response(null, { status: 411 });
    if (!/^\d+$/.test(contentLength)) return new Response(null, { status: 400 });
    if (Number(contentLength) > maxBodyBytes) return new Response(null, { status: 413 });

    const report = await readReport(request);
    if (report instanceof Response) return report;

    const { installationId, ...body } = report;
    const id = installationId.toLowerCase();
    const edgeCountry = request.cf?.country;
    const country =
      typeof edgeCountry === "string" && /^(?!XX$)[A-Z]{2}$/.test(edgeCountry) ? edgeCountry : null;
    try {
      const { success } = await env.PER_INSTALLATION.limit({ key: id });
      if (!success) return new Response(null, { status: 429 });

      const day = new Date().toISOString().slice(0, 10);
      await env.DB.prepare(`
        INSERT INTO report (installation_id, day, schema, body, country)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (installation_id, day) DO UPDATE SET
          schema = excluded.schema, body = excluded.body, country = excluded.country
      `)
        .bind(id, day, body.schema, JSON.stringify(body), country)
        .run();
    } catch {
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 204 });
  },

  async scheduled(controller, env) {
    await aggregateReports(env.DB, controller.scheduledTime);
    await aggregateSiteAnalytics(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env & StatisticsAccessSettings & SiteRollupEnv>;
