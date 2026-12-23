export const SEAL_VERSION = 0x02;
const ML_KEM = "ML-KEM-768";
export const ML_KEM_PUBLIC_KEY_BYTES = 1184;
export const ML_KEM_CIPHERTEXT_BYTES = 1088;
const ML_KEM_SHARED_SECRET_BYTES = 32;
const X25519 = "X25519";
export const X25519_PUBLIC_KEY_BYTES = 32;
export const SEAL_RECIPIENT_KEY_BYTES = ML_KEM_PUBLIC_KEY_BYTES + X25519_PUBLIC_KEY_BYTES;
const EPHEMERAL_KEY_OFFSET = 1 + ML_KEM_CIPHERTEXT_BYTES;
const IV_OFFSET = EPHEMERAL_KEY_OFFSET + X25519_PUBLIC_KEY_BYTES;
const CIPHERTEXT_OFFSET = IV_OFFSET + 12;
const TAG_BYTES = 16;
export const SEAL_MIN_BYTES = CIPHERTEXT_OFFSET + TAG_BYTES;

export const SERVICE_CREDENTIAL_SEAL_LABEL = "dopusk/service-credential/v1";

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

// For a runtime without native ML-KEM. The returned buffer is zeroed after use.
export type MlKemDecapsulator = (
  ciphertext: Uint8Array<ArrayBuffer>,
) => Promise<ArrayBuffer | Uint8Array<ArrayBuffer>> | ArrayBuffer | Uint8Array<ArrayBuffer>;

export interface SealedRecipient {
  publicKey: Uint8Array;
  mlKemPrivateKey: CryptoKey | MlKemDecapsulator;
  x25519PrivateKey: CryptoKey;
}

export interface ServiceCredentialSealContext {
  credentialId: string;
  grantId: string;
  taskId: string;
  ownerPersonId: string;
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
  if (publicKey.length !== SEAL_RECIPIENT_KEY_BYTES) {
    throw new RangeError("Invalid recipient key length");
  }
  return Uint8Array.from(publicKey);
}

async function deriveSealKey(
  mlKemBytes: Uint8Array,
  x25519Bytes: Uint8Array,
  recipientKey: Uint8Array<ArrayBuffer>,
  exchange: Uint8Array<ArrayBuffer>,
  label: string,
  contextFields: readonly string[],
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const secret = concatenate(mlKemBytes, x25519Bytes);
  mlKemBytes.fill(0);
  x25519Bytes.fill(0);
  try {
    const baseKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const salt = await crypto.subtle.digest("SHA-256", concatenate(recipientKey, exchange));
    const info = new TextEncoder().encode(JSON.stringify([label, ...contextFields]));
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

export async function validateRecipientPublicKey(recipientKey: Uint8Array): Promise<void> {
  const subtle = crypto.subtle as KemSubtleCrypto;
  const publicKey = copyRecipientKey(recipientKey);
  await subtle.importKey(
    "raw-public",
    publicKey.subarray(0, ML_KEM_PUBLIC_KEY_BYTES),
    ML_KEM,
    false,
    ["encapsulateBits"],
  );
  const x25519 = await crypto.subtle.importKey(
    "raw",
    publicKey.subarray(ML_KEM_PUBLIC_KEY_BYTES),
    X25519,
    false,
    [],
  );
  const probe = await crypto.subtle.generateKey(X25519, false, ["deriveBits"]);
  const shared = await crypto.subtle.deriveBits(
    { name: X25519, public: x25519 },
    probe.privateKey,
    256,
  );
  new Uint8Array(shared).fill(0);
}

export async function sealForRecipient(
  plaintext: string,
  recipientKey: Uint8Array,
  label: string,
  contextFields: readonly string[],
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
  const mlKemBytes = new Uint8Array(sharedKey);
  let x25519Bytes: Uint8Array | undefined;
  try {
    x25519Bytes = new Uint8Array(
      await crypto.subtle.deriveBits({ name: X25519, public: x25519 }, ephemeral.privateKey, 256),
    );
    const exchange = concatenate(
      Uint8Array.of(SEAL_VERSION),
      new Uint8Array(ciphertext),
      new Uint8Array(ephemeralPublicKey),
    );
    const key = await deriveSealKey(
      mlKemBytes,
      x25519Bytes,
      publicKey,
      exchange,
      label,
      contextFields,
      "encrypt",
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(plaintext),
    );
    return concatenate(exchange, iv, new Uint8Array(encrypted));
  } finally {
    mlKemBytes.fill(0);
    x25519Bytes?.fill(0);
  }
}

export async function openForRecipient(
  sealed: Uint8Array,
  recipient: SealedRecipient,
  label: string,
  contextFields: readonly string[],
): Promise<string> {
  if (sealed[0] !== SEAL_VERSION) {
    throw new RangeError("Unsupported seal version");
  }
  if (sealed.length < SEAL_MIN_BYTES) {
    throw new RangeError("Truncated seal");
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
  const ciphertext = bytes.subarray(1, EPHEMERAL_KEY_OFFSET);
  const decapsulated =
    typeof recipient.mlKemPrivateKey === "function"
      ? await recipient.mlKemPrivateKey(ciphertext)
      : await subtle.decapsulateBits(ML_KEM, recipient.mlKemPrivateKey, ciphertext);
  // A view, never a copy: the zeroing below has to reach the buffer that holds the secret.
  const mlKemBytes = ArrayBuffer.isView(decapsulated) ? decapsulated : new Uint8Array(decapsulated);
  let x25519Bytes: Uint8Array | undefined;
  try {
    if (mlKemBytes.byteLength !== ML_KEM_SHARED_SECRET_BYTES) {
      throw new RangeError("Invalid ML-KEM shared secret length");
    }
    x25519Bytes = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: X25519, public: ephemeral },
        recipient.x25519PrivateKey,
        256,
      ),
    );
    const key = await deriveSealKey(
      mlKemBytes,
      x25519Bytes,
      publicKey,
      bytes.subarray(0, IV_OFFSET),
      label,
      contextFields,
      "decrypt",
    );
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(IV_OFFSET, CIPHERTEXT_OFFSET) },
      key,
      bytes.subarray(CIPHERTEXT_OFFSET),
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
  } finally {
    mlKemBytes.fill(0);
    x25519Bytes?.fill(0);
  }
}

function serviceCredentialContextFields(context: ServiceCredentialSealContext): readonly string[] {
  return [context.credentialId, context.grantId, context.taskId, context.ownerPersonId];
}

export async function sealServiceCredential(
  secret: string,
  recipientKey: Uint8Array,
  context: ServiceCredentialSealContext,
): Promise<Uint8Array<ArrayBuffer>> {
  return sealForRecipient(
    secret,
    recipientKey,
    SERVICE_CREDENTIAL_SEAL_LABEL,
    serviceCredentialContextFields(context),
  );
}

export async function openServiceCredential(
  sealed: Uint8Array,
  recipient: SealedRecipient,
  context: ServiceCredentialSealContext,
): Promise<string> {
  return openForRecipient(
    sealed,
    recipient,
    SERVICE_CREDENTIAL_SEAL_LABEL,
    serviceCredentialContextFields(context),
  );
}
