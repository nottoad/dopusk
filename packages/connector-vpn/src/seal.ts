export const VPN_PRIVATE_KEY_PLACEHOLDER = "__DOPUSK_VPN_PRIVATE_KEY__";

const VERSION = 0x02;
const ML_KEM = "ML-KEM-768";
const ML_KEM_PUBLIC_KEY_BYTES = 1184;
const ML_KEM_CIPHERTEXT_BYTES = 1088;
const X25519 = "X25519";
const X25519_PUBLIC_KEY_BYTES = 32;
const RECIPIENT_KEY_BYTES = ML_KEM_PUBLIC_KEY_BYTES + X25519_PUBLIC_KEY_BYTES;
const EPHEMERAL_KEY_OFFSET = 1 + ML_KEM_CIPHERTEXT_BYTES;
const IV_OFFSET = EPHEMERAL_KEY_OFFSET + X25519_PUBLIC_KEY_BYTES;
const CIPHERTEXT_OFFSET = IV_OFFSET + 12;
const TAG_BYTES = 16;

// The modern WebCrypto methods are newer than TypeScript's DOM declarations.
type KemSubtleCrypto = SubtleCrypto & {
  importKey(
    format: "raw-public",
    keyData: BufferSource,
    algorithm: typeof ML_KEM,
    extractable: false,
    keyUsages: ["encapsulateBits"],
  ): Promise<CryptoKey>;
  encapsulateBits(
    algorithm: typeof ML_KEM,
    key: CryptoKey,
  ): Promise<{ sharedKey: ArrayBuffer; ciphertext: ArrayBuffer }>;
  decapsulateBits(
    algorithm: typeof ML_KEM,
    key: CryptoKey,
    ciphertext: BufferSource,
  ): Promise<ArrayBuffer>;
};

export interface VpnProfileSealContext {
  deviceId: string;
  grantId: string;
  taskId: string;
  personId: string;
  deviceKeyFingerprint: string;
}

export interface VpnProfileRecipient {
  publicKey: Uint8Array;
  mlKemPrivateKey: CryptoKey;
  x25519PrivateKey: CryptoKey;
}

function concatenate(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function copyRecipientKey(publicKey: Uint8Array): Uint8Array<ArrayBuffer> {
  if (publicKey.length !== RECIPIENT_KEY_BYTES) {
    throw new RangeError("Invalid VPN profile recipient key length");
  }
  return Uint8Array.from(publicKey);
}

async function deriveProfileKey(
  mlKemSecret: ArrayBuffer,
  x25519Secret: ArrayBuffer,
  recipientKey: Uint8Array<ArrayBuffer>,
  exchange: Uint8Array<ArrayBuffer>,
  context: VpnProfileSealContext,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const mlKemBytes = new Uint8Array(mlKemSecret);
  const x25519Bytes = new Uint8Array(x25519Secret);
  const secret = concatenate(mlKemBytes, x25519Bytes);
  mlKemBytes.fill(0);
  x25519Bytes.fill(0);
  try {
    const baseKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const salt = await crypto.subtle.digest("SHA-256", concatenate(recipientKey, exchange));
    const info = new TextEncoder().encode(
      JSON.stringify([
        "dopusk/vpn-profile/v2",
        context.deviceId,
        context.grantId,
        context.taskId,
        context.personId,
        context.deviceKeyFingerprint,
      ]),
    );
    return await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      [usage],
    );
  } finally {
    secret.fill(0);
  }
}

export async function sealProfile(
  profile: string,
  recipientKey: Uint8Array,
  context: VpnProfileSealContext,
): Promise<Uint8Array<ArrayBuffer>> {
  const subtle = crypto.subtle as KemSubtleCrypto;
  const publicKey = copyRecipientKey(recipientKey);
  const [mlKem, x25519, ephemeral] = await Promise.all([
    subtle.importKey("raw-public", publicKey.subarray(0, ML_KEM_PUBLIC_KEY_BYTES), ML_KEM, false, [
      "encapsulateBits",
    ]),
    crypto.subtle.importKey("raw", publicKey.subarray(ML_KEM_PUBLIC_KEY_BYTES), X25519, false, []),
    crypto.subtle.generateKey(X25519, false, ["deriveBits"]),
  ]);
  const ephemeralPublicKey = await crypto.subtle.exportKey("raw", ephemeral.publicKey);
  const { sharedKey, ciphertext } = await subtle.encapsulateBits(ML_KEM, mlKem);
  const x25519Secret = await crypto.subtle.deriveBits(
    { name: X25519, public: x25519 },
    ephemeral.privateKey,
    256,
  );
  const exchange = concatenate(
    Uint8Array.of(VERSION),
    new Uint8Array(ciphertext),
    new Uint8Array(ephemeralPublicKey),
  );
  const key = await deriveProfileKey(
    sharedKey,
    x25519Secret,
    publicKey,
    exchange,
    context,
    "encrypt",
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(profile),
  );
  return concatenate(exchange, iv, new Uint8Array(encrypted));
}

export async function openProfile(
  sealed: Uint8Array,
  recipient: VpnProfileRecipient,
  context: VpnProfileSealContext,
): Promise<string> {
  if (sealed[0] !== VERSION) {
    throw new RangeError("Unsupported VPN profile seal version");
  }
  if (sealed.length < CIPHERTEXT_OFFSET + TAG_BYTES) {
    throw new RangeError("Truncated VPN profile seal");
  }
  const subtle = crypto.subtle as KemSubtleCrypto;
  const bytes = Uint8Array.from(sealed);
  const publicKey = copyRecipientKey(recipient.publicKey);
  const ephemeral = await crypto.subtle.importKey(
    "raw",
    bytes.subarray(EPHEMERAL_KEY_OFFSET, IV_OFFSET),
    X25519,
    false,
    [],
  );
  const mlKemSecret = await subtle.decapsulateBits(
    ML_KEM,
    recipient.mlKemPrivateKey,
    bytes.subarray(1, EPHEMERAL_KEY_OFFSET),
  );
  const x25519Secret = await crypto.subtle.deriveBits(
    { name: X25519, public: ephemeral },
    recipient.x25519PrivateKey,
    256,
  );
  const key = await deriveProfileKey(
    mlKemSecret,
    x25519Secret,
    publicKey,
    bytes.subarray(0, IV_OFFSET),
    context,
    "decrypt",
  );
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.subarray(IV_OFFSET, CIPHERTEXT_OFFSET) },
    key,
    bytes.subarray(CIPHERTEXT_OFFSET),
  );
  return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
}
