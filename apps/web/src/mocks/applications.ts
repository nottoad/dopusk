import type {
  AdminEntitlementDetail,
  ApplicationDetail,
  ApplicationSummary,
  BulkAssignApplicationBody,
  CreateApplicationBody,
  SetEntitlementApplicationBody,
  UpdateApplicationBody,
} from "@dopusk/contract";
import {
  bulkAssignApplicationBodySchema,
  createApplicationBodySchema,
  setEntitlementApplicationBodySchema,
  updateApplicationBodySchema,
} from "@dopusk/contract";
import { type HttpHandler, HttpResponse, http } from "msw";
import type { ZodError } from "zod";
import { applicationDirectory } from "./applicationData";
import type { CatalogAdminMockController } from "./catalogAdmin";
import { BASE_CATALOG_ITEMS } from "./catalogHandlers";
import { getMockScenario } from "./controller";
import { getMockActor } from "./sessionHandlers";

function summary(item: ApplicationDetail): ApplicationSummary {
  const { id, slug, name, mark } = item;
  return { id, slug, name, mark };
}

function ordered(): ApplicationDetail[] {
  return [...applicationDirectory.items].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id),
  );
}

const refused = (status: number, body: Record<string, unknown>) =>
  HttpResponse.json(body, { status });

const adminRefused = () =>
  refused(403, {
    code: "forbidden",
    message: "Admin required",
    details: { reason: "admin_required" },
  });

const applicationMissing = () =>
  refused(404, { code: "not_found", message: "Application not found" });

const validationRefused = (error: ZodError) =>
  refused(422, {
    code: "validation",
    message: "Validation failed",
    details: {
      issues: error.issues.map((issue) => ({
        path: issue.path.map(String).join(".") || "root",
        message: issue.message,
      })),
    },
  });

const slugTaken = () =>
  refused(422, {
    code: "validation",
    message: "Validation failed",
    details: { issues: [{ path: "slug", message: "application_slug_taken" }] },
  });

// The name or a path segment names an application by its slug or name, or by the
// application part of an `<application>-<role>` name.
function namesApplication(key: string, item: ApplicationSummary): boolean {
  const value = key.trim().toLowerCase();
  return [item.slug, item.name.toLowerCase()].some(
    (application) =>
      value === application ||
      value.startsWith(`${application}-`) ||
      value.startsWith(`${application}_`),
  );
}

function visibleSystemCodes(
  applicationId: string,
  entitlements: readonly AdminEntitlementDetail[],
): string[] {
  const actor = getMockActor();
  const codes = new Set<string>();
  const adminIds = new Set(entitlements.map((row) => row.id));
  for (const item of BASE_CATALOG_ITEMS) {
    if (!adminIds.has(item.id) && item.application?.id === applicationId) {
      codes.add(item.system.code);
    }
  }
  for (const row of entitlements) {
    if (row.application?.id !== applicationId) continue;
    const visible =
      actor.role === "admin" ||
      (row.isRequestable && !row.retired) ||
      actor.owns.includes(row.id) ||
      row.owners.some((owner) => owner.id === actor.person.id);
    if (visible) codes.add(row.system.code);
  }
  return [...codes].sort();
}

export function createApplicationsMock(
  catalog: Pick<
    CatalogAdminMockController,
    "linkApplication" | "listEntitlements" | "replaceApplication"
  >,
): { handlers: HttpHandler[] } {
  const find = (id: string) => applicationDirectory.items.find((item) => item.id === id);
  const withCount = (item: ApplicationDetail): ApplicationDetail => ({
    ...item,
    entitlementsCount: catalog.listEntitlements().filter((row) => row.application?.id === item.id)
      .length,
  });
  const assign = (entitlementIds: readonly number[], applicationId: string | null) => {
    const known = new Set(catalog.listEntitlements().map((row) => row.id));
    if (applicationId !== null && !find(applicationId)) return applicationMissing();
    if (entitlementIds.some((id) => !known.has(id))) {
      return refused(404, { code: "not_found", message: "Entitlement not found" });
    }
    const changed = catalog.linkApplication(entitlementIds, applicationId);
    return HttpResponse.json({
      entitlementIds: [...new Set(entitlementIds)].sort((a, b) => a - b),
      applicationId,
      changed,
    });
  };

  const handlers: HttpHandler[] = [
    http.get("*/api/catalog/applications", () => {
      if (getMockScenario() !== "default") return undefined;
      const entitlements = catalog.listEntitlements();
      return HttpResponse.json({
        items: ordered().map((item) => ({
          ...summary(item),
          systemCodes: visibleSystemCodes(item.id, entitlements),
        })),
      });
    }),

    http.get("*/api/admin/applications/match", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return adminRefused();
      const params = new URL(request.url).searchParams;
      const segments = (params.get("path") ?? "").split("/").filter(Boolean);
      const keys = [params.get("name") ?? "", segments.at(-1) ?? "", segments.at(-2) ?? ""];
      const matches = ordered().filter((item) => keys.some((key) => namesApplication(key, item)));
      const [only] = matches;
      return HttpResponse.json({
        application: matches.length === 1 && only ? summary(only) : null,
      });
    }),

    http.get("*/api/admin/applications", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return adminRefused();
      const search = new URL(request.url).searchParams;
      const q = search.get("q")?.trim().toLowerCase();
      const items = ordered()
        .filter((item) =>
          q
            ? [item.name, item.slug, item.description ?? ""].some((field) =>
                field.toLowerCase().includes(q),
              )
            : true,
        )
        .map(withCount);
      const limitRaw = Number(search.get("limit") ?? "50");
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
      const cursorRaw = Number(search.get("cursor") ?? "0");
      const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
      const slice = items.slice(offset, offset + limit);
      return HttpResponse.json({
        items: slice,
        nextCursor: offset + slice.length < items.length ? String(offset + slice.length) : null,
      });
    }),

    http.post("*/api/admin/applications", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return adminRefused();
      const parsed = createApplicationBodySchema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return validationRefused(parsed.error);
      const body: CreateApplicationBody = parsed.data;
      if (find(body.slug)) return slugTaken();
      const now = new Date().toISOString();
      const created: ApplicationDetail = {
        id: crypto.randomUUID(),
        slug: body.slug,
        name: body.name,
        mark: body.mark ?? null,
        ...(body.description ? { description: body.description } : {}),
        entitlementsCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      applicationDirectory.items.push(created);
      return HttpResponse.json(created, { status: 201 });
    }),

    http.get("*/api/admin/applications/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return adminRefused();
      const item = find(String(params.id));
      return item ? HttpResponse.json(withCount(item)) : applicationMissing();
    }),

    http.patch("*/api/admin/applications/:id", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return adminRefused();
      const current = find(String(params.id));
      if (!current) return applicationMissing();
      const parsed = updateApplicationBodySchema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return validationRefused(parsed.error);
      const body: UpdateApplicationBody = parsed.data;
      const slug = body.slug ?? current.slug;
      if (slug !== current.slug && find(slug)) return slugTaken();
      const description = body.description === undefined ? current.description : body.description;
      const next: ApplicationDetail = {
        ...current,
        slug,
        name: body.name ?? current.name,
        mark: body.mark === undefined ? current.mark : body.mark,
        ...(description ? { description } : {}),
        updatedAt: new Date().toISOString(),
      };
      applicationDirectory.items = applicationDirectory.items.map((item) =>
        item.id === current.id ? next : item,
      );
      catalog.replaceApplication(summary(next));
      return HttpResponse.json(withCount(next));
    }),

    http.post("*/api/admin/applications/assign", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return adminRefused();
      const parsed = bulkAssignApplicationBodySchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success) return validationRefused(parsed.error);
      const body: BulkAssignApplicationBody = parsed.data;
      return assign(body.entitlementIds, body.applicationId);
    }),

    http.put("*/api/admin/entitlements/:id/application", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return adminRefused();
      const parsed = setEntitlementApplicationBodySchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success) return validationRefused(parsed.error);
      const body: SetEntitlementApplicationBody = parsed.data;
      return assign([Number(params.id)], body.applicationId);
    }),

    http.delete("*/api/admin/applications/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return adminRefused();
      const current = find(String(params.id));
      if (!current) return applicationMissing();
      const linked = catalog
        .listEntitlements()
        .filter((row) => row.application?.id === current.id)
        .map((row) => row.id);
      catalog.linkApplication(linked, null);
      applicationDirectory.items = applicationDirectory.items.filter(
        (item) => item.id !== current.id,
      );
      return HttpResponse.json({
        deleted: true,
        id: current.id,
        detachedEntitlements: linked.length,
      });
    }),
  ];

  return { handlers };
}
