import {
  type AdminEntitlementDetail,
  type CatalogNameParts,
  type CoverSource,
  type EntitlementCovers,
  setEntitlementCoversBodySchema,
  setEntitlementCoversResponseSchema,
} from "@dopusk/contract";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";
import { getMockActor } from "./sessionHandlers";

export const coverageViewerPosition = {
  id: 51,
  code: "grafana-observer",
  name: "Grafana Observer",
  nameParts: { app: "grafana", role: "observer", rank: 1 },
} satisfies { id: number; code: string; name: string; nameParts: CatalogNameParts };

export const coverageEditorNameParts = {
  app: "grafana",
  role: "editor",
  rank: 2,
} satisfies CatalogNameParts;

const inferredFrom = 10;
const inferredTo = coverageViewerPosition.id;
const structuralFrom = { id: 16, name: "Release Approver", source: "structure" } as const;

export function createCoverageMock(getEntitlements: () => readonly AdminEntitlementDetail[]) {
  const desired = new Map<number, Set<number>>();

  function coversFor(id: number): EntitlementCovers {
    const entitlements = getEntitlements();
    const link = (target: number, source: CoverSource) => {
      const row = entitlements.find(({ id }) => id === target);
      return row ? [{ id: row.id, name: row.name, source }] : [];
    };
    const outgoing = (source: number): ReadonlySet<number> =>
      desired.get(source) ?? new Set(source === inferredFrom ? [inferredTo] : []);
    const named = (from: number, to: number) => from === inferredFrom && to === inferredTo;
    return {
      includes: [...outgoing(id)].flatMap((to) => link(to, named(id, to) ? "name" : "admin")),
      includedIn: [
        ...(id === 11 ? [structuralFrom] : []),
        ...entitlements.flatMap((from) =>
          outgoing(from.id).has(id) ? link(from.id, named(from.id, id) ? "name" : "admin") : [],
        ),
      ],
      removed: id === inferredFrom && !outgoing(id).has(inferredTo) ? link(inferredTo, "name") : [],
    };
  }

  const handlers = [
    http.put("*/api/admin/entitlements/:id/covers", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") {
        return HttpResponse.json(
          { code: "forbidden", message: "Admin required", details: { reason: "admin_required" } },
          { status: 403 },
        );
      }
      const id = Number(params.id);
      const entitlements = getEntitlements();
      const from = entitlements.find((entry) => entry.id === id);
      if (!from) {
        return HttpResponse.json(
          { code: "not_found", message: "Access item not found" },
          { status: 404 },
        );
      }
      const parsed = setEntitlementCoversBodySchema.safeParse(
        await request.json().catch(() => undefined),
      );
      if (!parsed.success) {
        return HttpResponse.json(
          { code: "validation", message: "Invalid relationships" },
          { status: 422 },
        );
      }
      const issues = parsed.data.entitlementIds.flatMap((to, index) => {
        const target = entitlements.find((entry) => entry.id === to);
        const reason =
          to === id
            ? "cover_self"
            : target?.system.code !== from.system.code
              ? "cover_other_system"
              : from.externalRef.level || target.externalRef.level
                ? "cover_has_levels"
                : coversFor(id).includedIn.some((link) => link.id === to)
                  ? "cover_reverse_link"
                  : undefined;
        return reason ? [{ path: `entitlementIds.${index}`, message: reason }] : [];
      });
      if (issues.length > 0) {
        return HttpResponse.json(
          { code: "validation", message: "Invalid relationships", details: { issues } },
          { status: 422 },
        );
      }
      desired.set(id, new Set(parsed.data.entitlementIds));
      return HttpResponse.json(
        setEntitlementCoversResponseSchema.parse({ entitlementId: id, covers: coversFor(id) }),
      );
    }),
  ];

  return { coversFor, handlers };
}
