import { X509Certificate } from "node:crypto";
import { checkServerIdentity, type PeerCertificate } from "node:tls";
import {
  type ConnectionCheckWarning,
  type Connector,
  type ConnectorAccount,
  type ConnectorContext,
  ConnectorError,
  ConnectorSecretRejectedError,
  type ExternalMember,
  type GrantOptions,
} from "@dopusk/connector-kit";
import type { z } from "zod";
import { createOpenVpnCaSigner, type OpenVpnCaSigner } from "./ca";
import { parseCertificateBundle } from "./certificate-bundle";
import {
  type AgentInfo,
  agentErrorSchema,
  agentInfoSchema,
  agentMembersSchema,
  agentMutationSchema,
  agentOpenVpnPutSchema,
  agentTunnelPutSchema,
  createVpnConnectorSchema,
  openVpnCommonNameSchema,
  type VpnConnectionConfig,
  type VpnExternalRef,
  vpnAccountSchema,
  vpnConnectionSchema,
} from "./schema";

type Endpoint = AgentInfo["endpoints"][number];
type Devices = NonNullable<GrantOptions["devices"]>;
type Method = "GET" | "PUT" | "DELETE";

const unmanagedPrefix = "unmanaged ";
const tlsDenial = /(?:CERT_|_CERT(?:IFICATE)?(?:_|$)|_UNKNOWN_CA$|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/;

class AgentUnavailable extends ConnectorError {
  readonly warning: "no_response" | "server_error" | "unexpected_response";
  readonly reachable: boolean;

  constructor(warning: AgentUnavailable["warning"], reachable: boolean) {
    super("retryable", "system_unavailable", `VPN agent: ${warning}`);
    this.warning = warning;
    this.reachable = reachable;
  }
}

function pinnedCertificates(bundle: string): Set<string> {
  const subjects = new Set<string>();
  const fingerprints = new Set<string>();
  try {
    const certificates = parseCertificateBundle(bundle);
    if (!certificates) throw new Error("Invalid pin");
    for (const pem of certificates) {
      const certificate = new X509Certificate(pem);
      const subject = certificate.subject.trim().toLowerCase();
      if (
        subjects.has(subject) ||
        certificate.ca ||
        certificate.subject !== certificate.issuer ||
        !certificate.verify(certificate.publicKey)
      ) {
        throw new Error("Invalid pin");
      }
      subjects.add(subject);
      fingerprints.add(certificate.fingerprint256);
    }
  } catch {
    throw new ConnectorSecretRejectedError(
      "VPN agent pins must be self-signed leaf certificates with distinct subjects",
    );
  }
  return fingerprints;
}

function accountId(account: ConnectorAccount): string | undefined {
  const parsed = vpnAccountSchema.safeParse(account.externalId);
  return parsed.success && parsed.data === account.externalId ? parsed.data : undefined;
}

function missingEndpoint(): ConnectorError {
  return new ConnectorError(
    "permanent",
    "group_missing",
    "VPN endpoint is missing or out of scope",
  );
}

function hasExpectedProtocol(endpoint: Endpoint, config: VpnConnectionConfig): boolean {
  return (
    Object.hasOwn(config.endpoints, endpoint.id) &&
    config.endpoints[endpoint.id]?.protocol === endpoint.protocol
  );
}

function expectedVersion(agent: string, worker: string): boolean {
  if (agent === worker) return true;
  const calver = /^(\d{4})\.(1[0-2]|[1-9])\.([1-9]\d{0,2})$/;
  const running = calver.exec(worker);
  const reported = calver.exec(agent);
  if (!running || !reported) return false;
  const month = (version: RegExpExecArray) => Number(version[1]) * 12 + Number(version[2]);
  const micro = Number(running[3]);
  if (micro === 1) return month(running) - month(reported) === 1;
  return month(running) === month(reported) && micro - Number(reported[3]) === 1;
}

function credentials(protocol: Endpoint["protocol"], id: string, devices: Devices) {
  const invalidDevices = () =>
    new ConnectorError("permanent", "system_denied", "Invalid VPN device set");
  if (protocol === "openvpn") {
    const values = devices.map((device) => {
      if (device.protocol !== "openvpn" || !device.certificate) throw invalidDevices();
      const { commonName, serial, notAfter } = device.certificate;
      if (!Number.isFinite(notAfter.getTime())) throw invalidDevices();
      return {
        commonName: commonName ?? `${id}.${device.id}`,
        serial,
        notAfter: notAfter.toISOString(),
      };
    });
    const parsed = agentOpenVpnPutSchema.safeParse({ credentials: values });
    if (!parsed.success) throw invalidDevices();
    return parsed.data;
  }
  const values = [];
  const preservePublicKeys: string[] = [];
  for (const device of devices) {
    if (device.protocol !== protocol) throw invalidDevices();
    const { publicKey, address, presharedKey, reserved } = device;
    if (reserved) {
      preservePublicKeys.push(publicKey);
    } else {
      values.push({ publicKey, address, presharedKey });
    }
  }
  const parsed = agentTunnelPutSchema.safeParse({ credentials: values, preservePublicKeys });
  if (!parsed.success) throw invalidDevices();
  return parsed.data;
}

function responseError(status: number, content: unknown): ConnectorError {
  if (status === 401)
    return new ConnectorSecretRejectedError(
      "VPN agent rejected client credentials",
      "other_refusal",
    );
  if (status >= 500) return new AgentUnavailable("server_error", true);
  const error = agentErrorSchema.safeParse(content);
  if (status === 404 && error.data?.code === "endpoint_unknown") return missingEndpoint();
  if (status === 403 || (status >= 400 && status < 500 && error.success)) {
    return new ConnectorError(
      "permanent",
      "system_denied",
      `VPN agent rejected the request: ${error.data?.code ?? status}`,
      { detail: error.data?.code === "read_only" ? "read_only" : "other_refusal" },
    );
  }
  return new AgentUnavailable("unexpected_response", true);
}

export interface OpenVpnCertificateInput {
  readonly endpoint: string;
  readonly commonName: string;
  readonly publicKey: Uint8Array;
  readonly now: Date;
  readonly days?: number;
}

export interface IssuedOpenVpnCertificate {
  readonly certificate: string;
  readonly serial: string;
  readonly notAfter: Date;
  readonly issuer: string;
  readonly controlChannelKey: string;
}

export interface VpnConnector extends Connector<VpnExternalRef> {
  issueOpenVpnCertificate(input: OpenVpnCertificateInput): IssuedOpenVpnCertificate;
  openVpnControlChannelKey(endpoint: string): string;
}

export function createVpnConnector(
  context: ConnectorContext,
  workerVersion?: string | null,
): VpnConnector {
  const config = vpnConnectionSchema.parse(context.connection);
  const schema = createVpnConnectorSchema(config);
  const key = context.secrets.agentClientKeyEnv;
  if (!key) throw new ConnectorSecretRejectedError("VPN agent client key is missing");
  const fingerprints = pinnedCertificates(config.agentServerCertificates);
  const openVpnEndpoints = Object.entries(config.endpoints).filter(
    (
      entry,
    ): entry is [
      string,
      Extract<VpnConnectionConfig["endpoints"][string], { protocol: "openvpn" }>,
    ] => entry[1].protocol === "openvpn",
  );
  const openVpnSigners = new Map<string, OpenVpnCaSigner>();
  let tlsCryptKey: string | undefined;
  if (openVpnEndpoints.length > 0) {
    tlsCryptKey = context.secrets.openvpnTlsCryptKeyEnv?.trim() || undefined;
    if (!tlsCryptKey) {
      throw new ConnectorSecretRejectedError("OpenVPN tls-crypt key is missing");
    }
    for (const [endpointId, endpoint] of openVpnEndpoints) {
      openVpnSigners.set(
        endpointId,
        createOpenVpnCaSigner(
          context.secrets.openvpnCaKeyEnv,
          context.secrets.openvpnCaKeyPassphraseEnv,
          endpoint.caCertificate,
        ),
      );
    }
  }

  async function request<T>(
    method: Method,
    path: string,
    responseSchema: z.ZodType<T>,
    body?: unknown,
  ) {
    let response: Response;
    try {
      response = await fetch(new URL(path, config.agentUrl), {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        keepalive: false,
        ...(body !== undefined
          ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
          : {}),
        tls: {
          cert: config.agentClientCertificate,
          key,
          ca: config.agentServerCertificates,
          rejectUnauthorized: true,
          checkServerIdentity(hostname: string, certificate: PeerCertificate) {
            if (!fingerprints.has(certificate.fingerprint256))
              return new Error("Unpinned VPN agent certificate");
            return checkServerIdentity(hostname, certificate);
          },
        },
      });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (typeof code === "string" && tlsDenial.test(code)) {
        throw new ConnectorSecretRejectedError(
          "VPN agent TLS authentication failed",
          "other_refusal",
        );
      }
      throw new AgentUnavailable("no_response", false);
    }
    const content: unknown = await response.json().catch(() => undefined);
    if (!response.ok) throw responseError(response.status, content);
    const parsed = responseSchema.safeParse(content);
    if (!parsed.success) throw new AgentUnavailable("unexpected_response", true);
    return parsed.data;
  }

  const info = () => request("GET", "/v1/info", agentInfoSchema);
  const membersPath = (object: string) => `/v1/endpoints/${encodeURIComponent(object)}/members`;

  function configuredProtocol(object: string) {
    if (!Object.hasOwn(config.endpoints, object)) throw missingEndpoint();
    const protocol = config.endpoints[object]?.protocol;
    if (!protocol) throw missingEndpoint();
    return protocol;
  }

  async function confirmProtocol(object: string, protocol: Endpoint["protocol"]) {
    const { endpoints } = await info();
    if (!endpoints.some((endpoint) => endpoint.id === object && endpoint.protocol === protocol)) {
      throw missingEndpoint();
    }
  }

  return {
    describe: () => schema,

    async check() {
      try {
        const { version, endpoints } = await info();
        const live = new Map(endpoints.map((endpoint) => [endpoint.id, endpoint]));
        const warnings = new Set<ConnectionCheckWarning>();
        for (const [id, configured] of Object.entries(config.endpoints)) {
          const endpoint = live.get(id);
          if (!endpoint || endpoint.protocol !== configured.protocol) {
            warnings.add("vpn_endpoint_missing");
            continue;
          }
          if (endpoint.mode === "readOnly") warnings.add("vpn_endpoint_read_only");
          if (endpoint.protocol === "openvpn") {
            if (endpoint.health.revocationDir === "missing")
              warnings.add("vpn_revocation_dir_missing");
            if (endpoint.health.management === "unavailable")
              warnings.add("vpn_management_unavailable");
          }
        }
        if (workerVersion && !expectedVersion(version, workerVersion)) {
          warnings.add("vpn_agent_version_mismatch");
        }
        return { reachable: true, missingPermissions: [], warnings: [...warnings], version };
      } catch (error) {
        if (error instanceof ConnectorSecretRejectedError) {
          return {
            reachable: false,
            error: { code: "system_denied" },
            credentialsRejected: true,
            missingPermissions: ["authentication"],
            warnings: ["credentials_rejected"],
          };
        }
        if (error instanceof AgentUnavailable) {
          return {
            reachable: error.reachable,
            error: { code: "system_unavailable" },
            missingPermissions: [],
            warnings: [error.warning],
          };
        }
        if (error instanceof ConnectorError && error.reason === "system_denied") {
          return {
            reachable: true,
            error: { code: "system_denied" },
            missingPermissions: [],
            warnings: ["response_forbidden"],
          };
        }
        throw error;
      }
    },

    async listObjects() {
      const { endpoints } = await info();
      return endpoints
        .filter((endpoint) => hasExpectedProtocol(endpoint, config))
        .map(({ id, protocol, mode, server, health }) => ({
          kind: "group",
          externalId: id,
          name: id,
          attrs: { protocol, mode, server, health },
        }));
    },

    async listMembers(object) {
      const protocol = configuredProtocol(object);
      const members = await request("GET", membersPath(object), agentMembersSchema);
      return members.flatMap<ExternalMember>(({ account, credentials }) => {
        if (credentials.some((credential) => "serial" in credential !== (protocol === "openvpn"))) {
          throw new AgentUnavailable("unexpected_response", true);
        }
        if (account !== null) {
          return [
            { account: { externalId: account, login: account }, attrs: { devices: credentials } },
          ];
        }
        return credentials.map((credential) => ({
          account: {
            externalId: `${unmanagedPrefix}${"serial" in credential ? credential.serial : credential.publicKey}`,
          },
          attrs: { devices: [credential], unmanaged: true },
        }));
      });
    },

    async grant(account, ref, options) {
      const protocol = configuredProtocol(ref.object);
      const id = accountId(account);
      if (!id) throw new ConnectorError("permanent", "account_missing", "Invalid VPN account");
      if (!options?.devices) {
        throw new ConnectorError(
          "permanent",
          "system_denied",
          "VPN grant requires the full device set",
        );
      }
      const body = credentials(protocol, id, options.devices);
      await confirmProtocol(ref.object, protocol);
      return request(
        "PUT",
        `${membersPath(ref.object)}/${encodeURIComponent(id)}`,
        agentMutationSchema,
        body,
      );
    },

    async revoke(account, ref) {
      const protocol = configuredProtocol(ref.object);
      if (account.externalId.startsWith(unmanagedPrefix)) {
        throw new ConnectorError("permanent", "unmanaged_access", "VPN peer is unmanaged");
      }
      const id = accountId(account);
      if (!id) return { result: "already" };
      await confirmProtocol(ref.object, protocol);
      return request(
        "DELETE",
        `${membersPath(ref.object)}/${encodeURIComponent(id)}`,
        agentMutationSchema,
      );
    },

    issueOpenVpnCertificate({ endpoint, commonName, publicKey, now, days }) {
      const signer = openVpnSigners.get(endpoint);
      if (!signer || !tlsCryptKey) throw missingEndpoint();
      try {
        if (!openVpnCommonNameSchema.safeParse(commonName).success) {
          throw new Error("Expected a valid OpenVPN certificate common name");
        }
        const signed = signer.signClient({ commonName, publicKey, now, days });
        return { ...signed, controlChannelKey: tlsCryptKey };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("validity period")) {
          throw new ConnectorSecretRejectedError(message);
        }
        throw new ConnectorError("permanent", "system_denied", message);
      }
    },

    openVpnControlChannelKey(endpoint) {
      if (!openVpnSigners.has(endpoint) || !tlsCryptKey) throw missingEndpoint();
      return tlsCryptKey;
    },
  };
}
