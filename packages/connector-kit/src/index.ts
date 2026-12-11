export type {
  AccountResult,
  ConnectionCheck,
  ConnectionCheckPermission,
  ConnectionCheckWarning,
  Connector,
  ConnectorAccount,
  ConnectorCapability,
  ConnectorPerson,
  ConnectorSchema,
  CreateServiceAccountOptions,
  DirectRoleRemovalRemaining,
  DirectRoleRemovalResult,
  ExternalMember,
  ExternalObject,
  ExternalRef,
  FederatedUserResult,
  GrantOptions,
  MutationResult,
  ObjectDiff,
  RotateCredentialOptions,
  RotatedCredentialResult,
  ServiceAccountResult,
  TargetedDirectRoleRemovalResult,
} from "./connector";
export type { ConnectorErrorDetail, ConnectorErrorReason } from "./error";
export {
  CONNECTOR_ERROR_DETAILS,
  CONNECTOR_ERROR_REASONS,
  ConnectorCredentialInactiveError,
  ConnectorError,
  ConnectorSecretRejectedError,
} from "./error";
export type {
  ConnectorContext,
  ConnectorRegistry,
} from "./registry";
export {
  createConnector,
  UnknownConnectorTypeError,
} from "./registry";
export type { ConnectorSchemaMap } from "./validation";
export {
  ConnectorValidationError,
  validateExternalRef,
} from "./validation";
