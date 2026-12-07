import { X509Certificate } from "node:crypto";
import {
  openVpnCommonNameSchema,
  openVpnSerialSchema,
  publicCertificateBundleSchema,
  vpnAccountSchema,
} from "@dopusk/connector-vpn/schema";

export interface ParsedIndexCert {
  readonly serial: string;
  readonly commonName: string;
  readonly notAfter: string;
}

export interface ParsedOpenVpnIndex {
  readonly valid: readonly ParsedIndexCert[];
  readonly revoked: readonly string[];
  readonly expired: number;
}

function parsePositiveSerial(raw: string, context: string): string {
  const parsed = openVpnSerialSchema.safeParse(raw);
  if (!parsed.success || BigInt(`0x${parsed.data}`) <= 0n) {
    throw new Error(`Invalid OpenVPN serial in ${context}`);
  }
  return parsed.data;
}

function parseAsn1Time(raw: string, context: string): string {
  let year: number;
  let rest: string;
  if (/^\d{12}Z$/.test(raw)) {
    const yy = Number(raw.slice(0, 2));
    year = yy >= 50 ? 1900 + yy : 2000 + yy;
    rest = raw.slice(2, 12);
  } else if (/^\d{14}Z$/.test(raw)) {
    year = Number(raw.slice(0, 4));
    rest = raw.slice(4, 14);
  } else {
    throw new Error(`Invalid timestamp in ${context}`);
  }
  const month = Number(rest.slice(0, 2));
  const day = Number(rest.slice(2, 4));
  const hour = Number(rest.slice(4, 6));
  const minute = Number(rest.slice(6, 8));
  const second = Number(rest.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    !Number.isFinite(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    throw new Error(`Invalid calendar date in ${context}`);
  }
  return date.toISOString();
}

function decodeDnValue(raw: string, context: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\\") {
      if (i + 1 >= raw.length) throw new Error(`Invalid escape in DN (${context})`);
      const next = raw[i + 1];
      if (next === "x" && i + 3 < raw.length && /^[0-9A-Fa-f]{2}$/.test(raw.slice(i + 2, i + 4))) {
        bytes.push(Number.parseInt(raw.slice(i + 2, i + 4), 16));
        i += 4;
        continue;
      }
      for (const byte of encoder.encode(next)) bytes.push(byte);
      i += 2;
      continue;
    }
    const codePoint = raw.codePointAt(i);
    if (codePoint === undefined) break;
    const ch = String.fromCodePoint(codePoint);
    for (const byte of encoder.encode(ch)) bytes.push(byte);
    i += ch.length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
}

function extractCommonName(dn: string, context: string, required: boolean): string | undefined {
  if (!dn.startsWith("/") || dn.length < 2) {
    throw new Error(`Invalid OpenVPN DN in ${context}`);
  }
  const segments: string[] = [];
  let current = "";
  let i = 1;
  while (i < dn.length) {
    const ch = dn[i];
    if (ch === "\\") {
      if (i + 1 >= dn.length) throw new Error(`Invalid escape in DN (${context})`);
      current += dn.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "/") {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  segments.push(current);

  let commonName: string | undefined;
  for (const segment of segments) {
    const eq = segment.indexOf("=");
    if (eq <= 0) throw new Error(`Invalid RDN attribute in ${context}`);
    const key = segment.slice(0, eq);
    if (key !== "CN") continue;
    if (commonName !== undefined) throw new Error(`Duplicate CN attribute in ${context}`);
    const decoded = decodeDnValue(segment.slice(eq + 1), context);
    const parsed = openVpnCommonNameSchema.safeParse(decoded);
    if (!parsed.success) throw new Error(`Invalid OpenVPN CN in ${context}`);
    commonName = parsed.data;
  }
  if (required && commonName === undefined) {
    throw new Error(`Missing CN attribute in ${context}`);
  }
  return commonName;
}

export function parseCaIssuer(pem: string): string {
  const trimmed = pem.trim();
  const parsed = publicCertificateBundleSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new Error("Invalid OpenVPN CA certificate");
  }
  const blocks = trimmed.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (blocks?.length !== 1 || !blocks[0]) {
    throw new Error("Expected exactly one CA certificate block");
  }
  const certificate = new X509Certificate(blocks[0]);
  return certificate.fingerprint256.replaceAll(":", "").toLowerCase();
}

export function parseIndexTxt(content: string): ParsedOpenVpnIndex {
  const valid: ParsedIndexCert[] = [];
  const revoked: string[] = [];
  let expired = 0;
  const seenSerials = new Set<string>();

  const lines = content.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = (lines[idx] ?? "").replace(/\r$/, "");
    if (rawLine === "") continue;
    const context = `index.txt line ${idx + 1}`;
    const columns = rawLine.split("\t");
    if (columns.length !== 6) {
      throw new Error(`Invalid OpenVPN ${context}: expected 6 tab-separated columns`);
    }
    const [status, expDate, revDate, rawSerial, file, dn] = columns as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    if (status !== "V" && status !== "R" && status !== "E") {
      throw new Error(`Invalid OpenVPN ${context}: unsupported status "${status}"`);
    }
    const notAfter = parseAsn1Time(expDate, context);
    if (status === "R") {
      if (!revDate) throw new Error(`Invalid OpenVPN ${context}: missing revocation date`);
      const comma = revDate.indexOf(",");
      const revTime = comma === -1 ? revDate : revDate.slice(0, comma);
      parseAsn1Time(revTime, context);
    } else if (revDate !== "") {
      throw new Error(`Invalid OpenVPN ${context}: unexpected revocation date`);
    }
    const serial = parsePositiveSerial(rawSerial, context);
    if (seenSerials.has(serial)) {
      throw new Error(`Duplicate OpenVPN serial "${serial}" in ${context}`);
    }
    seenSerials.add(serial);
    if (!file) {
      throw new Error(`Invalid OpenVPN ${context}: empty filename column`);
    }
    const commonName = extractCommonName(dn, context, status === "V");
    if (status === "V" && commonName !== undefined) {
      valid.push({ serial, commonName, notAfter });
    } else if (status === "R") {
      revoked.push(serial);
    } else {
      expired += 1;
    }
  }

  return { valid, revoked, expired };
}

export function parseAccountsCsv(content: string): Map<string, string> {
  const mapping = new Map<string, string>();
  const lines = content.split("\n");
  let sawRow = false;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = (lines[idx] ?? "").replace(/\r$/, "").trim();
    if (line === "") continue;
    const parts = line.split(",");
    if (parts.length !== 2) {
      throw new Error(`Invalid accounts CSV line ${idx + 1}: expected "account,serial"`);
    }
    const rawAccount = (parts[0] ?? "").trim();
    const rawSerial = (parts[1] ?? "").trim();
    if (!sawRow && rawAccount.toLowerCase() === "account" && rawSerial.toLowerCase() === "serial") {
      sawRow = true;
      continue;
    }
    sawRow = true;
    const account = vpnAccountSchema.safeParse(rawAccount);
    if (!account.success || account.data !== rawAccount) {
      throw new Error(`Invalid account name on accounts CSV line ${idx + 1}`);
    }
    const serial = parsePositiveSerial(rawSerial, `accounts CSV line ${idx + 1}`);
    if (mapping.has(serial)) {
      throw new Error(`Duplicate serial "${serial}" in accounts CSV line ${idx + 1}`);
    }
    mapping.set(serial, account.data);
  }
  return mapping;
}

export function parseRevokedSerials(content: string): string[] {
  const serials: string[] = [];
  const lines = content.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = (lines[idx] ?? "").replace(/\r$/, "").trim();
    if (line === "" || line.startsWith("#")) continue;
    serials.push(parsePositiveSerial(line, `revoked serials line ${idx + 1}`));
  }
  return serials;
}
