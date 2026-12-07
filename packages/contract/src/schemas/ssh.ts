import { z } from "zod";
import {
  createListQuerySchema,
  createListResponseSchema,
  isoDatetimeSchema,
  optionalQueryPositiveId,
  optionalQueryString,
  paramCodeSchema,
  positiveIdSchema,
} from "../common";

const sshCertificateSerialSchema = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .refine((serial) => serial.length < 19 || serial <= "9223372036854775807");
const optionalSerial = optionalQueryString.pipe(sshCertificateSerialSchema.optional());

export const requestSshCertificateBodySchema = z.object({
  system: z.string().trim().min(1),
  publicKey: z.string(),
  grantIds: z.array(positiveIdSchema).min(1).max(256).optional(),
});
export type RequestSshCertificateBody = z.infer<typeof requestSshCertificateBodySchema>;

export const listSshCertificatesQuerySchema = createListQuerySchema({
  filters: {
    person: optionalQueryPositiveId,
    system: optionalQueryString,
    serial: optionalSerial,
  },
}).extend({ cursor: optionalSerial });
export type ListSshCertificatesQuery = z.infer<typeof listSshCertificatesQuerySchema>;

const sshCertificateValiditySchema = z.object({
  serial: sshCertificateSerialSchema,
  principals: z.array(z.string()).min(1),
  validAfter: isoDatetimeSchema,
  validBefore: isoDatetimeSchema,
});

export const sshCertificateResultSchema = sshCertificateValiditySchema.extend({
  certificate: z.string().min(1),
});
export type SshCertificateResult = z.infer<typeof sshCertificateResultSchema>;

export const sshCertificateListResponseSchema = createListResponseSchema(
  sshCertificateValiditySchema.extend({
    personId: positiveIdSchema,
    system: paramCodeSchema,
    keyFingerprint: z.string(),
    caFingerprint: z.string(),
    issuedAt: isoDatetimeSchema,
  }),
);
export type SshCertificateListResponse = z.infer<typeof sshCertificateListResponseSchema>;

export const sshCaResponseSchema = z.object({
  caPublicKey: z.string().min(1),
  additionalTrustedKeys: z.array(z.string().min(1)),
});
export type SshCaResponse = z.infer<typeof sshCaResponseSchema>;
