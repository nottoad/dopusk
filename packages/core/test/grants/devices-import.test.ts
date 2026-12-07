import { describe, expect, it } from "bun:test";
import { parseImportedVpnDevices } from "../../src/grants/devices";

const ISSUER = "c".repeat(64);
const WG_KEY_1 = Buffer.alloc(32, 11).toString("base64");
const WG_KEY_2 = Buffer.alloc(32, 12).toString("base64");

describe("parseImportedVpnDevices", () => {
  it("parses OpenVPN devices with normalized serial, expiry, issuer, and truncated name", () => {
    const longCn = `user.${"x".repeat(70)}`;
    const parsed = parseImportedVpnDevices("openvpn", {
      devices: [
        {
          serial: "00AF",
          commonName: longCn,
          notAfter: "2030-01-02T03:04:05.000Z",
          issuer: ISSUER,
          lastSeenAt: "2026-05-01T00:00:00.000Z",
        },
      ],
    });
    expect(parsed).toEqual([
      {
        protocol: "openvpn",
        name: longCn.slice(0, 64),
        certSerial: "af",
        certNotAfter: new Date("2030-01-02T03:04:05.000Z"),
        certIssuer: ISSUER,
      },
    ]);
  });

  it("parses WireGuard and AmneziaWG devices with key and IPv4 address", () => {
    const parsed = parseImportedVpnDevices("wireguard", {
      devices: [
        { publicKey: WG_KEY_1, address: "192.0.2.10/32", hasPsk: true },
        { publicKey: WG_KEY_2, address: "192.0.2.11", hasPsk: true },
      ],
    });
    expect(parsed).toEqual([
      {
        protocol: "wireguard",
        name: "Imported 192.0.2.10",
        publicKey: WG_KEY_1,
        address: "192.0.2.10",
      },
      {
        protocol: "wireguard",
        name: "Imported 192.0.2.11",
        publicKey: WG_KEY_2,
        address: "192.0.2.11",
      },
    ]);
  });

  it("rejects incomplete or duplicate snapshot devices", () => {
    expect(() =>
      parseImportedVpnDevices("openvpn", {
        devices: [{ serial: "af", commonName: "alice.1", notAfter: "2030-01-02T03:04:05.000Z" }],
      }),
    ).toThrow(/issuer/i);
    expect(() =>
      parseImportedVpnDevices("openvpn", {
        devices: [
          {
            serial: "00AF",
            commonName: "alice.1",
            notAfter: "2030-01-02T03:04:05.000Z",
            issuer: ISSUER,
          },
          {
            serial: "af",
            commonName: "alice.2",
            notAfter: "2030-01-02T03:04:05.000Z",
            issuer: ISSUER,
          },
        ],
      }),
    ).toThrow(/duplicate/i);
    expect(() =>
      parseImportedVpnDevices("amneziawg", {
        devices: [{ publicKey: WG_KEY_1, address: null, hasPsk: true }],
      }),
    ).toThrow(/address/i);
    expect(() =>
      parseImportedVpnDevices("wireguard", {
        devices: [
          { publicKey: WG_KEY_1, address: "192.0.2.10", hasPsk: true },
          { publicKey: WG_KEY_2, address: "192.0.2.10", hasPsk: true },
        ],
      }),
    ).toThrow(/duplicate/i);
  });
});
