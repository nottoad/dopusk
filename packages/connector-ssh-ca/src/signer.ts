import { ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { concat, decodeBase64, encodeBase64, SshReader, sshString } from "./ssh-wire";

const OPENSSH_MAGIC = "openssh-key-v1\0";
const ED25519 = "ssh-ed25519";
// RFC 8410 PKCS#8 prefix for a 32-byte Ed25519 seed.
const PKCS8_PREFIX = Uint8Array.of(
  0x30,
  0x2e,
  0x02,
  0x01,
  0x00,
  0x30,
  0x05,
  0x06,
  0x03,
  0x2b,
  0x65,
  0x70,
  0x04,
  0x22,
  0x04,
  0x20,
);

export interface SshCaSigner {
  readonly publicKey: Uint8Array<ArrayBuffer>;
  sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
}

function rejectedKey(): ConnectorSecretRejectedError {
  return new ConnectorSecretRejectedError("Expected an unencrypted Ed25519 SSH CA private key");
}

function readOpenSshKey(bytes: Uint8Array<ArrayBuffer>) {
  const reader = new SshReader(bytes);
  const magic = new TextDecoder().decode(reader.take(OPENSSH_MAGIC.length));
  if (
    magic !== OPENSSH_MAGIC ||
    reader.text() !== "none" ||
    reader.text() !== "none" ||
    reader.string().length !== 0 ||
    reader.uint32() !== 1
  ) {
    throw rejectedKey();
  }

  const publicKey = reader.string();
  const privateSection = reader.string();
  const fields = new SshReader(privateSection);
  const firstCheck = fields.uint32();
  const secondCheck = fields.uint32();
  if (
    reader.remaining.length !== 0 ||
    privateSection.length % 8 !== 0 ||
    firstCheck !== secondCheck ||
    fields.text() !== ED25519
  ) {
    throw rejectedKey();
  }

  const publicBytes = fields.string();
  const secretBytes = fields.string();
  fields.string(); // Comment
  const padding = fields.remaining;
  if (
    publicBytes.length !== 32 ||
    secretBytes.length !== 64 ||
    !publicBytes.every((byte, index) => byte === secretBytes[index + 32]) ||
    encodeBase64(publicKey) !==
      encodeBase64(concat([sshString(ED25519), sshString(publicBytes)])) ||
    padding.length >= 8 ||
    !padding.every((byte, index) => byte === index + 1)
  ) {
    throw rejectedKey();
  }
  return {
    pkcs8: concat([PKCS8_PREFIX, secretBytes.subarray(0, 32)]),
    publicKey: publicKey.slice(),
  };
}

export async function createSshCaSigner(
  privateKey: string | undefined,
  expectedPublicKey: string,
): Promise<SshCaSigner> {
  const pem = privateKey?.trim();
  if (!pem || pem.length > 16_384) {
    throw rejectedKey();
  }
  const match =
    /^-----BEGIN (OPENSSH PRIVATE KEY|PRIVATE KEY)-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END \1-----$/.exec(
      pem,
    );
  if (!match?.[2]) {
    throw rejectedKey();
  }

  let key: CryptoKey;
  let publicKey: Uint8Array<ArrayBuffer>;
  try {
    const bytes = decodeBase64(match[2].replace(/[\r\n]/g, ""));
    const decoded = match[1] === "OPENSSH PRIVATE KEY" ? readOpenSshKey(bytes) : { pkcs8: bytes };
    try {
      key = await crypto.subtle.importKey("pkcs8", decoded.pkcs8, "Ed25519", true, ["sign"]);
    } finally {
      decoded.pkcs8.fill(0);
      bytes.fill(0);
    }
    const { x } = await crypto.subtle.exportKey("jwk", key);
    if (!x) {
      throw rejectedKey();
    }
    const raw = decodeBase64(x.replace(/-/g, "+").replace(/_/g, "/"));
    publicKey = concat([sshString(ED25519), sshString(raw)]);
    if ("publicKey" in decoded && encodeBase64(decoded.publicKey) !== encodeBase64(publicKey)) {
      throw rejectedKey();
    }
  } catch {
    throw rejectedKey();
  }

  if (`${ED25519} ${encodeBase64(publicKey)}` !== expectedPublicKey) {
    throw new ConnectorSecretRejectedError(
      "SSH CA private key does not match the configured public key",
    );
  }

  return {
    publicKey,
    sign: async (data) => new Uint8Array(await crypto.subtle.sign("Ed25519", key, data)),
  };
}
