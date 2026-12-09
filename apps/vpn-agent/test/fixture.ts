import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../src/agent";
import type { TunnelEndpoint } from "../src/config";
import type { LivePeer, RunTunnelCommand } from "../src/drivers/tunnel";
import { createStateStore } from "../src/state";

export const key = () => randomBytes(32).toString("base64");

export const peer = (address = "192.0.2.10") => ({
  publicKey: key(),
  address,
  presharedKey: key(),
});

// A live peer an older provisioning created without a preshared key.
export function legacyPeer(
  f: { peers: Map<string, FixturePeer> },
  address = "192.0.2.10",
): { publicKey: string; address: string } {
  const publicKey = key();
  f.peers.set(publicKey, { publicKey, allowedIps: [`${address}/32`] });
  return { publicKey, address };
}

export async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Invalid listening address");
  return `https://127.0.0.1:${address.port}`;
}

export async function stop(server: Server) {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

// Like a real gateway, each interface lists its own peers: `interfaces` limits where a peer is live.
export type FixturePeer = LivePeer & { interfaces?: readonly string[] };

export async function fixture(mode: TunnelEndpoint["mode"] = "enforce") {
  const directory = await mkdtemp(join(tmpdir(), "vpn-agent-test-"));
  const stateFile = join(directory, "state.json");
  const peers = new Map<string, FixturePeer>();
  const calls: string[][] = [];
  const interfaceKey = key();
  let setStatus = 0;
  const command: RunTunnelCommand = async (args, psks = []) => {
    calls.push(args);
    const [, action, name, field] = args;
    const values = [...peers.values()].filter(
      (peer) => peer.interfaces === undefined || peer.interfaces.includes(name ?? ""),
    );
    if (action === "set") {
      if (setStatus !== 0) return { status: setStatus, output: "" };
      const peerArgs = args.slice(3);
      let index = 0;
      while (index < peerArgs.length) {
        const [keyword, publicKey, operation, address, option, fd] = peerArgs.slice(
          index,
          index + 6,
        );
        if (keyword !== "peer" || !publicKey) throw new Error("Invalid peer command");
        if (operation === "remove") {
          peers.delete(publicKey);
          index += 3;
          continue;
        }
        if (operation !== "allowed-ips" || !address) throw new Error("Invalid peer update");
        const withPsk = option === "preshared-key";
        if (withPsk && !fd) throw new Error("Invalid peer update");
        // Like wg, an update without preshared-key keeps the PSK the peer already has.
        const known = peers.get(publicKey);
        const presharedKey =
          withPsk && fd ? psks[Number(fd.split("/").at(-1)) - 3] : known?.presharedKey;
        peers.set(publicKey, {
          publicKey,
          allowedIps: [address],
          presharedKey,
          ...(known?.interfaces ? { interfaces: known.interfaces } : {}),
        });
        index += withPsk ? 6 : 4;
      }
      return { status: 0, output: "" };
    }
    const rows = (value: (peer: LivePeer) => string) =>
      values.map((peer) => `${peer.publicKey}\t${value(peer)}`).join("\n");
    const show = {
      "public-key": interfaceKey,
      "listen-port": "51820",
      "allowed-ips": rows(({ allowedIps }) => allowedIps.join(",") || "(none)"),
      "latest-handshakes": rows(({ lastSeenAt }) =>
        lastSeenAt === undefined ? "0" : String(Date.parse(lastSeenAt) / 1000),
      ),
      "preshared-keys": rows(({ presharedKey }) => presharedKey ?? "(none)"),
      jc: "7",
      s1: "0",
      h3: "newer value",
    };
    if (action !== "show" || field === undefined || !Object.hasOwn(show, field)) {
      return { status: 1, output: "" };
    }
    return { status: 0, output: show[field as keyof typeof show] ?? "" };
  };
  const endpoints: TunnelEndpoint[] = [
    { id: "wg", protocol: "wireguard", interface: "wg0", mode },
    { id: "awg", protocol: "amneziawg", interface: "awg0", mode },
  ];
  return {
    directory,
    stateFile,
    peers,
    calls,
    endpoints,
    command,
    agent: createAgent("0.0.0", endpoints, createStateStore(stateFile), command),
    setResult(status: number) {
      setStatus = status;
    },
    setCalls: () => calls.filter(([, operation]) => operation === "set"),
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

export function certificate(commonName: string) {
  const directory = mkdtempSync(join(tmpdir(), "vpn-agent-cert-"));
  const keyFile = join(directory, "key.pem");
  const certFile = join(directory, "cert.pem");
  try {
    const { exitCode } = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:secp384r1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=${commonName}`,
        "-addext",
        "basicConstraints=critical,CA:FALSE",
        "-addext",
        "keyUsage=digitalSignature",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { stderr: "ignore" },
    );
    if (exitCode !== 0) throw new Error("Unable to create TLS fixture");
    return { cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
