import { constants } from "node:fs";
import { access, lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { publicCertificateBundleSchema } from "@dopusk/connector-vpn/schema";
import type { OpenVpnEndpoint } from "../config";
import { createManagementClient } from "./management";

export function createOpenVpnDriver(endpoint: OpenVpnEndpoint) {
  const management = createManagementClient(endpoint.management);

  function marker(serial: string) {
    const decimal = BigInt(`0x${serial}`).toString(10);
    // OpenVPN 2.6 builds the marker path in a 256-byte buffer.
    if (Buffer.byteLength(endpoint.revocationDir) + 1 + decimal.length >= 256) {
      throw new Error("OpenVPN revocation path is too long");
    }
    return join(endpoint.revocationDir, decimal);
  }

  async function checkDirectory() {
    const stats = await lstat(endpoint.revocationDir);
    if (!stats.isDirectory() || (stats.mode & 0o001) === 0) {
      throw new Error("Invalid OpenVPN revocation directory");
    }
    await access(endpoint.revocationDir, constants.R_OK | constants.W_OK | constants.X_OK);
  }

  async function markerStats(serial: string) {
    return lstat(marker(serial)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  }

  return {
    ...management,
    checkDirectory,
    async hasRevocation(serial: string) {
      return (await markerStats(serial)) !== null;
    },
    async hasReadableRevocation(serial: string) {
      const stats = await markerStats(serial);
      return stats?.isFile() === true && (stats.mode & 0o004) !== 0;
    },
    async ensureRevocations(serials: readonly string[]) {
      await checkDirectory();
      const directory = await open(
        endpoint.revocationDir,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      let changed = false;
      try {
        for (const serial of serials) {
          const path = marker(serial);
          const file = await open(path, "wx", 0o644).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "EEXIST") return null;
            throw error;
          });
          if (file) {
            try {
              await file.chmod(0o644);
              await file.sync();
            } finally {
              await file.close();
            }
            changed = true;
          } else {
            const stats = await lstat(path);
            if (!stats.isFile()) throw new Error("Invalid OpenVPN revocation marker");
            if ((stats.mode & 0o004) === 0) {
              const existing = await open(
                path,
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
              );
              try {
                if (!(await existing.stat()).isFile())
                  throw new Error("Invalid OpenVPN revocation marker");
                await existing.chmod(0o644);
                await existing.sync();
              } finally {
                await existing.close();
              }
              changed = true;
            }
          }
        }
        if (changed) await directory.sync();
      } finally {
        await directory.close();
      }
      return changed;
    },
    async info() {
      const [serverCa, directory, status] = await Promise.allSettled([
        readFile(endpoint.serverCaFile, "utf8").then((pem) =>
          publicCertificateBundleSchema.parse(pem),
        ),
        checkDirectory(),
        management.status(),
      ]);
      return {
        server: serverCa.status === "fulfilled" ? { serverCa: serverCa.value } : null,
        health: {
          revocationDir: directory.status === "fulfilled" ? "ok" : "missing",
          management: status.status === "fulfilled" ? "ok" : "unavailable",
        } as const,
      };
    },
  };
}

export type OpenVpnDriver = ReturnType<typeof createOpenVpnDriver>;
