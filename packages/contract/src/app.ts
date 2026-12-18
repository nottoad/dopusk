import { toOpenAPISchema } from "@elysiajs/openapi";
import { Elysia } from "elysia";
import { z } from "zod";
import { errorEnvelopeSchema, type TaskAccepted, taskAcceptedSchema } from "./common";
import {
  type AdminAgentCredentialsListQuery,
  type AdminAgentCredentialsListResponse,
  adminAgentCredentialsListQuerySchema,
  adminAgentCredentialsListResponseSchema,
  agentCredentialParamsSchema,
  type CreateAgentCredentialBody,
  type CreateAgentCredentialResponse,
  createAgentCredentialBodySchema,
  createAgentCredentialResponseSchema,
  type MyAgentCredentialsResponse,
  myAgentCredentialsResponseSchema,
  type RevokeAgentCredentialResponse,
  revokeAgentCredentialResponseSchema,
} from "./schemas/agent-credentials";
import {
  type ApplicationDetail,
  type ApplicationListQuery,
  type ApplicationListResponse,
  type ApplicationMatchQuery,
  type ApplicationMatchResponse,
  applicationDetailSchema,
  applicationListQuerySchema,
  applicationListResponseSchema,
  applicationMatchQuerySchema,
  applicationMatchResponseSchema,
  applicationParamsSchema,
  type BulkAssignApplicationBody,
  type BulkAssignApplicationResponse,
  bulkAssignApplicationBodySchema,
  bulkAssignApplicationResponseSchema,
  type CatalogApplicationsResponse,
  type CreateApplicationBody,
  catalogApplicationsResponseSchema,
  createApplicationBodySchema,
  type DeleteApplicationResponse,
  deleteApplicationResponseSchema,
  type SetEntitlementApplicationBody,
  setEntitlementApplicationBodySchema,
  type UpdateApplicationBody,
  updateApplicationBodySchema,
} from "./schemas/applications";
import {
  type AuditListQuery,
  type AuditListResponse,
  auditListQuerySchema,
  auditListResponseSchema,
  type MetricsReportQuery,
  type MetricsReportResponse,
  metricsReportQuerySchema,
  metricsReportResponseSchema,
} from "./schemas/audit";
import {
  type AuthProvidersResponse,
  authProvidersResponseSchema,
  type ConnectSignInMethodResponse,
  connectSignInMethodResponseSchema,
  type MeResponse,
  meResponseSchema,
  personSignInMethodParamsSchema,
  type RedeemLoginLinkBody,
  type RedeemLoginLinkResponse,
  redeemLoginLinkBodySchema,
  redeemLoginLinkResponseSchema,
  type SignInMethodsResponse,
  type SignInMethodUnlinkResponse,
  signInMethodIdParamsSchema,
  signInMethodProviderParamsSchema,
  signInMethodsResponseSchema,
  signInMethodUnlinkResponseSchema,
  type TaskResponse,
  taskParamsSchema,
  taskResponseSchema,
  type UpdateMeBody,
  updateMeBodySchema,
} from "./schemas/auth";
import {
  type AdminBundle,
  type AdminBundlesQuery,
  type AdminBundlesResponse,
  adminBundleSchema,
  adminBundlesQuerySchema,
  adminBundlesResponseSchema,
  type BundleGrant,
  type BundleGrantSummary,
  type BundleGrantsMineQuery,
  type BundleGrantsMineResponse,
  bundleGrantSchema,
  bundleGrantSummarySchema,
  bundleGrantsMineQuerySchema,
  bundleGrantsMineResponseSchema,
  bundleParamsSchema,
  type CatalogBundleDetail,
  type CatalogBundlesQuery,
  type CatalogBundlesResponse,
  type CreateBundleBody,
  type CreateBundleRequestBody,
  catalogBundleDetailSchema,
  catalogBundlesQuerySchema,
  catalogBundlesResponseSchema,
  createBundleBodySchema,
  createBundleRequestBodySchema,
  type DeleteBundleResponse,
  deleteBundleResponseSchema,
  type ExtendBundleGrantBody,
  extendBundleGrantBodySchema,
  type RetireBundleResponse,
  type RevokeBundleGrantBody,
  retireBundleResponseSchema,
  revokeBundleGrantBodySchema,
  type UpdateBundleBody,
  updateBundleBodySchema,
} from "./schemas/bundles";
import {
  type AdminCatalogListQuery,
  type AdminCatalogListResponse,
  type AdminCatalogTagsQuery,
  type AdminEntitlementDetail,
  adminCatalogListQuerySchema,
  adminCatalogListResponseSchema,
  adminCatalogTagsQuerySchema,
  adminEntitlementDetailSchema,
  adminEntitlementParamsSchema,
  type CatalogDetail,
  type CatalogListQuery,
  type CatalogListResponse,
  type CatalogTagsQuery,
  type CatalogTagsResponse,
  type CreateEntitlementBody,
  catalogDetailSchema,
  catalogGetParamsSchema,
  catalogListQuerySchema,
  catalogListResponseSchema,
  catalogTagsQuerySchema,
  catalogTagsResponseSchema,
  createEntitlementBodySchema,
  type DeleteEntitlementResponse,
  deleteEntitlementResponseSchema,
  type EntitlementHoldersResponse,
  type EntitlementOwnersResponse,
  entitlementHoldersParamsSchema,
  entitlementHoldersQuerySchema,
  entitlementHoldersResponseSchema,
  entitlementOwnersResponseSchema,
  type RetireEntitlementResponse,
  type RevisionBody,
  retireEntitlementResponseSchema,
  revisionBodySchema,
  type SetEntitlementCoversBody,
  type SetEntitlementCoversResponse,
  type SetOwnersBody,
  type SystemOwnersResponse,
  type SystemsListResponse,
  setEntitlementCoversBodySchema,
  setEntitlementCoversResponseSchema,
  setOwnersBodySchema,
  systemCodeParamsSchema,
  systemOwnersResponseSchema,
  systemsListResponseSchema,
  type UpdateEntitlementBody,
  updateEntitlementBodySchema,
} from "./schemas/catalog";
import {
  type DatabasePasswordOrderBody,
  type DatabasePasswordPickupResponse,
  databasePasswordOrderBodySchema,
  databasePasswordPickupResponseSchema,
} from "./schemas/database-password";
import {
  type DriftAcceptResponse,
  type DriftEnforceAccountResponse,
  type DriftListQuery,
  type DriftListResponse,
  driftAcceptResponseSchema,
  driftEnforceAccountResponseSchema,
  driftIdParamsSchema,
  driftListQuerySchema,
  driftListResponseSchema,
  externalAccountIdParamsSchema,
  type LinkExternalAccountBody,
  linkExternalAccountBodySchema,
  type ReconcileRunsQuery,
  type ReconcileRunsResponse,
  type ReconcileSummaryResponse,
  reconcileRunsQuerySchema,
  reconcileRunsResponseSchema,
  reconcileSummaryResponseSchema,
} from "./schemas/drift";
import {
  type GovernanceDecision,
  type GovernanceList,
  type GovernancePending,
  type GovernanceRequest,
  governanceDecisionSchema,
  governanceListSchema,
  governanceParamsSchema,
  governancePendingSchema,
  governanceRequestSchema,
} from "./schemas/governance";
import {
  type ChangeGrantLevelBody,
  changeGrantLevelBodySchema,
  type ExtendGrantBody,
  extendGrantBodySchema,
  type GrantsMineQuery,
  type GrantsMineResponse,
  grantIdParamsSchema,
  grantsMineQuerySchema,
  grantsMineResponseSchema,
  type RevokeGrantBody,
  type RevokeGrantResponse,
  revokeGrantBodySchema,
  revokeGrantResponseSchema,
} from "./schemas/grants";
import {
  type HierarchyPatch,
  type HierarchyPreviewResponse,
  type HierarchyResponse,
  hierarchyPatchSchema,
  hierarchyPreviewResponseSchema,
  hierarchyResponseSchema,
  type UpdateHierarchyBody,
  updateHierarchyBodySchema,
} from "./schemas/hierarchy";
import {
  type ImportGroupsApplyBody,
  type ImportGroupsApplyResponse,
  type ImportGroupsPreviewQuery,
  type ImportGroupsPreviewResponse,
  type ImportMembersApplyBody,
  type ImportMembersPreviewQuery,
  type ImportMembersPreviewResponse,
  type ImportMembersResult,
  importGroupsApplyBodySchema,
  importGroupsApplyResponseSchema,
  importGroupsPreviewQuerySchema,
  importGroupsPreviewResponseSchema,
  importMembersApplyBodySchema,
  importMembersApplyQuerySchema,
  importMembersPreviewQuerySchema,
  importMembersPreviewResponseSchema,
  importMembersResultSchema,
  type PeopleImportApplyBody,
  type PeopleImportApplyResponse,
  type PeopleImportPreviewQuery,
  type PeopleImportPreviewResponse,
  peopleImportApplyBodySchema,
  peopleImportApplyResponseSchema,
  peopleImportPreviewQuerySchema,
  peopleImportPreviewResponseSchema,
} from "./schemas/import";
import {
  type CreatePanelSystemBody,
  createPanelSystemBodySchema,
  type PanelSystem,
  type PanelSystemsListResponse,
  panelSystemIdParamsSchema,
  panelSystemSchema,
  panelSystemsListResponseSchema,
  type UpdatePanelSystemBody,
  updatePanelSystemBodySchema,
} from "./schemas/panel-systems";
import {
  type AccountLinkResponse,
  accountLinkResponseSchema,
  type ExternalAccount,
  type ExternalAccountLookupQuery,
  type ExternalAccountLookupResponse,
  externalAccountLookupQuerySchema,
  externalAccountLookupResponseSchema,
  externalAccountSchema,
  type OffboardApproveBody,
  type OffboardBody,
  type OffboardDecisionBody,
  type OffboardingPlan,
  type OffboardRescheduleBody,
  type OffboardResponse,
  type OffboardRetryResponse,
  type OnboardingCheckQuery,
  type OnboardingCheckResponse,
  type OnboardingCreateBody,
  offboardApproveBodySchema,
  offboardBodySchema,
  offboardDecisionBodySchema,
  offboardingPlanSchema,
  offboardRescheduleBodySchema,
  offboardRetryResponseSchema,
  onboardingCheckQuerySchema,
  onboardingCheckResponseSchema,
  onboardingCreateBodySchema,
  onboardingRetryParamsSchema,
  type PeopleDuplicatesResponse,
  type PeopleListQuery,
  type PeopleListResponse,
  type PersonCard,
  type PersonDirectoryItem,
  type PersonMergeBody,
  type PersonMergePreviewQuery,
  type PersonMergePreviewResponse,
  peopleDuplicatesResponseSchema,
  peopleListQuerySchema,
  peopleListResponseSchema,
  personCardSchema,
  personDirectoryItemSchema,
  personIdParamsSchema,
  personMergeBodySchema,
  personMergePreviewQuerySchema,
  personMergePreviewResponseSchema,
  type ReactivatePersonResponse,
  reactivatePersonResponseSchema,
  type UnlinkExternalAccountQuery,
  type UpdatePersonBody,
  unlinkExternalAccountQuerySchema,
  updatePersonBodySchema,
} from "./schemas/people";
import {
  type CreateRecertificationCampaignBody,
  createRecertificationCampaignBodySchema,
  type DecideRecertificationItemBody,
  type DecideRecertificationItemResponse,
  decideRecertificationItemBodySchema,
  decideRecertificationItemResponseSchema,
  type RecertificationCampaign,
  type RecertificationCampaignsQuery,
  type RecertificationCampaignsResponse,
  type RecertificationTasksQuery,
  type RecertificationTasksResponse,
  recertificationCampaignIdParamsSchema,
  recertificationCampaignSchema,
  recertificationCampaignsQuerySchema,
  recertificationCampaignsResponseSchema,
  recertificationItemIdParamsSchema,
  recertificationTasksQuerySchema,
  recertificationTasksResponseSchema,
} from "./schemas/recertification";
import {
  type ApprovalsDecidedResponse,
  type ApprovalsListResponse,
  type ArchiveRequestBody,
  approvalsDecidedResponseSchema,
  approvalsListQuerySchema,
  approvalsListResponseSchema,
  archiveRequestBodySchema,
  type CancelCommentBody,
  type CreateRequestBody,
  cancelCommentBodySchema,
  createRequestBodySchema,
  type ItemDecisionBody,
  type ItemDecisionResponse,
  itemDecisionBodySchema,
  itemDecisionResponseSchema,
  type RequestDetail,
  type RequestItemDetail,
  type RequestsListQuery,
  type RequestsListResponse,
  requestDetailSchema,
  requestIdParamsSchema,
  requestItemDetailSchema,
  requestItemIdParamsSchema,
  requestsListQuerySchema,
  requestsListResponseSchema,
} from "./schemas/requests";
import {
  type AdminServiceIdentitiesListQuery,
  type AdminServiceIdentitiesListResponse,
  adminServiceIdentitiesListQuerySchema,
  adminServiceIdentitiesListResponseSchema,
  type CreateServiceIdentityBody,
  createServiceIdentityBodySchema,
  type GrantServiceCredentialsResponse,
  grantServiceCredentialsResponseSchema,
  type IssueServiceCredentialBody,
  issueServiceCredentialBodySchema,
  type MyServiceIdentitiesResponse,
  myServiceIdentitiesResponseSchema,
  type RetireServiceIdentityBody,
  retireServiceIdentityBodySchema,
  type ServiceCredentialPickupResponse,
  type ServiceIdentity,
  type SetServiceIdentityOwnerBody,
  serviceCredentialParamsSchema,
  serviceCredentialPickupResponseSchema,
  serviceIdentityParamsSchema,
  serviceIdentitySchema,
  setServiceIdentityOwnerBodySchema,
} from "./schemas/service-identities";
import {
  type AdminSettingsResponse,
  adminSettingsResponseSchema,
  type EffectiveSettingsResponse,
  effectiveSettingsResponseSchema,
  type UpdateAdminSettingsBody,
  type UpdateAdminSettingsResponse,
  updateAdminSettingsBodySchema,
  updateAdminSettingsResponseSchema,
} from "./schemas/settings";
import {
  type CompleteSetupResponse,
  completeSetupResponseSchema,
  type SetupStateResponse,
  setupStateResponseSchema,
} from "./schemas/setup";
import {
  type ListSshCertificatesQuery,
  listSshCertificatesQuerySchema,
  type RequestSshCertificateBody,
  requestSshCertificateBodySchema,
  type SshCaResponse,
  type SshCertificateListResponse,
  sshCaResponseSchema,
  sshCertificateListResponseSchema,
} from "./schemas/ssh";
import {
  type AdminSystemsListResponse,
  adminSystemsListResponseSchema,
  type SystemObjectsQuery,
  type SystemObjectsResponse,
  systemObjectsQuerySchema,
  systemObjectsResponseSchema,
} from "./schemas/systems";
import {
  type AdminUser,
  type AdminUsersListQuery,
  type AdminUsersListResponse,
  adminUserIdParamsSchema,
  adminUserSchema,
  adminUsersListQuerySchema,
  adminUsersListResponseSchema,
  type BanUserBody,
  banUserBodySchema,
  type MySessionsResponse,
  mySessionsResponseSchema,
  type RevokeSessionsResponse,
  revokeSessionsResponseSchema,
  type UnbanUserBody,
  type UserSessionsResponse,
  unbanUserBodySchema,
  userSessionsResponseSchema,
} from "./schemas/users";
import {
  type SendVpnProfileBody,
  sendVpnProfileBodySchema,
  type VpnDevicesResponse,
  type VpnGrantDevicesResponse,
  type VpnProfilePickupResponse,
  vpnDevicesResponseSchema,
  vpnGrantDevicesResponseSchema,
  vpnProfilePickupResponseSchema,
} from "./schemas/vpn";

interface HandlerBaseContext {
  request: Request;
  headers: Record<string, string | undefined>;
}

type RouteHandler<TCtx extends HandlerBaseContext, TRes> = (ctx: TCtx) => TRes | Promise<TRes>;

// Elysia validates the DTO against the response schema and passes a raw `Response` as is.
type RouteHandlerWithRawResponse<TCtx extends HandlerBaseContext, TRes> = (
  ctx: TCtx,
) => TRes | Promise<TRes> | Response | Promise<Response>;

export interface ContractHandlers {
  "auth.providers": RouteHandler<HandlerBaseContext, AuthProvidersResponse>;
  "auth.redeemLoginLink": RouteHandlerWithRawResponse<
    HandlerBaseContext & { body: RedeemLoginLinkBody },
    RedeemLoginLinkResponse
  >;
  "auth.handler": RouteHandler<HandlerBaseContext, Response>;
  "me.get": RouteHandler<HandlerBaseContext, MeResponse>;
  "me.update": RouteHandler<HandlerBaseContext & { body: UpdateMeBody }, MeResponse>;
  "me.sessions": RouteHandler<HandlerBaseContext, MySessionsResponse>;
  "me.revokeSession": RouteHandler<
    HandlerBaseContext & { params: { id: string } },
    RevokeSessionsResponse
  >;
  "me.revokeOtherSessions": RouteHandler<HandlerBaseContext, RevokeSessionsResponse>;
  "me.signInMethods": RouteHandler<HandlerBaseContext, SignInMethodsResponse>;
  "me.connectSignInMethod": RouteHandlerWithRawResponse<
    HandlerBaseContext & { params: { providerId: string } },
    ConnectSignInMethodResponse
  >;
  "me.unlinkSignInMethod": RouteHandler<
    HandlerBaseContext & { params: { id: string } },
    SignInMethodUnlinkResponse
  >;
  "me.agentCredentials": RouteHandler<HandlerBaseContext, MyAgentCredentialsResponse>;
  "me.createAgentCredential": RouteHandler<
    HandlerBaseContext & { body: CreateAgentCredentialBody },
    CreateAgentCredentialResponse
  >;
  "me.revokeAgentCredential": RouteHandler<
    HandlerBaseContext & { params: { id: string } },
    RevokeAgentCredentialResponse
  >;
  "me.serviceIdentities": RouteHandler<HandlerBaseContext, MyServiceIdentitiesResponse>;
  "me.createServiceIdentity": RouteHandler<
    HandlerBaseContext & { body: CreateServiceIdentityBody },
    ServiceIdentity
  >;
  "me.retireServiceIdentity": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: RetireServiceIdentityBody },
    RequestDetail
  >;
  "tasks.get": RouteHandler<HandlerBaseContext & { params: { id: number } }, TaskResponse>;
  "ssh.create": RouteHandler<
    HandlerBaseContext & { body: RequestSshCertificateBody },
    TaskAccepted
  >;
  "ssh.list": RouteHandler<
    HandlerBaseContext & { query: ListSshCertificatesQuery },
    SshCertificateListResponse
  >;

  "catalog.list": RouteHandler<
    HandlerBaseContext & { query: CatalogListQuery },
    CatalogListResponse
  >;
  "catalog.tags": RouteHandler<
    HandlerBaseContext & { query: CatalogTagsQuery },
    CatalogTagsResponse
  >;
  "catalog.applications": RouteHandler<HandlerBaseContext, CatalogApplicationsResponse>;
  "catalog.get": RouteHandler<HandlerBaseContext & { params: { id: number } }, CatalogDetail>;
  "catalogBundles.list": RouteHandler<
    HandlerBaseContext & { query: CatalogBundlesQuery },
    CatalogBundlesResponse
  >;
  "catalogBundles.get": RouteHandler<
    HandlerBaseContext & { params: { id: number }; query: CatalogBundlesQuery },
    CatalogBundleDetail
  >;
  "entitlements.holders": RouteHandler<
    HandlerBaseContext & {
      params: { id: number };
      query: z.infer<typeof entitlementHoldersQuerySchema>;
    },
    EntitlementHoldersResponse
  >;
  "adminCatalog.list": RouteHandler<
    HandlerBaseContext & { query: AdminCatalogListQuery },
    AdminCatalogListResponse
  >;
  "adminCatalog.tags": RouteHandler<
    HandlerBaseContext & { query: AdminCatalogTagsQuery },
    CatalogTagsResponse
  >;
  "adminEntitlements.get": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    AdminEntitlementDetail
  >;
  "adminEntitlements.create": RouteHandler<
    HandlerBaseContext & { body: CreateEntitlementBody },
    AdminEntitlementDetail
  >;
  "adminEntitlements.update": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: UpdateEntitlementBody },
    AdminEntitlementDetail | GovernancePending
  >;
  "adminEntitlements.retire": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: RevisionBody },
    RetireEntitlementResponse
  >;
  "adminEntitlements.restore": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: RevisionBody },
    AdminEntitlementDetail
  >;
  "adminEntitlements.delete": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    DeleteEntitlementResponse
  >;
  "adminEntitlements.apply": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    TaskAccepted
  >;
  "adminEntitlements.setOwners": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: SetOwnersBody },
    EntitlementOwnersResponse
  >;
  "adminEntitlements.setCovers": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: SetEntitlementCoversBody },
    SetEntitlementCoversResponse
  >;
  "applications.list": RouteHandler<
    HandlerBaseContext & { query: ApplicationListQuery },
    ApplicationListResponse
  >;
  "applications.get": RouteHandler<
    HandlerBaseContext & { params: { id: string } },
    ApplicationDetail
  >;
  "applications.create": RouteHandler<
    HandlerBaseContext & { body: CreateApplicationBody },
    ApplicationDetail
  >;
  "applications.update": RouteHandler<
    HandlerBaseContext & { params: { id: string }; body: UpdateApplicationBody },
    ApplicationDetail
  >;
  "applications.delete": RouteHandler<
    HandlerBaseContext & { params: { id: string } },
    DeleteApplicationResponse
  >;
  "applications.assign": RouteHandler<
    HandlerBaseContext & { body: BulkAssignApplicationBody },
    BulkAssignApplicationResponse
  >;
  "applications.match": RouteHandler<
    HandlerBaseContext & { query: ApplicationMatchQuery },
    ApplicationMatchResponse
  >;
  "adminEntitlements.setApplication": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: SetEntitlementApplicationBody },
    BulkAssignApplicationResponse
  >;
  "adminBundles.list": RouteHandler<
    HandlerBaseContext & { query: AdminBundlesQuery },
    AdminBundlesResponse
  >;
  "adminBundles.get": RouteHandler<HandlerBaseContext & { params: { id: number } }, AdminBundle>;
  "adminBundles.create": RouteHandler<HandlerBaseContext & { body: CreateBundleBody }, AdminBundle>;
  "adminBundles.update": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: UpdateBundleBody },
    AdminBundle
  >;
  "adminBundles.retire": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: RevisionBody },
    RetireBundleResponse
  >;
  "adminBundles.restore": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: RevisionBody },
    AdminBundle
  >;
  "adminBundles.delete": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    DeleteBundleResponse
  >;
  "adminSystems.setOwners": RouteHandler<
    HandlerBaseContext & { params: { code: string }; body: SetOwnersBody },
    SystemOwnersResponse
  >;
  "systems.list": RouteHandler<HandlerBaseContext, SystemsListResponse>;
  "systems.icon": RouteHandler<HandlerBaseContext & { params: { code: string } }, Response>;
  "systems.sshCa": RouteHandler<HandlerBaseContext & { params: { code: string } }, SshCaResponse>;

  "requests.create": RouteHandler<HandlerBaseContext & { body: CreateRequestBody }, RequestDetail>;
  "bundleRequests.create": RouteHandler<
    HandlerBaseContext & { body: CreateBundleRequestBody },
    RequestDetail
  >;
  "requests.list": RouteHandler<
    HandlerBaseContext & { query: RequestsListQuery },
    RequestsListResponse
  >;
  "requests.get": RouteHandler<HandlerBaseContext & { params: { id: number } }, RequestDetail>;
  "requests.cancel": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: CancelCommentBody },
    RequestDetail
  >;
  "requests.archive": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: ArchiveRequestBody },
    RequestDetail
  >;
  "requests.offboardingRetry": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    OffboardRetryResponse
  >;
  "requestItems.cancel": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: CancelCommentBody },
    RequestItemDetail
  >;
  "approvals.list": RouteHandler<
    HandlerBaseContext & { query: z.infer<typeof approvalsListQuerySchema> },
    ApprovalsListResponse
  >;
  "approvals.decided": RouteHandler<
    HandlerBaseContext & { query: z.infer<typeof approvalsListQuerySchema> },
    ApprovalsDecidedResponse
  >;
  "requestItems.decision": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: ItemDecisionBody },
    ItemDecisionResponse
  >;
  "recertificationTasks.list": RouteHandler<
    HandlerBaseContext & { query: RecertificationTasksQuery },
    RecertificationTasksResponse
  >;
  "recertificationItems.decide": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: DecideRecertificationItemBody },
    DecideRecertificationItemResponse
  >;
  "recertificationCampaigns.list": RouteHandler<
    HandlerBaseContext & { query: RecertificationCampaignsQuery },
    RecertificationCampaignsResponse
  >;
  "recertificationCampaigns.create": RouteHandler<
    HandlerBaseContext & { body: CreateRecertificationCampaignBody },
    RecertificationCampaign
  >;
  "recertificationCampaigns.cancel": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    RecertificationCampaign
  >;

  "grants.mine": RouteHandler<HandlerBaseContext & { query: GrantsMineQuery }, GrantsMineResponse>;
  "grants.revoke": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: RevokeGrantBody },
    RevokeGrantResponse
  >;
  "grants.changeLevel": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: ChangeGrantLevelBody },
    RequestDetail
  >;
  "grants.extend": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: ExtendGrantBody },
    RequestDetail
  >;
  "grants.retry": RouteHandler<HandlerBaseContext & { params: { id: number } }, TaskAccepted>;
  "grants.close": RouteHandler<HandlerBaseContext & { params: { id: number } }, TaskAccepted>;
  "bundleGrants.mine": RouteHandler<
    HandlerBaseContext & { query: BundleGrantsMineQuery },
    BundleGrantsMineResponse
  >;
  "bundleGrants.get": RouteHandler<HandlerBaseContext & { params: { id: number } }, BundleGrant>;
  "bundleGrants.extend": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: ExtendBundleGrantBody },
    RequestDetail
  >;
  "bundleGrants.revoke": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: RevokeBundleGrantBody },
    BundleGrantSummary
  >;
  "vpn.sendProfile": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: SendVpnProfileBody },
    TaskAccepted
  >;
  "vpn.pickupProfile": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    VpnProfilePickupResponse
  >;
  "vpn.grantDevices": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    VpnGrantDevicesResponse
  >;
  "vpn.personDevices": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    VpnDevicesResponse
  >;
  "vpn.revokeDevice": RouteHandler<HandlerBaseContext & { params: { id: number } }, TaskAccepted>;
  "databasePassword.order": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: DatabasePasswordOrderBody },
    TaskAccepted
  >;
  "databasePassword.pickup": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    DatabasePasswordPickupResponse
  >;
  "serviceCredentials.issue": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: IssueServiceCredentialBody },
    TaskAccepted
  >;
  "serviceCredentials.pickup": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    ServiceCredentialPickupResponse
  >;
  "serviceCredentials.list": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    GrantServiceCredentialsResponse
  >;

  "people.list": RouteHandler<HandlerBaseContext & { query: PeopleListQuery }, PeopleListResponse>;
  "people.duplicates": RouteHandler<HandlerBaseContext, PeopleDuplicatesResponse>;
  "adminPeople.update": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: UpdatePersonBody },
    PersonDirectoryItem
  >;
  "people.get": RouteHandler<HandlerBaseContext & { params: { id: number } }, PersonCard>;
  "people.signInMethods": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    SignInMethodsResponse
  >;
  "people.unlinkSignInMethod": RouteHandler<
    HandlerBaseContext & { params: { id: number; accountId: string } },
    SignInMethodUnlinkResponse
  >;
  "people.reactivate": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    ReactivatePersonResponse
  >;
  "people.mergePreview": RouteHandler<
    HandlerBaseContext & { params: { id: number }; query: PersonMergePreviewQuery },
    PersonMergePreviewResponse
  >;
  "people.merge": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: PersonMergeBody },
    PersonMergePreviewResponse
  >;
  "onboarding.create": RouteHandler<
    HandlerBaseContext & { body: OnboardingCreateBody },
    RequestDetail
  >;
  "onboarding.check": RouteHandler<
    HandlerBaseContext & { query: OnboardingCheckQuery },
    OnboardingCheckResponse
  >;
  "onboarding.retryAccount": RouteHandler<
    HandlerBaseContext & { params: { requestId: number } },
    TaskAccepted
  >;
  "people.resendInvite": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    TaskAccepted
  >;
  "people.offboard": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: OffboardBody },
    OffboardResponse
  >;
  "people.offboardApprove": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: OffboardApproveBody },
    OffboardingPlan
  >;
  "people.offboardReject": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: OffboardDecisionBody },
    OffboardingPlan
  >;
  "people.offboardCancel": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: OffboardDecisionBody },
    OffboardingPlan
  >;
  "people.offboardReschedule": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: OffboardRescheduleBody },
    OffboardingPlan
  >;
  "people.offboardRetry": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    OffboardRetryResponse
  >;

  "adminAgentCredentials.list": RouteHandler<
    HandlerBaseContext & { query: AdminAgentCredentialsListQuery },
    AdminAgentCredentialsListResponse
  >;
  "adminAgentCredentials.revoke": RouteHandler<
    HandlerBaseContext & { params: { id: string } },
    RevokeAgentCredentialResponse
  >;
  "adminServiceIdentities.list": RouteHandler<
    HandlerBaseContext & { query: AdminServiceIdentitiesListQuery },
    AdminServiceIdentitiesListResponse
  >;
  "adminServiceIdentities.setOwner": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: SetServiceIdentityOwnerBody },
    ServiceIdentity
  >;
  "adminServiceIdentities.retire": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: RetireServiceIdentityBody },
    RequestDetail
  >;
  "adminUsers.list": RouteHandler<
    HandlerBaseContext & { query: AdminUsersListQuery },
    AdminUsersListResponse
  >;
  "adminUsers.sessions": RouteHandler<
    HandlerBaseContext & { params: { id: string } },
    UserSessionsResponse
  >;
  "adminUsers.grantAdmin": RouteHandler<HandlerBaseContext & { params: { id: string } }, AdminUser>;
  "adminUsers.revokeAdmin": RouteHandler<
    HandlerBaseContext & { params: { id: string } },
    AdminUser
  >;
  "adminUsers.ban": RouteHandler<
    HandlerBaseContext & { params: { id: string }; body: BanUserBody },
    AdminUser
  >;
  "adminUsers.unban": RouteHandler<
    HandlerBaseContext & { params: { id: string }; body: UnbanUserBody },
    AdminUser
  >;
  "adminUsers.revokeSessions": RouteHandler<
    HandlerBaseContext & { params: { id: string } },
    RevokeSessionsResponse
  >;

  "adminSystems.list": RouteHandler<HandlerBaseContext, AdminSystemsListResponse>;
  "adminSystems.refresh": RouteHandler<
    HandlerBaseContext & { params: { code: string } },
    TaskAccepted
  >;
  "adminSystems.check": RouteHandler<
    HandlerBaseContext & { params: { code: string } },
    TaskAccepted
  >;
  "adminSystems.objects": RouteHandler<
    HandlerBaseContext & { params: { code: string }; query: SystemObjectsQuery },
    SystemObjectsResponse
  >;

  "governance.list": RouteHandler<HandlerBaseContext, GovernanceList>;
  "governance.approve": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: GovernanceDecision },
    GovernanceRequest
  >;
  "governance.reject": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: GovernanceDecision },
    GovernanceRequest
  >;
  "governance.cancel": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: GovernanceDecision },
    GovernanceRequest
  >;

  "adminPanelSystems.list": RouteHandler<HandlerBaseContext, PanelSystemsListResponse>;
  "adminPanelSystems.create": RouteHandler<
    HandlerBaseContext & { body: CreatePanelSystemBody },
    PanelSystem
  >;
  "adminPanelSystems.get": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    PanelSystem
  >;
  "adminPanelSystems.update": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: UpdatePanelSystemBody },
    PanelSystem | GovernancePending
  >;
  "adminPanelSystems.check": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    TaskAccepted
  >;
  "adminPanelSystems.enable": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    PanelSystem
  >;
  "adminPanelSystems.disable": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    PanelSystem
  >;

  "import.groupsPreview": RouteHandler<
    HandlerBaseContext & { query: ImportGroupsPreviewQuery },
    ImportGroupsPreviewResponse
  >;
  "peopleImport.preview": RouteHandler<
    HandlerBaseContext & { query: PeopleImportPreviewQuery },
    PeopleImportPreviewResponse
  >;
  "peopleImport.apply": RouteHandler<
    HandlerBaseContext & { body: PeopleImportApplyBody },
    PeopleImportApplyResponse
  >;
  "import.groupsApply": RouteHandler<
    HandlerBaseContext & { body: ImportGroupsApplyBody },
    ImportGroupsApplyResponse
  >;
  "import.membersPreview": RouteHandler<
    HandlerBaseContext & { query: ImportMembersPreviewQuery },
    ImportMembersPreviewResponse
  >;
  "import.membersApply": RouteHandlerWithRawResponse<
    HandlerBaseContext & {
      query: z.infer<typeof importMembersApplyQuerySchema>;
      body: ImportMembersApplyBody;
    },
    ImportMembersResult
  >;

  "drift.list": RouteHandler<HandlerBaseContext & { query: DriftListQuery }, DriftListResponse>;
  "reconcile.runs": RouteHandler<
    HandlerBaseContext & { query: ReconcileRunsQuery },
    ReconcileRunsResponse
  >;
  "reconcile.summary": RouteHandler<HandlerBaseContext, ReconcileSummaryResponse>;
  "drift.accept": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    DriftAcceptResponse
  >;
  "drift.enforce": RouteHandler<HandlerBaseContext & { params: { id: number } }, TaskAccepted>;
  "drift.enforceAccount": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    DriftEnforceAccountResponse
  >;
  "drift.removeAccountAccess": RouteHandler<
    HandlerBaseContext & { params: { id: number } },
    TaskAccepted
  >;
  "externalAccounts.link": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: LinkExternalAccountBody },
    ExternalAccount
  >;

  "adminExternalAccounts.lookup": RouteHandler<
    HandlerBaseContext & { query: ExternalAccountLookupQuery },
    ExternalAccountLookupResponse
  >;
  "adminExternalAccounts.link": RouteHandler<
    HandlerBaseContext & { params: { id: number }; body: LinkExternalAccountBody },
    AccountLinkResponse
  >;
  "adminExternalAccounts.unlink": RouteHandler<
    HandlerBaseContext & { params: { id: number }; query: UnlinkExternalAccountQuery },
    AccountLinkResponse
  >;

  "settings.effective": RouteHandler<HandlerBaseContext, EffectiveSettingsResponse>;
  "adminSettings.get": RouteHandler<HandlerBaseContext, AdminSettingsResponse>;
  "adminSettings.update": RouteHandler<
    HandlerBaseContext & { body: UpdateAdminSettingsBody },
    UpdateAdminSettingsResponse
  >;

  "hierarchy.get": RouteHandler<HandlerBaseContext, HierarchyResponse>;
  "hierarchy.update": RouteHandler<
    HandlerBaseContext & { body: UpdateHierarchyBody },
    HierarchyResponse
  >;
  "hierarchy.preview": RouteHandler<
    HandlerBaseContext & { body: HierarchyPatch },
    HierarchyPreviewResponse
  >;

  "setup.get": RouteHandler<HandlerBaseContext, SetupStateResponse>;
  "setup.complete": RouteHandler<HandlerBaseContext, CompleteSetupResponse>;

  "audit.list": RouteHandler<HandlerBaseContext & { query: AuditListQuery }, AuditListResponse>;
  "metrics.report": RouteHandler<
    HandlerBaseContext & { query: MetricsReportQuery },
    MetricsReportResponse | Response
  >;
}

const errorOnlyResponses = {
  400: "ErrorEnvelope" as const,
  401: "ErrorEnvelope" as const,
  403: "ErrorEnvelope" as const,
  404: "ErrorEnvelope" as const,
  409: "ErrorEnvelope" as const,
  422: "ErrorEnvelope" as const,
  500: "ErrorEnvelope" as const,
};

function withErrors<const S extends 200 | 201 | 202, T extends z.ZodType>(
  code: S,
  schema: T,
): Record<S, T> & typeof errorOnlyResponses {
  return {
    ...errorOnlyResponses,
    [code]: schema,
  } as Record<S, T> & typeof errorOnlyResponses;
}

function registerRoutes(
  getHandler: <Key extends keyof ContractHandlers>(key: Key) => ContractHandlers[Key],
) {
  return new Elysia({ prefix: "/api" })
    .model("ErrorEnvelope", errorEnvelopeSchema)
    .get(
      "/auth/providers",
      ({ request, headers }) => getHandler("auth.providers")({ request, headers }),
      {
        response: withErrors(200, authProvidersResponseSchema),
      },
    )
    .post(
      "/auth/login-link",
      ({ request, headers, body }) =>
        getHandler("auth.redeemLoginLink")({ request, headers, body }),
      {
        body: redeemLoginLinkBodySchema,
        response: withErrors(200, redeemLoginLinkResponseSchema),
      },
    )
    .all("/auth/*", ({ request, headers }) => getHandler("auth.handler")({ request, headers }), {
      detail: { responses: { default: { description: "Better Auth response" } } },
    })
    .get("/me", ({ request, headers }) => getHandler("me.get")({ request, headers }), {
      response: withErrors(200, meResponseSchema),
    })
    .patch(
      "/me",
      ({ request, headers, body }) => getHandler("me.update")({ request, headers, body }),
      {
        body: updateMeBodySchema,
        response: withErrors(200, meResponseSchema),
      },
    )
    .get(
      "/me/sessions",
      ({ request, headers }) => getHandler("me.sessions")({ request, headers }),
      { response: withErrors(200, mySessionsResponseSchema) },
    )
    .post(
      "/me/sessions/revoke-others",
      ({ request, headers }) => getHandler("me.revokeOtherSessions")({ request, headers }),
      { response: withErrors(200, revokeSessionsResponseSchema) },
    )
    .post(
      "/me/sessions/:id/revoke",
      ({ request, headers, params }) =>
        getHandler("me.revokeSession")({ request, headers, params }),
      { params: adminUserIdParamsSchema, response: withErrors(200, revokeSessionsResponseSchema) },
    )
    .get(
      "/me/sign-in-methods",
      ({ request, headers }) => getHandler("me.signInMethods")({ request, headers }),
      { response: withErrors(200, signInMethodsResponseSchema) },
    )
    .post(
      "/me/sign-in-methods/:providerId/connect",
      ({ request, headers, params }) =>
        getHandler("me.connectSignInMethod")({ request, headers, params }),
      {
        params: signInMethodProviderParamsSchema,
        response: withErrors(200, connectSignInMethodResponseSchema),
      },
    )
    .delete(
      "/me/sign-in-methods/:id",
      ({ request, headers, params }) =>
        getHandler("me.unlinkSignInMethod")({ request, headers, params }),
      {
        params: signInMethodIdParamsSchema,
        response: withErrors(200, signInMethodUnlinkResponseSchema),
      },
    )
    .get(
      "/me/agent-credentials",
      ({ request, headers }) => getHandler("me.agentCredentials")({ request, headers }),
      { response: withErrors(200, myAgentCredentialsResponseSchema) },
    )
    .post(
      "/me/agent-credentials",
      async ({ request, headers, body, set, status }) => {
        set.headers["cache-control"] = "no-store";
        return status(
          201,
          await getHandler("me.createAgentCredential")({ request, headers, body }),
        );
      },
      {
        body: createAgentCredentialBodySchema,
        response: withErrors(201, createAgentCredentialResponseSchema),
      },
    )
    .delete(
      "/me/agent-credentials/:id",
      ({ request, headers, params }) =>
        getHandler("me.revokeAgentCredential")({ request, headers, params }),
      {
        params: agentCredentialParamsSchema,
        response: withErrors(200, revokeAgentCredentialResponseSchema),
      },
    )
    .get(
      "/me/service-identities",
      ({ request, headers }) => getHandler("me.serviceIdentities")({ request, headers }),
      { response: withErrors(200, myServiceIdentitiesResponseSchema) },
    )
    .post(
      "/me/service-identities",
      async ({ request, headers, body, status }) =>
        status(201, await getHandler("me.createServiceIdentity")({ request, headers, body })),
      {
        body: createServiceIdentityBodySchema,
        response: withErrors(201, serviceIdentitySchema),
      },
    )
    .post(
      "/me/service-identities/:id/retire",
      async ({ request, headers, params, body, status }) =>
        status(
          201,
          await getHandler("me.retireServiceIdentity")({ request, headers, params, body }),
        ),
      {
        params: serviceIdentityParamsSchema,
        body: retireServiceIdentityBodySchema,
        response: withErrors(201, requestDetailSchema),
      },
    )
    .get(
      "/tasks/:id",
      ({ request, headers, params }) => getHandler("tasks.get")({ request, headers, params }),
      {
        params: taskParamsSchema,
        response: withErrors(200, taskResponseSchema),
      },
    )
    .post(
      "/ssh/certificates",
      async ({ request, headers, body, status }) =>
        status(202, await getHandler("ssh.create")({ request, headers, body })),
      { body: requestSshCertificateBodySchema, response: withErrors(202, taskAcceptedSchema) },
    )
    .get(
      "/ssh/certificates",
      ({ request, headers, query }) => getHandler("ssh.list")({ request, headers, query }),
      {
        query: listSshCertificatesQuerySchema,
        response: withErrors(200, sshCertificateListResponseSchema),
      },
    )
    .get(
      "/catalog",
      ({ request, headers, query }) => getHandler("catalog.list")({ request, headers, query }),
      {
        query: catalogListQuerySchema,
        response: withErrors(200, catalogListResponseSchema),
      },
    )
    .get(
      "/catalog/tags",
      ({ request, headers, query }) => getHandler("catalog.tags")({ request, headers, query }),
      { query: catalogTagsQuerySchema, response: withErrors(200, catalogTagsResponseSchema) },
    )
    .get(
      "/catalog/applications",
      ({ request, headers }) => getHandler("catalog.applications")({ request, headers }),
      { response: withErrors(200, catalogApplicationsResponseSchema) },
    )
    .get(
      "/catalog/bundles",
      ({ request, headers, query }) =>
        getHandler("catalogBundles.list")({ request, headers, query }),
      {
        query: catalogBundlesQuerySchema,
        response: withErrors(200, catalogBundlesResponseSchema),
      },
    )
    .get(
      "/catalog/bundles/:id",
      ({ request, headers, params, query }) =>
        getHandler("catalogBundles.get")({ request, headers, params, query }),
      {
        params: bundleParamsSchema,
        query: catalogBundlesQuerySchema,
        response: withErrors(200, catalogBundleDetailSchema),
      },
    )
    .get(
      "/catalog/:id",
      ({ request, headers, params }) => getHandler("catalog.get")({ request, headers, params }),
      {
        params: catalogGetParamsSchema,
        response: withErrors(200, catalogDetailSchema),
      },
    )
    .get(
      "/entitlements/:id/holders",
      ({ request, headers, params, query }) =>
        getHandler("entitlements.holders")({ request, headers, params, query }),
      {
        params: entitlementHoldersParamsSchema,
        query: entitlementHoldersQuerySchema,
        response: withErrors(200, entitlementHoldersResponseSchema),
      },
    )
    .get(
      "/admin/catalog",
      ({ request, headers, query }) => getHandler("adminCatalog.list")({ request, headers, query }),
      {
        query: adminCatalogListQuerySchema,
        response: withErrors(200, adminCatalogListResponseSchema),
      },
    )
    .get(
      "/admin/catalog/tags",
      ({ request, headers, query }) => getHandler("adminCatalog.tags")({ request, headers, query }),
      { query: adminCatalogTagsQuerySchema, response: withErrors(200, catalogTagsResponseSchema) },
    )
    .get(
      "/admin/entitlements/:id",
      ({ request, headers, params }) =>
        getHandler("adminEntitlements.get")({ request, headers, params }),
      {
        params: adminEntitlementParamsSchema,
        response: withErrors(200, adminEntitlementDetailSchema),
      },
    )
    .post(
      "/admin/entitlements",
      async ({ request, headers, body, status }) =>
        status(201, await getHandler("adminEntitlements.create")({ request, headers, body })),
      {
        body: createEntitlementBodySchema,
        response: withErrors(201, adminEntitlementDetailSchema),
      },
    )
    .patch(
      "/admin/entitlements/:id",
      ({ request, headers, params, body }) =>
        getHandler("adminEntitlements.update")({ request, headers, params, body }),
      {
        params: adminEntitlementParamsSchema,
        body: updateEntitlementBodySchema,
        response: withErrors(200, z.union([adminEntitlementDetailSchema, governancePendingSchema])),
      },
    )
    .post(
      "/admin/entitlements/:id/retire",
      ({ request, headers, params, body }) =>
        getHandler("adminEntitlements.retire")({ request, headers, params, body }),
      {
        params: adminEntitlementParamsSchema,
        body: revisionBodySchema,
        response: withErrors(200, retireEntitlementResponseSchema),
      },
    )
    .post(
      "/admin/entitlements/:id/restore",
      ({ request, headers, params, body }) =>
        getHandler("adminEntitlements.restore")({ request, headers, params, body }),
      {
        params: adminEntitlementParamsSchema,
        body: revisionBodySchema,
        response: withErrors(200, adminEntitlementDetailSchema),
      },
    )
    .delete(
      "/admin/entitlements/:id",
      ({ request, headers, params }) =>
        getHandler("adminEntitlements.delete")({ request, headers, params }),
      {
        params: adminEntitlementParamsSchema,
        response: withErrors(200, deleteEntitlementResponseSchema),
      },
    )
    .post(
      "/admin/entitlements/:id/apply",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("adminEntitlements.apply")({ request, headers, params })),
      {
        params: adminEntitlementParamsSchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .put(
      "/admin/entitlements/:id/owners",
      ({ request, headers, params, body }) =>
        getHandler("adminEntitlements.setOwners")({ request, headers, params, body }),
      {
        params: adminEntitlementParamsSchema,
        body: setOwnersBodySchema,
        response: withErrors(200, entitlementOwnersResponseSchema),
      },
    )
    .put(
      "/admin/entitlements/:id/covers",
      ({ request, headers, params, body }) =>
        getHandler("adminEntitlements.setCovers")({ request, headers, params, body }),
      {
        params: adminEntitlementParamsSchema,
        body: setEntitlementCoversBodySchema,
        response: withErrors(200, setEntitlementCoversResponseSchema),
      },
    )
    .get(
      "/admin/applications",
      ({ request, headers, query }) => getHandler("applications.list")({ request, headers, query }),
      {
        query: applicationListQuerySchema,
        response: withErrors(200, applicationListResponseSchema),
      },
    )
    .get(
      "/admin/applications/match",
      ({ request, headers, query }) =>
        getHandler("applications.match")({ request, headers, query }),
      {
        query: applicationMatchQuerySchema,
        response: withErrors(200, applicationMatchResponseSchema),
      },
    )
    .post(
      "/admin/applications",
      async ({ request, headers, body, status }) =>
        status(201, await getHandler("applications.create")({ request, headers, body })),
      {
        body: createApplicationBodySchema,
        response: withErrors(201, applicationDetailSchema),
      },
    )
    .get(
      "/admin/applications/:id",
      ({ request, headers, params }) =>
        getHandler("applications.get")({ request, headers, params }),
      {
        params: applicationParamsSchema,
        response: withErrors(200, applicationDetailSchema),
      },
    )
    .patch(
      "/admin/applications/:id",
      ({ request, headers, params, body }) =>
        getHandler("applications.update")({ request, headers, params, body }),
      {
        params: applicationParamsSchema,
        body: updateApplicationBodySchema,
        response: withErrors(200, applicationDetailSchema),
      },
    )
    .post(
      "/admin/applications/assign",
      ({ request, headers, body }) => getHandler("applications.assign")({ request, headers, body }),
      {
        body: bulkAssignApplicationBodySchema,
        response: withErrors(200, bulkAssignApplicationResponseSchema),
      },
    )
    .put(
      "/admin/entitlements/:id/application",
      ({ request, headers, params, body }) =>
        getHandler("adminEntitlements.setApplication")({ request, headers, params, body }),
      {
        params: adminEntitlementParamsSchema,
        body: setEntitlementApplicationBodySchema,
        response: withErrors(200, bulkAssignApplicationResponseSchema),
      },
    )
    .delete(
      "/admin/applications/:id",
      ({ request, headers, params }) =>
        getHandler("applications.delete")({ request, headers, params }),
      {
        params: applicationParamsSchema,
        response: withErrors(200, deleteApplicationResponseSchema),
      },
    )
    .get(
      "/admin/bundles",
      ({ request, headers, query }) => getHandler("adminBundles.list")({ request, headers, query }),
      { query: adminBundlesQuerySchema, response: withErrors(200, adminBundlesResponseSchema) },
    )
    .post(
      "/admin/bundles",
      async ({ request, headers, body, status }) =>
        status(201, await getHandler("adminBundles.create")({ request, headers, body })),
      { body: createBundleBodySchema, response: withErrors(201, adminBundleSchema) },
    )
    .get(
      "/admin/bundles/:id",
      ({ request, headers, params }) =>
        getHandler("adminBundles.get")({ request, headers, params }),
      { params: bundleParamsSchema, response: withErrors(200, adminBundleSchema) },
    )
    .patch(
      "/admin/bundles/:id",
      ({ request, headers, params, body }) =>
        getHandler("adminBundles.update")({ request, headers, params, body }),
      {
        params: bundleParamsSchema,
        body: updateBundleBodySchema,
        response: withErrors(200, adminBundleSchema),
      },
    )
    .post(
      "/admin/bundles/:id/retire",
      ({ request, headers, params, body }) =>
        getHandler("adminBundles.retire")({ request, headers, params, body }),
      {
        params: bundleParamsSchema,
        body: revisionBodySchema,
        response: withErrors(200, retireBundleResponseSchema),
      },
    )
    .post(
      "/admin/bundles/:id/restore",
      ({ request, headers, params, body }) =>
        getHandler("adminBundles.restore")({ request, headers, params, body }),
      {
        params: bundleParamsSchema,
        body: revisionBodySchema,
        response: withErrors(200, adminBundleSchema),
      },
    )
    .delete(
      "/admin/bundles/:id",
      ({ request, headers, params }) =>
        getHandler("adminBundles.delete")({ request, headers, params }),
      { params: bundleParamsSchema, response: withErrors(200, deleteBundleResponseSchema) },
    )
    .put(
      "/admin/systems/:code/owners",
      ({ request, headers, params, body }) =>
        getHandler("adminSystems.setOwners")({ request, headers, params, body }),
      {
        params: systemCodeParamsSchema,
        body: setOwnersBodySchema,
        response: withErrors(200, systemOwnersResponseSchema),
      },
    )
    .get("/systems", ({ request, headers }) => getHandler("systems.list")({ request, headers }), {
      response: withErrors(200, systemsListResponseSchema),
    })
    .get(
      "/systems/:code/icon",
      ({ request, headers, params }) => getHandler("systems.icon")({ request, headers, params }),
      {
        params: systemCodeParamsSchema,
        response: errorOnlyResponses,
      },
    )
    .get(
      "/systems/:code/ssh-ca",
      ({ request, headers, params }) => getHandler("systems.sshCa")({ request, headers, params }),
      { params: systemCodeParamsSchema, response: withErrors(200, sshCaResponseSchema) },
    )
    .post(
      "/requests",
      async ({ request, headers, body, status }) =>
        status(201, await getHandler("requests.create")({ request, headers, body })),
      {
        body: createRequestBodySchema,
        response: withErrors(201, requestDetailSchema),
      },
    )
    .post(
      "/bundle-requests",
      async ({ request, headers, body, status }) =>
        status(201, await getHandler("bundleRequests.create")({ request, headers, body })),
      {
        body: createBundleRequestBodySchema,
        response: withErrors(201, requestDetailSchema),
      },
    )
    .get(
      "/requests",
      ({ request, headers, query }) => getHandler("requests.list")({ request, headers, query }),
      {
        query: requestsListQuerySchema,
        response: withErrors(200, requestsListResponseSchema),
      },
    )
    .get(
      "/requests/:id",
      ({ request, headers, params }) => getHandler("requests.get")({ request, headers, params }),
      {
        params: requestIdParamsSchema,
        response: withErrors(200, requestDetailSchema),
      },
    )
    .post(
      "/requests/:id/cancel",
      ({ request, headers, params, body }) =>
        getHandler("requests.cancel")({ request, headers, params, body }),
      {
        params: requestIdParamsSchema,
        body: cancelCommentBodySchema,
        response: withErrors(200, requestDetailSchema),
      },
    )
    .post(
      "/requests/:id/archive",
      ({ request, headers, params, body }) =>
        getHandler("requests.archive")({ request, headers, params, body }),
      {
        params: requestIdParamsSchema,
        body: archiveRequestBodySchema,
        response: withErrors(200, requestDetailSchema),
      },
    )
    .post(
      "/requests/:id/offboarding/retry",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("requests.offboardingRetry")({ request, headers, params })),
      {
        params: requestIdParamsSchema,
        response: withErrors(202, offboardRetryResponseSchema),
      },
    )
    .post(
      "/request-items/:id/cancel",
      ({ request, headers, params, body }) =>
        getHandler("requestItems.cancel")({ request, headers, params, body }),
      {
        params: requestItemIdParamsSchema,
        body: cancelCommentBodySchema,
        response: withErrors(200, requestItemDetailSchema),
      },
    )
    .get(
      "/approvals",
      ({ request, headers, query }) => getHandler("approvals.list")({ request, headers, query }),
      {
        query: approvalsListQuerySchema,
        response: withErrors(200, approvalsListResponseSchema),
      },
    )
    .get(
      "/approvals/decided",
      ({ request, headers, query }) => getHandler("approvals.decided")({ request, headers, query }),
      {
        query: approvalsListQuerySchema,
        response: withErrors(200, approvalsDecidedResponseSchema),
      },
    )
    .post(
      "/request-items/:id/decision",
      ({ request, headers, params, body }) =>
        getHandler("requestItems.decision")({ request, headers, params, body }),
      {
        params: requestItemIdParamsSchema,
        body: itemDecisionBodySchema,
        response: withErrors(200, itemDecisionResponseSchema),
      },
    )
    .get(
      "/recertification/tasks",
      ({ request, headers, query }) =>
        getHandler("recertificationTasks.list")({ request, headers, query }),
      {
        query: recertificationTasksQuerySchema,
        response: withErrors(200, recertificationTasksResponseSchema),
      },
    )
    .post(
      "/recertification/items/:id/decide",
      ({ request, headers, params, body }) =>
        getHandler("recertificationItems.decide")({ request, headers, params, body }),
      {
        params: recertificationItemIdParamsSchema,
        body: decideRecertificationItemBodySchema,
        response: withErrors(200, decideRecertificationItemResponseSchema),
      },
    )
    .get(
      "/recertification/campaigns",
      ({ request, headers, query }) =>
        getHandler("recertificationCampaigns.list")({ request, headers, query }),
      {
        query: recertificationCampaignsQuerySchema,
        response: withErrors(200, recertificationCampaignsResponseSchema),
      },
    )
    .post(
      "/recertification/campaigns",
      async ({ request, headers, body, status }) =>
        status(
          201,
          await getHandler("recertificationCampaigns.create")({ request, headers, body }),
        ),
      {
        body: createRecertificationCampaignBodySchema,
        response: withErrors(201, recertificationCampaignSchema),
      },
    )
    .post(
      "/recertification/campaigns/:id/cancel",
      ({ request, headers, params }) =>
        getHandler("recertificationCampaigns.cancel")({ request, headers, params }),
      {
        params: recertificationCampaignIdParamsSchema,
        response: withErrors(200, recertificationCampaignSchema),
      },
    )
    .get(
      "/grants/mine",
      ({ request, headers, query }) => getHandler("grants.mine")({ request, headers, query }),
      {
        query: grantsMineQuerySchema,
        response: withErrors(200, grantsMineResponseSchema),
      },
    )
    .post(
      "/grants/:id/revoke",
      ({ request, headers, params, body }) =>
        getHandler("grants.revoke")({ request, headers, params, body }),
      {
        params: grantIdParamsSchema,
        body: revokeGrantBodySchema,
        response: withErrors(200, revokeGrantResponseSchema),
      },
    )
    .get(
      "/bundle-grants/mine",
      ({ request, headers, query }) => getHandler("bundleGrants.mine")({ request, headers, query }),
      {
        query: bundleGrantsMineQuerySchema,
        response: withErrors(200, bundleGrantsMineResponseSchema),
      },
    )
    .get(
      "/bundle-grants/:id",
      ({ request, headers, params }) =>
        getHandler("bundleGrants.get")({ request, headers, params }),
      { params: bundleParamsSchema, response: withErrors(200, bundleGrantSchema) },
    )
    .post(
      "/bundle-grants/:id/extend",
      async ({ request, headers, params, body, status }) =>
        status(201, await getHandler("bundleGrants.extend")({ request, headers, params, body })),
      {
        params: bundleParamsSchema,
        body: extendBundleGrantBodySchema,
        response: withErrors(201, requestDetailSchema),
      },
    )
    .post(
      "/bundle-grants/:id/revoke",
      ({ request, headers, params, body }) =>
        getHandler("bundleGrants.revoke")({ request, headers, params, body }),
      {
        params: bundleParamsSchema,
        body: revokeBundleGrantBodySchema,
        response: withErrors(200, bundleGrantSummarySchema),
      },
    )
    .post(
      "/grants/:id/level",
      async ({ request, headers, params, body, status }) =>
        status(201, await getHandler("grants.changeLevel")({ request, headers, params, body })),
      {
        params: grantIdParamsSchema,
        body: changeGrantLevelBodySchema,
        response: withErrors(201, requestDetailSchema),
      },
    )
    .post(
      "/grants/:id/extend",
      async ({ request, headers, params, body, status }) =>
        status(201, await getHandler("grants.extend")({ request, headers, params, body })),
      {
        params: grantIdParamsSchema,
        body: extendGrantBodySchema,
        response: withErrors(201, requestDetailSchema),
      },
    )
    .post(
      "/grants/:id/retry",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("grants.retry")({ request, headers, params })),
      {
        params: grantIdParamsSchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/grants/:id/close",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("grants.close")({ request, headers, params })),
      {
        params: grantIdParamsSchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/grants/:id/vpn-profile",
      async ({ request, headers, params, body, status }) =>
        status(202, await getHandler("vpn.sendProfile")({ request, headers, params, body })),
      {
        params: grantIdParamsSchema,
        parse: [
          async ({ request }) => {
            const text = await request.text();
            if (text === "") return {};
            const body: unknown = JSON.parse(text);
            return body;
          },
          "json",
        ],
        body: sendVpnProfileBodySchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/vpn/devices/:id/pickup",
      async ({ request, headers, params, set }) => {
        const result = await getHandler("vpn.pickupProfile")({ request, headers, params });
        set.headers["cache-control"] = "no-store";
        return result;
      },
      { params: grantIdParamsSchema, response: withErrors(200, vpnProfilePickupResponseSchema) },
    )
    .get(
      "/grants/:id/devices",
      ({ request, headers, params }) =>
        getHandler("vpn.grantDevices")({ request, headers, params }),
      { params: grantIdParamsSchema, response: withErrors(200, vpnGrantDevicesResponseSchema) },
    )
    .get(
      "/people/:id/vpn-devices",
      ({ request, headers, params }) =>
        getHandler("vpn.personDevices")({ request, headers, params }),
      { params: personIdParamsSchema, response: withErrors(200, vpnDevicesResponseSchema) },
    )
    .delete(
      "/vpn/devices/:id",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("vpn.revokeDevice")({ request, headers, params })),
      { params: grantIdParamsSchema, response: withErrors(202, taskAcceptedSchema) },
    )
    .post(
      "/grants/:id/database-password",
      async ({ request, headers, params, body, status }) =>
        status(202, await getHandler("databasePassword.order")({ request, headers, params, body })),
      {
        params: grantIdParamsSchema,
        body: databasePasswordOrderBodySchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/database-passwords/:id/pickup",
      async ({ request, headers, params, set }) => {
        const result = await getHandler("databasePassword.pickup")({ request, headers, params });
        set.headers["cache-control"] = "no-store";
        return result;
      },
      {
        params: grantIdParamsSchema,
        response: withErrors(200, databasePasswordPickupResponseSchema),
      },
    )
    .post(
      "/grants/:id/credential",
      async ({ request, headers, params, body, status }) =>
        status(
          202,
          await getHandler("serviceCredentials.issue")({ request, headers, params, body }),
        ),
      {
        params: grantIdParamsSchema,
        body: issueServiceCredentialBodySchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/service-credentials/:id/pickup",
      async ({ request, headers, params, set }) => {
        const result = await getHandler("serviceCredentials.pickup")({ request, headers, params });
        set.headers["cache-control"] = "no-store";
        return result;
      },
      {
        params: serviceCredentialParamsSchema,
        response: withErrors(200, serviceCredentialPickupResponseSchema),
      },
    )
    .get(
      "/grants/:id/credentials",
      ({ request, headers, params }) =>
        getHandler("serviceCredentials.list")({ request, headers, params }),
      {
        params: grantIdParamsSchema,
        response: withErrors(200, grantServiceCredentialsResponseSchema),
      },
    )
    .get(
      "/people",
      ({ request, headers, query }) => getHandler("people.list")({ request, headers, query }),
      {
        query: peopleListQuerySchema,
        response: withErrors(200, peopleListResponseSchema),
      },
    )
    .get(
      "/people/duplicates",
      ({ request, headers }) => getHandler("people.duplicates")({ request, headers }),
      {
        response: withErrors(200, peopleDuplicatesResponseSchema),
      },
    )
    .patch(
      "/admin/people/:id",
      ({ request, headers, params, body }) =>
        getHandler("adminPeople.update")({ request, headers, params, body }),
      {
        params: personIdParamsSchema,
        body: updatePersonBodySchema,
        response: withErrors(200, personDirectoryItemSchema),
      },
    )
    .get(
      "/people/:id",
      ({ request, headers, params }) => getHandler("people.get")({ request, headers, params }),
      {
        params: personIdParamsSchema,
        response: withErrors(200, personCardSchema),
      },
    )
    .get(
      "/people/:id/sign-in-methods",
      ({ request, headers, params }) =>
        getHandler("people.signInMethods")({ request, headers, params }),
      {
        params: personIdParamsSchema,
        response: withErrors(200, signInMethodsResponseSchema),
      },
    )
    .delete(
      "/people/:id/sign-in-methods/:accountId",
      ({ request, headers, params }) =>
        getHandler("people.unlinkSignInMethod")({ request, headers, params }),
      {
        params: personSignInMethodParamsSchema,
        response: withErrors(200, signInMethodUnlinkResponseSchema),
      },
    )
    .post(
      "/onboarding",
      async ({ request, headers, body, status }) =>
        status(201, await getHandler("onboarding.create")({ request, headers, body })),
      {
        body: onboardingCreateBodySchema,
        response: withErrors(201, requestDetailSchema),
      },
    )
    .get(
      "/onboarding/check",
      ({ request, headers, query }) => getHandler("onboarding.check")({ request, headers, query }),
      {
        query: onboardingCheckQuerySchema,
        response: withErrors(200, onboardingCheckResponseSchema),
      },
    )
    .post(
      "/onboarding/:requestId/retry-account",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("onboarding.retryAccount")({ request, headers, params })),
      {
        params: onboardingRetryParamsSchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/people/:id/reactivate",
      ({ request, headers, params }) =>
        getHandler("people.reactivate")({ request, headers, params }),
      { params: personIdParamsSchema, response: withErrors(200, reactivatePersonResponseSchema) },
    )
    .get(
      "/people/:id/merge-preview",
      ({ request, headers, params, query }) =>
        getHandler("people.mergePreview")({ request, headers, params, query }),
      {
        params: personIdParamsSchema,
        query: personMergePreviewQuerySchema,
        response: withErrors(200, personMergePreviewResponseSchema),
      },
    )
    .post(
      "/people/:id/merge",
      ({ request, headers, params, body }) =>
        getHandler("people.merge")({ request, headers, params, body }),
      {
        params: personIdParamsSchema,
        body: personMergeBodySchema,
        response: withErrors(200, personMergePreviewResponseSchema),
      },
    )
    .post(
      "/people/:id/resend-invite",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("people.resendInvite")({ request, headers, params })),
      {
        params: personIdParamsSchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/people/:id/offboard",
      async ({ request, headers, params, body, status }) => {
        const result = await getHandler("people.offboard")({ request, headers, params, body });
        return "kind" in result ? status(201, result) : status(202, result);
      },
      {
        params: personIdParamsSchema,
        body: offboardBodySchema,
        response: {
          ...errorOnlyResponses,
          201: requestDetailSchema,
          202: offboardingPlanSchema,
        },
      },
    )
    .post(
      "/people/:id/offboard/approve",
      ({ request, headers, params, body }) =>
        getHandler("people.offboardApprove")({ request, headers, params, body }),
      {
        params: personIdParamsSchema,
        body: offboardApproveBodySchema,
        response: withErrors(200, offboardingPlanSchema),
      },
    )
    .post(
      "/people/:id/offboard/reject",
      ({ request, headers, params, body }) =>
        getHandler("people.offboardReject")({ request, headers, params, body }),
      {
        params: personIdParamsSchema,
        body: offboardDecisionBodySchema,
        response: withErrors(200, offboardingPlanSchema),
      },
    )
    .post(
      "/people/:id/offboard/cancel",
      ({ request, headers, params, body }) =>
        getHandler("people.offboardCancel")({ request, headers, params, body }),
      {
        params: personIdParamsSchema,
        body: offboardDecisionBodySchema,
        response: withErrors(200, offboardingPlanSchema),
      },
    )
    .post(
      "/people/:id/offboard/reschedule",
      ({ request, headers, params, body }) =>
        getHandler("people.offboardReschedule")({ request, headers, params, body }),
      {
        params: personIdParamsSchema,
        body: offboardRescheduleBodySchema,
        response: withErrors(200, offboardingPlanSchema),
      },
    )
    .post(
      "/people/:id/offboard/retry",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("people.offboardRetry")({ request, headers, params })),
      {
        params: personIdParamsSchema,
        response: withErrors(202, offboardRetryResponseSchema),
      },
    )
    .get(
      "/admin/agent-credentials",
      ({ request, headers, query }) =>
        getHandler("adminAgentCredentials.list")({ request, headers, query }),
      {
        query: adminAgentCredentialsListQuerySchema,
        response: withErrors(200, adminAgentCredentialsListResponseSchema),
      },
    )
    .delete(
      "/admin/agent-credentials/:id",
      ({ request, headers, params }) =>
        getHandler("adminAgentCredentials.revoke")({ request, headers, params }),
      {
        params: agentCredentialParamsSchema,
        response: withErrors(200, revokeAgentCredentialResponseSchema),
      },
    )
    .get(
      "/admin/service-identities",
      ({ request, headers, query }) =>
        getHandler("adminServiceIdentities.list")({ request, headers, query }),
      {
        query: adminServiceIdentitiesListQuerySchema,
        response: withErrors(200, adminServiceIdentitiesListResponseSchema),
      },
    )
    .put(
      "/admin/service-identities/:id/owner",
      ({ request, headers, params, body }) =>
        getHandler("adminServiceIdentities.setOwner")({ request, headers, params, body }),
      {
        params: serviceIdentityParamsSchema,
        body: setServiceIdentityOwnerBodySchema,
        response: withErrors(200, serviceIdentitySchema),
      },
    )
    .post(
      "/admin/service-identities/:id/retire",
      async ({ request, headers, params, body, status }) =>
        status(
          201,
          await getHandler("adminServiceIdentities.retire")({ request, headers, params, body }),
        ),
      {
        params: serviceIdentityParamsSchema,
        body: retireServiceIdentityBodySchema,
        response: withErrors(201, requestDetailSchema),
      },
    )
    .get(
      "/admin/users",
      ({ request, headers, query }) => getHandler("adminUsers.list")({ request, headers, query }),
      {
        query: adminUsersListQuerySchema,
        response: withErrors(200, adminUsersListResponseSchema),
      },
    )
    .get(
      "/admin/users/:id/sessions",
      ({ request, headers, params }) =>
        getHandler("adminUsers.sessions")({ request, headers, params }),
      {
        params: adminUserIdParamsSchema,
        response: withErrors(200, userSessionsResponseSchema),
      },
    )
    .post(
      "/admin/users/:id/grant-admin",
      ({ request, headers, params }) =>
        getHandler("adminUsers.grantAdmin")({ request, headers, params }),
      {
        params: adminUserIdParamsSchema,
        response: withErrors(200, adminUserSchema),
      },
    )
    .post(
      "/admin/users/:id/revoke-admin",
      ({ request, headers, params }) =>
        getHandler("adminUsers.revokeAdmin")({ request, headers, params }),
      {
        params: adminUserIdParamsSchema,
        response: withErrors(200, adminUserSchema),
      },
    )
    .post(
      "/admin/users/:id/ban",
      ({ request, headers, params, body }) =>
        getHandler("adminUsers.ban")({ request, headers, params, body }),
      {
        params: adminUserIdParamsSchema,
        body: banUserBodySchema,
        response: withErrors(200, adminUserSchema),
      },
    )
    .post(
      "/admin/users/:id/unban",
      ({ request, headers, params, body }) =>
        getHandler("adminUsers.unban")({ request, headers, params, body }),
      {
        params: adminUserIdParamsSchema,
        body: unbanUserBodySchema,
        response: withErrors(200, adminUserSchema),
      },
    )
    .post(
      "/admin/users/:id/sessions/revoke",
      ({ request, headers, params }) =>
        getHandler("adminUsers.revokeSessions")({ request, headers, params }),
      {
        params: adminUserIdParamsSchema,
        response: withErrors(200, revokeSessionsResponseSchema),
      },
    )
    .get(
      "/admin/systems",
      ({ request, headers }) => getHandler("adminSystems.list")({ request, headers }),
      {
        response: withErrors(200, adminSystemsListResponseSchema),
      },
    )
    .post(
      "/admin/systems/:code/refresh",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("adminSystems.refresh")({ request, headers, params })),
      {
        params: systemCodeParamsSchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/admin/systems/:code/check",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("adminSystems.check")({ request, headers, params })),
      {
        params: systemCodeParamsSchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .get(
      "/admin/systems/:code/objects",
      ({ request, headers, params, query }) =>
        getHandler("adminSystems.objects")({ request, headers, params, query }),
      {
        params: systemCodeParamsSchema,
        query: systemObjectsQuerySchema,
        response: withErrors(200, systemObjectsResponseSchema),
      },
    )
    .get(
      "/admin/governance",
      ({ request, headers }) => getHandler("governance.list")({ request, headers }),
      { response: withErrors(200, governanceListSchema) },
    )
    .post(
      "/admin/governance/:id/approve",
      ({ request, headers, params, body }) =>
        getHandler("governance.approve")({ request, headers, params, body }),
      {
        params: governanceParamsSchema,
        body: governanceDecisionSchema,
        response: withErrors(200, governanceRequestSchema),
      },
    )
    .post(
      "/admin/governance/:id/reject",
      ({ request, headers, params, body }) =>
        getHandler("governance.reject")({ request, headers, params, body }),
      {
        params: governanceParamsSchema,
        body: governanceDecisionSchema,
        response: withErrors(200, governanceRequestSchema),
      },
    )
    .post(
      "/admin/governance/:id/cancel",
      ({ request, headers, params, body }) =>
        getHandler("governance.cancel")({ request, headers, params, body }),
      {
        params: governanceParamsSchema,
        body: governanceDecisionSchema,
        response: withErrors(200, governanceRequestSchema),
      },
    )
    .get(
      "/admin/panel-systems",
      ({ request, headers }) => getHandler("adminPanelSystems.list")({ request, headers }),
      { response: withErrors(200, panelSystemsListResponseSchema) },
    )
    .post(
      "/admin/panel-systems",
      async ({ request, headers, body, status }) =>
        status(201, await getHandler("adminPanelSystems.create")({ request, headers, body })),
      { body: createPanelSystemBodySchema, response: withErrors(201, panelSystemSchema) },
    )
    .get(
      "/admin/panel-systems/:id",
      ({ request, headers, params }) =>
        getHandler("adminPanelSystems.get")({ request, headers, params }),
      { params: panelSystemIdParamsSchema, response: withErrors(200, panelSystemSchema) },
    )
    .patch(
      "/admin/panel-systems/:id",
      ({ request, headers, params, body }) =>
        getHandler("adminPanelSystems.update")({ request, headers, params, body }),
      {
        params: panelSystemIdParamsSchema,
        body: updatePanelSystemBodySchema,
        response: withErrors(200, z.union([panelSystemSchema, governancePendingSchema])),
      },
    )
    .post(
      "/admin/panel-systems/:id/check",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("adminPanelSystems.check")({ request, headers, params })),
      { params: panelSystemIdParamsSchema, response: withErrors(202, taskAcceptedSchema) },
    )
    .post(
      "/admin/panel-systems/:id/enable",
      ({ request, headers, params }) =>
        getHandler("adminPanelSystems.enable")({ request, headers, params }),
      { params: panelSystemIdParamsSchema, response: withErrors(200, panelSystemSchema) },
    )
    .post(
      "/admin/panel-systems/:id/disable",
      ({ request, headers, params }) =>
        getHandler("adminPanelSystems.disable")({ request, headers, params }),
      { params: panelSystemIdParamsSchema, response: withErrors(200, panelSystemSchema) },
    )
    .get(
      "/admin/people/import/preview",
      ({ request, headers, query }) =>
        getHandler("peopleImport.preview")({ request, headers, query }),
      {
        query: peopleImportPreviewQuerySchema,
        response: withErrors(200, peopleImportPreviewResponseSchema),
      },
    )
    .post(
      "/admin/people/import/apply",
      ({ request, headers, body }) => getHandler("peopleImport.apply")({ request, headers, body }),
      {
        body: peopleImportApplyBodySchema,
        response: withErrors(200, peopleImportApplyResponseSchema),
      },
    )
    .get(
      "/admin/catalog/import/preview",
      ({ request, headers, query }) =>
        getHandler("import.groupsPreview")({ request, headers, query }),
      {
        query: importGroupsPreviewQuerySchema,
        response: withErrors(200, importGroupsPreviewResponseSchema),
      },
    )
    .post(
      "/admin/catalog/import/apply",
      ({ request, headers, body }) => getHandler("import.groupsApply")({ request, headers, body }),
      {
        body: importGroupsApplyBodySchema,
        response: withErrors(200, importGroupsApplyResponseSchema),
      },
    )
    .get(
      "/admin/catalog/import/members/preview",
      ({ request, headers, query }) =>
        getHandler("import.membersPreview")({ request, headers, query }),
      {
        query: importMembersPreviewQuerySchema,
        response: withErrors(200, importMembersPreviewResponseSchema),
      },
    )
    .post(
      "/admin/catalog/import/members/apply",
      ({ request, headers, query, body }) =>
        getHandler("import.membersApply")({ request, headers, query, body }),
      {
        query: importMembersApplyQuerySchema,
        body: importMembersApplyBodySchema,
        response: withErrors(200, importMembersResultSchema),
      },
    )
    .get(
      "/drift",
      ({ request, headers, query }) => getHandler("drift.list")({ request, headers, query }),
      {
        query: driftListQuerySchema,
        response: withErrors(200, driftListResponseSchema),
      },
    )
    .get(
      "/reconcile/runs",
      ({ request, headers, query }) => getHandler("reconcile.runs")({ request, headers, query }),
      {
        query: reconcileRunsQuerySchema,
        response: withErrors(200, reconcileRunsResponseSchema),
      },
    )
    .get(
      "/reconcile/summary",
      ({ request, headers }) => getHandler("reconcile.summary")({ request, headers }),
      {
        response: withErrors(200, reconcileSummaryResponseSchema),
      },
    )
    .post(
      "/drift/:id/accept",
      ({ request, headers, params }) => getHandler("drift.accept")({ request, headers, params }),
      {
        params: driftIdParamsSchema,
        response: withErrors(200, driftAcceptResponseSchema),
      },
    )
    .post(
      "/drift/:id/enforce",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("drift.enforce")({ request, headers, params })),
      {
        params: driftIdParamsSchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/drift/accounts/:id/enforce",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("drift.enforceAccount")({ request, headers, params })),
      {
        params: externalAccountIdParamsSchema,
        response: withErrors(202, driftEnforceAccountResponseSchema),
      },
    )
    .post(
      "/drift/accounts/:id/remove-all-access",
      async ({ request, headers, params, status }) =>
        status(202, await getHandler("drift.removeAccountAccess")({ request, headers, params })),
      {
        params: externalAccountIdParamsSchema,
        response: withErrors(202, taskAcceptedSchema),
      },
    )
    .post(
      "/external-accounts/:id/link",
      ({ request, headers, params, body }) =>
        getHandler("externalAccounts.link")({ request, headers, params, body }),
      {
        params: externalAccountIdParamsSchema,
        body: linkExternalAccountBodySchema,
        response: withErrors(200, externalAccountSchema),
      },
    )
    .get(
      "/admin/external-accounts",
      ({ request, headers, query }) =>
        getHandler("adminExternalAccounts.lookup")({ request, headers, query }),
      {
        query: externalAccountLookupQuerySchema,
        response: withErrors(200, externalAccountLookupResponseSchema),
      },
    )
    .post(
      "/admin/external-accounts/:id/link",
      ({ request, headers, params, body }) =>
        getHandler("adminExternalAccounts.link")({ request, headers, params, body }),
      {
        params: externalAccountIdParamsSchema,
        body: linkExternalAccountBodySchema,
        response: withErrors(200, accountLinkResponseSchema),
      },
    )
    .delete(
      "/admin/external-accounts/:id/link",
      ({ request, headers, params, query }) =>
        getHandler("adminExternalAccounts.unlink")({ request, headers, params, query }),
      {
        params: externalAccountIdParamsSchema,
        query: unlinkExternalAccountQuerySchema,
        response: withErrors(200, accountLinkResponseSchema),
      },
    )
    .get(
      "/settings/effective",
      ({ request, headers }) => getHandler("settings.effective")({ request, headers }),
      {
        response: withErrors(200, effectiveSettingsResponseSchema),
      },
    )
    .get(
      "/admin/settings",
      ({ request, headers }) => getHandler("adminSettings.get")({ request, headers }),
      {
        response: withErrors(200, adminSettingsResponseSchema),
      },
    )
    .put(
      "/admin/settings",
      ({ request, headers, body }) =>
        getHandler("adminSettings.update")({ request, headers, body }),
      {
        body: updateAdminSettingsBodySchema,
        response: withErrors(200, updateAdminSettingsResponseSchema),
      },
    )
    .get(
      "/admin/hierarchy",
      ({ request, headers }) => getHandler("hierarchy.get")({ request, headers }),
      { response: withErrors(200, hierarchyResponseSchema) },
    )
    .put(
      "/admin/hierarchy",
      ({ request, headers, body }) => getHandler("hierarchy.update")({ request, headers, body }),
      { body: updateHierarchyBodySchema, response: withErrors(200, hierarchyResponseSchema) },
    )
    .post(
      "/admin/hierarchy/preview",
      ({ request, headers, body }) => getHandler("hierarchy.preview")({ request, headers, body }),
      { body: hierarchyPatchSchema, response: withErrors(200, hierarchyPreviewResponseSchema) },
    )
    .get("/admin/setup", ({ request, headers }) => getHandler("setup.get")({ request, headers }), {
      response: withErrors(200, setupStateResponseSchema),
    })
    .post(
      "/admin/setup/complete",
      ({ request, headers }) => getHandler("setup.complete")({ request, headers }),
      {
        response: withErrors(200, completeSetupResponseSchema),
      },
    )
    .get(
      "/audit",
      ({ request, headers, query }) => getHandler("audit.list")({ request, headers, query }),
      {
        query: auditListQuerySchema,
        response: withErrors(200, auditListResponseSchema),
      },
    )
    .get(
      "/metrics/report",
      async ({ request, headers, query }) => {
        const result = await getHandler("metrics.report")({ request, headers, query });
        if (result instanceof Response) {
          // Elysia passes Response through at runtime while schema keeps JSON typing for OpenAPI and Eden.
          return result as never;
        }
        return result;
      },
      {
        query: metricsReportQuerySchema,
        response: withErrors(200, metricsReportResponseSchema),
      },
    );
}

export function createApp(handlers: ContractHandlers) {
  return registerRoutes((key) => handlers[key]);
}

export type App = ReturnType<typeof createApp>;

function createSchemaApp() {
  return registerRoutes(() => {
    throw new Error("Contract schema inspection cannot run route handlers");
  });
}

export function getContractRoutes() {
  return createSchemaApp().routes;
}

export interface OpenApiDocument {
  openapi: string;
  info: {
    title: string;
    version: string;
  };
  paths: ReturnType<typeof toOpenAPISchema>["paths"];
  components: {
    schemas: Record<string, unknown>;
  };
}

export function generateOpenApiDocument(): OpenApiDocument {
  const app = createSchemaApp();
  const generated = toOpenAPISchema(app, undefined, undefined, {
    zod: (schema: z.ZodType) => z.toJSONSchema(schema, { unrepresentable: "any" }),
  });
  const vpnProfileBody = generated.paths["/api/grants/{id}/vpn-profile"]?.post?.requestBody;
  // The generator marks optional body schemas as required.
  if (vpnProfileBody && "content" in vpnProfileBody) vpnProfileBody.required = false;
  const pickup = generated.paths["/api/vpn/devices/{id}/pickup"]?.post?.responses?.[200];
  if (pickup && "description" in pickup) {
    pickup.headers = { "Cache-Control": { schema: { type: "string", enum: ["no-store"] } } };
  }
  const credentialPickup =
    generated.paths["/api/service-credentials/{id}/pickup"]?.post?.responses?.[200];
  if (credentialPickup && "description" in credentialPickup) {
    credentialPickup.headers = {
      "Cache-Control": { schema: { type: "string", enum: ["no-store"] } },
    };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "dopusk API",
      version: "0.0.0",
    },
    paths: generated.paths,
    components: {
      schemas: generated.components.schemas as Record<string, unknown>,
    },
  };
}
