import { decodeBase64, encodeBase64, SshReader } from "./ssh-wire";

export const OPENSSH_KEY_SUFFIX = "@openssh.com";

const keyTypes = {
  "ssh-ed25519": {},
  "ecdsa-sha2-nistp256": { curve: "nistp256", pointLength: 65 },
  "ecdsa-sha2-nistp384": { curve: "nistp384", pointLength: 97 },
  "ecdsa-sha2-nistp521": { curve: "nistp521", pointLength: 133 },
  [`sk-ssh-ed25519${OPENSSH_KEY_SUFFIX}`]: { securityKey: true },
  [`sk-ecdsa-sha2-nistp256${OPENSSH_KEY_SUFFIX}`]: {
    curve: "nistp256",
    pointLength: 65,
    securityKey: true,
  },
  "ssh-rsa": {},
} satisfies Record<string, { curve?: string; pointLength?: number; securityKey?: true }>;
type KeyType = keyof typeof keyTypes;

const MAX_PUBLIC_KEY_BYTES = 16 * 1024;
const invalidKey = () => new Error("Invalid or unsupported SSH public key");

export interface ParsedSshPublicKey {
  readonly type: KeyType;
  readonly canonical: string;
  readonly blob: Uint8Array<ArrayBuffer>;
  readonly fields: Uint8Array<ArrayBuffer>;
}

function positiveMpint(reader: SshReader): Uint8Array {
  const value = reader.string();
  const first = value[0] ?? 0;
  const second = value[1] ?? 0;
  if (first >= 128 || (first === 0 && second < 128)) {
    throw invalidKey();
  }
  return first === 0 ? value.subarray(1) : value;
}

function readRsaFields(reader: SshReader): void {
  const exponent = positiveMpint(reader);
  const modulus = positiveMpint(reader);
  const bits = (modulus.length - 1) * 8 + (32 - Math.clz32(modulus[0] ?? 0));
  if (
    ((exponent.at(-1) ?? 0) & 1) === 0 ||
    (exponent.length === 1 && (exponent[0] ?? 0) < 3) ||
    ((modulus.at(-1) ?? 0) & 1) === 0 ||
    bits < 3072 ||
    bits > 16384
  ) {
    throw invalidKey();
  }
}

function readKeyFields(reader: SshReader, type: KeyType): void {
  if (type === "ssh-rsa") {
    readRsaFields(reader);
    return;
  }
  const format = keyTypes[type];
  if ("curve" in format) {
    const curve = reader.text();
    const point = reader.string();
    if (curve !== format.curve || point.length !== format.pointLength || point[0] !== 4) {
      throw invalidKey();
    }
  } else if (reader.string().length !== 32) {
    throw invalidKey();
  }
  if ("securityKey" in format) {
    const application = reader.text();
    if (!application || application.includes("\0")) {
      throw invalidKey();
    }
  }
}

function isKeyType(value: string): value is KeyType {
  return Object.hasOwn(keyTypes, value);
}

export function parseSshPublicKey(input: string): ParsedSshPublicKey {
  if (
    input.length > MAX_PUBLIC_KEY_BYTES ||
    new TextEncoder().encode(input).length > MAX_PUBLIC_KEY_BYTES
  ) {
    throw invalidKey();
  }
  const match = /^([^ \t]+)[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t]+[^\r\n\0]*)?$/.exec(input.trim());
  const [, type, encoded] = match ?? [];
  if (!type || !isKeyType(type) || !encoded) {
    throw invalidKey();
  }

  try {
    const blob = decodeBase64(encoded);
    const reader = new SshReader(blob);
    if (reader.text() !== type) {
      throw invalidKey();
    }
    const fields = reader.remaining;
    readKeyFields(reader, type);
    if (reader.remaining.length !== 0) {
      throw invalidKey();
    }
    return { type, blob, fields, canonical: `${type} ${encodeBase64(blob)}` };
  } catch {
    throw invalidKey();
  }
}

export async function fingerprintSshPublicKey(input: string): Promise<string> {
  const { blob } = parseSshPublicKey(input);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", blob));
  return `SHA256:${encodeBase64(digest).replace(/=+$/, "")}`;
}
