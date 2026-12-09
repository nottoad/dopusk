import { type FileHandle, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  awgParameterNames,
  type TunnelMemberCredential,
  type TunnelServer,
  tunnelPresharedKeySchema,
  tunnelPublicKeySchema,
  tunnelServerSchema,
} from "@dopusk/connector-vpn/schema";
import type { TunnelEndpoint } from "../config";
import type { PrivateCredential } from "../state";

export type RunTunnelCommand = (
  args: string[],
  presharedKeys?: readonly string[],
) => Promise<{ status: number; output: string }>;

export function tunnelCommandRunner(stateDirectory: string): RunTunnelCommand {
  return async (args, presharedKeys = []) => {
    const files: FileHandle[] = [];
    try {
      for (const key of presharedKeys) {
        const path = join(stateDirectory, `.peer-${crypto.randomUUID()}`);
        const file = await open(path, "wx+", 0o600);
        files.push(file);
        await unlink(path);
        await file.write(key, 0, "utf8");
      }
      const child = Bun.spawn(args, {
        stdio: ["ignore", "pipe", "ignore", ...files.map(({ fd }) => fd)],
        env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
        signal: AbortSignal.timeout(5_000),
        killSignal: "SIGKILL",
      });
      const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      return { status, output: output.trim() };
    } finally {
      await Promise.all(files.map((file) => file.close()));
    }
  };
}

export type LivePeer = {
  publicKey: string;
  allowedIps: readonly string[];
  lastSeenAt?: string;
  presharedKey?: string;
};

function publicPeer(peer: LivePeer): TunnelMemberCredential {
  return {
    publicKey: peer.publicKey,
    address:
      peer.allowedIps.length === 1
        ? (peer.allowedIps[0]?.replace(/\/32$/, "") ?? null)
        : peer.allowedIps.join(",") || null,
    hasPsk: peer.presharedKey !== undefined,
    lastSeenAt: peer.lastSeenAt,
  };
}

function readRows(output: string): [string, string][] {
  if (!output) return [];
  return output.split("\n").map((line) => {
    const [rawKey, ...columns] = line.trim().split(/\s+/);
    const key = tunnelPublicKeySchema.safeParse(rawKey);
    if (!key.success || columns.length === 0) throw new Error("Invalid tunnel response");
    return [key.data, columns.join(" ")];
  });
}

function handshake(value: string | undefined) {
  const seconds = Number(value ?? 0);
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds < 253402300800
    ? new Date(seconds * 1000).toISOString()
    : undefined;
}

export function createTunnelDriver(endpoint: TunnelEndpoint, run: RunTunnelCommand) {
  const tool = endpoint.protocol === "wireguard" ? "wg" : "awg";
  const show = async (field: string): Promise<string> => {
    const { status, output } = await run([tool, "show", endpoint.interface, field]);
    if (status !== 0) throw new Error("Tunnel interface unavailable");
    return output;
  };

  return {
    publicPeer,
    async info(): Promise<TunnelServer> {
      const [publicKey, listenPort] = await Promise.all([show("public-key"), show("listen-port")]);
      const awg: NonNullable<TunnelServer["awg"]> = {};
      if (endpoint.protocol === "amneziawg") {
        await Promise.all(
          awgParameterNames.map(async (name) => {
            const { status, output } = await run([tool, "show", endpoint.interface, name]);
            const value = Number(output);
            if (status === 0 && /^\d+$/.test(output) && value <= 0xffffffff) awg[name] = value;
          }),
        );
      }
      return tunnelServerSchema.parse({
        publicKey,
        listenPort: Number(listenPort),
        awg: endpoint.protocol === "amneziawg" ? awg : undefined,
      });
    },
    async peers(): Promise<LivePeer[]> {
      const [addresses, handshakes, keys] = await Promise.all([
        show("allowed-ips"),
        show("latest-handshakes"),
        show("preshared-keys"),
      ]);
      const psks = new Map(readRows(keys));
      const lastSeen = new Map(readRows(handshakes));
      return readRows(addresses).map(([publicKey, allowed]) => {
        const key = psks.get(publicKey);
        const psk =
          key === undefined || key === "(none)" ? undefined : tunnelPresharedKeySchema.parse(key);
        return {
          publicKey,
          allowedIps: allowed === "(none)" ? [] : allowed.split(/[\s,]+/),
          lastSeenAt: handshake(lastSeen.get(publicKey)),
          presharedKey: psk,
        };
      });
    },
    async apply(upsert: readonly PrivateCredential[], remove: readonly string[]): Promise<boolean> {
      if (upsert.length === 0 && remove.length === 0) return false;
      const args = [tool, "set", endpoint.interface];
      for (const key of remove) args.push("peer", key, "remove");
      const presharedKeys: string[] = [];
      for (const { publicKey, address, presharedKey } of upsert) {
        args.push("peer", publicKey, "allowed-ips", `${address}/32`);
        // A legacy peer has no PSK: passing none leaves the interface value as it is.
        if (presharedKey !== undefined) {
          args.push("preshared-key", `/dev/fd/${presharedKeys.length + 3}`);
          presharedKeys.push(presharedKey);
        }
      }
      const { status } = await run(args, presharedKeys);
      if (status !== 0) throw new Error("Tunnel update failed");
      return true;
    },
  };
}

export type TunnelDriver = ReturnType<typeof createTunnelDriver>;
