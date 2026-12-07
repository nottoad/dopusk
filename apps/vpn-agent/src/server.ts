import { X509Certificate } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import {
  type AgentErrorCode,
  vpnAccountSchema,
  vpnEndpointIdSchema,
} from "@dopusk/connector-vpn/schema";
import { type Agent, AgentError } from "./agent";

const certificatePattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

function trustedClientCertificates(bundle: string): string[] {
  const pins = [...bundle.matchAll(certificatePattern)].map(([pem]) => pem);
  if (pins.length === 0 || bundle.replace(certificatePattern, "").trim()) {
    throw new Error("Invalid client certificate bundle");
  }
  const subjects = new Set<string>();
  for (const pem of pins) {
    const cert = new X509Certificate(pem);
    const subject = cert.subject.trim().toLowerCase();
    if (subjects.has(subject)) throw new Error("Duplicate client certificate subject");
    if (cert.ca || cert.subject !== cert.issuer || !cert.verify(cert.publicKey)) {
      throw new Error("Expected a self-signed client leaf certificate");
    }
    subjects.add(subject);
  }
  return pins;
}

const errorStatus: Record<AgentErrorCode, number> = {
  endpoint_unknown: 404,
  invalid_request: 400,
  read_only: 403,
  method_not_allowed: 405,
  credential_revoked: 409,
  credential_in_use: 409,
  preshared_key_required: 409,
  endpoint_unavailable: 503,
};

async function readMutationBody(request: IncomingMessage): Promise<unknown> {
  request.setEncoding("utf8");
  let size = 0;
  let body = "";
  for await (const chunk of request) {
    const text: string = chunk;
    size += Buffer.byteLength(text);
    if (size > 64 * 1024) throw new AgentError("invalid_request");
    body += text;
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new AgentError("invalid_request");
  }
}

function decodeSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new AgentError("invalid_request");
  }
}

async function route(agent: Agent, request: IncomingMessage): Promise<unknown> {
  const path = request.url?.split("?")[0];
  const method = request.method;
  if (path === "/v1/info") {
    if (method !== "GET") throw new AgentError("method_not_allowed");
    return agent.info();
  }
  const match = /^\/v1\/endpoints\/([^/]+)\/members(?:\/([^/]+))?$/.exec(path ?? "");
  if (!match?.[1]) throw new AgentError("endpoint_unknown");
  const endpoint = vpnEndpointIdSchema.safeParse(decodeSegment(match[1]));
  if (!endpoint.success) throw new AgentError("invalid_request");
  if (match[2] === undefined) {
    if (method !== "GET") throw new AgentError("method_not_allowed");
    return agent.members(endpoint.data);
  }
  if (method !== "PUT" && method !== "DELETE") throw new AgentError("method_not_allowed");
  const account = vpnAccountSchema.safeParse(decodeSegment(match[2]));
  if (!account.success) throw new AgentError("invalid_request");
  if (method === "DELETE") return agent.replace(endpoint.data, account.data);
  return agent.replace(endpoint.data, account.data, await readMutationBody(request));
}

export function createAgentServer(
  agent: Agent,
  tls: { cert: string; key: string; trustedClients: string },
  logFailure: () => void,
) {
  const ca = trustedClientCertificates(tls.trustedClients);
  const server = createServer(
    {
      cert: tls.cert,
      key: tls.key,
      ca,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ecdhCurve: "X25519MLKEM768",
      headersTimeout: 10_000,
      requestTimeout: 15_000,
    },
    (request, response) => void respond(request, response),
  );

  async function respond(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("content-type", "application/json");
    response.setHeader("cache-control", "no-store");
    try {
      response.end(JSON.stringify(await route(agent, request)));
    } catch (error) {
      const code = error instanceof AgentError ? error.code : "endpoint_unavailable";
      if (!(error instanceof AgentError)) logFailure();
      response.statusCode = errorStatus[code];
      response.end(JSON.stringify({ code }));
    }
  }

  return server;
}
