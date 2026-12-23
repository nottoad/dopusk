import {
  ML_KEM_CIPHERTEXT_BYTES,
  ML_KEM_PUBLIC_KEY_BYTES,
  openForRecipient,
  openServiceCredential,
  type SealedRecipient,
  type ServiceCredentialSealContext,
  X25519_PUBLIC_KEY_BYTES,
} from "@dopusk/connector-kit";

const ML_KEM = "ML-KEM-768";

// What opening a seal needs from WebCrypto, apart from ML-KEM.
const SEAL_PRIMITIVES = [
  "generateKey",
  "exportKey",
  "importKey",
  "deriveBits",
  "deriveKey",
  "decrypt",
  "digest",
] as const;

// The KEM operations are newer than TypeScript's DOM declarations.
type KemSubtleCrypto = SubtleCrypto & {
  generateKey(
    algorithm: typeof ML_KEM,
    extractable: false,
    usages: ["decapsulateBits"],
  ): Promise<CryptoKeyPair>;
  exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
  importKey(
    format: "raw-public",
    keyData: BufferSource,
    algorithm: typeof ML_KEM,
    extractable: false,
    keyUsages: ["encapsulateBits"],
  ): Promise<CryptoKey>;
  decapsulateBits?: unknown;
  encapsulateBits?: unknown;
};

export interface RecipientKeyPair {
  recipient: SealedRecipient;
  recipientKey: string;
  dispose: () => void;
}

interface MlKemKeyPair {
  publicKey: Uint8Array;
  privateKey: SealedRecipient["mlKemPrivateKey"];
  dispose: () => void;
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

// The demo's fake server seals in this page, so both ends need a native ML-KEM.
async function supportsNativeMlKem(): Promise<boolean> {
  const subtle = crypto.subtle as KemSubtleCrypto;
  if (
    typeof subtle.encapsulateBits !== "function" ||
    typeof subtle.decapsulateBits !== "function"
  ) {
    return false;
  }
  try {
    const { publicKey } = await subtle.generateKey(ML_KEM, false, ["decapsulateBits"]);
    const rawPublic = await subtle.exportKey("raw-public", publicKey);
    if (rawPublic.byteLength !== ML_KEM_PUBLIC_KEY_BYTES) return false;
    await subtle.importKey("raw-public", rawPublic, ML_KEM, false, ["encapsulateBits"]);
    return true;
  } catch {
    return false;
  }
}

// Outside the demo ML-KEM is not probed: createRecipientKeyPair() can use a JavaScript one.
export async function supportsSealedPickup(): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof globalThis.crypto.getRandomValues !== "function") return false;
  if (SEAL_PRIMITIVES.some((name) => typeof subtle[name] !== "function")) return false;
  if (import.meta.env.MODE === "demo" && !(await supportsNativeMlKem())) return false;
  try {
    const { publicKey } = await subtle.generateKey("X25519", false, ["deriveBits"]);
    return (await subtle.exportKey("raw", publicKey)).byteLength === X25519_PUBLIC_KEY_BYTES;
  } catch {
    return false;
  }
}

async function generateNativeMlKem(): Promise<MlKemKeyPair | undefined> {
  const subtle = crypto.subtle as KemSubtleCrypto;
  if (typeof subtle.decapsulateBits !== "function") return undefined;
  try {
    const pair = await subtle.generateKey(ML_KEM, false, ["decapsulateBits"]);
    const publicKey = new Uint8Array(await subtle.exportKey("raw-public", pair.publicKey));
    if (publicKey.byteLength !== ML_KEM_PUBLIC_KEY_BYTES) return undefined;
    return { publicKey, privateKey: pair.privateKey, dispose: () => {} };
  } catch {
    return undefined;
  }
}

// WebKit has no ML-KEM in WebCrypto. The library is loaded only for such a browser.
async function generateScriptMlKem(): Promise<MlKemKeyPair> {
  const { ml_kem768 } = await import("@noble/post-quantum/ml-kem.js");
  const { publicKey, secretKey } = ml_kem768.keygen();
  let disposed = false;
  const dispose = () => {
    disposed = true;
    secretKey.fill(0);
  };
  return {
    publicKey,
    privateKey: (ciphertext) => {
      // Decapsulating with a zeroed key would not fail, it would return a wrong secret.
      if (disposed) throw new Error("Recipient key has already been disposed");
      if (ciphertext.length !== ML_KEM_CIPHERTEXT_BYTES) {
        throw new RangeError("Invalid ML-KEM ciphertext length");
      }
      try {
        return ml_kem768.decapsulate(ciphertext, secretKey);
      } finally {
        dispose();
      }
    },
    dispose,
  };
}

export async function createRecipientKeyPair(): Promise<RecipientKeyPair> {
  const mlKem = (await generateNativeMlKem()) ?? (await generateScriptMlKem());
  try {
    const x25519 = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
    const x25519Public = await crypto.subtle.exportKey("raw", x25519.publicKey);
    const recipientBytes = new Uint8Array(mlKem.publicKey.byteLength + x25519Public.byteLength);
    recipientBytes.set(mlKem.publicKey);
    recipientBytes.set(new Uint8Array(x25519Public), mlKem.publicKey.byteLength);

    return {
      recipient: {
        publicKey: recipientBytes,
        mlKemPrivateKey: mlKem.privateKey,
        x25519PrivateKey: x25519.privateKey,
      },
      recipientKey: encodeBase64Url(recipientBytes),
      dispose: mlKem.dispose,
    };
  } catch (cause) {
    mlKem.dispose();
    throw cause;
  }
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
