export {
  createPostgresConnector,
  isPasswordAccountConnector,
  isPasswordIssuanceConnector,
  isPasswordRecoveryConnector,
  type PasswordAccountConnector,
  type PasswordIssuanceConnector,
  type PasswordRecoveryConnector,
  type PasswordRecoveryQueryClient,
  type PostgresConnectorOptions,
} from "./connector";
export { POSTGRES_CONNECTOR_TYPE } from "./schema";
