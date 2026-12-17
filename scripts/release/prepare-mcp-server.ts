import { parseTag } from "./plan";

const SERVER_NAME = "io.github.nottoad/dopusk";
const REGISTRY = "https://registry.modelcontextprotocol.io";
const LOOKUP_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function prepareMcpServer(
  template: unknown,
  version: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<string | undefined> {
  if (!parseTag(`v${version}`)) throw new Error("Invalid release version");
  if (
    !isRecord(template) ||
    template.name !== SERVER_NAME ||
    typeof template.description !== "string" ||
    !template.description.trim()
  ) {
    throw new Error("Invalid MCP server template");
  }
  const rendered = `${JSON.stringify({ ...template, version }, null, 2)}\n`;
  const url = `${REGISTRY}/v0.1/servers/${encodeURIComponent(SERVER_NAME)}/versions/${version}`;
  const response = await request(url, {
    redirect: "error",
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  }).catch((cause: unknown) => {
    throw new Error("MCP Registry lookup failed", { cause });
  });
  if (response.status === 404) return rendered;
  if (response.status !== 200) {
    throw new Error(`MCP Registry lookup returned HTTP ${response.status}`);
  }
  const published: unknown = await response.json().catch((cause: unknown) => {
    throw new Error("MCP Registry lookup returned invalid JSON", { cause });
  });
  if (
    !isRecord(published) ||
    !isRecord(published.server) ||
    published.server.name !== SERVER_NAME ||
    published.server.version !== version
  ) {
    throw new Error(`MCP Registry response does not match ${SERVER_NAME}@${version}`);
  }
  return undefined;
}

if (import.meta.main) {
  const [version, output] = process.argv.slice(2);
  if (version === undefined || !output) {
    throw new Error("Usage: prepare-mcp-server.ts <version> <output>");
  }
  const template: unknown = await Bun.file("server.json").json();
  const rendered = await prepareMcpServer(template, version);
  if (rendered === undefined) {
    console.error(`${SERVER_NAME}@${version} already published in MCP Registry`);
    console.log("publish=false");
  } else {
    await Bun.write(output, rendered);
    console.log("publish=true");
  }
}
