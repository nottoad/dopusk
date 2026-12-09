import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { isHostAllowedByPanelSystems } from "@dopusk/config";

export const PANEL_SECRET_FILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const PANEL_SECRET_MAX_BYTES = 64 * 1024;

export type PanelSecretErrorCode = "invalid_name" | "missing" | "unsafe" | "empty" | "too_large";

export type PanelSecretStatus = "found" | "missing";

export class PanelSecretError extends Error {
  readonly code: PanelSecretErrorCode;

  constructor(code: PanelSecretErrorCode, message: string) {
    super(message);
    this.name = "PanelSecretError";
    this.code = code;
  }
}

export interface PanelSecretFile {
  close(): Promise<void>;
  // Reads at most PANEL_SECRET_MAX_BYTES + 1 bytes.
  read(): Promise<string>;
}

export interface PanelSecretFs {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<Stats>;
  // Opens the final path component without following a symbolic link.
  openSecret(path: string): Promise<PanelSecretFile>;
}

const TOO_LARGE = "Panel secret file exceeds the size limit";
const NOT_A_REGULAR_FILE = "Panel secret reference must be a regular file";

export const panelSecretFs: PanelSecretFs = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  openSecret: async (path) => {
    const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new PanelSecretError("unsafe", NOT_A_REGULAR_FILE);
      }
      if (stat.size > PANEL_SECRET_MAX_BYTES) {
        throw new PanelSecretError("too_large", TOO_LARGE);
      }
      return {
        read: async () => {
          const buffer = Buffer.alloc(PANEL_SECRET_MAX_BYTES + 1);
          let total = 0;
          while (total < buffer.length) {
            const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
            if (bytesRead === 0) {
              break;
            }
            total += bytesRead;
          }
          return buffer.subarray(0, total).toString("utf8");
        },
        close: () => handle.close(),
      };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  },
};

function toPanelSecretError(error: unknown): PanelSecretError {
  if (error instanceof PanelSecretError) {
    return error;
  }
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new PanelSecretError("missing", "Panel secret file is missing");
  }
  return new PanelSecretError("unsafe", "Panel secret file cannot be opened safely");
}

async function openPanelSecretFile(
  secretsDir: string,
  name: string,
  io: PanelSecretFs,
): Promise<PanelSecretFile> {
  if (!PANEL_SECRET_FILE_NAME_RE.test(name)) {
    throw new PanelSecretError("invalid_name", "Panel secret reference must be a plain file name");
  }
  try {
    const dir = await io.realpath(secretsDir);
    const target = join(dir, name);
    const stat = await io.lstat(target);
    if (!stat.isFile()) {
      throw new PanelSecretError("unsafe", NOT_A_REGULAR_FILE);
    }
    if (stat.size > PANEL_SECRET_MAX_BYTES) {
      throw new PanelSecretError("too_large", TOO_LARGE);
    }
    if ((await io.realpath(target)) !== target) {
      throw new PanelSecretError("unsafe", "Panel secret file resolves outside its directory");
    }
    return await io.openSecret(target);
  } catch (error) {
    throw toPanelSecretError(error);
  }
}

export async function resolvePanelSecretRef(
  secretsDir: string,
  name: string,
  io: PanelSecretFs = panelSecretFs,
): Promise<string> {
  const file = await openPanelSecretFile(secretsDir, name, io);
  let text: string;
  try {
    text = await file.read();
  } finally {
    await file.close().catch(() => {});
  }
  if (Buffer.byteLength(text) > PANEL_SECRET_MAX_BYTES) {
    throw new PanelSecretError("too_large", TOO_LARGE);
  }
  const value = text.replace(/[\r\n]+$/, "");
  if (value.trim() === "") {
    throw new PanelSecretError("empty", "Panel secret file is empty");
  }
  return value;
}

export async function resolvePanelSecretRefs(
  secretsDir: string,
  refs: Readonly<Record<string, string>>,
  io: PanelSecretFs = panelSecretFs,
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const [key, name] of Object.entries(refs)) {
    values[key] = await resolvePanelSecretRef(secretsDir, name, io);
  }
  return values;
}

export async function checkPanelSecretStatus(
  secretsDir: string,
  name: string,
  io: PanelSecretFs = panelSecretFs,
): Promise<PanelSecretStatus> {
  try {
    const file = await openPanelSecretFile(secretsDir, name, io);
    await file.close().catch(() => {});
    return "found";
  } catch (error) {
    if (!(error instanceof PanelSecretError)) {
      throw error;
    }
    return "missing";
  }
}

export class PanelSystemHostNotAllowedError extends Error {
  readonly urlOrHost: string;

  constructor(urlOrHost: string) {
    super("Panel system address is not in panelSystems.allowedHosts");
    this.name = "PanelSystemHostNotAllowedError";
    this.urlOrHost = urlOrHost;
  }
}

export function assertPanelSystemHostAllowed(
  urlOrHost: string,
  allowedHosts: readonly string[],
): string {
  if (!isHostAllowedByPanelSystems(urlOrHost, allowedHosts)) {
    throw new PanelSystemHostNotAllowedError(urlOrHost);
  }
  return urlOrHost;
}

export function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

// Every request of a panel system goes through here, so a credential is sent only to an allowed
// host, whichever host the connector picked. A redirect is handed back instead of followed: the
// guard saw only the first address.
// `onRefuse` sees every address the guard turned down: connectors report a refused request as an
// ordinary failure, and the job still has to name the allowlist as the cause.
export function createPanelSystemFetch(
  allowedHosts: readonly string[],
  onRefuse?: (address: string) => void,
): typeof globalThis.fetch {
  const allowed = [...allowedHosts];
  const guard = (target: string | URL | Request): string => {
    const address = requestUrl(target);
    try {
      return assertPanelSystemHostAllowed(address, allowed);
    } catch (error) {
      onRefuse?.(address);
      throw error;
    }
  };
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    guard(input);
    return globalThis.fetch(input, { ...init, redirect: "manual" });
  };
  return Object.assign(request, {
    preconnect: (url: string | URL) => {
      guard(url);
      globalThis.fetch.preconnect(url);
    },
  });
}

// One status per credential slot; a file that cannot be read safely counts as missing.
export async function panelSecretStatuses(
  secretsDir: string,
  refs: Readonly<Record<string, string>>,
  io: PanelSecretFs = panelSecretFs,
): Promise<Record<string, PanelSecretStatus>> {
  const statuses: Record<string, PanelSecretStatus> = {};
  for (const [key, name] of Object.entries(refs)) {
    statuses[key] = await checkPanelSecretStatus(secretsDir, name, io);
  }
  return statuses;
}
