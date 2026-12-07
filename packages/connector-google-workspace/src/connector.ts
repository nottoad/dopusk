import {
  type ConnectionCheck,
  type ConnectionCheckPermission,
  type ConnectionCheckWarning,
  type Connector,
  type ConnectorAccount,
  type ConnectorContext,
  ConnectorError,
  ConnectorSecretRejectedError,
  type ExternalMember,
  type ExternalObject,
  type MutationResult,
} from "@dopusk/connector-kit";
import { GoogleDirectory, type GoogleGroup, type GoogleMember, type GoogleUser } from "./directory";
import { GoogleHttp } from "./http";
import {
  GOOGLE_WORKSPACE_CONNECTOR_SCHEMA,
  type GoogleWorkspaceConnection,
  type GoogleWorkspaceExternalRef,
  googleWorkspaceConnectionSchema,
  googleWorkspaceExternalRefSchema,
} from "./schema";
import { ServiceAccountTokens } from "./service-account";

type UserMember = Extract<GoogleMember, { type: "USER" }>;

export interface GoogleWorkspaceConnectorOptions {
  readonly fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
}

function isUserMember(member: GoogleMember): member is UserMember {
  return member.type === "USER";
}

function accountObject(user: GoogleUser): ExternalObject {
  const fullName = user.name?.fullName || user.primaryEmail;
  return {
    kind: "account",
    externalId: user.id,
    name: fullName,
    attrs: {
      login: user.primaryEmail,
      email: user.primaryEmail,
      emailVerified: true,
      fullName,
      enabled: user.suspended !== true,
      isAdmin: user.isAdmin,
      isDelegatedAdmin: user.isDelegatedAdmin,
    },
  };
}

export class GoogleWorkspaceConnector implements Connector<GoogleWorkspaceExternalRef> {
  private readonly connection: GoogleWorkspaceConnection;
  private readonly directory: GoogleDirectory;
  private readonly tokens: ServiceAccountTokens;
  private readonly protectedAccounts: ReadonlySet<string>;
  private readonly allowedGroups: ReadonlySet<string> | undefined;
  private readonly forbiddenGroups: ReadonlySet<string>;
  private readonly groupDomain: string;

  constructor(context: ConnectorContext, options: GoogleWorkspaceConnectorOptions = {}) {
    const connection = googleWorkspaceConnectionSchema.safeParse(context.connection);
    if (!connection.success) {
      throw new ConnectorError("permanent", "system_denied", "Invalid Google Workspace connection");
    }
    this.connection = connection.data;
    const http = new GoogleHttp(
      options.fetch ?? globalThis.fetch,
      options.requestTimeoutMs ?? 10_000,
      options.now ?? Date.now,
    );
    this.tokens = new ServiceAccountTokens(
      http,
      context.secrets.serviceAccountKeyEnv,
      this.connection.delegatedAdmin,
    );
    this.directory = new GoogleDirectory(http, this.tokens);
    this.protectedAccounts = new Set(
      [...(this.connection.protectedAccounts ?? []), this.connection.delegatedAdmin ?? ""]
        .filter(Boolean)
        .map((key) => key.toLowerCase()),
    );
    this.allowedGroups = this.connection.scope?.groups
      ? new Set(this.connection.scope.groups)
      : undefined;
    this.forbiddenGroups = new Set(this.connection.forbiddenGroups);
    this.groupDomain = this.connection.scope?.groupDomain ?? this.connection.domain;
  }

  describe() {
    return GOOGLE_WORKSPACE_CONNECTOR_SCHEMA;
  }

  async check(): Promise<ConnectionCheck> {
    await this.tokens.get();
    const missingPermissions: ConnectionCheckPermission[] = [];
    const warnings: ConnectionCheckWarning[] = [];
    await this.probe("users_view", missingPermissions, () =>
      this.directory.checkUsers(this.directoryQuery(this.connection.domain)),
    );
    if (this.connection.delegatedAdmin) {
      await this.probe("delegated_admin", missingPermissions, () => this.checkDelegation());
      if (missingPermissions.includes("delegated_admin")) {
        warnings.push("delegated_admin_unsafe");
      }
    }
    const groups = await this.probe("groups_view", missingPermissions, () => this.groups());
    if (groups) {
      const membership = await this.probe("groups_view_members", missingPermissions, () =>
        this.groupMemberships(groups),
      );
      if (membership?.some(({ members }) => members.some((member) => !isUserMember(member)))) {
        warnings.push("nested_groups");
      }
    }
    return missingPermissions.length === 0
      ? { reachable: true, missingPermissions: [], warnings }
      : { reachable: true, missingPermissions, warnings, error: { code: "system_denied" } };
  }

  async listObjects(): Promise<readonly ExternalObject[]> {
    const [users, groups] = await Promise.all([
      this.directory.users(this.directoryQuery(this.connection.domain)),
      this.groups(),
    ]);
    // External means absent from the queried directory: the configured domain, or the whole
    // Workspace customer when customerId is set.
    const accounts = new Map(users.map((user) => [user.id, accountObject(user)]));
    const objects: ExternalObject[] = [];
    for (const { group, members } of await this.groupMemberships(groups)) {
      const nestedGroups: string[] = [];
      let hasExternalMembers = false;
      for (const member of members) {
        if (member.type === "GROUP") nestedGroups.push(member.email ?? member.id);
        if (!isUserMember(member)) continue;
        const account = accounts.get(member.id);
        if (!account) {
          accounts.set(member.id, {
            kind: "account",
            externalId: member.id,
            name: member.email,
            attrs: { login: member.email, email: member.email, external: true },
          });
        }
        hasExternalMembers ||= !account || account.attrs.external === true;
      }
      objects.push({
        kind: "group",
        externalId: `group:${group.email}`,
        name: group.name || group.email,
        attrs: {
          googleGroupId: group.id,
          aliases: [...(group.aliases ?? []), ...(group.nonEditableAliases ?? [])],
          directMembersCount: group.directMembersCount,
          nestedGroups,
          hasExternalMembers,
          hasCustomerMembership: members.some((member) => member.type === "CUSTOMER"),
        },
      });
    }
    for (const account of accounts.values()) objects.push(account);
    return objects;
  }

  async listMembers(object: string): Promise<readonly ExternalMember[]> {
    const { object: canonical } = this.parseRef({ object });
    const group = await this.getAllowedGroup(canonical);
    if (!group) this.throwGroupMissing();
    const members = await this.directory.members(group.id);
    return members.filter(isUserMember).map((member) => ({
      account: { externalId: member.id, login: member.email },
      attrs: { memberRole: member.role },
    }));
  }

  async grant(account: ConnectorAccount, ref: GoogleWorkspaceExternalRef): Promise<MutationResult> {
    const { object, memberRole = "MEMBER" } = this.parseRef(ref);
    this.assertAccountNotProtected([account.externalId, account.login]);
    const group = await this.getAllowedGroup(object);
    if (!group) this.throwGroupMissing();
    const user = await this.getUser(account.externalId);
    if (!user) this.throwAccountMissing();
    await this.checkDelegation();

    const status = await this.directory.addMember(group.id, user.primaryEmail, memberRole);
    if (status === 404) return this.grantTargetVanished(group.id, user.id);
    if (status !== 409) return { result: "changed" };

    const member = await this.directory.member(group.id, user.id);
    if (!member) return this.grantTargetVanished(group.id, user.id);
    this.assertMutableMember(member, user.id);
    if (member.role === memberRole) return { result: "already" };
    if (await this.directory.updateMember(group.id, member.id, memberRole)) {
      return { result: "changed" };
    }
    return this.grantTargetVanished(group.id, user.id);
  }

  async revoke(
    account: ConnectorAccount,
    ref: GoogleWorkspaceExternalRef,
  ): Promise<MutationResult> {
    const { object } = this.parseRef(ref);
    this.assertAccountNotProtected([account.externalId, account.login]);
    const group = await this.getAllowedGroup(object);
    if (!group || !/^[A-Za-z0-9_-]+$/.test(account.externalId)) return { result: "already" };
    const member = await this.directory.member(group.id, account.externalId);
    if (!member) return { result: "already" };
    this.assertMutableMember(member, account.externalId);
    await this.getUser(member.id);
    await this.checkDelegation();
    return {
      result: (await this.directory.deleteMember(group.id, member.id)) ? "changed" : "already",
    };
  }

  private async probe<T>(
    permission: ConnectionCheckPermission,
    missing: ConnectionCheckPermission[],
    operation: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof ConnectorError &&
        error.reason === "system_denied" &&
        !(error instanceof ConnectorSecretRejectedError)
      ) {
        missing.push(permission);
        return undefined;
      }
      throw error;
    }
  }

  private directoryQuery(domain: string): Record<string, string> {
    const customer = this.connection.customerId;
    return customer ? { customer } : { domain };
  }

  private async groups(): Promise<GoogleGroup[]> {
    const groups = await this.directory.groups(this.directoryQuery(this.groupDomain));
    return groups.filter((group) => this.groupAllowed(group.email, group));
  }

  private async groupMemberships(groups: readonly GoogleGroup[]) {
    const memberships: { group: GoogleGroup; members: GoogleMember[] }[] = [];
    const batchSize = 4;
    for (let offset = 0; offset < groups.length; offset += batchSize) {
      const batch = await Promise.all(
        groups.slice(offset, offset + batchSize).map(async (group) => ({
          group,
          members: await this.directory.members(group.id),
        })),
      );
      memberships.push(...batch);
    }
    return memberships;
  }

  private parseRef(ref: GoogleWorkspaceExternalRef): GoogleWorkspaceExternalRef {
    const parsed = googleWorkspaceExternalRefSchema.safeParse(ref);
    if (!parsed.success) this.throwGroupDenied();
    return parsed.data;
  }

  private groupAllowed(email: string, group?: GoogleGroup): boolean {
    if (!email.endsWith(`@${this.groupDomain}`)) return false;
    if (this.allowedGroups && !this.allowedGroups.has(email)) return false;
    const addresses = [email, ...(group?.aliases ?? []), ...(group?.nonEditableAliases ?? [])];
    return addresses.every((address) => !this.forbiddenGroups.has(address));
  }

  private async getAllowedGroup(object: string): Promise<GoogleGroup | undefined> {
    const email = object.slice("group:".length);
    if (!this.groupAllowed(email)) this.throwGroupDenied();
    const group = await this.directory.group(email);
    if (group && (group.email !== email || !this.groupAllowed(group.email, group))) {
      this.throwGroupDenied();
    }
    return group;
  }

  private async checkDelegation(): Promise<void> {
    if (this.connection.delegatedAdmin) {
      this.assertDelegatedAdmin(await this.directory.user(this.connection.delegatedAdmin));
    }
  }

  private assertDelegatedAdmin(user: GoogleUser | undefined): void {
    if (!user || user.isAdmin) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "Google delegated administrator is unavailable or has Super Admin privileges",
      );
    }
  }

  private async getUser(id: string): Promise<GoogleUser | undefined> {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
    const user = await this.directory.user(id);
    if (user) {
      if (user.id !== id || user.isAdmin || user.isDelegatedAdmin) this.throwProtectedAccount();
      this.assertAccountNotProtected([
        user.primaryEmail,
        ...(user.aliases ?? []),
        ...(user.nonEditableAliases ?? []),
      ]);
    }
    return user;
  }

  private assertMutableMember(member: GoogleMember, expectedId: string): void {
    if (!isUserMember(member) || member.id !== expectedId) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "Google membership is not a direct user membership",
      );
    }
    if (member.role === "OWNER") this.throwProtectedAccount();
    this.assertAccountNotProtected([member.email]);
  }

  private assertAccountNotProtected(keys: readonly (string | undefined)[]): void {
    if (keys.some((key) => key && this.protectedAccounts.has(key.trim().toLowerCase()))) {
      this.throwProtectedAccount();
    }
  }

  private throwProtectedAccount(): never {
    throw new ConnectorError(
      "permanent",
      "protected_account",
      "Google membership account is protected",
    );
  }

  private throwGroupDenied(): never {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "Google group is outside the configured scope",
    );
  }

  private throwGroupMissing(): never {
    throw new ConnectorError("permanent", "group_missing", "Google group was not found");
  }

  private throwAccountMissing(): never {
    throw new ConnectorError("permanent", "account_missing", "Google user was not found");
  }

  private async grantTargetVanished(groupId: string, userId: string): Promise<never> {
    if (!(await this.directory.group(groupId))) this.throwGroupMissing();
    if (!(await this.getUser(userId))) this.throwAccountMissing();
    throw new ConnectorError(
      "retryable",
      "system_unavailable",
      "Google membership changed during grant",
    );
  }
}

export function createGoogleWorkspaceConnector(
  context: ConnectorContext,
  options?: GoogleWorkspaceConnectorOptions,
): GoogleWorkspaceConnector {
  return new GoogleWorkspaceConnector(context, options);
}
