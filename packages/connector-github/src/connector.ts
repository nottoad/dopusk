import {
  type ConnectionCheck,
  type Connector,
  type ConnectorAccount,
  type ConnectorContext,
  ConnectorError,
  type ExternalMember,
  type ExternalObject,
  type MutationResult,
} from "@dopusk/connector-kit";
import { GitHubAppTokens } from "./app-token";
import { type GitHubAccount, GitHubDirectory } from "./directory";
import { type GitHubConnectorOptions, GitHubHttp } from "./http";
import {
  createGitHubConnectorSchema,
  type GitHubExternalRef,
  githubConnectionSchema,
  parseGitHubObject,
} from "./schema";

export function createGitHubConnector(
  context: ConnectorContext,
  options: GitHubConnectorOptions = {},
): Connector<GitHubExternalRef> {
  const parsed = githubConnectionSchema.safeParse(context.connection);
  if (!parsed.success) {
    throw new ConnectorError("permanent", "system_denied", "Invalid GitHub connection");
  }
  const connection = parsed.data;
  const { org, scope } = connection;
  const teamSlugs = scope?.teams === undefined ? undefined : new Set(scope.teams);
  const includeOrg = scope?.org !== false;
  const manageOrg = scope?.org === true;
  const protectedAccounts = new Set(connection.protectedAccounts);
  const http = new GitHubHttp(connection.baseUrl, options);
  const pem = context.secrets.privateKeyEnv;
  const tokens = new GitHubAppTokens(http, connection, pem, "read");
  const writeTokens = new GitHubAppTokens(http, connection, pem, "write");
  const directory = new GitHubDirectory(http, tokens, writeTokens, org);
  const schema = createGitHubConnectorSchema(context.connection);

  function scopedRef(object: string, operation: "read" | "write") {
    const ref = parseGitHubObject(object);
    if (!ref) {
      throw new ConnectorError("permanent", "group_missing", "Invalid GitHub object");
    }
    if (
      ref.kind === "repo" ||
      schema.inScope?.(context.connection, object) !== true ||
      (ref.kind === "org" && operation === "write" && !manageOrg)
    ) {
      throw new ConnectorError("permanent", "system_denied", "GitHub object is outside scope");
    }
    return ref;
  }

  async function unprotectedOrgMembership(account: ConnectorAccount, user: GitHubAccount) {
    if (
      [account.externalId, account.login, user.login].some(
        (value) => value !== undefined && protectedAccounts.has(value.toLowerCase()),
      )
    ) {
      throw new ConnectorError("permanent", "protected_account", "GitHub account is protected");
    }
    const membership = await directory.orgMembership(user);
    if (membership?.role === "admin") {
      throw new ConnectorError(
        "permanent",
        "protected_account",
        "GitHub organization owners are protected",
      );
    }
    if (membership?.role === "billing_manager" || membership?.user === null) {
      throw new ConnectorError("permanent", "system_denied", "GitHub membership cannot be managed");
    }
    return membership;
  }

  async function removeOrgMembership(
    account: ConnectorAccount,
    user: GitHubAccount,
    disable: boolean,
  ): Promise<MutationResult> {
    const membership = await unprotectedOrgMembership(account, user);
    if (!membership) return { result: "already" };
    if (
      disable &&
      membership.state === "active" &&
      (membership.direct_membership === false ||
        membership.enterprise_teams_providing_indirect_membership?.length)
    ) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "GitHub membership is managed by an enterprise team",
      );
    }
    if (membership.state === "active" && membership.direct_membership === false) {
      return { result: "already" };
    }
    return { result: (await directory.removeMembership(user)) ? "changed" : "already" };
  }

  return {
    describe: () => schema,
    async check(): Promise<ConnectionCheck> {
      await directory.check();
      return { reachable: true, missingPermissions: [], warnings: [] };
    },
    async listObjects(): Promise<readonly ExternalObject[]> {
      const groups: ExternalObject[] = [];
      if (includeOrg) {
        const webUrl = await directory.orgWebUrl();
        groups.push({
          kind: "group",
          externalId: `org:${org}`,
          name: org,
          attrs: webUrl ? { webUrl } : {},
        });
      }
      for (const team of await directory.teams(teamSlugs)) {
        groups.push({
          kind: "group",
          externalId: `team:${org}/${team.slug}`,
          name: team.name,
          attrs: team.html_url ? { webUrl: team.html_url } : {},
        });
      }
      const members = await directory.orgMembers();
      const emails = members.length > 0 ? await directory.samlEmails() : undefined;
      const accounts = members.map(
        ({ account, attrs }): ExternalObject => ({
          kind: "account",
          externalId: account.externalId,
          name: account.login ?? account.externalId,
          attrs: {
            login: account.login,
            role: attrs.level,
            enabled: true,
            email: emails?.get(account.externalId),
          },
        }),
      );
      return [...groups, ...accounts];
    },
    async listMembers(object: string): Promise<readonly ExternalMember[]> {
      const ref = scopedRef(object, "read");
      return ref.kind === "org" ? directory.orgMemberships() : directory.teamMemberships(ref.slug);
    },
    async grant(account, ref, options): Promise<MutationResult> {
      const target = scopedRef(ref.object, "write");
      const level = options?.level ?? ref.level;
      const levels = schema.levels?.(ref.object) ?? [];
      const parsedRef = schema.externalRef.safeParse(ref);
      if (
        !parsedRef.success ||
        !levels.includes(level) ||
        levels.indexOf(level) > levels.indexOf(ref.maxLevel ?? ref.level)
      ) {
        throw new ConnectorError("permanent", "role_missing", "Invalid GitHub access level");
      }

      const user = await directory.findUser(account.externalId);
      if (!user)
        throw new ConnectorError("permanent", "account_missing", "GitHub account was not found");
      const hasRequestedRole = async (role: string) => {
        if (role === level) return true;
        if (target.kind !== "team" || level !== "member" || role !== "maintainer") return false;
        const membership = await directory.orgMembership(user);
        return (
          membership?.state === "active" && membership.role === "admin" && membership.user !== null
        );
      };
      const current =
        target.kind === "org"
          ? await unprotectedOrgMembership(account, user)
          : await directory.teamMembership(user, target.slug);
      if (
        current &&
        (await hasRequestedRole(current.role)) &&
        (current.state === "pending" ||
          !("direct_membership" in current) ||
          current.direct_membership !== false)
      ) {
        return { result: "already" };
      }
      const applied = await directory.setMembership(
        user,
        level,
        target.kind === "team" ? target.slug : undefined,
      );
      if (
        !(await hasRequestedRole(applied.role)) ||
        (applied.state === "active" &&
          "direct_membership" in applied &&
          applied.direct_membership === false)
      ) {
        throw new ConnectorError(
          "permanent",
          "system_denied",
          "GitHub did not apply the requested membership",
        );
      }
      return applied.state === "pending"
        ? { result: "changed", details: { invitation: true } }
        : { result: "changed" };
    },
    async revoke(account, ref): Promise<MutationResult> {
      const target = scopedRef(ref.object, "write");
      const user = await directory.findUser(account.externalId);
      if (!user) return { result: "already" };
      if (target.kind === "org") return removeOrgMembership(account, user, false);
      if (!(await directory.teamMembership(user, target.slug))) return { result: "already" };
      return {
        result: (await directory.removeMembership(user, target.slug)) ? "changed" : "already",
      };
    },
    ...(manageOrg
      ? {
          async disableAccount(account: ConnectorAccount): Promise<MutationResult> {
            const user = await directory.findUser(account.externalId);
            return user ? removeOrgMembership(account, user, true) : { result: "already" };
          },
        }
      : {}),
  };
}
