import { describe, expect, test } from "bun:test";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentInfoSchema, agentMembersSchema } from "@dopusk/connector-vpn/schema";
import { runCli } from "../src/cli";
import { createTunnelDriver, tunnelCommandRunner } from "../src/drivers/tunnel";
import { fixture, key, legacyPeer, peer } from "./fixture";

describe("VPN tunnel agent", () => {
  test("batches removals and peer-only updates for both host tools", async () => {
    const f = await fixture();
    try {
      const first = peer();
      const second = peer("192.0.2.11");
      const revoked = key();
      const invocations: string[][] = [];
      for (const endpoint of f.endpoints) {
        const driver = createTunnelDriver(endpoint, async (args, keys) => {
          invocations.push(args);
          expect(keys?.[0] === first.presharedKey && keys[1] === second.presharedKey).toBe(true);
          return { status: 0, output: "" };
        });
        await driver.apply([first, second], [revoked]);
      }
      for (const [index, command] of invocations.entries()) {
        expect(command).toEqual([
          index === 0 ? "wg" : "awg",
          "set",
          index === 0 ? "wg0" : "awg0",
          "peer",
          revoked,
          "remove",
          "peer",
          first.publicKey,
          "allowed-ips",
          `${first.address}/32`,
          "preshared-key",
          "/dev/fd/3",
          "peer",
          second.publicKey,
          "allowed-ips",
          `${second.address}/32`,
          "preshared-key",
          "/dev/fd/4",
        ]);
      }
      expect(invocations).toHaveLength(2);
    } finally {
      await f.close();
    }
  });

  test("passes a PSK through an unlinked file descriptor", async () => {
    const f = await fixture();
    try {
      const value = key();
      const next = key();
      const result = await tunnelCommandRunner(f.directory)(
        ["cat", "/dev/fd/3", "/dev/fd/4"],
        [value, next],
      );
      expect(result.status).toBe(0);
      expect(result.output === value + next).toBe(true);
      expect(await readdir(f.directory)).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test("recovers durable state through the restore command without TLS files", async () => {
    const f = await fixture();
    try {
      const credential = peer();
      await f.agent.replace("wg", "participant", {
        credentials: [credential],
        preservePublicKeys: [],
      });
      expect((await stat(f.stateFile)).mode & 0o777).toBe(0o600);
      const before = await stat(f.stateFile);
      const configFile = join(f.directory, "config.json");
      await writeFile(
        configFile,
        JSON.stringify({
          listen: "127.0.0.1:7443",
          tls: { certFile: "/unused/cert.pem", keyFile: "/unused/key.pem" },
          trustedClientsFile: "/unused/clients.pem",
          stateFile: f.stateFile,
          endpoints: f.endpoints,
        }),
      );
      f.peers.clear();
      await runCli(
        ["restore", "wg0", "--config", configFile],
        "0.0.0",
        { write() {}, log() {} },
        f.command,
      );
      expect(f.setCalls()).toHaveLength(2);
      expect(f.peers.get(credential.publicKey)?.allowedIps).toEqual([`${credential.address}/32`]);
      expect(f.peers.get(credential.publicKey)?.presharedKey === credential.presharedKey).toBe(
        true,
      );
      expect((await stat(f.stateFile)).ino).not.toBe(before.ino);
      expect(await readdir(f.directory)).toHaveLength(3);
    } finally {
      await f.close();
    }
  });

  test("restores managed peers, preserves unmanaged peers, and removes revoked keys", async () => {
    const f = await fixture();
    try {
      const managed = peer();
      const revoked = peer("192.0.2.11");
      const extra = peer("192.0.2.12");
      await f.agent.replace("wg", "participant", {
        credentials: [managed, revoked],
        preservePublicKeys: [],
      });
      await f.agent.replace("wg", "participant", {
        credentials: [managed],
        preservePublicKeys: [],
      });
      f.peers.delete(managed.publicKey);
      f.peers.set(revoked.publicKey, {
        publicKey: revoked.publicKey,
        allowedIps: [`${revoked.address}/32`],
      });
      f.peers.set(extra.publicKey, {
        publicKey: extra.publicKey,
        allowedIps: [`${extra.address}/32`],
        presharedKey: extra.presharedKey,
      });

      await f.agent.reconcileAll(() => {
        throw new Error("Unexpected reconcile failure");
      });

      expect([...f.peers.keys()].sort()).toEqual([managed.publicKey, extra.publicKey].sort());
      const rows = await f.agent.members("wg");
      expect(agentMembersSchema.safeParse(rows).success).toBe(true);
      expect(rows.find(({ account }) => account === null)?.credentials).toEqual([
        { publicKey: extra.publicKey, address: extra.address, hasPsk: true, lastSeenAt: undefined },
      ]);
      expect(JSON.stringify(rows).includes(extra.presharedKey)).toBe(false);
      expect(f.setCalls().at(-1)?.includes(extra.publicKey)).toBe(false);
    } finally {
      await f.close();
    }
  });

  test("retains a revocation when the first kernel update fails", async () => {
    const f = await fixture();
    try {
      const revoked = peer();
      const update = { credentials: [revoked], preservePublicKeys: [] };
      await f.agent.replace("wg", "participant", update);
      f.setResult(1);
      await expect(f.agent.replace("wg", "participant")).rejects.toThrow("Tunnel update failed");
      expect((await readFile(f.stateFile, "utf8")).includes(revoked.presharedKey)).toBe(false);
      f.setResult(0);
      await expect(f.agent.replace("wg", "participant", update)).rejects.toThrow(
        "credential_revoked",
      );
      await expect(f.agent.replace("wg", "participant")).resolves.toEqual({
        result: "already",
      });
      expect(f.peers.has(revoked.publicKey)).toBe(false);
    } finally {
      await f.close();
    }
  });

  test("omits unavailable AWG parameters and reports the last handshake", async () => {
    const f = await fixture();
    try {
      const { publicKey, address } = peer();
      const lastSeenAt = "2026-01-02T03:04:05.000Z";
      f.peers.set(publicKey, { publicKey, allowedIps: [`${address}/32`], lastSeenAt });
      const info = await f.agent.info();
      expect(agentInfoSchema.safeParse(info).success).toBe(true);
      expect(info.endpoints.find(({ id }) => id === "awg")?.server).toMatchObject({
        listenPort: 51820,
        awg: { jc: 7, s1: 0 },
      });
      const awg = info.endpoints.find(({ id }) => id === "awg");
      expect(awg?.protocol === "amneziawg" && Object.keys(awg.server?.awg ?? {}).sort()).toEqual([
        "jc",
        "s1",
      ]);
      expect((await f.agent.members("awg"))[0]?.credentials[0]?.lastSeenAt).toBe(lastSeenAt);
      expect(f.calls.some((args) => args.includes("dump") || args.includes("private-key"))).toBe(
        false,
      );
    } finally {
      await f.close();
    }
  });

  test("passes a preshared key file descriptor only for the peers that have one", async () => {
    const f = await fixture();
    try {
      const first = peer();
      const second = peer("192.0.2.11");
      const legacy = { publicKey: key(), address: "192.0.2.12" };
      const keys: (readonly string[] | undefined)[] = [];
      const invocations: string[][] = [];
      const [endpoint] = f.endpoints;
      if (!endpoint) throw new Error("Missing fixture endpoint");
      const driver = createTunnelDriver(endpoint, async (args, psks) => {
        invocations.push(args);
        keys.push(psks);
        return { status: 0, output: "" };
      });
      await driver.apply(
        [legacy, first, { ...legacy, publicKey: key(), address: "192.0.2.13" }, second],
        [],
      );
      const [args] = invocations;
      expect(args?.filter((arg) => arg === "preshared-key")).toHaveLength(2);
      expect(args?.slice(3, 7)).toEqual(["peer", legacy.publicKey, "allowed-ips", "192.0.2.12/32"]);
      expect(args?.slice(7, 13)).toEqual([
        "peer",
        first.publicKey,
        "allowed-ips",
        "192.0.2.10/32",
        "preshared-key",
        "/dev/fd/3",
      ]);
      expect(args?.slice(-2)).toEqual(["preshared-key", "/dev/fd/4"]);
      expect(keys[0]?.length).toBe(2);
      expect(keys[0]?.[0] === first.presharedKey && keys[0][1] === second.presharedKey).toBe(true);
    } finally {
      await f.close();
    }
  });

  test("keeps a legacy peer without a PSK across restore and the self-healing loop", async () => {
    const f = await fixture();
    try {
      const guarded = peer("192.0.2.11");
      const legacy = legacyPeer(f, "192.0.2.10");
      await f.agent.replace("wg", "bob", { credentials: [guarded], preservePublicKeys: [] });
      await f.agent.importTunnelPeers("wg", { peersContent: `alice,${legacy.publicKey}\n` });
      const failOnReconcile = () => {
        throw new Error("Unexpected reconcile failure");
      };
      f.calls.length = 0;

      // An untouched interface needs no update, and a PSK an operator added there is left alone.
      await f.agent.reconcileAll(failOnReconcile);
      f.peers.set(legacy.publicKey, {
        publicKey: legacy.publicKey,
        allowedIps: [`${legacy.address}/32`],
        presharedKey: key(),
      });
      const operatorPsk = f.peers.get(legacy.publicKey)?.presharedKey;
      await f.agent.reconcileAll(failOnReconcile);
      expect(f.setCalls()).toEqual([]);
      expect(f.peers.get(legacy.publicKey)?.presharedKey).toBe(operatorPsk);

      // After an interface reload the peer comes back as it was: no PSK added, invented or required.
      f.peers.clear();
      await f.agent.restore("wg0");
      expect(f.setCalls()).toEqual([
        [
          "wg",
          "set",
          "wg0",
          "peer",
          guarded.publicKey,
          "allowed-ips",
          "192.0.2.11/32",
          "preshared-key",
          "/dev/fd/3",
          "peer",
          legacy.publicKey,
          "allowed-ips",
          "192.0.2.10/32",
        ],
      ]);
      expect(f.peers.get(legacy.publicKey)).toEqual({
        publicKey: legacy.publicKey,
        allowedIps: ["192.0.2.10/32"],
        presharedKey: undefined,
      });
      expect(f.peers.get(guarded.publicKey)?.presharedKey === guarded.presharedKey).toBe(true);
      f.calls.length = 0;
      await f.agent.reconcileAll(failOnReconcile);
      expect(f.setCalls()).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test("revokes a legacy peer without a PSK and removes it again when it reappears", async () => {
    const f = await fixture();
    try {
      const legacy = legacyPeer(f, "192.0.2.10");
      await f.agent.importTunnelPeers("wg", { peersContent: `alice,${legacy.publicKey}\n` });

      await expect(f.agent.replace("wg", "alice")).resolves.toEqual({ result: "changed" });
      expect(f.peers.has(legacy.publicKey)).toBe(false);
      f.peers.set(legacy.publicKey, {
        publicKey: legacy.publicKey,
        allowedIps: [`${legacy.address}/32`],
      });
      await f.agent.reconcileAll(() => {
        throw new Error("Unexpected reconcile failure");
      });
      expect(f.peers.has(legacy.publicKey)).toBe(false);
      await expect(
        f.agent.replace("wg", "alice", {
          credentials: [{ publicKey: legacy.publicKey, address: legacy.address }],
          preservePublicKeys: [],
        }),
      ).rejects.toMatchObject({ code: "credential_revoked" });
    } finally {
      await f.close();
    }
  });

  test("accepts an update that omits the PSK of a recorded legacy peer but never of a new one", async () => {
    const f = await fixture();
    try {
      const legacy = legacyPeer(f, "192.0.2.10");
      await f.agent.importTunnelPeers("wg", { peersContent: `alice,${legacy.publicKey}\n` });
      const stateBefore = await readFile(f.stateFile, "utf8");
      f.calls.length = 0;
      const same = { publicKey: legacy.publicKey, address: legacy.address };

      await expect(
        f.agent.replace("wg", "alice", { credentials: [same], preservePublicKeys: [] }),
      ).resolves.toEqual({ result: "already" });
      await expect(
        f.agent.replace("wg", "alice", { credentials: [], preservePublicKeys: [legacy.publicKey] }),
      ).resolves.toEqual({ result: "already" });
      expect(f.setCalls()).toEqual([]);
      expect(await readFile(f.stateFile, "utf8")).toBe(stateBefore);

      // A device dopusk issues always carries its own PSK: without one the agent adds nothing.
      const fresh = peer("192.0.2.11");
      await expect(
        f.agent.replace("wg", "alice", {
          credentials: [same, { publicKey: fresh.publicKey, address: fresh.address }],
          preservePublicKeys: [],
        }),
      ).rejects.toMatchObject({ code: "preshared_key_required" });
      expect(f.peers.has(fresh.publicKey)).toBe(false);
      expect(await readFile(f.stateFile, "utf8")).toBe(stateBefore);

      await expect(
        f.agent.replace("wg", "alice", { credentials: [same, fresh], preservePublicKeys: [] }),
      ).resolves.toEqual({ result: "changed" });
      expect(f.setCalls()).toEqual([
        [
          "wg",
          "set",
          "wg0",
          "peer",
          fresh.publicKey,
          "allowed-ips",
          "192.0.2.11/32",
          "preshared-key",
          "/dev/fd/3",
        ],
      ]);
      expect(f.peers.get(fresh.publicKey)?.presharedKey === fresh.presharedKey).toBe(true);
      expect(f.peers.get(legacy.publicKey)?.presharedKey).toBeUndefined();

      // Once the holder revokes the legacy device, the set sent to the agent omits it and the re-issued device keeps its own fresh PSK.
      const reissued = peer("192.0.2.12");
      await expect(
        f.agent.replace("wg", "alice", {
          credentials: [fresh, reissued],
          preservePublicKeys: [],
        }),
      ).resolves.toEqual({ result: "changed" });
      expect(f.peers.has(legacy.publicKey)).toBe(false);
      expect(f.peers.get(reissued.publicKey)?.presharedKey === reissued.presharedKey).toBe(true);
    } finally {
      await f.close();
    }
  });

  test("keeps a recorded legacy peer without a PSK in state when an operator adds one on the interface", async () => {
    const f = await fixture();
    try {
      const legacy = legacyPeer(f, "192.0.2.10");
      await f.agent.importTunnelPeers("wg", { peersContent: `alice,${legacy.publicKey}\n` });
      const stateBefore = await readFile(f.stateFile, "utf8");
      f.peers.set(legacy.publicKey, {
        publicKey: legacy.publicKey,
        allowedIps: [`${legacy.address}/32`],
        presharedKey: key(),
      });
      f.calls.length = 0;

      await expect(
        f.agent.replace("wg", "alice", { credentials: [legacy], preservePublicKeys: [] }),
      ).resolves.toEqual({ result: "already" });
      expect(f.setCalls()).toEqual([]);
      expect(await readFile(f.stateFile, "utf8")).toBe(stateBefore);
    } finally {
      await f.close();
    }
  });

  test("re-adopts a live peer without a PSK after state loss but refuses to give it one silently", async () => {
    const f = await fixture();
    try {
      const legacy = legacyPeer(f, "192.0.2.10");
      f.calls.length = 0;

      await expect(
        f.agent.replace("wg", "alice", {
          credentials: [{ ...legacy, presharedKey: key() }],
          preservePublicKeys: [],
        }),
      ).rejects.toMatchObject({ code: "credential_in_use" });
      expect(
        await f.agent.replace("wg", "alice", { credentials: [legacy], preservePublicKeys: [] }),
      ).toEqual({ result: "changed" });
      expect(f.setCalls()).toEqual([]);
      expect(f.peers.get(legacy.publicKey)?.presharedKey).toBeUndefined();
      expect(await f.agent.members("wg")).toEqual([
        {
          account: "alice",
          credentials: [{ ...legacy, hasPsk: false, lastSeenAt: undefined }],
        },
      ]);
    } finally {
      await f.close();
    }
  });
});
