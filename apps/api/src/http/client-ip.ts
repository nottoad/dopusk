const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;
const IPV6_ZONE_RE = /^[A-Za-z0-9._-]+$/;
const PREFIX_RE = /^(?:0|[1-9]\d*)$/;

function parseIpv4Octets(input: string): [number, number, number, number] | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  const [a, b, c, d] = octets;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function parseIpv6Groups(input: string): number[] | null {
  if (!input.includes(":")) return null;
  const zoneIdx = input.indexOf("%");
  const raw = zoneIdx === -1 ? input : input.slice(0, zoneIdx);
  if (zoneIdx !== -1 && !IPV6_ZONE_RE.test(input.slice(zoneIdx + 1))) {
    return null;
  }

  const doubleColonParts = raw.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      if (allowIpv4Tail && i === tokens.length - 1 && token.includes(".")) {
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!IPV6_GROUP_RE.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0] ?? "", true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0] ?? "", false);
  const right = parseSide(doubleColonParts[1] ?? "", true);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function formatCanonicalIpv6(groups: readonly number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(":");
  }
  const head = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(":");
  const tail = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(":");
  return `${head}::${tail}`;
}

export function normalizeIpAddress(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;

  const octets = parseIpv4Octets(trimmed);
  if (octets) {
    return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`;
  }

  const groups = parseIpv6Groups(trimmed);
  if (!groups) return undefined;

  // Normalize IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:xxxx:yyyy) to canonical IPv4.
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const g6 = groups[6] ?? 0;
    const g7 = groups[7] ?? 0;
    return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  }
  return formatCanonicalIpv6(groups);
}

export function isTrustedProxyIp(canonicalIp: string): boolean {
  const octets = parseIpv4Octets(canonicalIp);
  if (octets) {
    const [a, b] = octets;
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  const groups = parseIpv6Groups(canonicalIp);
  if (groups) {
    const g0 = groups[0] ?? 0;
    const isLoopback =
      g0 === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1;
    if (isLoopback) return true;
    return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80;
  }
  return false;
}

// IPv4 sits at ::ffff:0:0/96, so one 128-bit comparison serves both families.
function toAddressBits(input: string): bigint | undefined {
  const octets = parseIpv4Octets(input);
  const groups = octets
    ? [0, 0, 0, 0, 0, 0xffff, (octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]]
    : parseIpv6Groups(input);
  return groups?.reduce((bits, group) => (bits << 16n) | BigInt(group), 0n);
}

function isIpv4Bits(bits: bigint): boolean {
  return bits >> 32n === 0xffffn;
}

function isInProxyRange(bits: bigint, range: string): boolean {
  const [address = "", prefix, ...extra] = range.split("/");
  const network = toAddressBits(address);
  if (network === undefined || extra.length > 0) return false;
  const width = parseIpv4Octets(address) ? 32 : 128;
  if (prefix !== undefined && !(PREFIX_RE.test(prefix) && Number(prefix) <= width)) return false;
  const length = prefix === undefined ? 128 : 128 - width + Number(prefix);
  // The families stay apart: "::/0" does not cover an IPv4 address.
  const ipv4Range = length >= 96 && isIpv4Bits(network);
  const hostBits = BigInt(128 - length);
  return ipv4Range === isIpv4Bits(bits) && network >> hostBits === bits >> hostBits;
}

// A zone id is local to the sender's host, so a header value carrying one is not a bare address.
function parseBareHeaderIp(value: string | null): string | undefined {
  return value?.includes("%") ? undefined : normalizeIpAddress(value);
}

// Each proxy appends on the right, so the walk ends at the first hop no listed proxy vouches for.
function clientIpBehindProxies(
  headers: Headers,
  socketIp: string | undefined,
  trustedProxies: readonly string[],
): string | undefined {
  const isListed = (ip: string): boolean => {
    const bits = toAddressBits(ip);
    return bits !== undefined && trustedProxies.some((range) => isInProxyRange(bits, range));
  };
  if (socketIp !== undefined && !isListed(socketIp)) return socketIp;

  const forwarded = headers.get("x-forwarded-for");
  if (forwarded === null) return parseBareHeaderIp(headers.get("x-real-ip")) ?? socketIp;

  let client = socketIp;
  for (const hop of forwarded.split(",").reverse()) {
    const ip = parseBareHeaderIp(hop);
    if (ip === undefined) break;
    client = ip;
    if (!isListed(ip)) break;
  }
  return client;
}

export function extractClientIp(
  request: Request,
  remoteAddress: string | null | undefined,
  trustedProxies: readonly string[],
): string | undefined {
  const socketIp = normalizeIpAddress(remoteAddress);
  if (trustedProxies.length > 0) {
    return clientIpBehindProxies(request.headers, socketIp, trustedProxies);
  }
  const trustProxyHeaders = socketIp === undefined || isTrustedProxyIp(socketIp);

  if (trustProxyHeaders) {
    const forwarded = request.headers.get("x-forwarded-for");
    if (forwarded) {
      const rightmost = forwarded.split(",").at(-1);
      const normalized = normalizeIpAddress(rightmost);
      if (normalized) {
        return normalized;
      }
    }
    const realIp = normalizeIpAddress(request.headers.get("x-real-ip"));
    if (realIp) {
      return realIp;
    }
  }

  return socketIp;
}

export function toRateLimitIpKey(canonicalIp: string | undefined): string {
  if (!canonicalIp) return "unknown";
  const normalized = normalizeIpAddress(canonicalIp);
  if (!normalized) return "unknown";
  if (parseIpv4Octets(normalized)) {
    return normalized;
  }
  const groups = parseIpv6Groups(normalized);
  if (!groups) return "unknown";
  return `${formatCanonicalIpv6([groups[0] ?? 0, groups[1] ?? 0, groups[2] ?? 0, groups[3] ?? 0, 0, 0, 0, 0])}/64`;
}
