import { systemSummaryRefSchema } from "@dopusk/contract";
import type { Locale } from "@dopusk/i18n";
import { getResponse, type HttpHandler, HttpResponse, http, passthrough } from "msw";
import { readMockLocale } from "../features/demo/demo";
import { localizeDemoPerson } from "./demoPeople";
import { getMockPersonEdits } from "./people";

const SYSTEM_GLYPHS = new Map([
  ["keycloak", 0],
  ["gitlab", 1],
  ["grafana", 2],
  ["github", 3],
  ["google", 4],
  ["postgresql", 5],
  ["vault", 6],
  ["sonarqube", 7],
]);

function prepareDemoData(value: unknown, locale: Locale): unknown {
  if (Array.isArray(value)) return value.map((item) => prepareDemoData(item, locale));
  if (typeof value !== "object" || value === null) return value;

  const record = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, prepareDemoData(child, locale)]),
  );
  localizeDemoPerson(record, locale);
  if (typeof record.id === "number" && typeof record.fullName === "string") {
    const edits = getMockPersonEdits(record.id);
    if (edits?.fullName !== undefined) record.fullName = edits.fullName;
    if (record.kind !== undefined && edits) Object.assign(record, edits);
  }
  const system =
    typeof record.mark === "number" ? systemSummaryRefSchema.safeParse(record) : undefined;
  if (system?.success) {
    const type = typeof record.type === "string" ? record.type : system.data.code;
    record.mark =
      SYSTEM_GLYPHS.get(type) ?? SYSTEM_GLYPHS.get(system.data.code) ?? system.data.mark;
    delete record.iconAt;
  }
  return record;
}

export function createDemoMockHandlers(handlers: HttpHandler[]): HttpHandler[] {
  return [
    http.post("/_stats", () => passthrough()),
    http.all("*", async ({ request }) => {
      const response = await getResponse(handlers, request);
      if (!response?.headers.get("content-type")?.startsWith("application/json")) return response;

      const headers = new Headers(response.headers);
      headers.delete("content-length");
      const body = prepareDemoData(await response.json(), readMockLocale() ?? "en");
      return HttpResponse.text(JSON.stringify(body), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  ];
}
