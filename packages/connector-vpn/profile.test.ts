import { expect, test } from "bun:test";
import {
  type OpenVpnProfileInput,
  renderOpenVpnProfile,
  renderTunnelProfile,
  type TunnelProfileInput,
} from "./src/profile";

const profile = {
  privateKey: Buffer.alloc(32, 1).toString("base64"),
  presharedKey: Buffer.alloc(32, 2).toString("base64"),
  address: "192.0.2.2",
  server: {
    publicKey: Buffer.alloc(32, 3).toString("base64"),
    listenPort: 51820,
    awg: { jc: 4, jmin: 40, jmax: 70, s1: 0, s2: 20, h1: 1, h2: 2, h3: 3, h4: 4294967295 },
  },
  publicAddress: "vpn.example.test:51821",
  routes: ["198.51.100.0/24", "203.0.113.0/24"],
} satisfies Omit<TunnelProfileInput, "protocol">;

test("renders the WireGuard configuration", () => {
  expect(
    renderTunnelProfile({
      ...profile,
      protocol: "wireguard",
      dns: ["198.51.100.53", "203.0.113.53"],
      keepalive: 25,
    }),
  ).toBe(`[Interface]
PrivateKey = ${profile.privateKey}
Address = 192.0.2.2/32
DNS = 198.51.100.53, 203.0.113.53

[Peer]
PublicKey = ${profile.server.publicKey}
PresharedKey = ${profile.presharedKey}
AllowedIPs = 198.51.100.0/24, 203.0.113.0/24
Endpoint = vpn.example.test:51821
PersistentKeepalive = 25
`);
});

test("renders the AmneziaWG 1.0 configuration", () => {
  expect(renderTunnelProfile({ ...profile, protocol: "amneziawg" })).toBe(`[Interface]
PrivateKey = ${profile.privateKey}
Address = 192.0.2.2/32
Jc = 4
Jmin = 40
Jmax = 70
S1 = 0
S2 = 20
H1 = 1
H2 = 2
H3 = 3
H4 = 4294967295

[Peer]
PublicKey = ${profile.server.publicKey}
PresharedKey = ${profile.presharedKey}
AllowedIPs = 198.51.100.0/24, 203.0.113.0/24
Endpoint = vpn.example.test:51821
`);
});

const openVpnProfile: Omit<OpenVpnProfileInput, "controlChannel" | "serverName"> = {
  proto: "udp",
  publicAddress: "vpn.example.test:1194",
  clientOptions: ["persist-key", "persist-tun", "data-ciphers AES-256-GCM"],
  server: {
    serverCa: "-----BEGIN CERTIFICATE-----\nU0VSVkVSQ0E=\n-----END CERTIFICATE-----",
  },
  certificate: "-----BEGIN CERTIFICATE-----\nQ0xJRU5UQ0VSVA==\n-----END CERTIFICATE-----",
  privateKey: "-----BEGIN PRIVATE KEY-----\nUFJJVkFURUtFWQ==\n-----END PRIVATE KEY-----",
  controlChannelKey: [
    "-----BEGIN OpenVPN Static key V1-----",
    "0123456789abcdef",
    "-----END OpenVPN Static key V1-----",
  ].join("\n"),
};

test("renders the OpenVPN tls-crypt configuration matching the reference", () => {
  expect(
    renderOpenVpnProfile({
      ...openVpnProfile,
      serverName: "vpn-server.example.test",
      controlChannel: "tls-crypt",
    }),
  ).toBe(`client
dev tun
proto udp
remote vpn.example.test 1194
nobind
remote-cert-tls server
verify-x509-name vpn-server.example.test name
persist-key
persist-tun
data-ciphers AES-256-GCM
<ca>
-----BEGIN CERTIFICATE-----
U0VSVkVSQ0E=
-----END CERTIFICATE-----
</ca>
<cert>
-----BEGIN CERTIFICATE-----
Q0xJRU5UQ0VSVA==
-----END CERTIFICATE-----
</cert>
<key>
-----BEGIN PRIVATE KEY-----
UFJJVkFURUtFWQ==
-----END PRIVATE KEY-----
</key>
<tls-crypt>
-----BEGIN OpenVPN Static key V1-----
0123456789abcdef
-----END OpenVPN Static key V1-----
</tls-crypt>
`);
});

test("renders the OpenVPN tls-auth configuration with IPv6 endpoint and key-direction 1", () => {
  expect(
    renderOpenVpnProfile({
      ...openVpnProfile,
      proto: "tcp-client",
      publicAddress: "[2001:db8::1]:443",
      clientOptions: [],
      controlChannel: "tls-auth",
    }),
  ).toBe(`client
dev tun
proto tcp-client
remote 2001:db8::1 443
nobind
remote-cert-tls server
<ca>
-----BEGIN CERTIFICATE-----
U0VSVkVSQ0E=
-----END CERTIFICATE-----
</ca>
<cert>
-----BEGIN CERTIFICATE-----
Q0xJRU5UQ0VSVA==
-----END CERTIFICATE-----
</cert>
<key>
-----BEGIN PRIVATE KEY-----
UFJJVkFURUtFWQ==
-----END PRIVATE KEY-----
</key>
<tls-auth>
-----BEGIN OpenVPN Static key V1-----
0123456789abcdef
-----END OpenVPN Static key V1-----
</tls-auth>
key-direction 1
`);
});
