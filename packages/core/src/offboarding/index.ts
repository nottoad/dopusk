export {
  type AccountDirectRoleRemoval,
  type DirectRoleRemovalConnector,
  extractOffboardingDirectRoleResult,
  type OffboardingDirectRoleSummary,
  type OffboardingRemainingDirectRole,
  supportsDirectRoleRemoval,
  supportsTargetedDirectRoleRemoval,
  type TargetedDirectRoleRemovalConnector,
} from "./direct-roles";
export { executeMcpOffboarding } from "./execute";
export {
  buildMembershipRevokeRef,
  extractOffboardingMembershipResult,
  filterInScopeSnapshotMemberships,
  isSnapshotMembershipInScope,
  loadAccountSnapshotMemberships,
  mergeRemovedMemberships,
  type OffboardingMembershipSummary,
  type OffboardingRemainingMembership,
  type RemoveAccountSnapshotMembershipsInput,
  type RemoveAccountSnapshotMembershipsResult,
  removeAccountSnapshotMemberships,
  type SnapshotAccountMembership,
} from "./memberships";
export {
  approveOffboarding,
  cancelOffboarding,
  executeScheduledOffboarding,
  loadOpenOffboardingPlan,
  type OffboardingSweepResult,
  type OffboardPlanOptions,
  rejectOffboarding,
  requestOffboarding,
  rescheduleOffboarding,
  runOffboardingSweep,
  type ScheduledOffboardingOutcome,
} from "./plan";
export {
  normalizeOffboardPlanInput,
  type OffboardPlanContext,
  type OffboardPlanInput,
  type OffboardPreviewOptions,
  previewOffboarding,
} from "./preview";
export {
  DISABLE_ACCOUNT_PRIORITY,
  loadOffboardingProgress,
  type OffboardingNotifier,
  type OffboardOptions,
  offboardPerson,
  recalculateOffboardingStatus,
  retryOffboarding,
  retryRequestOffboarding,
} from "./service";
