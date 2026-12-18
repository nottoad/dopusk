import { z } from "zod";

export const databasePasswordOrderBodySchema = z.strictObject({
  recipientKey: z.base64url().length(1622),
});
export type DatabasePasswordOrderBody = z.output<typeof databasePasswordOrderBodySchema>;

export const databasePasswordPickupResponseSchema = z.strictObject({
  sealed: z.base64url(),
});
export type DatabasePasswordPickupResponse = z.output<typeof databasePasswordPickupResponseSchema>;

export const databasePasswordRefusedReasonSchema = z.enum([
  "grant_not_active",
  "password_reissue_off",
  "password_order_pending",
  "account_missing",
  "yandex_mdb_user_conflict",
  "yandex_mdb_auth_method_mismatch",
  "mail_not_configured",
  "email_missing",
]);
export type DatabasePasswordRefusedReason = z.output<typeof databasePasswordRefusedReasonSchema>;
