import { beforeAll, describe, expect, it } from "bun:test";
import {
  openProfile,
  sealProfile,
  VPN_PRIVATE_KEY_PLACEHOLDER,
  type VpnProfileRecipient,
  type VpnProfileSealContext,
} from "../src/schema";

const wireguard = [
  "[Interface]",
  `PrivateKey = ${VPN_PRIVATE_KEY_PLACEHOLDER}`,
  "Address = 192.0.2.10/32",
  "",
  "[Peer]",
  "AllowedIPs = 198.51.100.0/24",
  "Endpoint = vpn.example.test:51820",
  "",
].join("\n");

const openvpn = [
  "client",
  "dev tun",
  "remote vpn.example.test 1194",
  "<key>",
  VPN_PRIVATE_KEY_PLACEHOLDER,
  "</key>",
  "",
].join("\n");

const context: VpnProfileSealContext = {
  deviceId: "1",
  grantId: "2",
  taskId: "3",
  personId: "4",
  deviceKeyFingerprint: "ab".repeat(32),
};

async function recipientKeys(): Promise<VpnProfileRecipient> {
  const subtle = crypto.subtle as SubtleCrypto & {
    generateKey(
      algorithm: "ML-KEM-768",
      extractable: false,
      usages: ["decapsulateBits"],
    ): Promise<CryptoKeyPair>;
    exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
  };
  const mlKem = await subtle.generateKey("ML-KEM-768", false, ["decapsulateBits"]);
  const x25519 = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  const mlKemPublicKey = await subtle.exportKey("raw-public", mlKem.publicKey);
  const x25519PublicKey = await crypto.subtle.exportKey("raw", x25519.publicKey);
  const publicKey = new Uint8Array(mlKemPublicKey.byteLength + x25519PublicKey.byteLength);
  publicKey.set(new Uint8Array(mlKemPublicKey));
  publicKey.set(new Uint8Array(x25519PublicKey), mlKemPublicKey.byteLength);
  return { publicKey, mlKemPrivateKey: mlKem.privateKey, x25519PrivateKey: x25519.privateKey };
}

describe("VPN profile seal", () => {
  let recipient: VpnProfileRecipient;
  let otherRecipient: VpnProfileRecipient;
  let sealed: Uint8Array<ArrayBuffer>;

  beforeAll(async () => {
    recipient = await recipientKeys();
    otherRecipient = await recipientKeys();
    sealed = await sealProfile(wireguard, recipient.publicKey, context);
  });

  for (const [name, profile] of [
    ["WireGuard", wireguard],
    ["OpenVPN", openvpn],
  ] as const) {
    it(`round-trips the ${name} profile in the version 2 envelope`, async () => {
      const envelope = await sealProfile(profile, recipient.publicKey, context);
      expect(envelope[0]).toBe(0x02);
      expect(envelope.length).toBe(new TextEncoder().encode(profile).length + 1149);
      expect(await openProfile(envelope, recipient, context)).toBe(profile);
    });
  }

  for (const [name, index] of [
    ["ML-KEM ciphertext", () => 1],
    ["AES-GCM authentication tag", () => sealed.length - 1],
  ] as const) {
    it(`rejects a changed byte in the ${name}`, async () => {
      const position = index();
      const altered = sealed.slice();
      altered[position] = (sealed[position] ?? 0) ^ 1;
      await expect(openProfile(altered, recipient, context)).rejects.toThrow();
    });
  }

  it("rejects another recipient", async () => {
    await expect(openProfile(sealed, otherRecipient, context)).rejects.toThrow();
  });

  it("rejects a recipient public key that does not match the private keys", async () => {
    await expect(
      openProfile(sealed, { ...recipient, publicKey: otherRecipient.publicKey }, context),
    ).rejects.toThrow();
  });

  for (const key of ["mlKemPrivateKey", "x25519PrivateKey"] as const) {
    it(`rejects a mismatched ${key}`, async () => {
      await expect(
        openProfile(sealed, { ...recipient, [key]: otherRecipient[key] }, context),
      ).rejects.toThrow();
    });
  }

  it("rejects another task context", async () => {
    await expect(openProfile(sealed, recipient, { ...context, taskId: "5" })).rejects.toThrow();
  });

  it("rejects an unknown version before decryption", async () => {
    const altered = sealed.slice();
    altered[0] = 0xff;
    await expect(openProfile(altered, recipient, context)).rejects.toThrow(
      "Unsupported VPN profile seal version",
    );
  });
});
