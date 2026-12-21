import { getResponse, http } from "msw";
import { adminDevHandlers, createAdminSettingsDevHandlers } from "./adminHandlers";
import { createApplicationsMock } from "./applications";
import { approvalsDevHandlers } from "./approvals";
import { createAuditMockHandlers } from "./auditHandlers";
import { createBundleMockHandlers } from "./bundles";
import { createCatalogAdminMock } from "./catalogAdmin";
import { createCatalogMockHandlers } from "./catalogHandlers";
import { getMockController } from "./controller";
import { createDatabasePasswordMockHandlers } from "./databasePassword";
import { createDemoMockHandlers } from "./demoHandlers";
import { createDriftDevHandlers } from "./driftHandlers";
import { githubMockHandlers } from "./githubHandlers";
import { createGovernanceMockHandlers } from "./governance";
import { hierarchyMockHandlers } from "./hierarchyHandlers";
import { kubernetesMockHandlers } from "./kubernetes";
import { createMetricsMockHandlers } from "./metrics";
import { createMyAccessMock } from "./myAccessHandlers";
import { panelSystemAccess } from "./panelSystems";
import { devPeopleHandlers } from "./people";
import { peopleImportHandlers } from "./peopleImportHandlers";
import { createRecertificationMockHandlers } from "./recertification";
import { requestsDevHandlers, saveCreatedRequest } from "./requestsHandlers";
import { createResourceCardDevHandlers } from "./resourceCardHandlers";
import { createServiceIdentitiesMockHandlers } from "./serviceIdentities";
import { sessionDevHandlers } from "./sessionHandlers";
import { setupDevHandlers } from "./setup";
import { sshCaAccess, sshHistoryFilterAccess } from "./sshHandlers";
import { usersStatefulHandlers } from "./users";
import { vpnDevHandlers } from "./vpn";
import { createVpnDownloadMockHandlers } from "./vpnDownload";

const catalogAdminMock = createCatalogAdminMock();
const applicationsMock = createApplicationsMock(catalogAdminMock);
const myAccessMock = createMyAccessMock(catalogAdminMock.getEntitlement);
const { "ssh.create": sshRequestMock, ...fallbackMocks } = getMockController().handlerMap;

// Order matters: a handler returning undefined falls through to the next section sharing its route.
const handlers = [
  ...approvalsDevHandlers,
  ...createDriftDevHandlers(),
  ...githubMockHandlers,
  ...hierarchyMockHandlers,
  ...kubernetesMockHandlers,
  ...createGovernanceMockHandlers(catalogAdminMock, getMockController().handlerMap),
  ...catalogAdminMock.handlers,
  ...catalogAdminMock.coverageHandlers,
  ...applicationsMock.handlers,
  ...adminDevHandlers,
  ...createAdminSettingsDevHandlers(catalogAdminMock.getLeadsItemCount),
  ...createServiceIdentitiesMockHandlers(),
  ...createDatabasePasswordMockHandlers(),
  ...devPeopleHandlers,
  ...peopleImportHandlers,
  ...createBundleMockHandlers(getMockController().handlerMap),
  ...createCatalogMockHandlers(
    catalogAdminMock.getEntitlement,
    saveCreatedRequest,
    myAccessMock.getKubernetesGrant,
  ),
  ...requestsDevHandlers,
  ...createResourceCardDevHandlers({ getAdminEntitlement: catalogAdminMock.getEntitlement }),
  ...createAuditMockHandlers(),
  ...createMetricsMockHandlers(),
  ...myAccessMock.handlers,
  ...createRecertificationMockHandlers(catalogAdminMock.getEntitlement),
  ...sessionDevHandlers,
  ...setupDevHandlers,
  sshRequestMock,
  sshHistoryFilterAccess,
  sshCaAccess,
  ...panelSystemAccess,
  ...usersStatefulHandlers,
  ...vpnDevHandlers,
  ...createVpnDownloadMockHandlers(),
  ...Object.values(fallbackMocks), // last: answers what the sections above left unanswered
];

export const browserMockHandlers = [
  http.all("*/api/*", async ({ request }) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return undefined;
    const response = await getResponse(handlers, request.clone());
    if (!response) return undefined;
    await catalogAdminMock.recordMutation(request, response);
    return response;
  }),
  ...handlers,
];

export const demoMockHandlers = createDemoMockHandlers(
  browserMockHandlers.filter(
    (handler) => handler !== getMockController().handlerMap["systems.icon"],
  ),
);
