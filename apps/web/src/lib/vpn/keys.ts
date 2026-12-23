import {
  openProfile,
  VPN_PRIVATE_KEY_PLACEHOLDER,
  type VpnProfileRecipient,
  type VpnProfileSealContext,
} from "@dopusk/connector-vpn/schema";
import {
  createRecipientKeyPair,
  decodeBase64Url,
  encodeBase64,
  encodeBase64Url,
  supportsSealedPickup,
} from "../recipientKeys";

export { decodeBase64Url, encodeBase64Url };

export type VpnProfileProtocol = "wireguard" | "amneziawg" | "openvpn";

export interface VpnDownloadKeys {
  protocol: VpnProfileProtocol;
  devicePrivateKey: CryptoKey;
  devicePublicKey: string;
  deviceKeyFingerprint: string;
  recipient: VpnProfileRecipient;
  recipientKey: string;
  dispose: () => void;
}

export async function deviceKeyFingerprint(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function supportsVpnDownload(): Promise<boolean> {
  return supportsSealedPickup();
}

function formatPem(label: string, bytes: Uint8Array): string {
  const base64 = encodeBase64(bytes);
  const lines = base64.match(/.{1,64}/g) ?? [];
  return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`].join("\n");
}

export async function createVpnDownloadKeys(
  protocol: VpnProfileProtocol = "wireguard",
): Promise<VpnDownloadKeys> {
  const recipientKeys = await createRecipientKeyPair();
  try {
    const device =
      protocol === "openvpn"
        ? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign"])
        : await crypto.subtle.generateKey("X25519", true, ["deriveBits"]);
    const devicePublic =
      protocol === "openvpn"
        ? await crypto.subtle.exportKey("spki", device.publicKey)
        : await crypto.subtle.exportKey("raw", device.publicKey);
    const deviceBytes = new Uint8Array(devicePublic);

    return {
      protocol,
      devicePrivateKey: device.privateKey,
      devicePublicKey: encodeBase64(deviceBytes),
      deviceKeyFingerprint: await deviceKeyFingerprint(deviceBytes),
      recipient: recipientKeys.recipient,
      recipientKey: recipientKeys.recipientKey,
      dispose: recipientKeys.dispose,
    };
  } catch (cause) {
    recipientKeys.dispose();
    throw cause;
  }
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
