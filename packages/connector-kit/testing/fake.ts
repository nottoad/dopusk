import { z } from "zod";
import type {
  ConnectionCheck,
  Connector,
  ConnectorAccount,
  ConnectorSchema,
  ExternalMember,
  ExternalObject,
  GrantOptions,
  MutationResult,
} from "../src/connector";
import { ConnectorError } from "../src/error";
import type { ConnectorFixture, ConnectorFixtureOptions } from "./contract";

const fakeExternalRefSchema = z.object({ object: z.string().min(1) });

export type FakeExternalRef = z.output<typeof fakeExternalRefSchema>;

export const FAKE_CONNECTOR_SCHEMA: ConnectorSchema<FakeExternalRef> = {
  type: "fake",
  capabilities: [],
  externalRef: fakeExternalRefSchema,
};

export interface FakeConnectorOptions {
  readonly capabilities?: ConnectorSchema["capabilities"];
  readonly accounts?: readonly ConnectorAccount[];
  // object → group name
  readonly groups?: Readonly<Record<string, string>>;
  readonly roles?: readonly string[];
  // object → external ids of member accounts
  readonly members?: Readonly<Record<string, readonly string[]>>;
  readonly pageSize?: number;
  // 1-based page of any list that fails with a retryable error
  readonly failOnPage?: number;
}

export interface FakeMembership {
  readonly expiresAt?: Date;
}

async function readPages<T>(
  items: readonly T[],
  pageSize: number,
  failOnPage: number | undefined,
): Promise<T[]> {
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const out: T[] = [];
  for (let page = 1; page <= pages; page += 1) {
    if (page === failOnPage) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        `Fake connector: page ${page} of ${pages} failed`,
      );
    }
    out.push(...items.slice((page - 1) * pageSize, page * pageSize));
  }
  return out;
}

export class FakeConnector implements Connector<FakeExternalRef> {
  // externalId → login
  readonly accounts = new Map<string, string | undefined>();
  // object → group name
  readonly groups = new Map<string, string>();
  readonly roles = new Set<string>();
  // object → account externalId → membership
  readonly memberships = new Map<string, Map<string, FakeMembership>>();

  private readonly pageSize: number;
  private readonly failOnPage: number | undefined;
  private readonly capabilities: ConnectorSchema["capabilities"];

  constructor(options: FakeConnectorOptions = {}) {
    for (const account of options.accounts ?? []) {
      this.accounts.set(account.externalId, account.login);
    }
    for (const [object, name] of Object.entries(options.groups ?? {})) {
      this.groups.set(object, name);
    }
    for (const role of options.roles ?? []) {
      this.roles.add(role);
    }
    for (const [object, accountIds] of Object.entries(options.members ?? {})) {
      this.memberships.set(object, new Map(accountIds.map((externalId) => [externalId, {}])));
    }
    this.pageSize = options.pageSize ?? 2;
    this.failOnPage = options.failOnPage;
    this.capabilities = options.capabilities ?? FAKE_CONNECTOR_SCHEMA.capabilities;
  }

  describe(): ConnectorSchema<FakeExternalRef> {
    return { ...FAKE_CONNECTOR_SCHEMA, capabilities: this.capabilities };
  }

  async check(): Promise<ConnectionCheck> {
    return { reachable: true, missingPermissions: [], warnings: [] };
  }

  async listObjects(): Promise<readonly ExternalObject[]> {
    const objects: ExternalObject[] = [
      ...[...this.groups].map(([externalId, name]) => ({
        kind: "group" as const,
        externalId,
        name,
        attrs: {},
      })),
      ...[...this.roles].map((externalId) => ({
        kind: "role" as const,
        externalId,
        name: externalId,
        attrs: {},
      })),
      ...[...this.accounts].map(([externalId, login]) => ({
        kind: "account" as const,
        externalId,
        name: login ?? externalId,
        attrs: {},
      })),
    ];
    return readPages(objects, this.pageSize, this.failOnPage);
  }

  async listMembers(object: string): Promise<readonly ExternalMember[]> {
    if (!this.groups.has(object)) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        `Fake connector: group "${object}" not found`,
      );
    }
    const members = this.memberships.get(object);
    const list: ExternalMember[] = members
      ? [...members].map(([externalId, membership]) => ({
          account: { externalId, login: this.accounts.get(externalId) },
          attrs: membership.expiresAt ? { expiresAt: membership.expiresAt.toISOString() } : {},
        }))
      : [];
    return readPages(list, this.pageSize, this.failOnPage);
  }

  async grant(
    account: ConnectorAccount,
    ref: FakeExternalRef,
    options?: GrantOptions,
  ): Promise<MutationResult> {
    if (!this.accounts.has(account.externalId)) {
      throw new ConnectorError(
        "permanent",
        "account_missing",
        `Fake connector: account "${account.externalId}" not found`,
      );
    }
    if (!this.groups.has(ref.object)) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        `Fake connector: group "${ref.object}" not found`,
      );
    }
    const members = this.memberships.get(ref.object) ?? new Map<string, FakeMembership>();
    const existing = members.get(account.externalId);
    if (existing) {
      const nextExpires = options?.expiresAt;
      if (nextExpires === undefined || nextExpires.getTime() === existing.expiresAt?.getTime()) {
        return { result: "already" };
      }
      // Extension moves the member's expiry, as the GitLab connector does on re-grant.
      members.set(account.externalId, { expiresAt: nextExpires });
      return { result: "changed" };
    }
    members.set(account.externalId, options?.expiresAt ? { expiresAt: options.expiresAt } : {});
    this.memberships.set(ref.object, members);
    return { result: "changed" };
  }

  async revoke(account: ConnectorAccount, ref: FakeExternalRef): Promise<MutationResult> {
    if (this.memberships.get(ref.object)?.delete(account.externalId)) {
      return { result: "changed" };
    }
    return { result: "already" };
  }
}

export interface FakeConnectorFixture extends ConnectorFixture<FakeExternalRef> {
  readonly connector: FakeConnector;
}

export function createFakeConnectorFixture(
  options: ConnectorFixtureOptions = {},
): FakeConnectorFixture {
  const connector = new FakeConnector({
    accounts: [
      { externalId: "u-1", login: "alice" },
      { externalId: "u-2", login: "bob" },
      { externalId: "u-3", login: "carol" },
    ],
    groups: { "/alpha": "Alpha", "/beta": "Beta", "/gamma": "Gamma" },
    roles: ["reader", "writer", "admin"],
    members: { "/alpha": ["u-2", "u-3"] },
    pageSize: 1,
    failOnPage: options.failOnPage,
  });
  return {
    connector,
    ref: { object: "/alpha" },
    account: { externalId: "u-1", login: "alice" },
    missingRef: { object: "/missing-group" },
    missingAccount: { externalId: "missing-account" },
  };
}
