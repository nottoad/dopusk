import { dlopen } from "bun:ffi";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import {
  openVpnCommonNameSchema,
  openVpnCredentialSchema,
  openVpnSerialSchema,
  tunnelCredentialSchema,
  tunnelPresharedKeySchema,
  tunnelProtocolSchema,
  tunnelPublicKeySchema,
  vpnAccountSchema,
  vpnEndpointIdSchema,
} from "@dopusk/connector-vpn/schema";
import { z } from "zod";
import { interfaceNameSchema } from "./config";

const privateCredentialSchema = tunnelCredentialSchema.extend({
  presharedKey: tunnelPresharedKeySchema,
});
const tunnelStateSchema = z
  .strictObject({
    interface: interfaceNameSchema,
    protocol: tunnelProtocolSchema,
    members: z.array(
      z.strictObject({ account: vpnAccountSchema, credentials: z.array(privateCredentialSchema) }),
    ),
    revoked: z.array(tunnelPublicKeySchema),
    lastAppliedAt: z.iso.datetime().optional(),
  })
  .refine(({ members, revoked }) => {
    if (new Set(members.map(({ account }) => account)).size !== members.length) return false;
    const peers = members.flatMap(({ credentials }) => credentials);
    const keys = new Set(peers.map(({ publicKey }) => publicKey));
    const addresses = new Set(peers.map(({ address }) => address));
    return (
      keys.size === peers.length &&
      addresses.size === peers.length &&
      revoked.every((key) => !keys.has(key))
    );
  });

const openVpnStateSchema = z
  .strictObject({
    id: vpnEndpointIdSchema,
    protocol: z.literal("openvpn"),
    members: z.array(
      z.strictObject({ account: vpnAccountSchema, credentials: z.array(openVpnCredentialSchema) }),
    ),
    unmanaged: z.array(openVpnCredentialSchema).optional(),
    revoked: z.array(
      z.strictObject({
        serial: openVpnSerialSchema,
        commonName: openVpnCommonNameSchema.optional(),
        disconnectConfirmed: z.boolean().optional(),
      }),
    ),
    lastAppliedAt: z.iso.datetime().optional(),
  })
  .refine(({ members, unmanaged = [], revoked }) => {
    const serials = [
      ...members.flatMap(({ credentials }) => credentials.map(({ serial }) => serial)),
      ...unmanaged.map(({ serial }) => serial),
    ];
    const revokedSerials = new Set(revoked.map(({ serial }) => serial));
    return (
      new Set(members.map(({ account }) => account)).size === members.length &&
      new Set(serials).size === serials.length &&
      revokedSerials.size === revoked.length &&
      serials.every((serial) => !revokedSerials.has(serial))
    );
  });

const endpointStateSchema = z.union([tunnelStateSchema, openVpnStateSchema]);
const stateSchema = z.strictObject({
  endpoints: z
    .array(endpointStateSchema)
    .refine((endpoints) => new Set(endpoints.map(endpointStateKey)).size === endpoints.length),
});

export type TunnelState = z.output<typeof tunnelStateSchema>;
export type OpenVpnState = z.output<typeof openVpnStateSchema>;
export type PrivateCredential = z.output<typeof privateCredentialSchema>;
type AgentState = z.output<typeof stateSchema>;

function endpointStateKey(endpoint: z.output<typeof endpointStateSchema>) {
  return endpoint.protocol === "openvpn"
    ? `openvpn:${endpoint.id}`
    : `tunnel:${endpoint.interface}`;
}

export function withEndpointState(
  state: AgentState,
  endpoint: z.output<typeof endpointStateSchema>,
) {
  const key = endpointStateKey(endpoint);
  return {
    endpoints: [...state.endpoints.filter((saved) => endpointStateKey(saved) !== key), endpoint],
  };
}

const native = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
  flock: { args: ["i32", "i32"], returns: "i32" },
});
const lockExclusive = 2;
const lockNonblocking = 4;

async function readState(path: string): Promise<AgentState> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return { endpoints: [] };
  try {
    const stats = await file.stat();
    if (!stats.isFile() || (stats.mode & 0o077) !== 0 || stats.uid !== process.geteuid?.()) {
      throw new Error("Unsafe state file permissions");
    }
    const parsed = stateSchema.safeParse(JSON.parse(await file.readFile("utf8")));
    if (!parsed.success) throw new Error("Invalid state");
    return parsed.data;
  } finally {
    await file.close();
  }
}

async function writeState(path: string, state: AgentState): Promise<void> {
  const staged = `${path}.${crypto.randomUUID()}`;
  const file = await open(staged, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(state));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(staged, path);
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(staged).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export function createStateStore(path: string) {
  return {
    directory: dirname(path),
    // Serve and PostUp restore share a lock across the read and kernel update.
    async use<T>(
      action: (state: AgentState, persist: (state: AgentState) => Promise<void>) => Promise<T>,
    ): Promise<T> {
      const directory = await open(dirname(path), "r");
      try {
        const stats = await directory.stat();
        if (
          !stats.isDirectory() ||
          (stats.mode & 0o022) !== 0 ||
          stats.uid !== process.geteuid?.()
        ) {
          throw new Error("Unsafe state directory permissions");
        }
      } finally {
        await directory.close();
      }
      const lock = await open(
        `${path}.lock`,
        constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        0o600,
      );
      try {
        const stats = await lock.stat();
        if (!stats.isFile() || (stats.mode & 0o077) !== 0 || stats.uid !== process.geteuid?.()) {
          throw new Error("Unsafe state lock permissions");
        }
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (native.symbols.flock(lock.fd, lockExclusive | lockNonblocking) === 0) {
            return await action(await readState(path), (state) => writeState(path, state));
          }
          await Bun.sleep(50);
        }
        throw new Error("State lock unavailable");
      } finally {
        await lock.close();
      }
    },
  };
}

export type StateStore = ReturnType<typeof createStateStore>;
