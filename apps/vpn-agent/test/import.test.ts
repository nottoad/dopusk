import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenVpnCa, createVpnConnector } from "@dopusk/connector-vpn";
import { agentMembersSchema } from "@dopusk/connector-vpn/schema";
import { vpnConnectorContext } from "@dopusk/connector-vpn/testing";
import { createAgent } from "../src/agent";
import { runCli } from "../src/cli";
import { createAgentServer } from "../src/server";
import { createStateStore } from "../src/state";
import { certificate, listen, stop } from "./fixture";

const client = certificate("import-test-worker");
const gateway = certificate("import-test-agent");

const indexLine = (...columns: string[]) => columns.join("\t");

async function setupOpenVpnFixture(
  options: { mode?: "readOnly" | "enforce"; startManagement?: boolean } = {},
) {
  const mode = options.mode ?? "readOnly";
  const startManagement = options.startManagement ?? true;
  const directory = await mkdtemp(join(tmpdir(), "ovpn-import-"));
  const revocationDir = join(directory, "revoked");
  const managementPath = join(directory, "management");
  const serverCaFile = join(directory, "server-ca.pem");
  const stateFile = join(directory, "state.json");
  const configFile = join(directory, "config.json");
  const oldCaFile = join(directory, "old-ca.crt");
  const oldCa = createOpenVpnCa({ commonName: "Fixture Legacy CA", now: new Date() });
  const oldCaIssuer = new X509Certificate(oldCa.certificate).fingerprint256
    .replaceAll(":", "")
    .toLowerCase();

  await mkdir(revocationDir, { mode: 0o755 });
  await chmod(revocationDir, 0o755);
  await writeFile(serverCaFile, gateway.cert);
  await writeFile(oldCaFile, oldCa.certificate);

  const endpoint = {
    id: "ovpn",
    protocol: "openvpn" as const,
    mode,
    revocationDir,
    management: managementPath,
    serverCaFile,
  };
  await writeFile(
    configFile,
    JSON.stringify({
      listen: "127.0.0.1:7443",
      tls: { certFile: "/unused/cert.pem", keyFile: "/unused/key.pem" },
      trustedClientsFile: "/unused/clients.pem",
      stateFile,
      endpoints: [endpoint],
    }),
  );

  const calls: { command: string; markedDecimal: string[] }[] = [];
  const connectedClients = new Map<string, number>();
  const management = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write(">INFO:OpenVPN Management Interface Version 5\r\n");
    let input = "";
    socket.on("data", (chunk: string) => {
      input += chunk;
      while (input.includes("\n")) {
        const newline = input.indexOf("\n");
        const command = input.slice(0, newline).replace(/\r$/, "");
        input = input.slice(newline + 1);
        const markedDecimal = statSync(revocationDir, { throwIfNoEntry: false })?.isDirectory()
          ? readdirSync(revocationDir).sort()
          : [];
        calls.push({ command, markedDecimal });
        if (command === "status 3") {
          socket.write(
            "TITLE\tOpenVPN\r\nHEADER\tCLIENT_LIST\tCommon Name\tConnected Since (time_t)\r\n",
          );
          for (const [name, time] of connectedClients) {
            socket.write(`CLIENT_LIST\t${name}\t${time}\r\n`);
          }
          socket.write("END\r\n");
        } else if (command.startsWith("kill ")) {
          const name: string = JSON.parse(command.slice(5));
          socket.write(
            connectedClients.has(name)
              ? "SUCCESS: 1 client killed\r\n"
              : `ERROR: common name '${name}' not found\r\n`,
          );
        }
      }
    });
  });

  if (startManagement) {
    await new Promise<void>((resolve, reject) => {
      management.once("error", reject);
      management.listen(managementPath, resolve);
    });
  }

  const createFreshAgent = () =>
    createAgent("0.0.0", [endpoint], createStateStore(stateFile), async () => {
      throw new Error("Unexpected tunnel command");
    });

  async function cli(args: string[]) {
    const lines: string[] = [];
    await runCli([...args, "--config", configFile], "0.0.0", {
      write: (line) => lines.push(line),
      log() {},
    });
    return lines;
  }

  return {
    directory,
    revocationDir,
    managementPath,
    serverCaFile,
    stateFile,
    configFile,
    oldCaFile,
    oldCaIssuer,
    endpoint,
    calls,
    connectedClients,
    createFreshAgent,
    cli,
    async close() {
      if (startManagement) {
        await new Promise<void>((resolve) => management.close(() => resolve()));
      }
      await rm(directory, { recursive: true, force: true });
    },
  };
}

describe("dopusk-vpn-agent OpenVPN import and local revoke", () => {
  test("imports easy-rsa index.txt (V/R/E, hex serials, DN CN, UTCTime and GeneralizedTime) into state and revocationDir", async () => {
    const f = await setupOpenVpnFixture({ mode: "readOnly", startManagement: true });
    try {
      const indexFile = join(f.directory, "index.txt");
      const accountsFile = join(f.directory, "accounts.csv");
      const revokedFile = join(f.directory, "revoked.txt");

      // The name column is what `openssl ca` writes with X509_NAME_oneline.
      await writeFile(
        indexFile,
        [
          "V\t300102030405Z\t\t00AF\tunknown\t/C=XX/O=Fixture Org/CN=alice.laptop/emailAddress=alice@example.com",
          indexLine("V", "20510607080910Z", "", "00B0", "unknown", String.raw`/CN=alice\/phone \2`),
          "V\t310203040506Z\t\t00B1\tunknown\t/O=Fixture/CN=unassigned.box",
          "R\t300102030405Z\t260501120000Z,keyCompromise\t00B2\tunknown\t/CN=alice.laptop",
          "R\t300102030405Z\t260502120000Z\t00B3\tunknown\t/CN=revoked.plain",
          "E\t240101000000Z\t\t00B4\tunknown\t/CN=expired.user",
          "",
        ].join("\n"),
      );
      await writeFile(accountsFile, ["account,serial", "alice,00af", "alice,B0", ""].join("\n"));
      await writeFile(revokedFile, ["# from crl.pem", "00B5", ""].join("\n"));

      const output = await f.cli([
        "import",
        "--endpoint",
        "ovpn",
        "--index",
        indexFile,
        "--accounts",
        accountsFile,
        "--revoked",
        revokedFile,
        "--ca",
        f.oldCaFile,
      ]);
      expect(output.join("\n")).not.toContain("PRIVATE KEY");

      // Revoked serials (R lines 0xB2=178, 0xB3=179 and --revoked 0xB5=181) become 0644 markers.
      for (const decimal of ["178", "179", "181"]) {
        const stats = statSync(join(f.revocationDir, decimal));
        expect(stats.isFile()).toBe(true);
        expect(stats.mode & 0o777).toBe(0o644);
      }
      // Expired (0xB4=180) and valid serials do not get revocation markers.
      expect((await readdir(f.revocationDir)).sort()).toEqual(["178", "179", "181"]);

      f.connectedClients.set("alice.laptop", 1767323045);
      const agent = f.createFreshAgent();
      const members = await agent.members("ovpn");
      expect(agentMembersSchema.safeParse(members).success).toBe(true);
      expect(members).toEqual([
        {
          account: "alice",
          credentials: [
            {
              serial: "af",
              commonName: "alice.laptop",
              notAfter: "2030-01-02T03:04:05.000Z",
              issuer: f.oldCaIssuer,
              lastSeenAt: "2026-01-02T03:04:05.000Z",
            },
            {
              serial: "b0",
              commonName: "alice/phone \\2",
              notAfter: "2051-06-07T08:09:10.000Z",
              issuer: f.oldCaIssuer,
              lastSeenAt: undefined,
            },
          ],
        },
        {
          account: null,
          credentials: [
            {
              serial: "b1",
              commonName: "unassigned.box",
              notAfter: "2031-02-03T04:05:06.000Z",
              issuer: f.oldCaIssuer,
              lastSeenAt: undefined,
            },
          ],
        },
      ]);

      // Re-running import with unassigned cert mapped to bob moves it from unmanaged to managed.
      await writeFile(
        accountsFile,
        ["account,serial", "alice,af", "alice,b0", "bob,00b1"].join("\n"),
      );
      await f.cli([
        "import",
        "--endpoint",
        "ovpn",
        "--index",
        indexFile,
        "--accounts",
        accountsFile,
        "--revoked",
        revokedFile,
        "--ca",
        f.oldCaFile,
      ]);
      const updated = await agent.members("ovpn");
      expect(updated.find((member) => member.account === null)).toBeUndefined();
      expect(updated.find((member) => member.account === "bob")?.credentials).toEqual([
        {
          serial: "b1",
          commonName: "unassigned.box",
          notAfter: "2031-02-03T04:05:06.000Z",
          issuer: f.oldCaIssuer,
          lastSeenAt: undefined,
        },
      ]);

      // Imported R rows sharing a CN with an active cert must NOT trigger kill during reconcile.
      const enforceAgent = createAgent(
        "0.0.0",
        [{ ...f.endpoint, mode: "enforce" }],
        createStateStore(f.stateFile),
        async () => {
          throw new Error("Unexpected tunnel command");
        },
      );
      await enforceAgent.reconcileAll(() => {
        throw new Error("Unexpected reconcile failure");
      });
      expect(f.calls.filter(({ command }) => command.startsWith("kill "))).toEqual([]);
      await expect(
        enforceAgent.replace("ovpn", "alice", {
          credentials: [
            {
              serial: "b2",
              commonName: "alice.laptop",
              notAfter: "2030-01-02T03:04:05.000Z",
            },
          ],
        }),
      ).rejects.toThrow("credential_revoked");
    } finally {
      await f.close();
    }
  });

  test("keeps the characters openssl ca leaves unescaped in the common name", async () => {
    const f = await setupOpenVpnFixture({ mode: "readOnly", startManagement: true });
    try {
      const indexFile = join(f.directory, "index.txt");
      const accountsFile = join(f.directory, "accounts.csv");
      await writeFile(
        indexFile,
        [
          indexLine("V", "300102030405Z", "", "00C1", "unknown", String.raw`/CN=back\slash\x41`),
          indexLine("V", "300102030405Z", "", "00C2", "unknown", String.raw`/CN=plus\+sign`),
          indexLine("V", "300102030405Z", "", "00C3", "unknown", '/CN=with "quote"'),
          indexLine(
            "V",
            "300102030405Z",
            "",
            "00C4",
            "unknown",
            String.raw`/CN=\xD0\x9F\xD1\x91\xD1\x82\xD1\x80.\xD0\xBD\xD0\xBE\xD1\x83\xD1\x82\xD0\xB1\xD1\x83\xD0\xBA`,
          ),
        ].join("\n"),
      );
      await writeFile(
        accountsFile,
        ["account,serial", "alice,c1", "alice,c2", "alice,c3", "alice,c4"].join("\n"),
      );

      await f.cli([
        "import",
        "--endpoint",
        "ovpn",
        "--index",
        indexFile,
        "--accounts",
        accountsFile,
        "--ca",
        f.oldCaFile,
      ]);
      f.connectedClients.set("back\\slash\\x41", 1767323045);
      const members = await f.createFreshAgent().members("ovpn");
      expect(members).toEqual([
        {
          account: "alice",
          credentials: [
            {
              serial: "c1",
              commonName: "back\\slash\\x41",
              notAfter: "2030-01-02T03:04:05.000Z",
              issuer: f.oldCaIssuer,
              lastSeenAt: "2026-01-02T03:04:05.000Z",
            },
            {
              serial: "c2",
              commonName: "plus+sign",
              notAfter: "2030-01-02T03:04:05.000Z",
              issuer: f.oldCaIssuer,
              lastSeenAt: undefined,
            },
            {
              serial: "c3",
              commonName: 'with "quote"',
              notAfter: "2030-01-02T03:04:05.000Z",
              issuer: f.oldCaIssuer,
              lastSeenAt: undefined,
            },
            {
              serial: "c4",
              commonName: "Пётр.ноутбук",
              notAfter: "2030-01-02T03:04:05.000Z",
              issuer: f.oldCaIssuer,
              lastSeenAt: undefined,
            },
          ],
        },
      ]);
    } finally {
      await f.close();
    }
  });

  test("keeps a trailing backslash that openssl ca writes in the common name", async () => {
    const f = await setupOpenVpnFixture({ mode: "readOnly", startManagement: false });
    try {
      const indexFile = join(f.directory, "index.txt");
      await writeFile(
        indexFile,
        indexLine("V", "300102030405Z", "", "00C5", "unknown", "/CN=tail\\"),
      );
      const outcome = await f
        .cli(["import", "--endpoint", "ovpn", "--index", indexFile, "--ca", f.oldCaFile])
        .then(
          (): string => "imported",
          (error: Error) => error.message,
        );
      expect(outcome).toBe("imported");
      const rawState = JSON.parse(await readFile(f.stateFile, "utf8"));
      expect(rawState.endpoints[0].unmanaged).toEqual([
        {
          serial: "c5",
          commonName: "tail\\",
          notAfter: "2030-01-02T03:04:05.000Z",
          issuer: f.oldCaIssuer,
        },
      ]);
    } finally {
      await f.close();
    }
  });

  test("imports in readOnly mode without requiring the management socket", async () => {
    const f = await setupOpenVpnFixture({ mode: "readOnly", startManagement: false });
    try {
      const indexFile = join(f.directory, "index.txt");
      const accountsFile = join(f.directory, "accounts.csv");
      await writeFile(
        indexFile,
        [
          "V\t300102030405Z\t\t01\tunknown\t/CN=alice.device",
          "R\t300102030405Z\t260501120000Z\t02\tunknown\t/CN=old.device",
        ].join("\n"),
      );
      await writeFile(accountsFile, "alice,01\n");

      await f.cli([
        "import",
        "--endpoint",
        "ovpn",
        "--index",
        indexFile,
        "--accounts",
        accountsFile,
        "--ca",
        f.oldCaFile,
      ]);
      expect(statSync(join(f.revocationDir, "2")).isFile()).toBe(true);
      const rawState = JSON.parse(await readFile(f.stateFile, "utf8"));
      expect(rawState.endpoints[0].members).toEqual([
        {
          account: "alice",
          credentials: [
            {
              serial: "1",
              commonName: "alice.device",
              notAfter: "2030-01-02T03:04:05.000Z",
              issuer: f.oldCaIssuer,
            },
          ],
        },
      ]);
    } finally {
      await f.close();
    }
  });

  test("rejects malformed index.txt lines without touching state or revocationDir", async () => {
    const badInputs = [
      // Wrong column count
      "V\t300102030405Z\t\t01\tunknown",
      // Unknown status code
      "X\t300102030405Z\t\t01\tunknown\t/CN=alice",
      // Invalid calendar date in exp_date
      "V\t20261332000000Z\t\t01\tunknown\t/CN=alice",
      // Non-empty rev_date on valid row
      "V\t300102030405Z\t260101000000Z\t01\tunknown\t/CN=alice",
      // Empty rev_date on revoked row
      "R\t300102030405Z\t\t01\tunknown\t/CN=alice",
      // Non-hex serial
      "V\t300102030405Z\t\tZZZZ\tunknown\t/CN=alice",
      // Zero serial
      "V\t300102030405Z\t\t00\tunknown\t/CN=alice",
      // Duplicate serials with different hex padding/case
      "V\t300102030405Z\t\t0A\tunknown\t/CN=alice\nV\t300102030405Z\t\t000a\tunknown\t/CN=bob",
      // Missing CN in DN
      "V\t300102030405Z\t\t01\tunknown\t/O=Fixture",
      // DN without leading slash
      "V\t300102030405Z\t\t01\tunknown\tCN=alice",
      // Colon in CN (rejected by openVpnCommonNameSchema)
      "V\t300102030405Z\t\t01\tunknown\t/CN=alice:bad",
    ];

    for (const content of badInputs) {
      const f = await setupOpenVpnFixture({ mode: "readOnly", startManagement: false });
      try {
        const indexFile = join(f.directory, "index.txt");
        await writeFile(indexFile, `${content}\n`);
        await expect(
          f.cli(["import", "--endpoint", "ovpn", "--index", indexFile, "--ca", f.oldCaFile]),
        ).rejects.toThrow(/index\.txt|invalid|duplicate/i);
        expect(statSync(f.stateFile, { throwIfNoEntry: false })).toBeUndefined();
        expect(await readdir(f.revocationDir)).toEqual([]);
      } finally {
        await f.close();
      }
    }
  });

  test("rejects a broken index.txt after a valid revoked row without partial state or markers", async () => {
    const f = await setupOpenVpnFixture({ mode: "readOnly", startManagement: false });
    try {
      const indexFile = join(f.directory, "index.txt");
      await writeFile(
        indexFile,
        [
          indexLine("R", "300102030405Z", "260501120000Z", "00B2", "unknown", "/CN=old.device"),
          indexLine("V", "300102030405Z", "", "01", "unknown", "/O=Fixture"),
        ].join("\n"),
      );

      await expect(
        f.cli(["import", "--endpoint", "ovpn", "--index", indexFile, "--ca", f.oldCaFile]),
      ).rejects.toThrow(/index\.txt line 2/);
      expect(statSync(f.stateFile, { throwIfNoEntry: false })).toBeUndefined();
      expect(await readdir(f.revocationDir)).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test("rejects malformed accounts CSV, revoked list, or CA bundle without mutating state", async () => {
    const f = await setupOpenVpnFixture({ mode: "readOnly", startManagement: false });
    try {
      const indexFile = join(f.directory, "index.txt");
      await writeFile(
        indexFile,
        [
          "V\t300102030405Z\t\t00AF\tunknown\t/CN=alice.device",
          "R\t300102030405Z\t260501120000Z\t00B2\tunknown\t/CN=old.device",
        ].join("\n"),
      );

      const badInputs: Array<[string, RegExp]> = [
        ["alice,00B2\n", /Cannot assign revoked OpenVPN serial "b2" to an account/],
        ["alice,9999\n", /unknown or expired OpenVPN serial "9999"/],
        ["alice,00AF\nbob,af\n", /Duplicate serial "af" in accounts CSV line 2/],
        ["alice\n", /Invalid accounts CSV line 1: expected "account,serial"/],
      ];
      for (const [badCsv, reason] of badInputs) {
        const accountsFile = join(f.directory, "bad-accounts.csv");
        await writeFile(accountsFile, badCsv);
        await expect(
          f.cli([
            "import",
            "--endpoint",
            "ovpn",
            "--index",
            indexFile,
            "--accounts",
            accountsFile,
            "--ca",
            f.oldCaFile,
          ]),
        ).rejects.toThrow(reason);
      }

      const badRevoked = join(f.directory, "bad-revoked.txt");
      await writeFile(badRevoked, "NOTHEX\n");
      await expect(
        f.cli([
          "import",
          "--endpoint",
          "ovpn",
          "--index",
          indexFile,
          "--revoked",
          badRevoked,
          "--ca",
          f.oldCaFile,
        ]),
      ).rejects.toThrow(/Invalid OpenVPN serial in revoked serials line 1/);

      const multiCa = join(f.directory, "multi-ca.crt");
      const caText = await readFile(f.oldCaFile, "utf8");
      await writeFile(multiCa, `${caText}\n${caText}`);
      await expect(
        f.cli(["import", "--endpoint", "ovpn", "--index", indexFile, "--ca", multiCa]),
      ).rejects.toThrow(/Expected exactly one CA certificate block/);

      expect(statSync(f.stateFile, { throwIfNoEntry: false })).toBeUndefined();
      expect(await readdir(f.revocationDir)).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test("revokes an unmanaged serial locally with marker-before-kill, blocks replay, and refuses managed serials", async () => {
    const f = await setupOpenVpnFixture({ mode: "enforce", startManagement: true });
    try {
      const indexFile = join(f.directory, "index.txt");
      const accountsFile = join(f.directory, "accounts.csv");
      await writeFile(
        indexFile,
        [
          "V\t300102030405Z\t\t00AF\tunknown\t/CN=alice.managed",
          indexLine(
            "V",
            "300102030405Z",
            "",
            "00B1",
            "unknown",
            String.raw`/CN=legacy "unmanaged" \box`,
          ),
        ].join("\n"),
      );
      await writeFile(accountsFile, "alice,00AF\n");
      await f.cli([
        "import",
        "--endpoint",
        "ovpn",
        "--index",
        indexFile,
        "--accounts",
        accountsFile,
        "--ca",
        f.oldCaFile,
      ]);

      const unmanagedCn = 'legacy "unmanaged" \\box';
      f.connectedClients.set(unmanagedCn, 1767323045);

      // Revoking a managed serial locally must be refused.
      await expect(f.cli(["revoke", "--endpoint", "ovpn", "--serial", "00AF"])).rejects.toThrow(
        /managed/i,
      );
      expect(statSync(join(f.revocationDir, "175"), { throwIfNoEntry: false })).toBeUndefined();

      const agent = f.createFreshAgent();
      // Taking an unmanaged serial over through PUT is refused while it stays unmanaged.
      await expect(
        agent.replace("ovpn", "alice", {
          credentials: [
            {
              serial: "b1",
              commonName: unmanagedCn,
              notAfter: "2030-01-02T03:04:05.000Z",
            },
          ],
        }),
      ).rejects.toThrow("credential_in_use");

      // Revoking an unmanaged serial creates its 0644 decimal marker and sends escaped kill.
      await f.cli(["revoke", "--endpoint", "ovpn", "--serial", "00B1"]);
      const marker177 = join(f.revocationDir, "177");
      expect(statSync(marker177).isFile()).toBe(true);
      expect(statSync(marker177).mode & 0o777).toBe(0o644);
      expect(f.calls.filter(({ command }) => command.startsWith("kill "))).toEqual([
        { command: String.raw`kill "legacy \"unmanaged\" \\box"`, markedDecimal: ["177"] },
      ]);

      // Unmanaged entry disappears from members, and replay via PUT returns credential_revoked.
      const members = await agent.members("ovpn");
      expect(members.find((member) => member.account === null)).toBeUndefined();
      await expect(
        agent.replace("ovpn", "alice", {
          credentials: [
            {
              serial: "b1",
              commonName: unmanagedCn,
              notAfter: "2030-01-02T03:04:05.000Z",
            },
          ],
        }),
      ).rejects.toThrow("credential_revoked");

      // Deleting the marker and running reconcile restores it.
      await unlink(marker177);
      await agent.reconcileAll(() => {
        throw new Error("Unexpected reconcile failure");
      });
      expect(statSync(marker177).isFile()).toBe(true);
      const kills = f.calls.filter(({ command }) => command.startsWith("kill "));

      // Repeating revoke on the same serial reports already and sends no further kill.
      const repeated = await f.cli(["revoke", "--endpoint", "ovpn", "--serial", "b1", "--json"]);
      expect(repeated).toEqual([JSON.stringify({ result: "already", serial: "b1" })]);
      expect(f.calls.filter(({ command }) => command.startsWith("kill "))).toEqual(kills);

      // Revoking an arbitrary serial unknown to state still writes the marker and blocks replay.
      await f.cli(["revoke", "--endpoint", "ovpn", "--serial", "00C2"]);
      const marker194 = join(f.revocationDir, "194");
      expect(statSync(marker194).isFile()).toBe(true);
      expect(statSync(marker194).mode & 0o777).toBe(0o644);
      await expect(
        agent.replace("ovpn", "alice", {
          credentials: [
            {
              serial: "c2",
              commonName: "stray.cert",
              notAfter: "2030-01-02T03:04:05.000Z",
            },
          ],
        }),
      ).rejects.toThrow("credential_revoked");
    } finally {
      await f.close();
    }
  });

  test("refuses revoke in readOnly mode without a marker or kill", async () => {
    const f = await setupOpenVpnFixture({ mode: "readOnly", startManagement: true });
    try {
      const indexFile = join(f.directory, "index.txt");
      await writeFile(
        indexFile,
        indexLine("V", "300102030405Z", "", "00B1", "unknown", "/CN=legacy.box"),
      );
      await f.cli(["import", "--endpoint", "ovpn", "--index", indexFile, "--ca", f.oldCaFile]);
      f.connectedClients.set("legacy.box", 1767323045);

      await expect(f.cli(["revoke", "--endpoint", "ovpn", "--serial", "00B1"])).rejects.toThrow(
        /readOnly/,
      );
      expect(await readdir(f.revocationDir)).toEqual([]);
      expect(f.calls.filter(({ command }) => command.startsWith("kill "))).toEqual([]);
      expect(await f.createFreshAgent().members("ovpn")).toEqual([
        {
          account: null,
          credentials: [
            {
              serial: "b1",
              commonName: "legacy.box",
              notAfter: "2030-01-02T03:04:05.000Z",
              issuer: f.oldCaIssuer,
              lastSeenAt: "2026-01-02T03:04:05.000Z",
            },
          ],
        },
      ]);
    } finally {
      await f.close();
    }
  });

  test("preserves imported serials and original CNs through the real connector when adding a new device", async () => {
    const f = await setupOpenVpnFixture({ mode: "enforce", startManagement: true });
    let server: ReturnType<typeof createAgentServer> | undefined;
    try {
      const indexFile = join(f.directory, "index.txt");
      const accountsFile = join(f.directory, "accounts.csv");
      await writeFile(indexFile, "V\t300102030405Z\t\t00AF\tunknown\t/CN=alice.legacy-laptop\n");
      await writeFile(accountsFile, "alice,00AF\n");
      await f.cli([
        "import",
        "--endpoint",
        "ovpn",
        "--index",
        indexFile,
        "--accounts",
        accountsFile,
        "--ca",
        f.oldCaFile,
      ]);

      const agent = f.createFreshAgent();
      server = createAgentServer(agent, { ...gateway, trustedClients: client.cert }, () => {});
      const url = await listen(server);

      const now = new Date();
      const newCa = createOpenVpnCa({ commonName: "Fixture Dopusk CA", now });
      const connector = createVpnConnector(
        vpnConnectorContext(
          url,
          gateway.cert,
          client,
          {
            ovpn: {
              protocol: "openvpn",
              caCertificate: newCa.certificate,
              publicAddress: "vpn.example.test:1194",
              proto: "udp",
              controlChannel: "tls-crypt",
              certLifetimeDays: 365,
              maxDevicesPerPerson: 3,
              clientOptions: [],
            },
          },
          {
            openvpnCaKeyEnv: newCa.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
            openvpnTlsCryptKeyEnv: "fixture-tls-crypt-key",
          },
        ),
      );

      const snapshotMembers = await connector.listMembers("ovpn");
      expect(snapshotMembers).toEqual([
        {
          account: { externalId: "alice", login: "alice" },
          attrs: {
            devices: [
              {
                serial: "af",
                commonName: "alice.legacy-laptop",
                notAfter: "2030-01-02T03:04:05.000Z",
                issuer: f.oldCaIssuer,
              },
            ],
          },
        },
      ]);

      const { publicKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
      const issued = connector.issueOpenVpnCertificate({
        endpoint: "ovpn",
        commonName: "alice.99",
        publicKey: publicKey.export({ format: "der", type: "spki" }),
        now,
        days: 365,
      });

      const outcome = await connector.grant(
        { externalId: "alice", login: "alice" },
        { object: "ovpn" },
        {
          devices: [
            {
              id: "1",
              protocol: "openvpn",
              certificate: { serial: "af", notAfter: new Date("2030-01-02T03:04:05.000Z") },
            },
            {
              id: "99",
              protocol: "openvpn",
              certificate: { serial: issued.serial, notAfter: issued.notAfter },
            },
          ],
        },
      );
      expect(outcome).toEqual({ result: "changed" });
      expect(await readdir(f.revocationDir)).toEqual([]);
      expect(f.calls.filter(({ command }) => command.startsWith("kill "))).toEqual([]);

      const afterMembers = await connector.listMembers("ovpn");
      expect(afterMembers).toEqual([
        {
          account: { externalId: "alice", login: "alice" },
          attrs: {
            devices: [
              {
                serial: "af",
                commonName: "alice.legacy-laptop",
                notAfter: "2030-01-02T03:04:05.000Z",
                issuer: f.oldCaIssuer,
              },
              {
                serial: issued.serial,
                commonName: "alice.99",
                notAfter: issued.notAfter.toISOString(),
              },
            ],
          },
        },
      ]);
    } finally {
      if (server) await stop(server);
      await f.close();
    }
  });
});
