import { logMcpFailure } from "./logging";
import {
  type AuthenticateAgent,
  createDispatcher,
  MAX_MESSAGE_BYTES,
  supportsVersion,
} from "./protocol";
import type { McpToolsOptions } from "./tools";

export { runMcpStdio } from "./stdio";

export interface McpHttpOptions extends McpToolsOptions {
  authenticate: AuthenticateAgent;
  allowedOrigins?: readonly string[];
}

function emptyResponse(status: number, headers: HeadersInit = {}): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(null, { status, headers: responseHeaders });
}

function acceptedMediaTypes(accept: string | null): Set<string> {
  const types = new Set<string>();
  for (const range of accept?.split(",") ?? []) {
    const [type, ...parameters] = range.toLowerCase().split(";");
    const quality = parameters.map((p) => p.trim()).find((p) => p.startsWith("q="));
    if (type !== undefined && (quality === undefined || Number(quality.slice(2)) > 0)) {
      types.add(type.trim());
    }
  }
  return types;
}

async function readBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length")) > MAX_MESSAGE_BYTES) {
    return null;
  }
  if (!request.body) {
    return "";
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.byteLength;
      if (size > MAX_MESSAGE_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

export function createMcpHttpHandler(
  options: McpHttpOptions,
): (request: Request) => Promise<Response> {
  const dispatch = createDispatcher(options);
  const origins = new Set(options.allowedOrigins);
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return emptyResponse(404);
    }
    const origin = request.headers.get("origin");
    if (origin !== null && !origins.has(origin)) {
      return emptyResponse(403);
    }
    if (request.method !== "POST") {
      return emptyResponse(405, { Allow: "POST" });
    }
    if (url.search !== "") {
      return emptyResponse(400);
    }

    const token = request.headers.get("authorization")?.match(/^Bearer +([^\s,]+)$/i)?.[1];
    if (!token) {
      return emptyResponse(401, { "WWW-Authenticate": 'Bearer realm="dopusk-mcp"' });
    }
    try {
      const agent = await options.authenticate(token);
      if (!agent) {
        return emptyResponse(401, { "WWW-Authenticate": 'Bearer realm="dopusk-mcp"' });
      }
      const accept = acceptedMediaTypes(request.headers.get("accept"));
      if (!accept.has("application/json") || !accept.has("text/event-stream")) {
        return emptyResponse(406);
      }
      const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/json") {
        return emptyResponse(415);
      }
      const version = request.headers.get("mcp-protocol-version");
      if (version !== null && !supportsVersion(version)) {
        return emptyResponse(400);
      }
      const text = await readBody(request).catch(() => undefined);
      if (text === null) {
        return emptyResponse(413);
      }
      if (text === undefined) {
        return emptyResponse(400);
      }
      const result = await dispatch(text, agent);
      return result
        ? Response.json(result, { headers: { "Cache-Control": "no-store" } })
        : emptyResponse(202);
    } catch (error) {
      logMcpFailure("HTTP request", error);
      return emptyResponse(500);
    }
  };
}
