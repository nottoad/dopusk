import { describe, expect, it } from "bun:test";
import { findVpnProfileEndpoint } from "../../src/vpn/endpoint";

const certificate = "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----";

describe("findVpnProfileEndpoint", () => {
  it("distinguishes WireGuard, AmneziaWG, and OpenVPN profile endpoints", () => {
    const connection = {
      agentUrl: "https://gateway.example.test",
      agentServerCertificates: certificate,
      agentClientCertificate: certificate,
      endpoints: {
        wg: {
          protocol: "wireguard",
          addressPool: "192.0.2.0/24",
          publicAddress: "vpn.example.test:51820",
          routes: ["198.51.100.0/24"],
        },
        "ovpn-bare": {
          protocol: "openvpn",
          caCertificate: certificate,
        },
        "ovpn-profile": {
          protocol: "openvpn",
          caCertificate: certificate,
          publicAddress: "vpn.example.test:1194",
          proto: "udp",
          serverName: "vpn-server.example.test",
          clientOptions: ["persist-key"],
          controlChannel: "tls-auth",
          certLifetimeDays: 180,
          maxDevicesPerPerson: 2,
        },
      },
    };

    const wg = findVpnProfileEndpoint(connection, "wg");
    expect(wg?.protocol).toBe("wireguard");
    expect(findVpnProfileEndpoint(connection, "ovpn-bare")).toBeUndefined();
    const ovpn = findVpnProfileEndpoint(connection, "ovpn-profile");
    expect(ovpn).toMatchObject({
      protocol: "openvpn",
      publicAddress: "vpn.example.test:1194",
      proto: "udp",
      serverName: "vpn-server.example.test",
      clientOptions: ["persist-key"],
      controlChannel: "tls-auth",
      certLifetimeDays: 180,
      maxDevicesPerPerson: 2,
    });
  });
});
