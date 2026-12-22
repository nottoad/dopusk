import { normalizeEmail } from "@dopusk/config";
import {
  type AccountResult,
  type ConnectionCheck,
  type ConnectionCheckPermission,
  type Connector,
  type ConnectorAccount,
  type ConnectorContext,
  ConnectorError,
  type ConnectorPerson,
  type ExternalMember,
  type ExternalObject,
  type ExternalRef,
  type MutationResult,
} from "@dopusk/connector-kit";
import { SentryClient, type SentryMember } from "./client";
import { isEmail } from "./email";
import { type SentryConnectorOptions, SentryHttp } from "./http";
import {
  createSentryConnectorSchema,
  parseSentryObject,
  rank,
  SENTRY_ORG_ROLE_OBJECT,
  SENTRY_ORG_ROLES,
  type SentryExternalRef,
  type SentryObject,
  sentryConnectionSchema,
} from "./schema";

const BASE_ROLE = "member";
const CHECK_PERMISSIONS = {
  organization: "api",
  teams: "groups_view",
  members: "users_view",
} as const satisfies Record<string, ConnectionCheckPermission>;
const MEMBER_GONE: MutationResult = { result: "already", accountMissing: true };

function accountOf(member: SentryMember): ConnectorAccount {
  return { externalId: member.id, ...(member.email ? { login: member.email } : {}) };
}

function invitation(member: SentryMember): MutationResult {
  return member.pending
    ? { result: "changed", details: { invitation: true } }
    : { result: "changed" };
}

function reached(
  account: ConnectorAccount,
  member: SentryMember,
  result: MutationResult,
): MutationResult {
  return member.id === account.externalId
    ? result
    : { ...result, resolvedAccount: accountOf(member) };
}

export function createSentryConnector(
  context: ConnectorContext,
  options: SentryConnectorOptions = {},
): Connector<SentryExternalRef> {
  const parsed = sentryConnectionSchema.safeParse(context.connection);
  if (!parsed.success) {
    throw new ConnectorError("permanent", "system_denied", "Invalid Sentry connection");
  }
  const connection = parsed.data;
  const schema = createSentryConnectorSchema(context.connection);
  const client = new SentryClient(
    new SentryHttp(connection, context.secrets.tokenEnv, options),
    connection.organizationSlug,
    connection.sendInvite !== false,
  );
  const createAccounts = connection.createAccounts === true;
  const protectedAccounts = new Set(connection.protectedAccounts);

  function target(object: string): SentryObject {
    const ref = parseSentryObject(object);
    if (!ref) throw new ConnectorError("permanent", "group_missing", "Invalid Sentry object");
    return ref;
  }

  function assertUnprotected(account: ConnectorAccount, member: SentryMember | undefined): void {
    const identifiers = [
      account.externalId,
      ...(account.previousExternalIds ?? []),
      account.login,
      member?.id,
      member?.email,
    ];
    if (identifiers.some((value) => value && protectedAccounts.has(normalizeEmail(value)))) {
      throw new ConnectorError("permanent", "protected_account", "Sentry account is protected");
    }
  }

  function assertManagedRole(member: SentryMember): void {
    if (rank(member.orgRole) < 0) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        `Sentry organization role "${member.orgRole}" is outside the connector scope`,
      );
    }
  }

  // The organization must keep an owner who accepted the invitation under an active user.
  async function assertKeepsOwner(member: SentryMember, signal?: AbortSignal): Promise<void> {
    if (member.orgRole !== "owner" || member.pending || !member.active) return;
    const another = member.onlyOwner
      ? false
      : (await client.members(signal)).some(
          (candidate) =>
            candidate.id !== member.id &&
            candidate.active &&
            !candidate.pending &&
            candidate.orgRole === "owner",
        );
    if (!another) {
      throw new ConnectorError(
        "permanent",
        "protected_account",
        "Sentry organization has no other active owner",
      );
    }
  }

  // Sentry gives a member who was removed and added again a new ID; the address stays.
  async function existingMemberFor(
    account: ConnectorAccount,
    signal?: AbortSignal,
  ): Promise<SentryMember | undefined> {
    const byId = await client.member(account.externalId, signal);
    if (byId || account.exactIdOnly) return byId;
    // Anything but an address matches nobody, so it is not worth a listing of every member.
    const email = normalizeEmail(account.login ?? "");
    return isEmail(email) ? client.memberByEmail(email, signal) : undefined;
  }

  // A grant to someone outside the organization first needs the membership a team requires.
  async function memberFor(
    account: ConnectorAccount,
    orgRole: string,
    signal: AbortSignal | undefined,
  ): Promise<{ member: SentryMember; created: boolean }> {
    const existing = await existingMemberFor(account, signal);
    if (existing) return { member: existing, created: false };
    if (account.exactIdOnly) {
      // The caller guards the ID it resolved, and an invitation would reach another one. Only a new
      // attempt, which resolves the account again, may invite.
      throw new ConnectorError(
        createAccounts ? "retryable" : "permanent",
        "account_missing",
        "The resolved Sentry member disappeared before the operation",
      );
    }
    const email = normalizeEmail(account.login ?? "");
    if (!createAccounts || !isEmail(email)) {
      throw new ConnectorError("permanent", "account_missing", "Sentry member was not found");
    }
    return { member: await client.invite(email, orgRole, signal), created: true };
  }

  // Team memberships keep the base organization role: only a member without a team leaves.
  async function keepsTeams(member: SentryMember, signal?: AbortSignal): Promise<boolean> {
    if (member.teamSlugs !== undefined) return member.teamSlugs.length > 0;
    for (const team of await client.teams(signal)) {
      try {
        const members = await client.teamMembers(team.slug, signal);
        if (members.some((candidate) => candidate.id === member.id)) return true;
      } catch (error) {
        if (!(error instanceof ConnectorError) || error.reason !== "group_missing") throw error;
      }
    }
    return false;
  }

  return {
    describe: () => schema,

    async check(): Promise<ConnectionCheck> {
      const missingPermissions: ConnectionCheckPermission[] = [];
      let unexpected = false;
      try {
        for (const probe of ["organization", "teams", "members"] as const) {
          const { status, valid } = await client.probe(probe);
          if (status === 401) {
            return {
              reachable: true,
              error: { code: "system_denied" },
              missingPermissions: ["authentication"],
              warnings: ["credentials_rejected"],
              credentialsRejected: true,
            };
          }
          if (status !== 200) missingPermissions.push(CHECK_PERMISSIONS[probe]);
          else if (!valid) unexpected = true;
        }
      } catch (error) {
        if (!(error instanceof ConnectorError) || error.kind !== "retryable") throw error;
        return {
          reachable: false,
          error: { code: "system_unavailable" },
          missingPermissions: [],
          warnings: ["no_response"],
        };
      }
      if (unexpected) {
        return {
          reachable: true,
          error: { code: "system_denied" },
          missingPermissions: ["api"],
          warnings: ["unexpected_response"],
        };
      }
      return missingPermissions.length > 0
        ? { reachable: true, error: { code: "system_denied" }, missingPermissions, warnings: [] }
        : { reachable: true, missingPermissions: [], warnings: [] };
    },

    async listObjects(): Promise<readonly ExternalObject[]> {
      const [organization, teams, members] = await Promise.all([
        client.organization(),
        client.teams(),
        client.members(),
      ]);
      const objects: ExternalObject[] = [
        {
          kind: "group",
          externalId: SENTRY_ORG_ROLE_OBJECT,
          name: "Organization role",
          attrs: organization.webUrl ? { webUrl: organization.webUrl } : {},
        },
      ];
      for (const team of teams) {
        objects.push({
          kind: "group",
          externalId: `team:${team.slug}`,
          name: team.name,
          attrs: team.webUrl ? { webUrl: team.webUrl } : {},
        });
      }
      // An invitation that repeats the address of an accepted member would make the email ambiguous.
      const accepted = new Set(
        members.flatMap((member) => (!member.pending && member.email ? [member.email] : [])),
      );
      for (const member of members) {
        const email = member.email && !(member.pending && accepted.has(member.email));
        objects.push({
          kind: "account",
          externalId: member.id,
          name: member.name || member.email || member.id,
          attrs: {
            role: member.orgRole,
            ...(member.email ? { login: member.email } : {}),
            ...(email ? { email: member.email } : {}),
            ...(member.pending ? { state: "pending" } : {}),
          },
        });
      }
      return objects;
    },

    async listMembers(object: string): Promise<readonly ExternalMember[]> {
      const ref = target(object);
      const members =
        ref.kind === "orgRole" ? await client.members() : await client.teamMembers(ref.slug);
      return members.map((member) => ({
        account: accountOf(member),
        attrs: {
          ...(ref.kind === "orgRole" ? { level: member.orgRole } : {}),
          ...(member.pending ? { state: "pending" } : {}),
        },
      }));
    },

    async grant(account, ref, options): Promise<MutationResult> {
      const signal = options?.signal;
      const parsed = schema.externalRef.safeParse(ref);
      if (!parsed.success) {
        throw new ConnectorError("permanent", "role_missing", "Invalid Sentry access level");
      }
      const object = target(parsed.data.object);
      if (object.kind === "team") {
        if (options?.level !== undefined) {
          throw new ConnectorError(
            "permanent",
            "role_missing",
            "A team membership carries no organization role",
          );
        }
        const { member } = await memberFor(account, BASE_ROLE, signal);
        assertManagedRole(member);
        const added = await client.addTeam(member.id, object.slug, signal);
        return reached(
          account,
          member,
          added === "already" ? { result: "already" } : invitation(member),
        );
      }
      const roleOf = (requested: string) => SENTRY_ORG_ROLES.find((role) => role === requested);
      const level = roleOf(options?.level ?? parsed.data.level ?? BASE_ROLE);
      const maximum = roleOf(parsed.data.maxLevel ?? parsed.data.level ?? BASE_ROLE);
      if (!level || !maximum || rank(level) > rank(maximum)) {
        throw new ConnectorError("permanent", "role_missing", "Invalid Sentry access level");
      }
      assertUnprotected(account, undefined);
      const { member, created } = await memberFor(account, level, signal);
      assertUnprotected(account, member);
      assertManagedRole(member);
      if (member.orgRole === level) {
        return reached(account, member, created ? invitation(member) : { result: "already" });
      }
      await assertKeepsOwner(member, signal);
      const applied = await client.setOrgRole(member.id, level, signal);
      if (applied.orgRole !== level) {
        throw new ConnectorError(
          "permanent",
          "system_denied",
          "Sentry did not apply the requested organization role",
        );
      }
      // The ID stays the addressed one: the response body does not name whom the call reached.
      return reached(account, member, invitation(applied));
    },

    async resolveAccount(account, options): Promise<ConnectorAccount | null> {
      const member = await existingMemberFor(account, options?.signal);
      return member ? accountOf(member) : null;
    },

    async revoke(account, ref, options): Promise<MutationResult> {
      const signal = options?.signal;
      const parsed = schema.externalRef.safeParse(ref);
      if (!parsed.success) {
        throw new ConnectorError("permanent", "role_missing", "Invalid Sentry access level");
      }
      const object = target(parsed.data.object);
      const member = await existingMemberFor(account, signal);
      if (!member) return MEMBER_GONE;
      assertManagedRole(member);
      if (object.kind === "team") {
        if (await client.removeTeam(member.id, object.slug, signal)) return { result: "changed" };
        // Sentry answers 404 alike for a lost membership, a deleted team and a member who left.
        return (await client.member(member.id, signal)) ? { result: "already" } : MEMBER_GONE;
      }
      assertUnprotected(account, member);
      await assertKeepsOwner(member, signal);
      if (await keepsTeams(member, signal)) {
        if (member.orgRole === BASE_ROLE) return { result: "already" };
        try {
          await client.setOrgRole(member.id, BASE_ROLE, signal);
        } catch (error) {
          const missing = error instanceof ConnectorError && error.reason === "account_missing";
          if (missing && !(await client.member(member.id, signal))) return MEMBER_GONE;
          throw error;
        }
        return { result: "changed" };
      }
      return (await client.removeMember(member.id, signal)) ? { result: "changed" } : MEMBER_GONE;
    },

    ...(createAccounts
      ? {
          async ensureAccount(
            person: ConnectorPerson,
            options?: {
              readonly signal?: AbortSignal;
              readonly ref?: ExternalRef;
              readonly account?: ConnectorAccount;
            },
          ): Promise<AccountResult> {
            const signal = options?.signal;
            const email = normalizeEmail(person.email ?? "");
            if (!isEmail(email)) {
              throw new ConnectorError("permanent", "email_missing", "Person has no email address");
            }
            // A protected account is refused the role, so it is not invited for one either.
            const ref = options?.ref && schema.externalRef.safeParse(options.ref);
            if (ref?.success && target(ref.data.object).kind !== "team") {
              assertUnprotected(
                {
                  externalId: options?.account?.externalId ?? "",
                  login: email,
                  previousExternalIds: options?.account?.previousExternalIds,
                },
                undefined,
              );
            }
            const existing = await client.memberByEmail(email, signal);
            if (existing) {
              return {
                result: "already",
                account: { externalId: existing.id, login: email },
                ...(existing.pending ? { passwordSetupPending: true } : {}),
              };
            }
            const created = await client.invite(email, BASE_ROLE, signal);
            return { result: "changed", account: { externalId: created.id, login: email } };
          },
        }
      : {}),

    async disableAccount(account, options): Promise<MutationResult> {
      const signal = options?.signal;
      const member = await existingMemberFor(account, signal);
      if (!member) return MEMBER_GONE;
      assertUnprotected(account, member);
      assertManagedRole(member);
      await assertKeepsOwner(member, signal);
      return (await client.removeMember(member.id, signal)) ? { result: "changed" } : MEMBER_GONE;
    },
  };
}
