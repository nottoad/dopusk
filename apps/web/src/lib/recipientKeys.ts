import {
  ML_KEM_PUBLIC_KEY_BYTES,
  openForRecipient,
  openServiceCredential,
  type SealedRecipient,
  type ServiceCredentialSealContext,
} from "@dopusk/connector-kit";

const ML_KEM = "ML-KEM-768";

// The KEM operations are newer than TypeScript's DOM declarations.
type KemSubtleCrypto = SubtleCrypto & {
  generateKey(
    algorithm: typeof ML_KEM,
    extractable: false,
    usages: ["decapsulateBits"],
  ): Promise<CryptoKeyPair>;
  exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
  decapsulateBits?: unknown;
};

export interface RecipientKeyPair {
  recipient: SealedRecipient;
  recipientKey: string;
}

export function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );
}

export function encodeBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function supportsSealedPickup(): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle as KemSubtleCrypto | undefined;
  if (typeof subtle?.decapsulateBits !== "function") return false;
  try {
    const { publicKey } = await subtle.generateKey(ML_KEM, false, ["decapsulateBits"]);
    return (await subtle.exportKey("raw-public", publicKey)).byteLength === ML_KEM_PUBLIC_KEY_BYTES;
  } catch {
    return false;
  }
}

export async function createRecipientKeyPair(): Promise<RecipientKeyPair> {
  const subtle = crypto.subtle as KemSubtleCrypto;
  const [mlKem, x25519] = await Promise.all([
    subtle.generateKey(ML_KEM, false, ["decapsulateBits"]),
    crypto.subtle.generateKey("X25519", false, ["deriveBits"]),
  ]);
  const [mlKemPublic, x25519Public] = await Promise.all([
    subtle.exportKey("raw-public", mlKem.publicKey),
    subtle.exportKey("raw", x25519.publicKey),
  ]);
  const recipientBytes = new Uint8Array(mlKemPublic.byteLength + x25519Public.byteLength);
  recipientBytes.set(new Uint8Array(mlKemPublic));
  recipientBytes.set(new Uint8Array(x25519Public), mlKemPublic.byteLength);

  return {
    recipient: {
      publicKey: recipientBytes,
      mlKemPrivateKey: mlKem.privateKey,
      x25519PrivateKey: x25519.privateKey,
    },
    recipientKey: encodeBase64Url(recipientBytes),
  };
}

export async function openSealedServiceCredential(
  sealed: string,
  recipient: SealedRecipient,
  context: ServiceCredentialSealContext,
  signal: AbortSignal,
): Promise<string> {
  const secret = await openServiceCredential(decodeBase64Url(sealed), recipient, context);
  signal.throwIfAborted();
  return secret;
}

export async function openSealedDatabasePassword(
  sealed: string,
  recipient: SealedRecipient,
  context: { credentialId: string; grantId: string; taskId: string; personId: string },
  signal: AbortSignal,
): Promise<string> {
  const secret = await openForRecipient(
    decodeBase64Url(sealed),
    recipient,
    "dopusk/database-password/v1",
    [context.credentialId, context.grantId, context.taskId, context.personId],
  );
  signal.throwIfAborted();
  return secret;
}
