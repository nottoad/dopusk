import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../src/agent";
import { runCli } from "../src/cli";
import { createAgentServer } from "../src/server";
import { createStateStore } from "../src/state";
import { certificate, stop } from "./fixture";

const client = certificate("openvpn-test-worker");
const gateway = certificate("openvpn-test-agent");
const credential = {
  serial: "00AF",
  commonName: 'participant "mobile" \\',
  notAfter: "2030-01-02T03:04:05.000Z",
  issuer: "fixture-ca",
};
const account = "/v1/endpoints/ovpn/members/participant";

async function fixture(mode: "enforce" | "readOnly" = "enforce") {
  const directory = await mkdtemp(join(tmpdir(), "ovpn-"));
  const endpoint = {
    id: "ovpn",
    protocol: "openvpn" as const,
    mode,
    revocationDir: join(directory, "revoked"),
    management: join(directory, "management"),
    serverCaFile: join(directory, "ca.pem"),
  };
  await mkdir(endpoint.revocationDir);
  await writeFile(endpoint.serverCaFile, gateway.cert);
  const marker = join(endpoint.revocationDir, "175");
  const calls: { command: string; marked: boolean }[] = [];
  const management = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write(">INFO:OpenVPN Management Interface Version 5\r\n");
    let input = "";
    socket.on("data", (chunk: string) => {
      input += chunk;
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      const command = input.slice(0, newline);
      calls.push({
        command,
        marked: statSync(marker, { throwIfNoEntry: false })?.isFile() ?? false,
      });
      if (command === "status 3") {
        socket.write(
          "TITLE\tOpenVPN\r\nHEADER\tCLIENT_LIST\tCommon Name\tConnected Since (time_t)\r\n",
        );
        socket.write(
          `>BYTECOUNT:1,2\r\nCLIENT_LIST\t${credential.commonName}\t1767323045\r\nEND\r\n`,
        );
      } else {
        const name: string = JSON.parse(command.slice(5));
        socket.write(
          name === credential.commonName
            ? "SUCCESS: 1 client killed\r\n"
            : `ERROR: common name '${name}' not found\r\n`,
        );
      }
    });
  });
  const stateFile = join(directory, "state.json");
  const store = createStateStore(stateFile);
  const agent = createAgent("0.0.0", [endpoint], store, async () => {
    throw new Error("Unexpected tunnel command");
  });
  const server = createAgentServer(agent, { ...gateway, trustedClients: client.cert }, () => {});
  const socketPath = join(directory, "api");
  await new Promise<void>((resolve, reject) => {
    management.once("error", reject);
    management.listen(endpoint.management, resolve);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  function call(method: string, path: string, body?: unknown) {
    return new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
      const req = request(
        {
          method,
          path,
          socketPath,
          host: "127.0.0.1",
          ca: gateway.cert,
          ...client,
          agent: false,
          signal: AbortSignal.timeout(3000),
          ecdhCurve: "X25519MLKEM768",
        },
        async (res) => {
          try {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
          } catch (error) {
            reject(error);
          }
        },
      );
      req.once("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  return {
    agent,
    calls,
    endpoint,
    marker,
    async status() {
      const path = join(directory, "config.json");
      await writeFile(
        path,
        JSON.stringify({
          listen: "127.0.0.1:7443",
          tls: { certFile: "/unused/cert.pem", keyFile: "/unused/key.pem" },
          trustedClientsFile: "/unused/clients.pem",
          stateFile,
          endpoints: [endpoint],
        }),
      );
      const output: string[] = [];
      await runCli(["status", "--config", path], "0.0.0", {
        write: (line) => output.push(line),
        log() {},
      });
      return output;
    },
    get: (path: string) => call("GET", path),
    put: (credentials: readonly (typeof credential)[], path = account) =>
      call("PUT", path, { credentials }),
    delete: () => call("DELETE", account),
    async close() {
      await stop(server);
      await new Promise<void>((resolve) => management.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("revokes OpenVPN serials before replying, rejects replay and restores missing markers", async () => {
  const f = await fixture();
  try {
    const second = { ...credential, serial: "B0", commonName: "participant.laptop" };
    expect(await f.put([credential, second])).toEqual({ status: 200, body: { result: "changed" } });
    expect(await f.put([{ ...credential, commonName: "renamed" }, second])).toEqual({
      status: 200,
      body: { result: "already" },
    });
    expect(await f.put([credential], `${account}-other`)).toEqual({
      status: 409,
      body: { code: "credential_in_use" },
    });
    expect(await f.get("/v1/endpoints/ovpn/members")).toMatchObject({
      status: 200,
      body: [
        {
          account: "participant",
          credentials: [
            { ...credential, serial: "af", lastSeenAt: "2026-01-02T03:04:05.000Z" },
            { ...second, serial: "b0" },
          ],
        },
      ],
    });
    expect(await f.get("/v1/info")).toMatchObject({
      status: 200,
      body: {
        endpoints: [
          {
            server: { serverCa: gateway.cert.trim() },
            health: {
              revocationDir: "ok",
              management: "ok",
            },
          },
        ],
      },
    });
    expect((await f.status()).join("\n")).toContain("    af");

    expect(await f.put([second])).toEqual({ status: 200, body: { result: "changed" } });
    expect(statSync(f.marker).isFile()).toBe(true);
    const kill = String.raw`kill "participant \"mobile\" \\"`;
    expect(f.calls.filter(({ command }) => command.startsWith("kill "))).toEqual([
      { command: kill, marked: true },
    ]);
    await unlink(f.marker);
    expect(await f.put([{ ...credential, serial: "af" }])).toEqual({
      status: 409,
      body: { code: "credential_revoked" },
    });

    await f.agent.reconcileAll(() => {
      throw new Error("Unexpected reconcile failure");
    });
    expect(statSync(f.marker).isFile()).toBe(true);
    expect(f.calls.filter(({ command }) => command.startsWith("kill "))).toEqual([
      { command: kill, marked: true },
      { command: kill, marked: true },
    ]);
    expect(await f.delete()).toEqual({ status: 200, body: { result: "changed" } });
    expect(statSync(join(f.endpoint.revocationDir, "176")).isFile()).toBe(true);
  } finally {
    await f.close();
  }
});

test("OpenVPN blocks markers absent from state and refuses writes in read-only mode", async () => {
  for (const [mode, status, code] of [
    ["enforce", 409, "credential_revoked"],
    ["readOnly", 403, "read_only"],
  ] as const) {
    const f = await fixture(mode);
    try {
      await writeFile(f.marker, "");
      expect(await f.put([credential])).toEqual({ status, body: { code } });
      if (mode === "readOnly") {
        expect(await f.delete()).toEqual({ status, body: { code } });
        await f.agent.reconcileAll(() => {
          throw new Error("Unexpected reconcile failure");
        });
        expect(f.calls).toEqual([]);
      }
    } finally {
      await f.close();
    }
  }
});

test("confirmed revocations do not disconnect a replacement sharing the common name", async () => {
  const f = await fixture();
  try {
    const replacement = { ...credential, serial: "b0" };
    expect((await f.put([credential, replacement])).status).toBe(200);
    expect((await f.put([replacement])).status).toBe(200);
    for (let i = 0; i < 3; i++)
      await f.agent.reconcileAll(() => {
        throw new Error("reconcile failed");
      });
    expect((await f.put([], `${account}-other`)).status).toBe(200);
    expect(f.calls.filter(({ command }) => command.startsWith("kill "))).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("preserves the original common name when updating expiry before revocation", async () => {
  const f = await fixture();
  try {
    expect((await f.put([credential])).status).toBe(200);
    expect(
      (
        await f.put([
          { ...credential, commonName: "renamed", notAfter: "2031-01-02T03:04:05.000Z" },
        ])
      ).status,
    ).toBe(200);
    expect((await f.delete()).status).toBe(200);
    expect(f.calls.filter(({ command }) => command.startsWith("kill "))[0]?.command).toBe(
      String.raw`kill "participant \"mobile\" \\"`,
    );
  } finally {
    await f.close();
  }
});

test("repairs an unreadable marker and continues revoking other certificates", async () => {
  const f = await fixture();
  try {
    const second = { ...credential, serial: "b0", commonName: "participant.laptop" };
    expect((await f.put([credential, second])).status).toBe(200);
    expect((await f.put([second])).status).toBe(200);
    await chmod(f.marker, 0o600);
    expect((await f.delete()).status).toBe(200);
    expect(statSync(f.marker).mode & 0o777).toBe(0o644);
    expect(statSync(join(f.endpoint.revocationDir, "176")).isFile()).toBe(true);
    expect(f.calls.some(({ command }) => command === 'kill "participant.laptop"')).toBe(true);
  } finally {
    await f.close();
  }
});

test("disconnects again after repairing a confirmed unreadable marker", async () => {
  const f = await fixture();
  try {
    expect((await f.put([credential])).status).toBe(200);
    expect((await f.delete()).status).toBe(200);
    await chmod(f.marker, 0o600);
    await f.agent.reconcileAll(() => {
      throw new Error("reconcile failed");
    });
    expect(statSync(f.marker).mode & 0o777).toBe(0o644);
    expect(f.calls.filter(({ command }) => command.startsWith("kill "))).toEqual([
      { command: String.raw`kill "participant \"mobile\" \\"`, marked: true },
      { command: String.raw`kill "participant \"mobile\" \\"`, marked: true },
    ]);
  } finally {
    await f.close();
  }
});

test("continues revoking other certificates when a marker cannot be repaired", async () => {
  const f = await fixture();
  try {
    const second = { ...credential, serial: "b0", commonName: "participant.laptop" };
    expect((await f.put([credential, second])).status).toBe(200);
    expect((await f.put([second])).status).toBe(200);
    await unlink(f.marker);
    await symlink("missing", f.marker);
    expect((await f.delete()).status).toBe(503);
    expect(statSync(join(f.endpoint.revocationDir, "176")).isFile()).toBe(true);
    expect(f.calls.some(({ command }) => command === 'kill "participant.laptop"')).toBe(true);
  } finally {
    await f.close();
  }
});

test("reports a directory without public search access as unhealthy", async () => {
  const f = await fixture();
  try {
    await chmod(f.endpoint.revocationDir, 0o700);
    expect(await f.get("/v1/info")).toMatchObject({
      body: { endpoints: [{ health: { revocationDir: "missing" } }] },
    });
    expect((await f.put([credential])).status).toBe(503);
  } finally {
    await f.close();
  }
});
