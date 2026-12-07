import { GITHUB_CONNECTOR_TYPE, githubExternalRefSchema } from "@dopusk/connector-github/schema";
import type { AdminSystemSummary, SnapshotObject, SystemObjectsResponse } from "@dopusk/contract";
import {
  createAdminEntitlementDetail,
  createAdminSystemSummary,
  createSystemSummaryRef,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";

const system = createSystemSummaryRef({ code: "github", name: "GitHub", mark: 3 });
const organization = "engineering";
const teams = ["platform", "docs"];
const platformObject = `team:${organization}/platform`;
const platformUrl = "https://github.example.com/orgs/engineering/teams/platform";

export const githubMockSystem = createAdminSystemSummary({
  ...system,
  type: GITHUB_CONNECTOR_TYPE,
  connection: {
    baseUrl: "https://github.example.com/api/v3",
    org: organization,
    appId: 1001,
    installationId: 1002,
    scope: { org: true, teams },
  },
  reconcileCeiling: "observe",
  effectiveCeiling: "observe",
  snapshotAt: MOCK_NOW,
  snapshotMissing: false,
  lastCheck: { ok: true, checkedAt: MOCK_NOW, warnings: [] },
});

export const githubMockEntitlement = createAdminEntitlementDetail({
  id: 20,
  system,
  code: "github-platform",
  name: "Platform team",
  description: "Join the platform team in GitHub.",
  externalObject: platformObject,
  externalRef: { object: platformObject, level: "member" },
  autoLink: { url: platformUrl, source: "snapshot" },
  activeGrantsCount: 1,
});

export function githubMockRefError(system: AdminSystemSummary | undefined, ref: unknown) {
  if (system?.type !== GITHUB_CONNECTOR_TYPE) return;
  const parsed = githubExternalRefSchema.safeParse(ref);
  if (parsed.success) return;
  return HttpResponse.json(
    {
      code: "validation",
      message: "Invalid external reference",
      details: {
        issues: parsed.error.issues.map(({ path, message }) => ({
          path: ["externalRef", ...path].join("."),
          message,
        })),
      },
    },
    { status: 422 },
  );
}

const objects: SnapshotObject[] = [
  {
    kind: "group",
    externalId: `org:${organization}`,
    name: "Engineering organization",
    attrs: { webUrl: "https://github.example.com/engineering" },
    seenAt: MOCK_NOW,
  },
  {
    kind: "group",
    externalId: platformObject,
    name: "Platform team",
    attrs: { webUrl: platformUrl },
    seenAt: MOCK_NOW,
  },
  {
    kind: "group",
    externalId: `team:${organization}/docs`,
    name: "Documentation team",
    attrs: { webUrl: "https://github.example.com/orgs/engineering/teams/docs" },
    seenAt: MOCK_NOW,
  },
];

export const githubMockHandlers = [
  http.get("*/api/admin/systems/:code/objects", ({ params, request }) => {
    if (getMockScenario() !== "default" || params.code !== system.code) return undefined;
    const url = new URL(request.url);
    const kind = url.searchParams.get("kind");
    const q = url.searchParams.get("q")?.trim().toLowerCase();
    return HttpResponse.json<SystemObjectsResponse>({
      items: objects.filter(
        (object) =>
          (!kind || object.kind === kind) &&
          (!q || object.name?.toLowerCase().includes(q) || object.externalId.includes(q)),
      ),
      nextCursor: null,
      snapshotAt: MOCK_NOW,
      snapshotMissing: false,
    });
  }),
];
