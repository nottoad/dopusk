import {
  type ConnectorAccount,
  ConnectorError,
  type ConnectorErrorReason,
  ConnectorSecretRejectedError,
  type ExternalMember,
} from "@dopusk/connector-kit";
import { z } from "zod";
import type { GitHubAppTokens } from "./app-token";
import type { GitHubHttp, GitHubRequest } from "./http";
import { githubTeamSlugSchema } from "./schema";

const loginSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
const idSchema = z.number().int().positive();
const accountSchema = z.object({ id: idSchema, login: loginSchema });
const linkMetadataSchema = z.object({ html_url: z.string().optional() });
const teamSchema = linkMetadataSchema.extend({
  slug: githubTeamSlugSchema,
  name: z.string().min(1),
});
const teamLevelSchema = z.enum(["member", "maintainer"]);
const teamMemberSchema = accountSchema.extend({
  role: teamLevelSchema.optional(),
  inherited: z.boolean().optional(),
});
const knownInvitationRoles = new Set([
  "direct_member",
  "admin",
  "billing_manager",
  "hiring_manager",
  "reinstate",
]);
const invitationSchema = z.object({
  id: idSchema,
  login: loginSchema.nullable(),
  role: z.string(),
});
const teamMembershipSchema = z.object({
  state: z.enum(["active", "pending"]),
  role: teamLevelSchema,
});
const orgMembershipSchema = teamMembershipSchema.extend({
  role: z.enum(["member", "admin", "billing_manager"]),
  user: accountSchema.nullable(),
  direct_membership: z.boolean().optional(),
  enterprise_teams_providing_indirect_membership: z.array(z.string()).optional(),
});

const samlQuery = `
  query OrganizationSamlIdentities($org: String!, $cursor: String) {
    organization(login: $org) {
      samlIdentityProvider {
        externalIdentities(first: 100, after: $cursor, membersOnly: true) {
          nodes {
            samlIdentity { nameId }
            user { databaseId }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

const samlResponseSchema = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    organization: z.object({
      samlIdentityProvider: z
        .object({
          externalIdentities: z.object({
            nodes: z.array(
              z
                .object({
                  samlIdentity: z.object({ nameId: z.string().nullable() }).nullable(),
                  user: z.object({ databaseId: idSchema.nullable() }).nullable(),
                })
                .nullable(),
            ),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          }),
        })
        .nullable(),
    }),
  }),
});
const samlEmailSchema = z.email();

export type GitHubTeam = z.output<typeof teamSchema>;
type GitHubInvitation = z.output<typeof invitationSchema>;
export type GitHubAccount = z.output<typeof accountSchema>;

type OrgMembership = z.output<typeof orgMembershipSchema>;
type Membership = z.output<typeof teamMembershipSchema> | OrgMembership;

function account(user: GitHubAccount): ConnectorAccount {
  return { externalId: String(user.id), login: user.login };
}

function pendingOrgLevel(invitation: GitHubInvitation): string | undefined {
  if (invitation.role === "direct_member") return "member";
  if (invitation.role === "admin") return "admin";
  return undefined;
}

export class GitHubDirectory {
  private readonly http: GitHubHttp;
  private readonly tokens: GitHubAppTokens;
  private readonly writeTokens: GitHubAppTokens;
  private readonly org: string;
  private readonly orgPath: string;

  constructor(
    http: GitHubHttp,
    tokens: GitHubAppTokens,
    writeTokens: GitHubAppTokens,
    org: string,
  ) {
    this.http = http;
    this.tokens = tokens;
    this.writeTokens = writeTokens;
    this.org = org;
    this.orgPath = `orgs/${org}`;
  }

  async check(): Promise<void> {
    const url = this.http.url(`${this.orgPath}/members`);
    url.searchParams.set("per_page", "1");
    await this.request(url, z.array(accountSchema));
  }

  async orgWebUrl(): Promise<string | undefined> {
    const { data } = await this.request(this.http.url(this.orgPath), linkMetadataSchema);
    return data.html_url;
  }

  async teams(slugs: ReadonlySet<string> | undefined): Promise<GitHubTeam[]> {
    const path = `${this.orgPath}/teams`;
    if (!slugs) return this.pages(path, teamSchema);
    const teams: GitHubTeam[] = [];
    for (const slug of slugs) {
      const team = await this.optionalRead(`${path}/${slug}`, teamSchema, "group_missing");
      if (!team) continue;
      if (team.slug !== slug) {
        throw new ConnectorError(
          "permanent",
          "system_denied",
          "GitHub returned an unexpected team",
        );
      }
      teams.push(team);
    }
    return teams;
  }

  async orgMembers(): Promise<ExternalMember[]> {
    const members = new Map<string, ExternalMember>();
    for (const level of ["member", "admin"]) {
      for (const user of await this.pages(`${this.orgPath}/members?role=${level}`, accountSchema)) {
        members.set(String(user.id), { account: account(user), attrs: { level } });
      }
    }
    return [...members.values()];
  }

  async samlEmails(): Promise<ReadonlyMap<string, string>> {
    const emails = new Map<string, string>();
    const usedCursors = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const response: { data: z.output<typeof samlResponseSchema> } = await this.request(
        this.http.graphqlUrl(),
        samlResponseSchema,
        { method: "POST", body: { query: samlQuery, variables: { org: this.org, cursor } } },
      );
      const page = response.data.data.organization.samlIdentityProvider?.externalIdentities;
      if (!page && cursor === null) return emails;
      if (!page) {
        throw new ConnectorError("retryable", "system_unavailable", "GitHub SAML provider changed");
      }
      for (const node of page.nodes) {
        const id = node?.user?.databaseId;
        const email = samlEmailSchema.safeParse(node?.samlIdentity?.nameId?.trim());
        if (id != null && email.success) emails.set(String(id), email.data.toLowerCase());
      }
      if (!page.pageInfo.hasNextPage) return emails;
      const nextCursor = page.pageInfo.endCursor;
      if (!nextCursor || usedCursors.has(nextCursor)) {
        throw new ConnectorError("retryable", "system_unavailable", "Invalid GitHub pagination");
      }
      cursor = nextCursor;
      usedCursors.add(nextCursor);
    }
  }

  async orgMemberships(): Promise<ExternalMember[]> {
    const members = await this.orgMembers();
    const pending = await this.pages(`${this.orgPath}/invitations`, invitationSchema);
    const invites: ExternalMember[] = [];
    for (const invitation of pending) {
      invites.push(await this.pendingMember(invitation, pendingOrgLevel(invitation)));
    }
    return mergeMemberships(invites, members);
  }

  async teamMemberships(slug: string): Promise<ExternalMember[]> {
    const path = `${this.orgPath}/teams/${slug}`;
    const members = (await this.teamMembers(slug))
      .filter((user) => user.inherited === false)
      .map((user) => ({
        account: account(user),
        attrs: user.role === undefined ? {} : { level: user.role },
      }));
    const pending = await this.pages(`${path}/invitations`, invitationSchema, "group_missing");
    const invites: ExternalMember[] = [];
    for (const invitation of pending) {
      const membership =
        invitation.login && knownInvitationRoles.has(invitation.role)
          ? await this.optionalRead(
              `${path}/memberships/${invitation.login}`,
              teamMembershipSchema,
              "account_missing",
            )
          : undefined;
      invites.push(
        await this.pendingMember(
          invitation,
          membership?.state === "pending" ? membership.role : undefined,
        ),
      );
    }
    return mergeMemberships(invites, members);
  }

  async findUser(externalId: string): Promise<GitHubAccount | undefined> {
    if (!/^[1-9]\d*$/.test(externalId)) return undefined;
    const user = await this.optionalRead(`user/${externalId}`, accountSchema, "account_missing");
    if (user && String(user.id) !== externalId) {
      throw new ConnectorError("permanent", "system_denied", "GitHub returned an unexpected user");
    }
    return user;
  }

  async orgMembership(user: GitHubAccount): Promise<OrgMembership | undefined> {
    const membership = await this.optionalRead(
      this.membershipPath(user),
      orgMembershipSchema,
      "account_missing",
    );
    if (membership?.user) this.assertMembershipUser(membership, user);
    return membership;
  }

  async teamMembership(user: GitHubAccount, slug: string): Promise<Membership | undefined> {
    const membership = await this.optionalRead(
      this.membershipPath(user, slug),
      teamMembershipSchema,
      "account_missing",
    );
    if (membership?.state !== "active") return membership;
    try {
      const member = (await this.teamMembers(slug)).find(
        (entry) => entry.id === user.id && entry.inherited !== true,
      );
      if (!member) return undefined;
      if (member.inherited === undefined) {
        throw new ConnectorError(
          "permanent",
          "system_denied",
          "GitHub did not report whether team membership is inherited",
        );
      }
      return { state: "active", role: member.role ?? membership.role };
    } catch (error) {
      if (error instanceof ConnectorError && error.reason === "group_missing") return undefined;
      throw error;
    }
  }

  async setMembership(user: GitHubAccount, level: string, slug?: string): Promise<Membership> {
    const path = this.membershipPath(user, slug);
    const options = { method: "PUT", body: { role: level }, notFound: "group_missing" } as const;
    if (slug !== undefined) {
      return (await this.request(this.http.url(path), teamMembershipSchema, options)).data;
    }
    const { data } = await this.request(this.http.url(path), orgMembershipSchema, options);
    this.assertMembershipUser(data, user);
    return data;
  }

  async removeMembership(user: GitHubAccount, slug?: string): Promise<boolean> {
    try {
      await this.request(this.http.url(this.membershipPath(user, slug)), z.undefined(), {
        method: "DELETE",
        notFound: "group_missing",
      });
      return true;
    } catch (error) {
      if (error instanceof ConnectorError && error.reason === "group_missing") return false;
      throw error;
    }
  }

  private membershipPath(user: GitHubAccount, slug?: string): string {
    const path = slug === undefined ? this.orgPath : `${this.orgPath}/teams/${slug}`;
    return `${path}/memberships/${user.login}`;
  }

  private assertMembershipUser(membership: OrgMembership, user: GitHubAccount): void {
    if (membership.user?.id !== user.id) {
      throw new ConnectorError("permanent", "system_denied", "GitHub returned an unexpected user");
    }
  }

  private teamMembers(slug: string) {
    const path = `${this.orgPath}/teams/${slug}/members`;
    return this.pages(path, teamMemberSchema, "group_missing");
  }

  private async pendingMember(
    invitation: GitHubInvitation,
    level?: string,
  ): Promise<ExternalMember> {
    const login = invitation.login;
    const user = login
      ? await this.optionalRead(`users/${login}`, accountSchema, "account_missing")
      : undefined;
    if (user && user.login.toLowerCase() !== login?.toLowerCase()) {
      throw new ConnectorError("permanent", "system_denied", "GitHub returned an unexpected user");
    }
    return {
      account: user
        ? account(user)
        : { externalId: `invitation:${invitation.id}`, ...(login ? { login } : {}) },
      attrs: { state: "pending", ...(level === undefined ? {} : { level }) },
    };
  }

  private async optionalRead<T>(
    path: string,
    schema: z.ZodType<T>,
    notFound: "account_missing" | "group_missing",
  ): Promise<T | undefined> {
    try {
      return (await this.request(this.http.url(path), schema, { notFound })).data;
    } catch (error) {
      if (error instanceof ConnectorError && error.reason === notFound) return undefined;
      throw error;
    }
  }

  private async pages<T>(
    path: string,
    item: z.ZodType<T>,
    notFound?: ConnectorErrorReason,
  ): Promise<T[]> {
    const url = this.http.url(path);
    url.searchParams.set("per_page", "100");
    const schema = z.array(item);
    const result: T[] = [];
    for (let page = 1; ; page += 1) {
      url.searchParams.set("page", String(page));
      const { data, link } = await this.request(url, schema, { notFound });
      result.push(...data);
      const next = /<([^>]+)>\s*;\s*rel="next"/.exec(link ?? "")?.[1];
      if (!next) return result;
      // Only the page number comes from GitHub. The scoped endpoint and credentials stay local.
      if (URL.parse(next, url)?.searchParams.get("page") !== String(page + 1)) {
        throw new ConnectorError("retryable", "system_unavailable", "Invalid GitHub pagination");
      }
    }
  }

  private async request<T>(url: URL, schema: z.ZodType<T>, options: GitHubRequest = {}) {
    const tokens =
      options.method === "PUT" || options.method === "DELETE" ? this.writeTokens : this.tokens;
    const token = await tokens.get();
    try {
      return await this.http.request(url, token.value, schema, options);
    } catch (error) {
      if (!(error instanceof ConnectorSecretRejectedError)) throw error;
      tokens.invalidate(token);
      const refreshed = await tokens.get();
      return this.http.request(url, refreshed.value, schema, options);
    }
  }
}

function mergeMemberships(pending: readonly ExternalMember[], active: readonly ExternalMember[]) {
  return [
    ...new Map(
      [...pending, ...active].map((member) => [member.account.externalId, member]),
    ).values(),
  ];
}
