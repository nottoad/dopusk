import type { ContractHandlers, ImportMembersApplyResponse } from "@dopusk/contract";
import {
  applyMemberImport,
  type MemberImportOptions,
  type OutboxService,
  previewMemberImport,
} from "@dopusk/core";
import { getAuditCorrelationId } from "../audit";
import type { CatalogImportHandlersDeps } from "./index";

export type CatalogImportMembersHandlerKeys = "import.membersPreview" | "import.membersApply";

// The same rows as `byEntitlement` of the JSON report.
function toCsvResponse(report: ImportMembersApplyResponse): Response {
  const showCovered = report.byEntitlement.some((row) => row.covered !== undefined);
  const lines = [
    showCovered ? "entitlementId,created,skipped,covered" : "entitlementId,created,skipped",
    ...report.byEntitlement.map(
      (row) =>
        `${row.entitlementId},${row.created},${row.skipped}${showCovered ? `,${row.covered ?? 0}` : ""}`,
    ),
  ];
  return new Response(`${lines.join("\n")}\n`, {
    status: 200,
    headers: { "content-type": "text/csv; charset=utf-8" },
  });
}

export function createCatalogImportMembersHandlers(
  deps: CatalogImportHandlersDeps & { outbox?: OutboxService },
): Pick<ContractHandlers, CatalogImportMembersHandlerKeys> {
  const options = (): MemberImportOptions => ({
    config: deps.config,
    outbox: deps.outbox,
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
  });

  return {
    "import.membersPreview": async ({ request, query }) => {
      const actor = await deps.resolveRequestActor(request);
      const entitlementIds =
        typeof query.entitlement === "number" ? [query.entitlement] : query.entitlement;
      return previewMemberImport(deps.db, actor, entitlementIds, options());
    },
    // The promises stay separate: the contract type has no `Promise<Response | DTO>`.
    "import.membersApply": ({ request, query, body }) => {
      const report = deps.resolveRequestActor(request).then((actor) =>
        applyMemberImport(deps.db, actor, body.entitlementIds, {
          ...options(),
          createPossibleDuplicates: body.createPossibleDuplicates,
        }),
      );
      if (query.format === "csv") {
        return report.then<Response>((result) =>
          "requestId" in result ? Response.json(result) : toCsvResponse(result),
        );
      }
      return report;
    },
  };
}
