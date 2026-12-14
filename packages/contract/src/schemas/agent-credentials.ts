import { z } from "zod";
import {
  createListQuerySchema,
  createListResponseSchema,
  isoDatetimeSchema,
  personSummarySchema,
} from "../common";

export const AGENT_SCOPES = [
  "mcp:read",
  "mcp:request",
  "mcp:approve",
  "mcp:drift",
  "mcp:offboard",
] as const;
export const agentScopeSchema = z.enum(AGENT_SCOPES);
export type AgentScope = z.infer<typeof agentScopeSchema>;

// Only an administrator may hold these scopes, because only an administrator may use their tools.
export const ADMIN_AGENT_SCOPES = [
  "mcp:drift",
  "mcp:offboard",
] as const satisfies readonly AgentScope[];

export const MAX_AGENT_CREDENTIAL_TTL_DAYS = 90;
export const MAX_AGENT_CREDENTIAL_LABEL_LENGTH = 64;

const CONTROL_CHARACTER = /\p{Cc}/u;

export const agentCredentialLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_AGENT_CREDENTIAL_LABEL_LENGTH)
  .refine((value) => !CONTROL_CHARACTER.test(value), "Must not contain control characters");

export const agentCredentialSchema = z.object({
  id: z.uuid(),
  label: z.string().min(1).optional(),
  scopes: z.array(agentScopeSchema).min(1),
  createdAt: isoDatetimeSchema,
  expiresAt: isoDatetimeSchema,
  revokedAt: isoDatetimeSchema.optional(),
});
export type AgentCredential = z.infer<typeof agentCredentialSchema>;

export const adminAgentCredentialSchema = agentCredentialSchema.extend({
  person: personSummarySchema,
});
export type AdminAgentCredential = z.infer<typeof adminAgentCredentialSchema>;

export const myAgentCredentialsResponseSchema = z.object({
  items: z.array(agentCredentialSchema),
});
export type MyAgentCredentialsResponse = z.infer<typeof myAgentCredentialsResponseSchema>;

export const adminAgentCredentialsListQuerySchema = createListQuerySchema({ filters: {} });
export type AdminAgentCredentialsListQuery = z.infer<typeof adminAgentCredentialsListQuerySchema>;

export const adminAgentCredentialsListResponseSchema = createListResponseSchema(
  adminAgentCredentialSchema,
);
export type AdminAgentCredentialsListResponse = z.infer<
  typeof adminAgentCredentialsListResponseSchema
>;

export const createAgentCredentialBodySchema = z.object({
  label: agentCredentialLabelSchema.optional(),
  scopes: z.array(agentScopeSchema).min(1).max(AGENT_SCOPES.length),
  ttlDays: z.number().int().min(1).max(MAX_AGENT_CREDENTIAL_TTL_DAYS),
});
export type CreateAgentCredentialBody = z.infer<typeof createAgentCredentialBodySchema>;

// `token` is the only time the secret leaves the server; the database keeps its SHA-256 digest.
export const createAgentCredentialResponseSchema = z.object({
  credential: agentCredentialSchema,
  token: z.string().min(1),
});
export type CreateAgentCredentialResponse = z.infer<typeof createAgentCredentialResponseSchema>;

export const agentCredentialParamsSchema = z.object({ id: z.uuid() });

export const revokeAgentCredentialResponseSchema = z.object({ revoked: z.literal(true) });
export type RevokeAgentCredentialResponse = z.infer<typeof revokeAgentCredentialResponseSchema>;
