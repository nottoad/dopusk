import { matchesAccountIdentifierSet, normalizeAccountIdentifiers } from "../reconcile";

export type ImportAccountListKey =
  | "excludeAccounts"
  | "serviceAccounts"
  | "legacyAccounts"
  | "externalAccounts";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseImportAccountList(
  connection: Readonly<Record<string, unknown>> | undefined,
  key: ImportAccountListKey,
): Set<string> {
  const rawImport: unknown = connection?.import;
  const record = isPlainRecord(rawImport) ? rawImport : {};
  const values = record[key];
  const strings = (Array.isArray(values) ? values : []).filter(
    (value): value is string => typeof value === "string",
  );
  return new Set(normalizeAccountIdentifiers(strings));
}

export function excludedImportAccounts(
  connection: Readonly<Record<string, unknown>> | undefined,
): Set<string> {
  return parseImportAccountList(connection, "excludeAccounts");
}

// Login and external id only, as in the member import; the snapshot email never matches.
export function isExcludedImportAccount(
  connection: Readonly<Record<string, unknown>> | undefined,
  account: { external_id: string; login: string | null },
): boolean {
  return matchesAccountIdentifierSet(account, undefined, excludedImportAccounts(connection));
}
