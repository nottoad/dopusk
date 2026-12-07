import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";

const emailSchema = z.email().toLowerCase();
const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const groupEmailSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/^group:/, ""))
  .pipe(emailSchema);

export const googleWorkspaceExternalRefSchema = z.strictObject({
  object: z
    .string()
    .trim()
    .startsWith("group:")
    .transform((value) => value.slice("group:".length))
    .pipe(emailSchema)
    .transform((email) => `group:${email}`),
  memberRole: z.enum(["MEMBER", "MANAGER"]).optional(),
});

export type GoogleWorkspaceExternalRef = z.output<typeof googleWorkspaceExternalRefSchema>;

export const googleWorkspaceConnectionSchema = z.strictObject({
  domain: domainSchema,
  customerId: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  delegatedAdmin: emailSchema.optional(),
  createAccounts: z.literal(false).optional(),
  manageAccounts: z.literal(false).optional(),
  scope: z
    .strictObject({
      groups: z.array(groupEmailSchema).optional(),
      groupDomain: domainSchema.optional(),
    })
    .optional(),
  protectedAccounts: z.array(z.string().trim().min(1)).optional(),
  forbiddenGroups: z.array(groupEmailSchema).optional(),
});

export type GoogleWorkspaceConnection = z.output<typeof googleWorkspaceConnectionSchema>;

export const GOOGLE_WORKSPACE_CONNECTOR_TYPE = "google-workspace";

export const GOOGLE_WORKSPACE_CONNECTOR_SCHEMA: ConnectorSchema<GoogleWorkspaceExternalRef> = {
  type: GOOGLE_WORKSPACE_CONNECTOR_TYPE,
  capabilities: [],
  externalRef: googleWorkspaceExternalRefSchema,
  namingPath(object) {
    if (!object.startsWith("group:")) return null;
    const email = emailSchema.safeParse(object.slice("group:".length));
    if (!email.success) return null;
    const at = email.data.lastIndexOf("@");
    return `${email.data.slice(at + 1)}/${email.data.slice(0, at)}`;
  },
  accountDirectory: "external",
  credentialLabel: "service_account_key",
  credentialName: "Google Workspace service account key",
  supportsGroupImport: true,
  requiresDirectMembershipForEnforce: true,
  connectionSchema: googleWorkspaceConnectionSchema,
  secretKeys: ["serviceAccountKeyEnv"],
};
