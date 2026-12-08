import {
  openVpnPublicKeySchema,
  sealProfile,
  tunnelPublicKeySchema,
  VPN_CONNECTOR_TYPE,
  VPN_PRIVATE_KEY_PLACEHOLDER,
} from "@dopusk/connector-vpn/schema";
import {
  ROUTES,
  sendVpnProfileBodySchema,
  type VpnDevice,
  type VpnGrantDevicesResponse,
} from "@dopusk/contract";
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

type VpnEndpoint = NonNullable<VpnGrantDevicesResponse["endpoint"]>;

const tunnelEndpoint: VpnEndpoint = {
  protocol: "wireguard",
  publicKey: FIXTURE_PUBLIC_KEY,
  listenPort: 51820,
  publicAddress: "vpn.example.test:51820",
  routes: ["192.0.2.0/24"],
};

const openVpnEndpoint: VpnEndpoint = {
  protocol: "openvpn",
  publicAddress: "vpn.example.test:1194",
  proto: "udp",
  controlChannel: "tls-crypt",
  serverCa: FIXTURE_CA_CERT,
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
    endpointName: string;
    systemCode: string;
    endpoint: VpnEndpoint;
    template: string;
    keySchema: typeof tunnelPublicKeySchema | typeof openVpnPublicKeySchema;
  }
>([
  [
    demoVpnGrant.id,
    {
      endpointName: "lab-tunnel",
      systemCode: demoVpnGrant.system.code,
      endpoint: tunnelEndpoint,
      template: tunnelProfileTemplate,
      keySchema: tunnelPublicKeySchema,
    },
  ],
  [
    demoOpenVpnGrant.id,
    {
      endpointName: "lab-openvpn",
      systemCode: demoOpenVpnGrant.system.code,
      endpoint: openVpnEndpoint,
      template: openVpnProfileTemplate,
      keySchema: openVpnPublicKeySchema,
    },
  ],
]);

interface StoredMockVpnDevice extends VpnDevice {
  personId: number;
}

const INITIAL_MOCK_DEVICES: readonly StoredMockVpnDevice[] = [
  {
    id: 19_001,
    personId: 1,
    grantId: demoVpnGrant.id,
    systemCode: demoVpnGrant.system.code,
    endpoint: "lab-tunnel",
    protocol: "wireguard",
    name: "Work laptop",
    origin: "browser",
    publicKey: "BQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
    address: "192.0.2.11",
    hasPsk: true,
    lastSeenAt: "2026-11-27T11:30:00Z",
    createdAt: "2026-11-10T09:15:00Z",
    deliveredAt: "2026-11-10T09:16:00Z",
  },
  {
    id: 19_002,
    personId: 1,
    grantId: demoVpnGrant.id,
    systemCode: demoVpnGrant.system.code,
    endpoint: "lab-tunnel",
    protocol: "wireguard",
    name: "Office workstation",
    origin: "imported",
    publicKey: "CQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
    address: "192.0.2.12",
    hasPsk: false,
    lastSeenAt: "2026-11-26T18:05:00Z",
    createdAt: "2026-10-01T08:00:00Z",
  },
  {
    id: 19_003,
    personId: 1,
    grantId: demoOpenVpnGrant.id,
    systemCode: demoOpenVpnGrant.system.code,
    endpoint: "lab-openvpn",
    protocol: "openvpn",
    name: "Travel laptop",
    origin: "emailed",
    certNotAfter: "2027-11-15T00:00:00Z",
    lastSeenAt: "2026-11-25T14:20:00Z",
    createdAt: "2026-11-15T10:00:00Z",
    deliveredAt: "2026-11-15T10:01:00Z",
  },
  {
    id: 19_004,
    personId: 2,
    grantId: 217,
    systemCode: demoVpnGrant.system.code,
    endpoint: "lab-awg",
    protocol: "amneziawg",
    name: "Phone",
    origin: "imported",
    publicKey: "DQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
    address: "192.0.2.21",
    hasPsk: true,
    createdAt: "2026-11-05T12:00:00Z",
  },
];

function toPublicDevice({ personId: _personId, ...device }: StoredMockVpnDevice): VpnDevice {
  return { ...device };
}

function vpnMockError(
  code: "not_found" | "validation" | "forbidden",
  status: 403 | 404 | 422,
  reason?: "admin_required" | "holder_only",
) {
  const message =
    code === "forbidden"
      ? "Forbidden"
      : code === "not_found"
        ? "VPN device not found"
        : "Invalid VPN profile order";
  return HttpResponse.json(createErrorEnvelope(code, { message }, reason), { status });
}

interface MockVpnTask {
  personId: number;
  operation: "issue_vpn_profile" | "sync_grant";
  download: boolean;
  polled: boolean;
}

export function createVpnDownloadMockHandlers() {
  let nextId = 20_000;
  let nextAddressOctet = 30;
  const devices: StoredMockVpnDevice[] = INITIAL_MOCK_DEVICES.map((device) => ({ ...device }));
  const tasks = new Map<number, MockVpnTask>();
  const pickups = new Map<number, string>();
  const url = (key: keyof typeof ROUTES) => `*${ROUTES[key].path}`;

  return [
    http.get(url("vpn.grantDevices"), ({ params }) => {
      const grantId = Number(params.id);
      const grant = mockGrants.get(grantId);
      if (!grant) return;
      return HttpResponse.json({
        items: devices.filter((device) => device.grantId === grantId).map(toPublicDevice),
        endpoint: grant.endpoint,
      } satisfies VpnGrantDevicesResponse);
    }),
    http.get(url("vpn.personDevices"), ({ params }) => {
      if (getMockActor().role !== "admin") {
        return vpnMockError("forbidden", 403, "admin_required");
      }
      const personId = Number(params.id);
      return HttpResponse.json({
        items: devices.filter((device) => device.personId === personId).map(toPublicDevice),
      });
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
        const octet = nextAddressOctet < 250 ? nextAddressOctet++ : 250;
        devices.push({
          id: taskId,
          personId,
          grantId,
          systemCode: grant.systemCode,
          endpoint: grant.endpointName,
          protocol: grant.endpoint.protocol,
          name: body.data.deviceName,
          origin: "browser",
          ...(grant.endpoint.protocol === "openvpn"
            ? { certNotAfter: "2027-11-27T00:00:00Z" }
            : {
                publicKey: body.data.devicePublicKey,
                address: `192.0.2.${octet}`,
                hasPsk: true,
              }),
          createdAt: MOCK_NOW,
        });
      } else {
        const octet = nextAddressOctet < 250 ? nextAddressOctet++ : 250;
        devices.push({
          id: taskId,
          personId,
          grantId,
          systemCode: grant.systemCode,
          endpoint: grant.endpointName,
          protocol: grant.endpoint.protocol,
          name: `Device ${taskId}`,
          origin: "emailed",
          ...(grant.endpoint.protocol === "openvpn"
            ? { certNotAfter: "2027-11-27T00:00:00Z" }
            : {
                publicKey: FIXTURE_PUBLIC_KEY,
                address: `192.0.2.${octet}`,
                hasPsk: true,
              }),
          createdAt: MOCK_NOW,
          deliveredAt: MOCK_NOW,
        });
      }
      tasks.set(taskId, { personId, operation: "issue_vpn_profile", download, polled: false });
      return HttpResponse.json({ taskId }, { status: 202 });
    }),
    http.delete(url("vpn.revokeDevice"), ({ params }) => {
      const id = Number(params.id);
      const index = devices.findIndex((device) => device.id === id);
      if (index === -1) return vpnMockError("not_found", 404);
      const actor = getMockActor();
      const target = devices[index];
      if (!target) return vpnMockError("not_found", 404);
      if (actor.role !== "admin" && actor.person.id !== target.personId) {
        return vpnMockError("forbidden", 403, "holder_only");
      }
      devices.splice(index, 1);
      pickups.delete(id);
      const taskId = nextId++;
      tasks.set(taskId, {
        personId: actor.person.id,
        operation: "sync_grant",
        download: false,
        polled: false,
      });
      return HttpResponse.json({ taskId }, { status: 202 });
    }),
    http.get(url("tasks.get"), ({ params }) => {
      const id = Number(params.id);
      const task = tasks.get(id);
      if (!task) return;
      const actor = getMockActor();
      if (task.personId !== actor.person.id && actor.role !== "admin") {
        return vpnMockError("not_found", 404);
      }
      const done = task.polled;
      task.polled = true;
      return HttpResponse.json({
        id,
        operation: task.operation,
        status: done ? "done" : "queued",
        attempts: done ? 1 : 0,
        createdAt: MOCK_NOW,
        ...(done
          ? {
              finishedAt: MOCK_NOW,
              result:
                task.operation === "issue_vpn_profile" && task.download
                  ? { deviceId: String(id) }
                  : undefined,
            }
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
      const device = devices.find((item) => item.id === id);
      if (device) device.deliveredAt = MOCK_NOW;
      return HttpResponse.json({ sealed }, { headers: { "Cache-Control": "no-store" } });
    }),
  ];
}
