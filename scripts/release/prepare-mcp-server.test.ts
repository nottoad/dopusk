import { afterAll, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("preserves the timeout cause when reading the registry response body", async () => {
  const timeout = new DOMException("The operation timed out", "TimeoutError");
  const bodyRead = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const body = new ReadableStream({ pull: bodyRead.resolve }, { highWaterMark: 0 });
  const result = prepareMcpServer(template, version, async () => new Response(body));

  const controller = await bodyRead.promise;
  controller.error(timeout);

  await expect(result).rejects.toThrow("MCP Registry lookup returned invalid JSON");
  await expect(result).rejects.toHaveProperty("cause", timeout);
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

test.each([
  ["a blank description", { ...template, description: "" }],
  ["a different name", { ...template, name: "io.github.example/other" }],
])(
  "rejects a server template with %s before requesting the registry",
  async (_reason, invalidTemplate) => {
    const request = mock(async () => new Response(null, { status: 404 }));

    await expect(prepareMcpServer(invalidTemplate, version, request)).rejects.toThrow(
      "Invalid MCP server template",
    );
    expect(request).not.toHaveBeenCalled();
  },
);

const directory = mkdtempSync(join(tmpdir(), "dopusk-prepare-mcp-server-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const REGISTRY_PRELOAD = `
import { readFileSync } from "node:fs";
import { join } from "node:path";

globalThis.fetch = async () => {
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, "response.json"), "utf8"));
  return new Response(fixture.body, { status: fixture.status });
};
`;

function runCli(status: 200 | 404 | 503) {
  const cwd = mkdtempSync(join(directory, `${status}-`));
  const preload = join(cwd, "registry.ts");
  const output = join(cwd, "rendered.json");
  const body = status === 200 ? JSON.stringify({ server: { name: template.name, version } }) : null;
  writeFileSync(join(cwd, "server.json"), JSON.stringify(template));
  writeFileSync(join(cwd, "response.json"), JSON.stringify({ status, body }));
  writeFileSync(preload, REGISTRY_PRELOAD);

  const result = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      preload,
      join(import.meta.dir, "prepare-mcp-server.ts"),
      version,
      output,
    ],
    { cwd, env: {}, stdout: "pipe", stderr: "pipe", timeout: 5_000 },
  );
  return { result, output };
}

test("CLI skips publication for a matching registry entry", () => {
  const { result, output } = runCli(200);

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("publish=false\n");
  expect(result.stderr.toString()).toContain("already published");
  expect(existsSync(output)).toBe(false);
});

test("CLI writes the release version and enables publication on HTTP 404", () => {
  const { result, output } = runCli(404);

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("publish=true\n");
  expect(existsSync(output)).toBe(true);
  expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({ ...template, version });
});

test("CLI fails with empty stdout and no output file on HTTP 503", () => {
  const { result, output } = runCli(503);

  expect(result.exitCode).not.toBe(0);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toContain("HTTP 503");
  expect(existsSync(output)).toBe(false);
});
