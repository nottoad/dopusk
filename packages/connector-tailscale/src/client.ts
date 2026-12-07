import {
  type ConnectorAccount,
  ConnectorError,
  type ExternalRef,
  type MutationResult,
} from "@dopusk/connector-kit";
import { editPolicyMembership, readPolicyGroup } from "./policy";

interface PolicyClient {
  listMembers(object: string): Promise<readonly string[]>;
  grant(account: ConnectorAccount, ref: ExternalRef): Promise<MutationResult>;
  revoke(account: ConnectorAccount, ref: ExternalRef): Promise<MutationResult>;
}

export function normalizePolicyAccount(value: string, allowLocalAccount: boolean): string | null {
  const key = value.trim().toLowerCase();
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]*$/.test(key) &&
    (allowLocalAccount || !key.endsWith("@"))
    ? key
    : null;
}

export function createPolicyClient<Snapshot extends { readonly text: string }>(
  groups: readonly string[],
  allowLocalAccount: boolean,
  read: () => Promise<Snapshot>,
  write: (snapshot: Snapshot, text: string) => Promise<boolean>,
): PolicyClient {
  const scope = new Set(groups.map((group) => `group:${group}`));
  let pending = Promise.resolve();

  function requireScope(object: string): void {
    if (!scope.has(object)) {
      throw new ConnectorError("permanent", "system_denied", "Group is outside the policy scope");
    }
  }

  async function mutate(
    account: ConnectorAccount,
    { object }: ExternalRef,
    operation: "add" | "remove",
  ): Promise<MutationResult> {
    requireScope(object);
    const key = normalizePolicyAccount(account.externalId, allowLocalAccount);
    if (!key) {
      throw new ConnectorError(
        "permanent",
        "account_missing",
        "Expected an email-like account key",
      );
    }

    const result = pending.then(async (): Promise<MutationResult> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const snapshot = await read();
        const edit = editPolicyMembership(snapshot.text, object, key, operation);
        if (edit.result === "already") return edit;
        if (await write(snapshot, edit.text)) return { result: "changed" };
      }
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Policy changed during the update",
      );
    });
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  return {
    async listMembers(object) {
      requireScope(object);
      const snapshot = await read();
      return readPolicyGroup(snapshot.text, object).members.map(({ value }) => value);
    },
    grant: (account, ref) => mutate(account, ref, "add"),
    revoke: (account, ref) => mutate(account, ref, "remove"),
  };
}
