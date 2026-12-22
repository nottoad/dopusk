import { normalizeEmail } from "@dopusk/config";
import { ConnectorError, type ConnectorErrorReason } from "@dopusk/connector-kit";
import { z } from "zod";
import { isEmail } from "./email";
import type { SentryHttp } from "./http";

const id = z.union([z.string().regex(/^[1-9]\d{0,18}$/), z.number().int().positive()]);

export interface SentryMember {
  readonly id: string;
  // Lowercased; null when Sentry reports no usable address.
  readonly email: string | null;
  readonly name: string | null;
  readonly orgRole: string;
  readonly pending: boolean;
  // A disabled or suspended user cannot act as an owner.
  readonly active: boolean;
  // Sentry's own view that the member is the only owner of the organization.
  readonly onlyOwner: boolean;
  // Undefined when the response carries no team information.
  readonly teamSlugs: readonly string[] | undefined;
}

const memberResponse = z.object({
  id,
  email: z.string().nullish(),
  name: z.string().nullish(),
  orgRole: z.string().optional(),
  role: z.string().optional(),
  pending: z.boolean().optional(),
  isOnlyOwner: z.boolean().optional(),
  user: z
    .object({
      email: z.string().nullish(),
      isActive: z.boolean().optional(),
      isSuspended: z.boolean().optional(),
    })
    .nullish(),
  teams: z.array(z.union([z.string(), z.object({ slug: z.string() })])).optional(),
  teamRoles: z.array(z.object({ teamSlug: z.string().optional() })).optional(),
});

function toMember(member: z.output<typeof memberResponse>): SentryMember {
  const address = member.email?.trim() || member.user?.email?.trim() || "";
  const email = normalizeEmail(address);
  const teams = member.teams?.map((team) => (typeof team === "string" ? team : team.slug)) ?? [];
  const roles = member.teamRoles?.flatMap((role) => (role.teamSlug ? [role.teamSlug] : [])) ?? [];
  return {
    id: String(member.id),
    email: isEmail(email) ? email : null,
    name: member.name?.trim() || null,
    orgRole: member.orgRole ?? member.role ?? "",
    pending: member.pending === true,
    active: member.user?.isActive !== false && member.user?.isSuspended !== true,
    onlyOwner: member.isOnlyOwner === true,
    teamSlugs:
      member.teams === undefined && member.teamRoles === undefined
        ? undefined
        : [...new Set([...teams, ...roles])],
  };
}

const memberSchema = memberResponse
  .transform(toMember)
  .refine((member) => member.orgRole !== "", { message: "Expected an organization role" });

export interface SentryTeam {
  readonly slug: string;
  readonly name: string;
  readonly webUrl: string | undefined;
}

const teamResponse = z.object({
  id,
  slug: z.string().min(1),
  name: z.string().min(1),
  links: z.object({ teamUrl: z.string().optional() }).nullish(),
});
const teamSchema = teamResponse.transform(
  (team): SentryTeam => ({ slug: team.slug, name: team.name, webUrl: team.links?.teamUrl }),
);
const organizationResponse = z.object({
  id,
  slug: z.string().min(1),
  name: z.string().min(1),
  links: z.object({ organizationUrl: z.string().optional() }).nullish(),
});

export class SentryClient {
  private readonly http: SentryHttp;
  private readonly org: string;
  private readonly sendInvite: boolean;

  constructor(http: SentryHttp, org: string, sendInvite: boolean) {
    this.http = http;
    this.org = org;
    this.sendInvite = sendInvite;
  }

  // Sentry's routes end with a slash.
  private path(segments: readonly string[]): string {
    return `${segments.map((segment) => encodeURIComponent(segment)).join("/")}/`;
  }

  async organization() {
    const { data } = await this.http.request(
      this.http.url(this.path(["organizations", this.org])),
      organizationResponse,
    );
    return { name: data.name, webUrl: data.links?.organizationUrl };
  }

  teams(signal?: AbortSignal): Promise<SentryTeam[]> {
    return this.http.pages(this.path(["organizations", this.org, "teams"]), teamSchema, { signal });
  }

  teamMembers(slug: string, signal?: AbortSignal): Promise<SentryMember[]> {
    return this.http.pages(this.path(["teams", this.org, slug, "members"]), memberSchema, {
      notFound: "group_missing",
      signal,
    });
  }

  members(signal?: AbortSignal): Promise<SentryMember[]> {
    return this.http.pages(this.path(["organizations", this.org, "members"]), memberSchema, {
      notFound: "account_missing",
      signal,
    });
  }

  async member(memberId: string, signal?: AbortSignal): Promise<SentryMember | undefined> {
    if (!/^[1-9]\d{0,18}$/.test(memberId)) return undefined;
    const member = await this.optional(
      this.path(["organizations", this.org, "members", memberId]),
      memberSchema,
      "account_missing",
      signal,
    );
    // The ID goes into the calls that follow, so another member's must not take its place.
    if (member && member.id !== memberId) {
      throw new ConnectorError(
        "permanent",
        "email_mismatch",
        `Sentry returned member ${member.id} instead of requested ${memberId}`,
      );
    }
    return member;
  }

  // Members are matched by their lowercased address; a duplicate invite does not hide the accepted one.
  async memberByEmail(
    email: string | undefined,
    signal?: AbortSignal,
  ): Promise<SentryMember | undefined> {
    if (!email) return undefined;
    const address = normalizeEmail(email);
    const matches = (await this.members(signal)).filter((member) => member.email === address);
    const accepted = matches.filter((member) => !member.pending);
    if (matches.length > 1 && accepted.length !== 1) {
      throw new ConnectorError(
        "permanent",
        "email_mismatch",
        "Sentry has several members with this email",
      );
    }
    return accepted[0] ?? matches[0];
  }

  async invite(email: string, orgRole: string, signal?: AbortSignal): Promise<SentryMember> {
    const { data } = await this.http.request(
      this.http.url(this.path(["organizations", this.org, "members"])),
      memberSchema,
      { method: "POST", body: { email, orgRole, sendInvite: this.sendInvite }, signal },
    );
    if (data.email !== email) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "Sentry returned an unexpected member",
      );
    }
    return data;
  }

  async setOrgRole(memberId: string, orgRole: string, signal?: AbortSignal): Promise<SentryMember> {
    const { data } = await this.http.request(
      this.http.url(this.path(["organizations", this.org, "members", memberId])),
      memberSchema,
      { method: "PUT", body: { orgRole }, notFound: "account_missing", signal },
    );
    return data;
  }

  async removeMember(memberId: string, signal?: AbortSignal): Promise<boolean> {
    return this.delete(
      this.path(["organizations", this.org, "members", memberId]),
      "account_missing",
      signal,
    );
  }

  // `202` means Sentry filed a join request instead of granting the membership.
  async addTeam(
    memberId: string,
    slug: string,
    signal?: AbortSignal,
  ): Promise<"changed" | "already"> {
    const response = await this.http.raw(
      this.http.url(this.path(["organizations", this.org, "members", memberId, "teams", slug])),
      { method: "POST", allowStatuses: [202, 204, 404], signal },
    );
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 201) return "changed";
    if (response.status === 204) return "already";
    if (response.status === 202) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "Sentry queued a join request instead of adding the member: the token lacks team:write or the organization has open membership off",
      );
    }
    throw new ConnectorError("permanent", "group_missing", "Sentry team was not found");
  }

  removeTeam(memberId: string, slug: string, signal?: AbortSignal): Promise<boolean> {
    return this.delete(
      this.path(["organizations", this.org, "members", memberId, "teams", slug]),
      "group_missing",
      signal,
    );
  }

  // One light read per permission the connector needs: 200, or a status the probe allows.
  async probe(
    target: "organization" | "teams" | "members",
  ): Promise<{ status: number; valid: boolean }> {
    const base = this.path(["organizations", this.org]);
    const [path, schema] =
      target === "organization"
        ? ([base, organizationResponse] as const)
        : target === "teams"
          ? ([`${base}teams/?per_page=1`, z.array(teamResponse)] as const)
          : ([`${base}members/?per_page=1`, z.array(memberResponse)] as const);
    const response = await this.http.raw(this.http.url(path), { allowStatuses: [401, 403, 404] });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, valid: false };
    }
    const body: unknown = await response.json().catch(() => undefined);
    return { status: 200, valid: schema.safeParse(body).success };
  }

  private async delete(
    path: string,
    notFound: ConnectorErrorReason,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const response = await this.http.raw(this.http.url(path), {
      method: "DELETE",
      notFound,
      allowStatuses: [404],
      signal,
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  }

  private async optional<T>(
    path: string,
    schema: z.ZodType<T>,
    notFound: ConnectorErrorReason,
    signal: AbortSignal | undefined,
  ): Promise<T | undefined> {
    try {
      return (await this.http.request(this.http.url(path), schema, { notFound, signal })).data;
    } catch (error) {
      if (error instanceof ConnectorError && error.reason === notFound) return undefined;
      throw error;
    }
  }
}
