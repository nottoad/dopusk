import {
  createSshCaExternalRefSchema,
  sshCaConnectionSchema,
  sshPrincipalSchema,
} from "@dopusk/connector-ssh-ca/schema";
import { z } from "zod";

export const sshCatalogFieldsSchema = z.object({ hostGroup: z.string(), login: z.string() });
export type SshCatalogDraft = z.infer<typeof sshCatalogFieldsSchema>;

export function splitSshPrincipal(principal: string): SshCatalogDraft {
  const separator = principal.indexOf(".");
  return separator < 0
    ? { hostGroup: principal, login: "" }
    : { hostGroup: principal.slice(0, separator), login: principal.slice(separator + 1) };
}

export function buildSshPrincipal({ hostGroup, login }: SshCatalogDraft): string {
  return `${hostGroup}.${login}`;
}

export function getSshCatalogError(value: SshCatalogDraft, connection: unknown) {
  const principal = buildSshPrincipal(value);
  if (!sshPrincipalSchema.safeParse(principal).success) return "catalogAdmin.err.sshPrincipal";
  const config = sshCaConnectionSchema.safeParse(connection);
  const externalRef = createSshCaExternalRefSchema(
    config.success ? config.data.forbiddenLogins : undefined,
  );
  if (!externalRef.safeParse({ object: principal }).success)
    return "catalogAdmin.err.sshLoginForbidden";
}
