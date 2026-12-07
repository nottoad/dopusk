import { ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { z } from "zod";
import { type GoogleHttp, parseGoogleResponse, readJson } from "./http";
import type { ServiceAccountTokens } from "./service-account";

const DIRECTORY_URL = "https://admin.googleapis.com/admin/directory/v1";
const directoryId = z.string().regex(/^[A-Za-z0-9_-]+$/);
const email = z.email().toLowerCase();
const aliases = z.array(email).optional();

const groupSchema = z.object({
  id: directoryId,
  email,
  name: z.string().optional(),
  aliases,
  nonEditableAliases: aliases,
  directMembersCount: z.string().optional(),
});
const userSchema = z.object({
  id: directoryId,
  primaryEmail: email,
  name: z.object({ fullName: z.string().optional() }).optional(),
  aliases,
  nonEditableAliases: aliases,
  isAdmin: z.boolean(),
  isDelegatedAdmin: z.boolean(),
  suspended: z.boolean().optional(),
});
const memberBase = z.object({ id: directoryId, role: z.enum(["MEMBER", "MANAGER", "OWNER"]) });
const memberSchema = z.discriminatedUnion("type", [
  memberBase.extend({ type: z.literal("USER"), email }),
  memberBase.extend({ type: z.enum(["GROUP", "CUSTOMER", "EXTERNAL"]), email: email.optional() }),
]);
const pageSchema = z.looseObject({
  kind: z.string().optional(),
  nextPageToken: z.string().optional(),
});
const groupFields = "id,email,name,aliases,nonEditableAliases,directMembersCount";
const userFields =
  "id,primaryEmail,name/fullName,aliases,nonEditableAliases,isAdmin,isDelegatedAdmin,suspended";
const memberFields = "id,email,type,role";

export type GoogleGroup = z.output<typeof groupSchema>;
export type GoogleUser = z.output<typeof userSchema>;
export type GoogleMember = z.output<typeof memberSchema>;
type MemberRole = Exclude<GoogleMember["role"], "OWNER">;
type Query = Readonly<Record<string, string>>;

function membersPath(groupId: string): string {
  return `/groups/${encodeURIComponent(groupId)}/members`;
}

function memberPath(groupId: string, memberId: string): string {
  return `${membersPath(groupId)}/${encodeURIComponent(memberId)}`;
}

export class GoogleDirectory {
  private readonly http: GoogleHttp;
  private readonly tokens: ServiceAccountTokens;

  constructor(http: GoogleHttp, tokens: ServiceAccountTokens) {
    this.http = http;
    this.tokens = tokens;
  }

  groups(query: Query): Promise<GoogleGroup[]> {
    return this.list("/groups", query, "groups", groupFields, groupSchema);
  }

  users(query: Query): Promise<GoogleUser[]> {
    return this.list("/users", query, "users", userFields, userSchema);
  }

  async checkUsers(query: Query): Promise<void> {
    const url = this.pageUrl("/users", query, "users", userFields, "1");
    await this.readPage(url, "users", userSchema);
  }

  members(groupId: string): Promise<GoogleMember[]> {
    return this.list(
      membersPath(groupId),
      { includeDerivedMembership: "false" },
      "members",
      memberFields,
      memberSchema,
    );
  }

  group(key: string): Promise<GoogleGroup | undefined> {
    return this.get(`/groups/${encodeURIComponent(key)}`, groupFields, groupSchema);
  }

  user(key: string): Promise<GoogleUser | undefined> {
    return this.get(`/users/${encodeURIComponent(key)}`, userFields, userSchema);
  }

  member(groupId: string, key: string): Promise<GoogleMember | undefined> {
    return this.get(memberPath(groupId, key), memberFields, memberSchema);
  }

  async addMember(groupId: string, email: string, role: MemberRole): Promise<number> {
    const response = await this.request(
      new URL(DIRECTORY_URL + membersPath(groupId)),
      "POST",
      [404, 409],
      { email, role },
    );
    return response.status;
  }

  async updateMember(groupId: string, memberId: string, role: MemberRole): Promise<boolean> {
    const response = await this.request(
      new URL(DIRECTORY_URL + memberPath(groupId, memberId)),
      "PUT",
      [404],
      { role },
    );
    return response.ok;
  }

  async deleteMember(groupId: string, memberId: string): Promise<boolean> {
    const response = await this.request(
      new URL(DIRECTORY_URL + memberPath(groupId, memberId)),
      "DELETE",
      [404],
    );
    return response.ok;
  }

  private async get<T extends z.ZodType>(
    path: string,
    fields: string,
    schema: T,
  ): Promise<z.output<T> | undefined> {
    const url = new URL(DIRECTORY_URL + path);
    url.searchParams.set("fields", fields);
    const response = await this.request(url, "GET", [404]);
    if (response.status === 404) return undefined;
    return parseGoogleResponse(schema, await readJson(response));
  }

  private async list<T extends z.ZodType>(
    path: string,
    query: Query,
    collection: string,
    fields: string,
    schema: T,
  ): Promise<z.output<T>[]> {
    const items: z.output<T>[] = [];
    const seen = new Set<string>();
    const url = this.pageUrl(path, query, collection, fields, "200");
    while (true) {
      const { entries, nextPageToken } = await this.readPage(url, collection, schema);
      for (const entry of entries) items.push(entry);
      if (!nextPageToken) return items;
      if (seen.has(nextPageToken)) {
        throw new ConnectorError("retryable", "system_unavailable", "Google repeated a page token");
      }
      seen.add(nextPageToken);
      url.searchParams.set("pageToken", nextPageToken);
    }
  }

  private pageUrl(
    path: string,
    query: Query,
    collection: string,
    fields: string,
    maxResults: string,
  ): URL {
    const url = new URL(DIRECTORY_URL + path);
    url.search = new URLSearchParams({
      ...query,
      maxResults,
      fields: `kind,nextPageToken,${collection}(${fields})`,
    }).toString();
    return url;
  }

  private async readPage<T extends z.ZodType>(url: URL, collection: string, schema: T) {
    const response = await this.request(url, "GET");
    const page = parseGoogleResponse(pageSchema, await readJson(response));
    const entries = page[collection];
    return {
      entries:
        entries === undefined && page.kind === `admin#directory#${collection}`
          ? []
          : parseGoogleResponse(z.array(schema), entries),
      nextPageToken: page.nextPageToken,
    };
  }

  private async request(
    url: URL,
    method: string,
    allowedStatuses: readonly number[] = [],
    body?: Readonly<Record<string, string>>,
  ): Promise<Response> {
    const token = await this.tokens.get();
    const headers = new Headers({ Authorization: `Bearer ${token.value}` });
    if (body) headers.set("Content-Type", "application/json");
    const response = await this.http.request(url, { method, headers, body: JSON.stringify(body) });
    const allowed = allowedStatuses.includes(response.status);
    if (allowed || (response.ok && method !== "GET") || response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
    }
    if (response.ok || allowed) return response;
    if (response.status === 401) {
      this.tokens.invalidate(token);
      throw new ConnectorSecretRejectedError("Google rejected the Directory API authorization");
    }
    return this.http.throwResponseError(response, await readJson(response));
  }
}
