import { describe, expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentMembersSchema } from "@dopusk/connector-vpn/schema";
import { createAgent } from "../src/agent";
import { runCli } from "../src/cli";
import type { Endpoint } from "../src/config";
import { createStateStore } from "../src/state";
import { type FixturePeer, fixture, key, legacyPeer, peer } from "./fixture";

const readState = (path: string) =>
  readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

async function setup(
  mode: "readOnly" | "enforce" = "readOnly",
  extraEndpoints: readonly Endpoint[] = [],
) {
  const f = await fixture(mode);
  const configFile = join(f.directory, "config.json");
  await writeFile(
    configFile,
    JSON.stringify({
      listen: "127.0.0.1:7443",
      tls: { certFile: "/unused/cert.pem", keyFile: "/unused/key.pem" },
      trustedClientsFile: "/unused/clients.pem",
      stateFile: f.stateFile,
      endpoints: [...f.endpoints, ...extraEndpoints],
    }),
  );
  const peersFile = join(f.directory, "peers.csv");
  const cli = async (args: string[]) => {
    const lines: string[] = [];
    const logs: string[] = [];
    const failure = await runCli(
      [...args, "--config", configFile],
      "0.0.0",
      { write: (line) => lines.push(line), log: (event) => logs.push(event) },
      f.command,
    ).then(
      (): string | undefined => undefined,
      (error: Error) => error.message,
    );
    return { lines, logs, failure };
  };
  const run = async (content: string, options: { endpoint?: string; json?: boolean } = {}) => {
    await writeFile(peersFile, content);
    return cli([
      "import",
      "--endpoint",
      options.endpoint ?? "wg",
      "--peers",
      peersFile,
      ...(options.json ? ["--json"] : []),
    ]);
  };
  return { ...f, configFile, peersFile, cli, run };
}

function live(
  f: Awaited<ReturnType<typeof setup>>,
  address = "192.0.2.10",
  overrides: Partial<FixturePeer> = {},
) {
  const credential = peer(address);
  f.peers.set(credential.publicKey, {
    publicKey: credential.publicKey,
    allowedIps: [`${address}/32`],
    presharedKey: credential.presharedKey,
    ...overrides,
  });
  return credential;
}

async function refuseOn(
  f: Awaited<ReturnType<typeof setup>>,
  endpoint: string,
  content: string,
  ...expectedLines: string[]
) {
  const before = await readState(f.stateFile);
  const outcome = await f.run(content, { endpoint });
  expect(outcome.failure).toMatch(
    new RegExp(`^Cannot import peers for endpoint "${endpoint}": \\d+ rejected: `),
  );
  expect(outcome.lines).toEqual(expectedLines);
  expect(f.setCalls()).toEqual([]);
  expect(await readState(f.stateFile)).toBe(before);
  return outcome;
}

function refuse(f: Awaited<ReturnType<typeof setup>>, content: string, ...expectedLines: string[]) {
  return refuseOn(f, "wg", content, ...expectedLines);
}

describe("dopusk-vpn-agent WireGuard and AmneziaWG peer import", () => {
  test("adopts mapped live peers as managed members without touching the interface, also in readOnly", async () => {
    const f = await setup("readOnly");
    try {
      const first = live(f, "192.0.2.10");
      const second = live(f, "192.0.2.11");
      const unmapped = live(f, "192.0.2.12");
      const interfaceBefore = JSON.stringify([...f.peers]);
      const csv = ["account,publicKey", `alice,${first.publicKey}`, `alice,${second.publicKey}`];

      const outcome = await f.run(`${csv.join("\n")}\n`);
      expect(outcome.failure).toBeUndefined();
      expect(outcome.lines).toEqual(["wg: managed=2 unmanaged=1 rejected=0 withoutPsk=0"]);
      expect(JSON.stringify([...f.peers])).toBe(interfaceBefore);
      expect(f.setCalls()).toEqual([]);
      expect((await stat(f.stateFile)).mode & 0o777).toBe(0o600);
      expect(JSON.parse((await readState(f.stateFile)) ?? "null")).toEqual({
        endpoints: [
          {
            interface: "wg0",
            protocol: "wireguard",
            members: [
              {
                account: "alice",
                credentials: [
                  {
                    publicKey: first.publicKey,
                    address: "192.0.2.10",
                    presharedKey: first.presharedKey,
                  },
                  {
                    publicKey: second.publicKey,
                    address: "192.0.2.11",
                    presharedKey: second.presharedKey,
                  },
                ],
              },
            ],
            revoked: [],
          },
        ],
      });

      const members = await f.agent.members("wg");
      expect(agentMembersSchema.safeParse(members).success).toBe(true);
      expect(members).toEqual([
        {
          account: "alice",
          credentials: [
            {
              publicKey: first.publicKey,
              address: "192.0.2.10",
              hasPsk: true,
              lastSeenAt: undefined,
            },
            {
              publicKey: second.publicKey,
              address: "192.0.2.11",
              hasPsk: true,
              lastSeenAt: undefined,
            },
          ],
        },
        {
          account: null,
          credentials: [
            {
              publicKey: unmapped.publicKey,
              address: "192.0.2.12",
              hasPsk: true,
              lastSeenAt: undefined,
            },
          ],
        },
      ]);

      // Repeating the import with the same file neither rewrites state nor calls the interface.
      const beforeRepeat = await stat(f.stateFile);
      const repeat = await f.run(csv.join("\n"));
      expect(repeat).toEqual({
        lines: ["wg: managed=2 unmanaged=1 rejected=0 withoutPsk=0"],
        logs: [],
        failure: undefined,
      });
      const afterRepeat = await stat(f.stateFile);
      expect(afterRepeat.ino).toBe(beforeRepeat.ino);
      expect(afterRepeat.mtimeMs).toBe(beforeRepeat.mtimeMs);

      const json = await f.run(csv.join("\n"), { json: true });
      expect(json.lines).toEqual([
        JSON.stringify({
          managed: 2,
          unmanaged: 1,
          rejected: 0,
          withoutPsk: 0,
          withoutPskPeers: [],
          rejectedPeers: [],
        }),
      ]);

      // A peer mapped later moves from unmanaged to managed; the earlier ones stay.
      const added = await f.run([...csv, `bob,${unmapped.publicKey}`].join("\n"));
      expect(added).toEqual({
        lines: ["wg: managed=3 unmanaged=0 rejected=0 withoutPsk=0"],
        logs: [],
        failure: undefined,
      });
      const updated = JSON.parse((await readState(f.stateFile)) ?? "null");
      expect(updated.endpoints[0].members).toEqual([
        {
          account: "alice",
          credentials: [
            {
              publicKey: first.publicKey,
              address: "192.0.2.10",
              presharedKey: first.presharedKey,
            },
            {
              publicKey: second.publicKey,
              address: "192.0.2.11",
              presharedKey: second.presharedKey,
            },
          ],
        },
        {
          account: "bob",
          credentials: [
            {
              publicKey: unmapped.publicKey,
              address: "192.0.2.12",
              presharedKey: unmapped.presharedKey,
            },
          ],
        },
      ]);

      // Adopted peers already match the interface, so enforce reconciliation has nothing to apply.
      await createAgent(
        "0.0.0",
        [{ id: "wg", protocol: "wireguard", interface: "wg0", mode: "enforce" }],
        createStateStore(f.stateFile),
        f.command,
      ).reconcileAll(() => {
        throw new Error("Unexpected reconcile failure");
      });
      expect(f.setCalls()).toEqual([]);
      expect(JSON.stringify([...f.peers])).toBe(interfaceBefore);
    } finally {
      await f.close();
    }
  });

  test("adopts AmneziaWG peers through the awg tool, reading only public peer fields", async () => {
    const f = await setup("readOnly");
    try {
      const device = live(f, "198.51.100.10");
      const outcome = await f.run(`alice,${device.publicKey}\n`, { endpoint: "awg" });
      expect(outcome).toEqual({
        lines: ["awg: managed=1 unmanaged=0 rejected=0 withoutPsk=0"],
        logs: [],
        failure: undefined,
      });
      expect(f.calls).toEqual([
        ["awg", "show", "awg0", "allowed-ips"],
        ["awg", "show", "awg0", "latest-handshakes"],
        ["awg", "show", "awg0", "preshared-keys"],
      ]);
      expect(JSON.parse((await readState(f.stateFile)) ?? "null")).toEqual({
        endpoints: [
          {
            interface: "awg0",
            protocol: "amneziawg",
            members: [
              {
                account: "alice",
                credentials: [
                  {
                    publicKey: device.publicKey,
                    address: "198.51.100.10",
                    presharedKey: device.presharedKey,
                  },
                ],
              },
            ],
            revoked: [],
          },
        ],
      });
    } finally {
      await f.close();
    }
  });

  test("refuses a listed key that is not on the interface and reports it in text and JSON", async () => {
    const f = await setup("readOnly");
    try {
      const known = live(f);
      const absent = key();
      const csv = ["account,publicKey", `alice,${known.publicKey}`, `bob,${absent}`].join("\n");

      const outcome = await refuse(
        f,
        csv,
        "wg: managed=0 unmanaged=1 rejected=1 withoutPsk=0",
        `  ${absent}: not present on interface "wg0"`,
      );
      expect(outcome.failure).toBe(
        `Cannot import peers for endpoint "wg": 1 rejected: ${absent}: not present on interface "wg0"`,
      );

      const json = await f.run(csv, { json: true });
      expect(json.lines).toEqual([
        JSON.stringify({
          managed: 0,
          unmanaged: 1,
          rejected: 1,
          withoutPsk: 0,
          withoutPskPeers: [],
          rejectedPeers: [{ publicKey: absent, reason: 'not present on interface "wg0"' }],
        }),
      ]);
      expect(json.failure).toBe(outcome.failure);
      expect(await readState(f.stateFile)).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  test("refuses a key already assigned to another account", async () => {
    const f = await setup("readOnly");
    try {
      const device = live(f);
      await f.run(`alice,${device.publicKey}\n`);
      const before = await readState(f.stateFile);

      const outcome = await refuse(
        f,
        `bob,${device.publicKey}\n`,
        "wg: managed=1 unmanaged=0 rejected=1 withoutPsk=0",
        `  ${device.publicKey}: already assigned to account "alice"`,
      );
      expect(outcome.failure).toBe(
        `Cannot import peers for endpoint "wg": 1 rejected: ${device.publicKey}: already assigned to account "alice"`,
      );
      expect(await readState(f.stateFile)).toBe(before);
    } finally {
      await f.close();
    }
  });

  test("refuses a revoked key even after the interface brings the peer back", async () => {
    const f = await setup("enforce");
    try {
      const device = peer();
      await f.agent.replace("wg", "alice", { credentials: [device], preservePublicKeys: [] });
      await f.agent.replace("wg", "alice");
      f.peers.set(device.publicKey, {
        publicKey: device.publicKey,
        allowedIps: [`${device.address}/32`],
        presharedKey: device.presharedKey,
      });
      f.calls.length = 0;

      await refuse(
        f,
        `alice,${device.publicKey}\n`,
        "wg: managed=0 unmanaged=1 rejected=1 withoutPsk=0",
        `  ${device.publicKey}: its public key is revoked`,
      );
    } finally {
      await f.close();
    }
  });

  test("refuses any allowed-ips other than exactly one IPv4 /32, naming the key", async () => {
    const cases: ReadonlyArray<[readonly string[], string]> = [
      [["192.0.2.10/32", "192.0.2.11/32"], "192.0.2.10/32, 192.0.2.11/32"],
      [["192.0.2.0/24"], "192.0.2.0/24"],
      [["192.0.2.10/31"], "192.0.2.10/31"],
      [["2001:db8::/32"], "2001:db8::/32"],
      [["2001:db8::10/128"], "2001:db8::10/128"],
      [["192.0.2.10/32", "2001:db8::10/128"], "192.0.2.10/32, 2001:db8::10/128"],
      [["192.0.2.10"], "192.0.2.10"],
      [[], "none"],
    ];
    for (const [allowedIps, got] of cases) {
      const f = await setup("readOnly");
      try {
        const device = peer();
        f.peers.set(device.publicKey, {
          publicKey: device.publicKey,
          allowedIps: [...allowedIps],
          presharedKey: device.presharedKey,
        });
        await refuse(
          f,
          `alice,${device.publicKey}\n`,
          "wg: managed=0 unmanaged=1 rejected=1 withoutPsk=0",
          `  ${device.publicKey}: allowed-ips must be exactly one IPv4 /32 (got ${got})`,
        );
      } finally {
        await f.close();
      }
    }
  });

  test("adopts live peers without a preshared key as legacy members and reports them separately", async () => {
    const f = await setup("readOnly");
    try {
      const withPsk = live(f, "192.0.2.10");
      const legacy = legacyPeer(f, "192.0.2.11");
      const sibling = legacyPeer(f, "192.0.2.12");
      const unmapped = legacyPeer(f, "192.0.2.13");
      const interfaceBefore = JSON.stringify([...f.peers]);
      const csv = [
        `alice,${withPsk.publicKey}`,
        `alice,${legacy.publicKey}`,
        `bob,${sibling.publicKey}`,
      ].join("\n");

      const outcome = await f.run(csv);
      expect(outcome).toEqual({
        lines: ["wg: managed=3 unmanaged=1 rejected=0 withoutPsk=2"],
        logs: [],
        failure: undefined,
      });
      expect(JSON.stringify([...f.peers])).toBe(interfaceBefore);
      expect(f.setCalls()).toEqual([]);
      expect(JSON.parse((await readState(f.stateFile)) ?? "null").endpoints[0].members).toEqual([
        {
          account: "alice",
          credentials: [
            {
              publicKey: withPsk.publicKey,
              address: "192.0.2.10",
              presharedKey: withPsk.presharedKey,
            },
            { publicKey: legacy.publicKey, address: "192.0.2.11" },
          ],
        },
        { account: "bob", credentials: [{ publicKey: sibling.publicKey, address: "192.0.2.12" }] },
      ]);

      const members = await f.agent.members("wg");
      expect(agentMembersSchema.safeParse(members).success).toBe(true);
      expect(members.flatMap(({ credentials }) => credentials)).toEqual([
        {
          publicKey: withPsk.publicKey,
          address: "192.0.2.10",
          hasPsk: true,
          lastSeenAt: undefined,
        },
        {
          publicKey: legacy.publicKey,
          address: "192.0.2.11",
          hasPsk: false,
          lastSeenAt: undefined,
        },
        {
          publicKey: sibling.publicKey,
          address: "192.0.2.12",
          hasPsk: false,
          lastSeenAt: undefined,
        },
        {
          publicKey: unmapped.publicKey,
          address: "192.0.2.13",
          hasPsk: false,
          lastSeenAt: undefined,
        },
      ]);

      const before = await stat(f.stateFile);
      const repeat = await f.run(csv, { json: true });
      expect(repeat.lines).toEqual([
        JSON.stringify({
          managed: 3,
          unmanaged: 1,
          rejected: 0,
          withoutPsk: 2,
          withoutPskPeers: [legacy.publicKey, sibling.publicKey],
          rejectedPeers: [],
        }),
      ]);
      const after = await stat(f.stateFile);
      expect(after.ino).toBe(before.ino);
      expect(after.mtimeMs).toBe(before.mtimeMs);

      // Enforce reconciliation finds adopted peers without a PSK already in place.
      await createAgent(
        "0.0.0",
        [{ id: "wg", protocol: "wireguard", interface: "wg0", mode: "enforce" }],
        createStateStore(f.stateFile),
        f.command,
      ).reconcileAll(() => {
        throw new Error("Unexpected reconcile failure");
      });
      expect(f.setCalls()).toEqual([]);
      expect(JSON.stringify([...f.peers])).toBe(interfaceBefore);
    } finally {
      await f.close();
    }
  });

  test("keeps every other check for a peer without a preshared key", async () => {
    const f = await setup("enforce");
    try {
      const owned = legacyPeer(f, "192.0.2.10");
      await f.run(`alice,${owned.publicKey}\n`);
      const clash = legacyPeer(f, "192.0.2.10");
      const wide = peer("192.0.2.11");
      f.peers.set(wide.publicKey, { publicKey: wide.publicKey, allowedIps: ["192.0.2.0/24"] });

      await refuse(
        f,
        `bob,${owned.publicKey}\n`,
        "wg: managed=1 unmanaged=2 rejected=1 withoutPsk=0",
        `  ${owned.publicKey}: already assigned to account "alice"`,
      );
      await refuse(
        f,
        `bob,${clash.publicKey}\n`,
        "wg: managed=1 unmanaged=2 rejected=1 withoutPsk=0",
        `  ${clash.publicKey}: address 192.0.2.10 is already used by peer ${owned.publicKey}`,
      );
      await refuse(
        f,
        `bob,${wide.publicKey}\n`,
        "wg: managed=1 unmanaged=2 rejected=1 withoutPsk=0",
        `  ${wide.publicKey}: allowed-ips must be exactly one IPv4 /32 (got 192.0.2.0/24)`,
      );

      await f.agent.replace("wg", "alice");
      f.peers.set(owned.publicKey, {
        publicKey: owned.publicKey,
        allowedIps: [`${owned.address}/32`],
      });
      f.calls.length = 0;
      await refuse(
        f,
        `alice,${owned.publicKey}\n`,
        "wg: managed=0 unmanaged=3 rejected=1 withoutPsk=0",
        `  ${owned.publicKey}: its public key is revoked`,
      );
    } finally {
      await f.close();
    }
  });

  test("compares preshared keys only among peers that have one", async () => {
    const f = await setup("readOnly");
    try {
      const shared = key();
      const first = live(f, "192.0.2.10", { presharedKey: shared });
      const second = live(f, "192.0.2.11", { presharedKey: shared });
      const lone = legacyPeer(f, "192.0.2.12");
      const other = legacyPeer(f, "192.0.2.13");

      // Peers without a PSK never share one: only the two that do are refused.
      await refuse(
        f,
        [first, second, lone, other].map(({ publicKey }) => `alice,${publicKey}`).join("\n"),
        "wg: managed=0 unmanaged=4 rejected=2 withoutPsk=2",
        `  ${first.publicKey}: preshared key is shared with peer ${second.publicKey}`,
        `  ${second.publicKey}: preshared key is shared with peer ${first.publicKey}`,
      );

      const imported = await f.run(`alice,${lone.publicKey}\nbob,${other.publicKey}\n`);
      expect(imported).toEqual({
        lines: ["wg: managed=2 unmanaged=2 rejected=0 withoutPsk=2"],
        logs: [],
        failure: undefined,
      });
      // A later peer with a PSK is not compared with the recorded peers that have none.
      const fresh = live(f, "192.0.2.14");
      expect(await f.run(`carol,${fresh.publicKey}\n`)).toEqual({
        lines: ["wg: managed=3 unmanaged=2 rejected=0 withoutPsk=0"],
        logs: [],
        failure: undefined,
      });
    } finally {
      await f.close();
    }
  });

  test("refuses a peer recorded with a preshared key that the interface no longer shows", async () => {
    const f = await setup("readOnly");
    try {
      const device = live(f, "192.0.2.10");
      await f.run(`alice,${device.publicKey}\n`);
      const before = await readState(f.stateFile);
      f.peers.set(device.publicKey, {
        publicKey: device.publicKey,
        allowedIps: [`${device.address}/32`],
      });

      await refuse(
        f,
        `alice,${device.publicKey}\n`,
        "wg: managed=1 unmanaged=0 rejected=1 withoutPsk=0",
        `  ${device.publicKey}: recorded with a preshared key that is missing on the interface`,
      );
      expect(await readState(f.stateFile)).toBe(before);

      // A PSK changed on the interface still replaces the recorded one.
      const rotated = key();
      f.peers.set(device.publicKey, {
        publicKey: device.publicKey,
        allowedIps: [`${device.address}/32`],
        presharedKey: rotated,
      });
      expect(await f.run(`alice,${device.publicKey}\n`)).toEqual({
        lines: ["wg: managed=1 unmanaged=0 rejected=0 withoutPsk=0"],
        logs: [],
        failure: undefined,
      });
      expect(await readState(f.stateFile)).toContain(rotated);
    } finally {
      await f.close();
    }
  });

  test("refuses a preshared key shared with an adopted or previously imported peer", async () => {
    const f = await setup("readOnly");
    try {
      const imported = live(f, "192.0.2.10");
      await f.run(`alice,${imported.publicKey}\n`);
      const before = await readState(f.stateFile);
      const newcomer = live(f, "192.0.2.11", { presharedKey: imported.presharedKey });
      const pair = peer("192.0.2.12");
      const twin = live(f, "192.0.2.12", { presharedKey: pair.presharedKey });
      const sibling = live(f, "192.0.2.13", { presharedKey: pair.presharedKey });

      const outcome = await refuse(
        f,
        [`bob,${newcomer.publicKey}`, `bob,${twin.publicKey}`, `bob,${sibling.publicKey}`].join(
          "\n",
        ),
        "wg: managed=1 unmanaged=3 rejected=3 withoutPsk=0",
        `  ${newcomer.publicKey}: preshared key is shared with peer ${imported.publicKey}`,
        `  ${twin.publicKey}: preshared key is shared with peer ${sibling.publicKey}`,
        `  ${sibling.publicKey}: preshared key is shared with peer ${twin.publicKey}`,
      );
      expect(await readState(f.stateFile)).toBe(before);
      const printed = `${outcome.lines.join("\n")}\n${outcome.failure ?? ""}`;
      for (const presharedKey of [imported.presharedKey, pair.presharedKey]) {
        expect(printed.includes(presharedKey)).toBe(false);
      }
    } finally {
      await f.close();
    }
  });

  test("refuses a preshared key shared with a peer imported earlier on another tunnel endpoint", async () => {
    const f = await setup("readOnly");
    try {
      const imported = live(f, "192.0.2.10", { interfaces: ["wg0"] });
      await f.run(`alice,${imported.publicKey}\n`);
      const before = await readState(f.stateFile);
      // The first peer is not live on awg0: only the PSK recorded for wg0 can refuse this import.
      const elsewhere = live(f, "198.51.100.10", {
        presharedKey: imported.presharedKey,
        interfaces: ["awg0"],
      });

      const outcome = await refuseOn(
        f,
        "awg",
        `bob,${elsewhere.publicKey}\n`,
        "awg: managed=0 unmanaged=1 rejected=1 withoutPsk=0",
        `  ${elsewhere.publicKey}: preshared key is shared with peer ${imported.publicKey}`,
      );
      expect(await readState(f.stateFile)).toBe(before);
      expect(outcome.lines.join("\n").includes(imported.presharedKey)).toBe(false);
    } finally {
      await f.close();
    }
  });

  test("reports peers that repeat the preshared key or address of a peer refused in the same run", async () => {
    const f = await setup("readOnly");
    try {
      const imported = live(f, "192.0.2.10");
      await f.run(`alice,${imported.publicKey}\n`);
      const before = await readState(f.stateFile);
      const samePsk = live(f, "192.0.2.11", { presharedKey: imported.presharedKey });
      const sameAddress = live(f, "192.0.2.10");

      await refuse(
        f,
        [
          `bob,${imported.publicKey}`,
          `bob,${samePsk.publicKey}`,
          `bob,${sameAddress.publicKey}`,
        ].join("\n"),
        "wg: managed=1 unmanaged=2 rejected=3 withoutPsk=0",
        `  ${imported.publicKey}: already assigned to account "alice"`,
        `  ${samePsk.publicKey}: preshared key is shared with peer ${imported.publicKey}`,
        `  ${sameAddress.publicKey}: address 192.0.2.10 is already used by peer ${imported.publicKey}`,
      );
      expect(await readState(f.stateFile)).toBe(before);
    } finally {
      await f.close();
    }
  });

  test("reports a peer that repeats the recorded preshared key of a listed peer missing from the interface", async () => {
    const f = await setup("readOnly");
    try {
      const missing = live(f, "192.0.2.10");
      await f.run(`alice,${missing.publicKey}\n`);
      // Gone from the interface while still recorded for the endpoint.
      f.peers.delete(missing.publicKey);
      const before = await readState(f.stateFile);
      const echo = live(f, "192.0.2.11", { presharedKey: missing.presharedKey });

      await refuse(
        f,
        [`alice,${missing.publicKey}`, `bob,${echo.publicKey}`].join("\n"),
        "wg: managed=0 unmanaged=1 rejected=2 withoutPsk=0",
        `  ${missing.publicKey}: not present on interface "wg0"`,
        `  ${echo.publicKey}: preshared key is shared with peer ${missing.publicKey}`,
      );
      expect(await readState(f.stateFile)).toBe(before);
    } finally {
      await f.close();
    }
  });

  test("refuses an address already used by another managed peer", async () => {
    const f = await setup("readOnly");
    try {
      const imported = live(f, "192.0.2.10");
      await f.run(`alice,${imported.publicKey}\n`);
      const clash = live(f, "192.0.2.10");

      await refuse(
        f,
        `bob,${clash.publicKey}\n`,
        "wg: managed=1 unmanaged=1 rejected=1 withoutPsk=0",
        `  ${clash.publicKey}: address 192.0.2.10 is already used by peer ${imported.publicKey}`,
      );

      const one = live(f, "192.0.2.11");
      const two = live(f, "192.0.2.11");
      await refuse(
        f,
        [`bob,${one.publicKey}`, `bob,${two.publicKey}`].join("\n"),
        "wg: managed=1 unmanaged=3 rejected=2 withoutPsk=0",
        `  ${one.publicKey}: address 192.0.2.11 is already used by peer ${two.publicKey}`,
        `  ${two.publicKey}: address 192.0.2.11 is already used by peer ${one.publicKey}`,
      );
    } finally {
      await f.close();
    }
  });

  test("parses a strict account,publicKey CSV with an optional header and names the bad line", async () => {
    const f = await setup("readOnly");
    try {
      const device = live(f, "192.0.2.10");
      const other = live(f, "192.0.2.11");
      const badInputs: Array<[string, string | RegExp]> = [
        [
          `alice,${device.publicKey},192.0.2.10\n`,
          /Invalid peers CSV line 1: expected "account,publicKey"/,
        ],
        ["alice\n", /Invalid peers CSV line 1: expected "account,publicKey"/],
        [
          `# account,publicKey\nalice,${device.publicKey}\n`,
          /Invalid account name on peers CSV line 1/,
        ],
        ["alice,not-a-key\n", /Invalid tunnel public key on peers CSV line 1/],
        [`alice bob,${device.publicKey}\n`, /Invalid account name on peers CSV line 1/],
        [`${device.publicKey},alice\n`, /Invalid tunnel public key on peers CSV line 1/],
        [
          `alice,${device.publicKey}\n\nbob,${device.publicKey}\n`,
          `Duplicate public key "${device.publicKey}" in peers CSV line 3`,
        ],
        [
          `alice,${device.publicKey}\nalice,${"A".repeat(43)}=\n`,
          /Invalid tunnel public key on peers CSV line 2/,
        ],
        [
          `alice,${device.publicKey}\naccount,publicKey\n`,
          /Invalid tunnel public key on peers CSV line 2/,
        ],
      ];
      for (const [content, reason] of badInputs) {
        await writeFile(f.peersFile, content);
        const outcome = await f.cli(["import", "--endpoint", "wg", "--peers", f.peersFile]);
        expect(outcome.failure).toMatch(reason);
        expect(outcome.lines).toEqual([]);
        expect(await readState(f.stateFile)).toBeUndefined();
      }

      const goodInputs = [
        `alice,${device.publicKey}\r\nbob,${other.publicKey}\r\n`,
        `account,publicKey\nalice,${device.publicKey}\nbob,${other.publicKey}\n`,
        `Account,PublicKey\r\nalice,${device.publicKey}\r\nbob,${other.publicKey}\r\n`,
      ];
      for (const content of goodInputs) {
        const outcome = await f.run(content);
        expect(outcome).toEqual({
          lines: ["wg: managed=2 unmanaged=0 rejected=0 withoutPsk=0"],
          logs: [],
          failure: undefined,
        });
      }
    } finally {
      await f.close();
    }
  });

  test("keeps --peers and the OpenVPN import flags apart and refuses them on the wrong endpoint protocol", async () => {
    const f = await setup("readOnly", [
      {
        id: "ovpn",
        protocol: "openvpn",
        mode: "readOnly",
        revocationDir: "/unused/revoked",
        management: "/unused/management.sock",
        serverCaFile: "/unused/ca.pem",
      },
    ]);
    try {
      const device = live(f);
      const indexFile = join(f.directory, "index.txt");
      const caFile = join(f.directory, "ca.crt");
      await writeFile(indexFile, "");
      await writeFile(caFile, "");
      await writeFile(f.peersFile, `alice,${device.publicKey}\n`);

      const tunnelFlagsOnOpenVpn = await f.cli([
        "import",
        "--endpoint",
        "ovpn",
        "--peers",
        f.peersFile,
      ]);
      expect(tunnelFlagsOnOpenVpn).toEqual({
        lines: [],
        logs: [],
        failure: 'Endpoint "ovpn" is not a WireGuard or AmneziaWG endpoint',
      });
      const openVpnFlagsOnTunnel = await f.cli([
        "import",
        "--endpoint",
        "wg",
        "--index",
        indexFile,
        "--ca",
        caFile,
      ]);
      expect(openVpnFlagsOnTunnel).toEqual({
        lines: [],
        logs: [],
        failure: 'Endpoint "wg" is not an OpenVPN endpoint',
      });

      const mixed: string[][] = [
        [
          "import",
          "--endpoint",
          "wg",
          "--peers",
          f.peersFile,
          "--index",
          indexFile,
          "--ca",
          caFile,
        ],
        ["import", "--endpoint", "wg", "--peers", f.peersFile, "--ca", caFile],
        ["import", "--endpoint", "wg", "--peers", f.peersFile, "--accounts", f.peersFile],
        ["import", "--endpoint", "wg", "--peers", f.peersFile, "--revoked", f.peersFile],
        ["import", "--peers", f.peersFile],
        ["status", "--peers", f.peersFile],
        ["revoke", "--endpoint", "wg", "--serial", "01", "--peers", f.peersFile],
        ["--version", "--peers", f.peersFile],
      ];
      for (const args of mixed) {
        const outcome = await f.cli(args);
        expect(outcome.failure).toContain("Usage:");
        expect(outcome.failure).toContain("import --endpoint <id> --peers <csv>");
        expect(outcome.lines).toEqual([]);
      }
      expect(f.calls).toEqual([]);
      expect(await readState(f.stateFile)).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  test("refuses an empty --peers value instead of falling through to serve", async () => {
    const f = await setup("enforce");
    try {
      const device = live(f);
      await writeFile(f.peersFile, `alice,${device.publicKey}\n`);

      // The TLS files of the fixture config do not exist: a fall-through to serve fails with ENOENT.
      for (const args of [
        ["import", "--endpoint", "wg", "--peers", ""],
        ["import", "--endpoint", "wg", "--peers="],
        ["status", "--peers", ""],
        ["revoke", "--endpoint", "wg", "--serial", "01", "--peers", ""],
        ["serve", "--peers", ""],
        ["--version", "--peers", ""],
      ]) {
        const outcome = await f.cli(args);
        expect(outcome).toEqual({
          lines: [],
          logs: [],
          failure: expect.stringContaining("Usage:"),
        });
      }
      expect(f.calls).toEqual([]);
      expect(await readState(f.stateFile)).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  test("prints no preshared key in its output or errors, on success or refusal", async () => {
    const f = await setup("readOnly");
    try {
      const adopted = live(f, "192.0.2.10");
      const unmapped = live(f, "192.0.2.11");
      const refused = peer("192.0.2.12");
      f.peers.set(refused.publicKey, {
        publicKey: refused.publicKey,
        allowedIps: ["192.0.2.0/24"],
        presharedKey: refused.presharedKey,
      });

      const success = await f.run(`account,publicKey\nalice,${adopted.publicKey}\n`);
      const rejection = await f.run(`alice,${adopted.publicKey}\nbob,${refused.publicKey}\n`);
      expect(success).toEqual({
        lines: ["wg: managed=1 unmanaged=2 rejected=0 withoutPsk=0"],
        logs: [],
        failure: undefined,
      });
      const reason = "allowed-ips must be exactly one IPv4 /32 (got 192.0.2.0/24)";
      expect(rejection).toEqual({
        lines: [
          "wg: managed=1 unmanaged=2 rejected=1 withoutPsk=0",
          `  ${refused.publicKey}: ${reason}`,
        ],
        logs: [],
        failure: `Cannot import peers for endpoint "wg": 1 rejected: ${refused.publicKey}: ${reason}`,
      });

      // The adopted PSK is at rest in the owner-only state and nowhere in what the command prints.
      expect(await readState(f.stateFile)).toContain(adopted.presharedKey);
      expect((await stat(f.stateFile)).mode & 0o777).toBe(0o600);
      const printed = [...success.lines, ...rejection.lines, rejection.failure ?? ""].join("\n");
      for (const { presharedKey } of [adopted, unmapped, refused]) {
        expect(printed.includes(presharedKey)).toBe(false);
      }
      // Only the three public peer views are read: never dump, never the interface private key.
      expect(
        f.calls.every(
          ([tool, action, , field]) =>
            tool === "wg" &&
            action === "show" &&
            (field === "allowed-ips" ||
              field === "latest-handshakes" ||
              field === "preshared-keys"),
        ),
      ).toBe(true);
      expect(f.setCalls()).toEqual([]);
    } finally {
      await f.close();
    }
  });
});
