import {
  openVpnPublicKeySchema,
  sealProfile,
  tunnelPublicKeySchema,
  VPN_CONNECTOR_TYPE,
  VPN_PRIVATE_KEY_PLACEHOLDER,
} from "@dopusk/connector-vpn/schema";
import { ROUTES, sendVpnProfileBodySchema, type VpnGrantDevicesResponse } from "@dopusk/contract";
import { createErrorEnvelope, createMyGrant, MOCK_NOW } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { decodeBase64Url, deviceKeyFingerprint, encodeBase64Url } from "../lib/vpn/keys";
import { getMockActor } from "./sessionHandlers";

const FIXTURE_PUBLIC_KEY = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const FIXTURE_CA_CERT = "-----BEGIN CERTIFICATE-----\nU0VSVkVSQ0E=\n-----END CERTIFICATE-----";
const FIXTURE_CLIENT_CERT =
  "-----BEGIN CERTIFICATE-----\nQ0xJRU5UQ0VSVA==\n-----END CERTIFICATE-----";
const FIXTURE_TLS_CRYPT = [
  "-----BEGIN OpenVPN Static key V1-----",
  "0123456789abcdef0123456789abcdef",
  "-----END OpenVPN Static key V1-----",
].join("\n");

const demoGrant = createMyGrant({
  id: 117,
  status: "active",
  expiresAt: undefined,
  canExtend: false,
  canChangeLevel: false,
});

export const demoVpnGrant = {
  ...demoGrant,
  entitlement: {
    id: 117,
    code: "lab-tunnel",
    name: "Lab tunnel",
    approvalClass: "standard",
    term: { perpetual: true },
  },
  system: { code: "lab-vpn", name: "Lab VPN", mark: 11, connectorType: VPN_CONNECTOR_TYPE },
} satisfies typeof demoGrant;

const demoOpenVpnBase = createMyGrant({
  id: 118,
  status: "active",
  expiresAt: undefined,
  canExtend: false,
  canChangeLevel: false,
});

export const demoOpenVpnGrant = {
  ...demoOpenVpnBase,
  entitlement: {
    id: 118,
    code: "lab-openvpn",
    name: "Lab OpenVPN",
    approvalClass: "standard",
    term: { perpetual: true },
  },
  system: { code: "lab-vpn", name: "Lab VPN", mark: 11, connectorType: VPN_CONNECTOR_TYPE },
} satisfies typeof demoOpenVpnBase;

const tunnelDevices: VpnGrantDevicesResponse = {
  items: [],
  endpoint: {
    protocol: "wireguard",
    publicKey: FIXTURE_PUBLIC_KEY,
    listenPort: 51820,
    publicAddress: "vpn.example.test:51820",
    routes: ["192.0.2.0/24"],
  },
};

const openVpnDevices: VpnGrantDevicesResponse = {
  items: [],
  endpoint: {
    protocol: "openvpn",
    publicAddress: "vpn.example.test:1194",
    proto: "udp",
    controlChannel: "tls-crypt",
    serverCa: FIXTURE_CA_CERT,
  },
};

const tunnelProfileTemplate = [
  "[Interface]",
  `PrivateKey = ${VPN_PRIVATE_KEY_PLACEHOLDER}`,
  "Address = 192.0.2.10/32",
  "",
  "[Peer]",
  `PublicKey = ${FIXTURE_PUBLIC_KEY}`,
  "AllowedIPs = 192.0.2.0/24",
  "Endpoint = vpn.example.test:51820",
  "",
].join("\n");

const openVpnProfileTemplate = [
  "client",
  "dev tun",
  "proto udp",
  "remote vpn.example.test 1194",
  "nobind",
  "remote-cert-tls server",
  "<ca>",
  FIXTURE_CA_CERT,
  "</ca>",
  "<cert>",
  FIXTURE_CLIENT_CERT,
  "</cert>",
  "<key>",
  VPN_PRIVATE_KEY_PLACEHOLDER,
  "</key>",
  "<tls-crypt>",
  FIXTURE_TLS_CRYPT,
  "</tls-crypt>",
  "",
].join("\n");

const mockGrants = new Map<
  number,
  {
    devices: VpnGrantDevicesResponse;
    template: string;
    keySchema: typeof tunnelPublicKeySchema | typeof openVpnPublicKeySchema;
  }
>([
  [
    demoVpnGrant.id,
    {
      devices: tunnelDevices,
      template: tunnelProfileTemplate,
      keySchema: tunnelPublicKeySchema,
    },
  ],
  [
    demoOpenVpnGrant.id,
    {
      devices: openVpnDevices,
      template: openVpnProfileTemplate,
      keySchema: openVpnPublicKeySchema,
    },
  ],
]);

function vpnMockError(code: "not_found" | "validation", status: 404 | 422) {
  return HttpResponse.json(
    createErrorEnvelope(code, {
      message: code === "not_found" ? "Pickup not found" : "Invalid VPN profile order",
    }),
    { status },
  );
}

export function createVpnDownloadMockHandlers() {
  let nextId = 20_000;
  const tasks = new Map<number, { personId: number; download: boolean; polled: boolean }>();
  const pickups = new Map<number, string>();
  const url = (key: keyof typeof ROUTES) => `*${ROUTES[key].path}`;

  return [
    http.get(url("vpn.grantDevices"), ({ params }) => {
      const grant = mockGrants.get(Number(params.id));
      if (!grant) return;
      return HttpResponse.json(grant.devices);
    }),
    http.post(url("vpn.sendProfile"), async ({ params, request }) => {
      const grantId = Number(params.id);
      const grant = mockGrants.get(grantId);
      if (!grant) return;
      const body = sendVpnProfileBodySchema.safeParse(await request.json().catch(() => undefined));
      if (!body.success) return vpnMockError("validation", 422);
      const taskId = nextId++;
      const personId = getMockActor().person.id;
      const download = body.data?.delivery === "download";
      if (body.data?.delivery === "download") {
        if (!grant.keySchema.safeParse(body.data.devicePublicKey).success) {
          return vpnMockError("validation", 422);
        }
        try {
          const sealed = await sealProfile(
            grant.template,
            decodeBase64Url(body.data.recipientKey),
            {
              deviceId: String(taskId),
              grantId: String(grantId),
              taskId: String(taskId),
              personId: String(personId),
              deviceKeyFingerprint: await deviceKeyFingerprint(
                decodeBase64Url(body.data.devicePublicKey),
              ),
            },
          );
          pickups.set(taskId, encodeBase64Url(sealed));
        } catch {
          return vpnMockError("validation", 422);
        }
      }
      tasks.set(taskId, { personId, download, polled: false });
      return HttpResponse.json({ taskId }, { status: 202 });
    }),
    http.get(url("tasks.get"), ({ params }) => {
      const id = Number(params.id);
      const task = tasks.get(id);
      if (!task) return;
      if (task.personId !== getMockActor().person.id) return vpnMockError("not_found", 404);
      const done = task.polled;
      task.polled = true;
      return HttpResponse.json({
        id,
        operation: "issue_vpn_profile",
        status: done ? "done" : "queued",
        attempts: done ? 1 : 0,
        createdAt: MOCK_NOW,
        ...(done
          ? { finishedAt: MOCK_NOW, result: task.download ? { deviceId: String(id) } : undefined }
          : {}),
      });
    }),
    http.post(url("vpn.pickupProfile"), ({ params }) => {
      const id = Number(params.id);
      const task = tasks.get(id);
      if (!task) return;
      const sealed = pickups.get(id);
      if (!sealed || !task.polled || task.personId !== getMockActor().person.id) {
        return vpnMockError("not_found", 404);
      }
      pickups.delete(id);
      return HttpResponse.json({ sealed }, { headers: { "Cache-Control": "no-store" } });
    }),
  ];
}
