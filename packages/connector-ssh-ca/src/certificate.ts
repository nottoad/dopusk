import type { ClockLike } from "@dopusk/config";
import { ConnectorError } from "@dopusk/connector-kit";
import { OPENSSH_KEY_SUFFIX, parseSshPublicKey } from "./public-key";
import { createSshCaExternalRefSchema, type SshCaConnectionConfig } from "./schema";
import type { SshCaSigner } from "./signer";
import { concat, encodeBase64, sshString, uint32, uint64 } from "./ssh-wire";

const CLOCK_SKEW_SECONDS = 5 * 60;
const MAX_SERIAL = (1n << 64n) - 1n;
const MAX_PRINCIPALS = 256;

export interface IssueSshCertificateInput {
  readonly userPublicKey: string;
  readonly serial: bigint;
  readonly login: string;
  readonly principals: readonly string[];
  readonly expiresAt?: Date;
}

export interface IssuedSshCertificate {
  readonly certificate: string;
  readonly validAfter: Date;
  readonly validBefore: Date;
  readonly principals: readonly string[];
}

export async function issueSshCertificate(
  signer: SshCaSigner,
  config: SshCaConnectionConfig,
  clock: ClockLike,
  input: IssueSshCertificateInput,
): Promise<IssuedSshCertificate> {
  const { serial, login } = input;
  if (serial < 1n || serial > MAX_SERIAL || login.length === 0 || /[\p{C}\s]/u.test(login)) {
    throw new ConnectorError("permanent", "system_denied", "Invalid SSH certificate identity");
  }

  const principals = [...new Set(input.principals)].sort();
  const externalRef = createSshCaExternalRefSchema(config.forbiddenLogins);
  if (
    principals.length === 0 ||
    principals.length > MAX_PRINCIPALS ||
    principals.some((object) => !externalRef.safeParse({ object }).success)
  ) {
    throw new ConnectorError("permanent", "system_denied", "Invalid SSH certificate principals");
  }

  const nowMs = clock.now().getTime();
  const ttlMs = Number(config.certTtl.slice(0, -1)) * 3_600_000;
  const validAfter = Math.max(0, Math.floor(nowMs / 1000) - CLOCK_SKEW_SECONDS);
  const validBefore = Math.floor(
    Math.min(nowMs + ttlMs, input.expiresAt?.getTime() ?? Infinity) / 1000,
  );
  if (!Number.isFinite(validBefore) || !(validBefore > nowMs / 1000)) {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "SSH certificate has no remaining validity",
    );
  }

  const { type, fields } = parseSshPublicKey(input.userPublicKey);
  const certificateType = `${type.replace(OPENSSH_KEY_SUFFIX, "")}-cert-v01${OPENSSH_KEY_SUFFIX}`;
  const keyId = `dopusk:${login}:${serial}`;
  const criticalOptions = config.sourceAddresses.length
    ? concat([sshString("source-address"), sshString(sshString(config.sourceAddresses.join(",")))])
    : "";
  const extensions = [...new Set(config.extensions)]
    .sort()
    .flatMap((extension) => [sshString(extension), sshString("")]);
  const signedData = concat([
    sshString(certificateType),
    sshString(crypto.getRandomValues(new Uint8Array(32))),
    fields,
    uint64(serial),
    uint32(1),
    sshString(keyId),
    sshString(concat(principals.map(sshString))),
    uint64(BigInt(validAfter)),
    uint64(BigInt(validBefore)),
    sshString(criticalOptions),
    sshString(concat(extensions)),
    sshString(""),
    sshString(signer.publicKey),
  ]);
  const signature = concat([sshString("ssh-ed25519"), sshString(await signer.sign(signedData))]);
  const certificate = concat([signedData, sshString(signature)]);
  return {
    certificate: `${certificateType} ${encodeBase64(certificate)} ${keyId}\n`,
    validAfter: new Date(validAfter * 1000),
    validBefore: new Date(validBefore * 1000),
    principals,
  };
}
