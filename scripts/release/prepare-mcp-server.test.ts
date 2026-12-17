import { expect, mock, test } from "bun:test";
import { prepareMcpServer } from "./prepare-mcp-server";

const version = "2026.12.14";
const template = {
  name: "io.github.nottoad/dopusk",
  description: "Test MCP server",
  version: "2026.12.12",
  remotes: [{ type: "streamable-http", url: "https://panel.example.com/mcp" }],
};

test("skips a release already published under the same name and version", async () => {
  const request = mock(async () => Response.json({ server: { name: template.name, version } }));

  expect(await prepareMcpServer(template, version, request)).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(
    "https://registry.modelcontextprotocol.io/v0.1/servers/io.github.nottoad%2Fdopusk/versions/2026.12.14",
    { redirect: "error", signal: expect.any(AbortSignal) },
  );
});

test("renders the release version for publication only when the registry returns 404", async () => {
  const request = mock(async () => new Response(null, { status: 404 }));

  const rendered = await prepareMcpServer(template, version, request);

  expect(rendered).toBeDefined();
  expect(JSON.parse(rendered ?? "")).toEqual({ ...template, version });
  expect(template.version).toBe("2026.12.12");
  expect(request).toHaveBeenCalledTimes(1);
});

test.each([
  ["name", { name: "io.github.example/dopusk", version }],
  ["version", { name: template.name, version: "2026.12.13" }],
])("rejects a 200 response with a different server %s", async (_field, server) => {
  const request = mock(async () => Response.json({ server }));

  await expect(prepareMcpServer(template, version, request)).rejects.toThrow(
    "MCP Registry response does not match",
  );
});

test.each([204, 301, 403, 429, 503])("rejects an unexpected HTTP %i", async (status) => {
  const request = mock(async () => new Response(null, { status }));

  await expect(prepareMcpServer(template, version, request)).rejects.toThrow(`HTTP ${status}`);
});

test("rejects a 200 response with invalid JSON", async () => {
  const request = mock(async () => new Response("Bad gateway"));

  await expect(prepareMcpServer(template, version, request)).rejects.toThrow("invalid JSON");
});

test("fails when the registry request times out", async () => {
  const request = mock(async () => {
    throw new DOMException("The operation timed out", "TimeoutError");
  });

  await expect(prepareMcpServer(template, version, request)).rejects.toThrow(
    "MCP Registry lookup failed",
  );
});

test.each(["", "v2026.12.14", "2026.13.1", "2026.12.0", "2026.12.14-rc.1"])(
  "rejects invalid release version %p before requesting the registry",
  async (invalidVersion) => {
    const request = mock(async () => new Response(null, { status: 404 }));

    await expect(prepareMcpServer(template, invalidVersion, request)).rejects.toThrow(
      "Invalid release version",
    );
    expect(request).not.toHaveBeenCalled();
  },
);

test("rejects an invalid server template before requesting the registry", async () => {
  const request = mock(async () => new Response(null, { status: 404 }));

  await expect(
    prepareMcpServer({ ...template, description: "" }, version, request),
  ).rejects.toThrow("Invalid MCP server template");
  expect(request).not.toHaveBeenCalled();
});
