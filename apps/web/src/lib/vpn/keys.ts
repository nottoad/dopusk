import {
  openProfile,
  VPN_PRIVATE_KEY_PLACEHOLDER,
  type VpnProfileRecipient,
  type VpnProfileSealContext,
} from "@dopusk/connector-vpn/schema";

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

export type VpnProfileProtocol = "wireguard" | "amneziawg" | "openvpn";

export interface VpnDownloadKeys {
  protocol: VpnProfileProtocol;
  devicePrivateKey: CryptoKey;
  devicePublicKey: string;
  deviceKeyFingerprint: string;
  recipient: VpnProfileRecipient;
  recipientKey: string;
}

export function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );
}

function encodeBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function deviceKeyFingerprint(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function supportsVpnDownload(): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle as KemSubtleCrypto | undefined;
  if (typeof subtle?.decapsulateBits !== "function") return false;
  try {
    const { publicKey } = await subtle.generateKey(ML_KEM, false, ["decapsulateBits"]);
    return (await subtle.exportKey("raw-public", publicKey)).byteLength === 1184;
  } catch {
    return false;
  }
}

function formatPem(label: string, bytes: Uint8Array): string {
  const base64 = encodeBase64(bytes);
  const lines = base64.match(/.{1,64}/g) ?? [];
  return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`].join("\n");
}

export async function createVpnDownloadKeys(
  protocol: VpnProfileProtocol = "wireguard",
): Promise<VpnDownloadKeys> {
  const subtle = crypto.subtle as KemSubtleCrypto;
  const [device, mlKem, x25519] = await Promise.all([
    protocol === "openvpn"
      ? crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign"])
      : crypto.subtle.generateKey("X25519", true, ["deriveBits"]),
    subtle.generateKey(ML_KEM, false, ["decapsulateBits"]),
    crypto.subtle.generateKey("X25519", false, ["deriveBits"]),
  ]);
  const [devicePublic, mlKemPublic, x25519Public] = await Promise.all([
    protocol === "openvpn"
      ? subtle.exportKey("spki", device.publicKey)
      : subtle.exportKey("raw", device.publicKey),
    subtle.exportKey("raw-public", mlKem.publicKey),
    subtle.exportKey("raw", x25519.publicKey),
  ]);
  const deviceBytes = new Uint8Array(devicePublic);
  const recipientBytes = new Uint8Array(mlKemPublic.byteLength + x25519Public.byteLength);
  recipientBytes.set(new Uint8Array(mlKemPublic));
  recipientBytes.set(new Uint8Array(x25519Public), mlKemPublic.byteLength);

  return {
    protocol,
    devicePrivateKey: device.privateKey,
    devicePublicKey: encodeBase64(deviceBytes),
    deviceKeyFingerprint: await deviceKeyFingerprint(deviceBytes),
    recipient: {
      publicKey: recipientBytes,
      mlKemPrivateKey: mlKem.privateKey,
      x25519PrivateKey: x25519.privateKey,
    },
    recipientKey: encodeBase64Url(recipientBytes),
  };
}

export function insertDevicePrivateKey(template: string, privateKey: string): string {
  const marker = VPN_PRIVATE_KEY_PLACEHOLDER;
  const first = template.indexOf(marker);
  if (first === -1 || template.indexOf(marker, first + marker.length) !== -1) {
    throw new Error("Invalid VPN profile key marker");
  }
  return template.slice(0, first) + privateKey + template.slice(first + marker.length);
}

export async function openVpnDownload(
  sealed: string,
  keys: VpnDownloadKeys,
  context: Omit<VpnProfileSealContext, "deviceKeyFingerprint">,
  signal: AbortSignal,
): Promise<string> {
  const template = await openProfile(decodeBase64Url(sealed), keys.recipient, {
    ...context,
    deviceKeyFingerprint: keys.deviceKeyFingerprint,
  });
  signal.throwIfAborted();
  if (keys.protocol === "openvpn") {
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.devicePrivateKey));
    signal.throwIfAborted();
    try {
      return insertDevicePrivateKey(template, formatPem(["PRIVATE", "KEY"].join(" "), pkcs8));
    } finally {
      pkcs8.fill(0);
    }
  }
  const { d } = await crypto.subtle.exportKey("jwk", keys.devicePrivateKey);
  signal.throwIfAborted();
  if (!d) throw new Error("Could not export the VPN device private key");
  const privateKey = decodeBase64Url(d);
  try {
    return insertDevicePrivateKey(template, encodeBase64(privateKey));
  } finally {
    privateKey.fill(0);
  }
}
