import type { z } from "zod";
import type { ConnectorErrorReason } from "./error";

export type ConnectorCapability =
  | "ensureAccount"
  | "disableAccount"
  | "enableAccount"
  | "ensureEntitlement"
  | "devices"
  | "credentials";

// Canonical identifier of an external object; `entitlement.external_ref` of every connector has it.
export interface ExternalRef {
  readonly object: string;
}

export interface ObjectDiff {
  readonly expectedRoles: readonly string[];
  readonly missing: readonly string[];
  readonly extra: readonly string[];
}

export interface ConnectorSchema<TRef extends ExternalRef = ExternalRef> {
  readonly type: string;
  readonly capabilities: readonly ConnectorCapability[];
  readonly externalRef: z.ZodType<TRef>;
  // Ordered from least to most privileged. Objects without levels return null.
  levels?(object: string): readonly string[] | null;
  // Canonical ancestor IDs, nearest first.
  ancestors?(object: string): readonly string[];
  // With no object, reports whether an explicit object scope is configured.
  inScope?(connection: Readonly<Record<string, unknown>> | undefined, object?: string): boolean;
  importLoginAllowed?(
    connection: Readonly<Record<string, unknown>> | undefined,
    login: string | null,
  ): boolean;
  // Role keys are snapshot external IDs. Missing group attributes are passed as undefined.
  diffObject?(ref: TRef, attrs: ExternalObject["attrs"] | undefined): ObjectDiff;
  readonly accountDirectory?: "external" | "derived";
  readonly credentialLabel?: string;
  readonly credentialName?: string;
  readonly credentialExpires?: boolean;
  readonly supportsCredentialExpiryLookup?: boolean;
  readonly supportsGroupImport?: boolean;
  groupImportExcluded?(object: string): boolean;
  readonly requiresDirectMembershipForEnforce?: boolean;
  readonly groupImportRequiresAccessLevel?: boolean;
  readonly materializeImportedGrants?: boolean;
  readonly memberImportRequiresLoginRole?: boolean;
  readonly membershipProtectedAccounts?: readonly string[];
  // An account is named by the IAM subject ID of the person, never by the login.
  readonly namesAccountsByIamSubject?: boolean;
  // That account is named by the ID of the federated user dopusk adds by NameID.
  readonly iamSubjectFromFederation?: boolean;
  readonly connectionSchema?: z.ZodType;
  readonly secretKeys?: readonly string[];
  readonly optionalSecretKeys?: readonly string[];
  namingPath?(object: string): string | null;
}

export interface ConnectorAccount {
  readonly externalId: string;
  readonly login?: string;
  // Caller already resolved the exact ID; the connector must not fall back to another lookup, nor
  // create an account in its place.
  readonly exactIdOnly?: true;
  // Every ID the account was stored under before, so protectedAccounts still matches them.
  readonly previousExternalIds?: readonly string[];
}

export interface ConnectorPerson {
  readonly login: string;
  readonly email?: string;
  readonly fullName: string;
  readonly externUid?: string;
  readonly iamSubjectId?: string;
}

// Closed lists: docs/WRITING.md, section 4.4.
const CONNECTION_CHECK_PERMISSIONS = [
  "authentication",
  "api",
  "admin_mode",
  "admin",
  "realm_view",
  "groups_view",
  "groups_view_members",
  "groups_manage_memberships",
  "roles_view",
  "roles_bind",
  "clients_view",
  "users_view",
  "delegated_admin",
  "postgres_create_role",
  "postgres_signal_backend",
  "postgres_sql_role_management",
  "postgres_group_role",
  "postgres_role_admin_option",
  "postgres_role_isolation",
  "policy_view",
  "policy_manage",
  "users_manage",
  "users_map_roles",
] as const;
export type ConnectionCheckPermission = (typeof CONNECTION_CHECK_PERMISSIONS)[number];

const CONNECTION_CHECK_WARNINGS = [
  "server_error",
  "response_forbidden",
  "unexpected_response",
  "credentials_rejected",
  "no_response",
  "realm_not_found",
  "version_unsupported",
  "fine_grained_permissions_disabled",
  "admin_permissions_disabled",
  "token_details_unavailable",
  "delegated_admin_unsafe",
  "nested_groups",
  "permissions_excessive",
  "level_roles_missing",
  "postgres_provider_connector_required",
  "postgres_role_writable",
  "policy_read_only",
  "policy_externally_managed",
  "policy_group_missing",
  "vpn_endpoint_missing",
  "vpn_endpoint_read_only",
  "vpn_revocation_dir_missing",
  "vpn_management_unavailable",
  "vpn_agent_version_mismatch",
] as const;
export type ConnectionCheckWarning = (typeof CONNECTION_CHECK_WARNINGS)[number];

export type ConnectionCheck = {
  readonly version?: string;
  readonly warnings: readonly ConnectionCheckWarning[];
  readonly credentialExpiresAt?: Date;
} & (
  | {
      readonly reachable: true;
      readonly missingPermissions: readonly never[];
      readonly error?: never;
    }
  | {
      readonly reachable: boolean;
      readonly missingPermissions: readonly ConnectionCheckPermission[];
      readonly error: { readonly code: "system_denied" | "system_unavailable" };
      readonly credentialsRejected?: true;
    }
);

type ExternalObjectKind = "group" | "role" | "account";

export interface ExternalObject {
  readonly kind: ExternalObjectKind;
  // For a group this is the value `external_ref.object` takes; `listMembers` accepts it.
  readonly externalId: string;
  readonly name: string;
  readonly attrs: Readonly<Record<string, unknown>>;
}

export interface ExternalMember {
  readonly account: ConnectorAccount;
  // Level describes direct membership. Invitations may carry a pending state.
  readonly attrs: Readonly<Record<string, unknown> & { level?: string; state?: "pending" }>;
}

// A connector that heeds the signal sends nothing more once it aborts and fails with a retryable
// error.
interface ConnectorCallOptions {
  readonly signal?: AbortSignal;
}

// What an account is ensured for: a connector that would refuse the access to it creates nothing.
interface EnsureAccountOptions extends ConnectorCallOptions {
  readonly ref?: ExternalRef;
  readonly account?: ConnectorAccount;
}

export interface GrantOptions extends ConnectorCallOptions {
  readonly expiresAt?: Date;
  readonly level?: string;
  readonly devices?: readonly (
    | {
        readonly id: string;
        readonly protocol: "wireguard" | "amneziawg";
        readonly publicKey: string;
        readonly address: string;
        readonly presharedKey?: string;
        // Keep the installed peer while its browser profile is being issued.
        readonly reserved?: true;
      }
    | {
        readonly id: string;
        readonly protocol: "openvpn";
        readonly publicKey?: string;
        readonly certificate?: {
          readonly serial: string;
          readonly notAfter: Date;
          readonly commonName?: string;
        };
      }
  )[];
}

// `resolvedAccount` names the account a `grant` reached when the requested ID no longer exists.
// `accountMissing` tells an account the system no longer has from one that lacks the access.
export type MutationResult =
  | {
      readonly result: "changed";
      readonly details?: Readonly<Record<string, unknown>>;
      readonly resolvedAccount?: ConnectorAccount;
    }
  | {
      readonly result: "already";
      readonly resolvedAccount?: ConnectorAccount;
      readonly accountMissing?: true;
    };

export interface DirectRoleRemovalRemaining {
  readonly role: string;
  readonly reason: ConnectorErrorReason;
}

export interface DirectRoleRemovalResult {
  readonly removedDirectRoles: readonly string[];
  readonly remainingDirectRoles: readonly DirectRoleRemovalRemaining[];
  readonly hasRetryableFailure: boolean;
}

export interface TargetedDirectRoleRemovalResult extends DirectRoleRemovalResult {
  readonly result: "changed" | "already";
}

export interface AccountResult {
  readonly result: "changed" | "already";
  readonly account: ConnectorAccount;
  // `already` only: the account still awaits the password setup its invitation asks for.
  readonly passwordSetupPending?: boolean;
}

export interface FederatedUserResult {
  readonly result: "changed" | "already";
  readonly subjectId: string;
}

export interface CreateServiceAccountOptions {
  readonly name: string;
  readonly description?: string;
  readonly level?: string;
  readonly scopes?: readonly string[];
  readonly expiresAt?: Date;
}

export interface ServiceAccountResult {
  readonly result: "changed" | "already";
  readonly account: ConnectorAccount;
  readonly credentialId: string;
  readonly expiresAt: Date;
}

export interface RotateCredentialOptions {
  readonly expiresAt?: Date;
  readonly credentialId?: string;
}

export interface RotatedCredentialResult {
  readonly credentialId: string;
  readonly expiresAt: Date;
  readonly secret: string;
}

export interface Connector<TRef extends ExternalRef = ExternalRef> {
  describe(): ConnectorSchema<TRef>;
  check(): Promise<ConnectionCheck>;
  listObjects(): Promise<readonly ExternalObject[]>;
  listMembers(object: string): Promise<readonly ExternalMember[]>;
  grant(account: ConnectorAccount, ref: TRef, options?: GrantOptions): Promise<MutationResult>;
  revoke(
    account: ConnectorAccount,
    ref: TRef,
    options?: ConnectorCallOptions,
  ): Promise<MutationResult>;
  // Read only: the account a call for `account` would reach, by its ID or, unless `exactIdOnly` is
  // set, by the connector's own fallback. Null when there is none; an ambiguous fallback throws
  // `email_mismatch`.
  resolveAccount?(
    account: ConnectorAccount,
    options?: ConnectorCallOptions,
  ): Promise<ConnectorAccount | null>;
  ensureAccount?(person: ConnectorPerson, options?: EnsureAccountOptions): Promise<AccountResult>;
  disableAccount?(
    account: ConnectorAccount,
    options?: ConnectorCallOptions,
  ): Promise<MutationResult>;
  enableAccount?(account: ConnectorAccount): Promise<MutationResult>;
  ensureEntitlement?(ref: TRef): Promise<MutationResult>;
  createServiceAccount?(
    ref: TRef,
    options: CreateServiceAccountOptions,
  ): Promise<ServiceAccountResult>;
  rotateCredential?(
    ref: TRef,
    account: ConnectorAccount,
    options?: RotateCredentialOptions,
  ): Promise<RotatedCredentialResult>;
  removeDirectRoles?(
    account: ConnectorAccount,
    roleKeys: readonly string[],
  ): Promise<TargetedDirectRoleRemovalResult>;
  ensureFederatedUser?(nameId: string): Promise<FederatedUserResult>;
  suspendFederatedUser?(subjectId: string): Promise<MutationResult>;
  reactivateFederatedUser?(subjectId: string): Promise<MutationResult>;
  ensureFederationNameId?(account: ConnectorAccount): Promise<MutationResult>;
}
