import { ROUTES } from "@dopusk/contract";
import { createAdminSystemSummary, createErrorEnvelope, MOCK_NOW } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockActor } from "./sessionHandlers";

// Fictional self-signed certificates of the demo system. The private keys were discarded after signing.
const agentCertificate = `
-----BEGIN CERTIFICATE-----
MIIBwDCCAWWgAwIBAgIRAM7eZH7U1kDjNKY1N9e9tzowCgYIKoZIzj0EAwIwOTEL
MAkGA1UEBhMCTkwxEDAOBgNVBAoMB0V4YW1wbGUxGDAWBgNVBAMMD3Zwbi5leGFt
cGxlLmNvbTAeFw0yNjA2MDEwMDAwMDBaFw0yNzA2MDEwMDAwMDBaMDkxCzAJBgNV
BAYTAk5MMRAwDgYDVQQKDAdFeGFtcGxlMRgwFgYDVQQDDA92cG4uZXhhbXBsZS5j
b20wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARtpvBEhS/xjCVLQfQrRJn4X00D
8bzelsGYeljFOVv7r8sbGknf4T3uIh9Z/FtURuDgEr7u3Cl10rrZit3eDenNo04w
TDAdBgNVHQ4EFgQUZ07eWs82p3/1cKZI6nvuj0JS3vYwDwYDVR0TAQH/BAUwAwEB
/zAaBgNVHREEEzARgg92cG4uZXhhbXBsZS5jb20wCgYIKoZIzj0EAwIDSQAwRgIh
ANPO64Y4DPJvQ6TX+mMG1QY3cgUny2lh7wAbtGx9L0P+AiEA5S2K9jyPPQuaDsMe
HyKTiu1zWkE44WD5IsOWkuyusPU=
-----END CERTIFICATE-----
`;

const nextAgentCertificate = `
-----BEGIN CERTIFICATE-----
MIIBvzCCAWWgAwIBAgIRAO1Espk0rWXDPZ90r6JT9cMwCgYIKoZIzj0EAwIwOTEL
MAkGA1UEBhMCTkwxEDAOBgNVBAoMB0V4YW1wbGUxGDAWBgNVBAMMD3Zwbi5leGFt
cGxlLmNvbTAeFw0yNjA2MDEwMDAwMDBaFw0yODA2MDEwMDAwMDBaMDkxCzAJBgNV
BAYTAk5MMRAwDgYDVQQKDAdFeGFtcGxlMRgwFgYDVQQDDA92cG4uZXhhbXBsZS5j
b20wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATVuLB/KrsfFq+shfBPwyXjdJ2z
RL3IZVaEMac4MOTAJaXp6ZSItqouN8TS8g+do4VbgR1RXcefC6Th0i0YCb6vo04w
TDAdBgNVHQ4EFgQU6kbc3YdyHk6k0YvliNxJ+HmoQpkwDwYDVR0TAQH/BAUwAwEB
/zAaBgNVHREEEzARgg92cG4uZXhhbXBsZS5jb20wCgYIKoZIzj0EAwIDSAAwRQIh
AKiZgc13Nwk6VZl8Q/injqVEg7uZMCJziw7Wx6c4xZCZAiATWrQyWoaGxLCD2BuH
JodpjGgEX8NY+Wgr3EvwjVevlg==
-----END CERTIFICATE-----
`;

const workerCertificate = `
-----BEGIN CERTIFICATE-----
MIIDQzCCAiugAwIBAgIRAJtwdZgKWk2wsc4ZKva/TV0wDQYJKoZIhvcNAQELBQAw
QzELMAkGA1UEBhMCTkwxEDAOBgNVBAoMB0V4YW1wbGUxIjAgBgNVBAMMGWRvcHVz
ay13b3JrZXIuZXhhbXBsZS5jb20wHhcNMjYwNjAxMDAwMDAwWhcNMjgwNjAxMDAw
MDAwWjBDMQswCQYDVQQGEwJOTDEQMA4GA1UECgwHRXhhbXBsZTEiMCAGA1UEAwwZ
ZG9wdXNrLXdvcmtlci5leGFtcGxlLmNvbTCCASIwDQYJKoZIhvcNAQEBBQADggEP
ADCCAQoCggEBAKv6u7YsPRXd5Fapf0xHrrDL9JcivYbRu1ISKumhG8H57BTicToW
PdSkakphKnfG53sK2HbccCdH1izIiFjlwYyG3x8FtMk6UXXOKKsSlYV99DjfBE1Z
E8NeFlJq/K6T6oBXlMzfVHD+qvzfh9CWU9ZI68ba/qhXrgmVBdJdehe5vSeTk0J4
xjGoyieem5nDDd5wkQfEKlH3bcFtAIlo1VO8BCy5qVqYR06PAt1OQjMUXwurBubs
NPS9OsvplHfnz2BMZ7ZMONFU7613VRmN/Dth7XHN+SbENkGPvujBzveWYhl0/rVW
R8hoRMbI1PsKe+5doZay+WJTjVwizbulzGECAwEAAaMyMDAwHQYDVR0OBBYEFHHU
/4ZYMT1K7ZVgyLwCSGCeW6riMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQEL
BQADggEBAAGaCPdlI+h+Th9ZU++37oDGUxHbYFQjEb83THLb2Zt5YpdP7PLIjnea
uPnjVUvLiTMcMQtIzbRbx1EZs7Bhhh/F2d2hfw0s3OQ4OvR2RTMkoTbF5k/z14+O
GIp3CpKU8vg0wOVLJ0BPO9usxMKISpc7RnzyfGSY/qsBm3jQIrTzvTHqsugiDsu/
pz+tzdO/JgLFAhtTjB+BYThF8jG/4VkDS04PN66CZOWigx9Z8wKZSMlGaVcwSc8R
vocPxETeoLgHjTC+zm8op5zRdcBK2E8vgy13vucQJL4VlNOKWj618nfwoFCYM8vw
RyZV/tTkcYh8epNFZ/6oFB+0FTuQNgA=
-----END CERTIFICATE-----
`;

const openVpnCaCertificate = `
-----BEGIN CERTIFICATE-----
MIIBuDCCAV6gAwIBAgIQLxGw5tMbUyahmeIWOyUzZjAKBggqhkjOPQQDAjA8MQsw
CQYDVQQGEwJOTDEQMA4GA1UECgwHRXhhbXBsZTEbMBkGA1UEAwwSRXhhbXBsZSBP
cGVuVlBOIENBMB4XDTI2MDYwMTAwMDAwMFoXDTM2MDYwMTAwMDAwMFowPDELMAkG
A1UEBhMCTkwxEDAOBgNVBAoMB0V4YW1wbGUxGzAZBgNVBAMMEkV4YW1wbGUgT3Bl
blZQTiBDQTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABFyB7007r4BFYvKoYrZ+
xoxyBmS3Q8WiAoUg8HCOCk5oax8NHVnh31C3uxdxxBtv7kpSK6wl0YvGadfN6dej
846jQjBAMB0GA1UdDgQWBBQtsoc90WToQUpV5NoUs/KmympVlzAPBgNVHRMBAf8E
BTADAQH/MA4GA1UdDwEB/wQEAwIBBjAKBggqhkjOPQQDAgNIADBFAiEAjUtw9JyM
6IIHf4Xh6APXHCrVI12Z6IK2DjZpW+pTjq0CIA8BiylalqoLlP7sa/wwvYHfbETM
Wxoo9vQGsNg/iHkj
-----END CERTIFICATE-----
`;

export const vpnMockSystem = createAdminSystemSummary({
  code: "office-vpn",
  name: "Office VPN",
  type: "vpn",
  mark: 6,
  connection: {
    agentUrl: "https://vpn.example.com:7443/",
    agentServerCertificates: agentCertificate + nextAgentCertificate,
    agentClientCertificate: workerCertificate,
    endpoints: {
      office: {
        protocol: "openvpn",
        caCertificate: openVpnCaCertificate,
        publicAddress: "vpn.example.com:1194",
      },
    },
  },
  reconcileCeiling: "observe",
  effectiveCeiling: "observe",
  snapshotAt: MOCK_NOW,
  snapshotMissing: false,
  lastCheck: { ok: true, checkedAt: MOCK_NOW, warnings: [] },
});

export const vpnDevHandlers = [
  http.get(`*${ROUTES["vpn.personDevices"].path}`, () => {
    if (getMockActor().role === "admin") return undefined;
    return HttpResponse.json(
      createErrorEnvelope("forbidden", { message: "Admin role required" }, "admin_required"),
      { status: 403 },
    );
  }),
];
