import { type MyGrant, parseResourceLink } from "@dopusk/contract";
import { computeDaysLeft, isExpiringSoon } from "../my-access/grantDates";

export interface LauncherTile {
  url: string;
  host: string;
  name: string;
  system: MyGrant["system"];
  glyph?: number;
  roles: number;
  daysLeft?: number;
}

export function buildLauncherTiles(grants: readonly MyGrant[], serverTimeMs: number) {
  const byUrl = new Map<string, { url: URL; grants: [MyGrant, ...MyGrant[]]; daysLeft?: number }>();
  let withoutLink = 0;
  let expiring = 0;

  for (const grant of grants) {
    if (
      grant.status !== "active" ||
      (grant.expiresAt !== undefined && Date.parse(grant.expiresAt) <= serverTimeMs)
    ) {
      continue;
    }

    const daysLeft =
      grant.expiresAt && isExpiringSoon(grant, serverTimeMs)
        ? computeDaysLeft(grant.expiresAt, serverTimeMs)
        : undefined;
    if (daysLeft !== undefined) expiring++;

    const url = grant.link && parseResourceLink(grant.link.url);
    if (!url) {
      withoutLink++;
      continue;
    }

    const entry = byUrl.get(url.href);
    if (!entry) {
      byUrl.set(url.href, { url, grants: [grant], daysLeft });
      continue;
    }

    entry.grants.push(grant);
    if (daysLeft !== undefined && (entry.daysLeft === undefined || daysLeft < entry.daysLeft)) {
      entry.daysLeft = daysLeft;
    }
  }

  const tiles = Array.from(byUrl.values(), ({ url, grants: [first, ...others], daysLeft }) => {
    const representative = others.reduce((a, b) => (a.id < b.id ? a : b), first);
    const label = first.link?.label?.trim();
    const sharedLabel =
      label && others.every((grant) => grant.link?.label?.trim() === label) ? label : undefined;

    return {
      url: url.href,
      host: url.host,
      name: sharedLabel ?? representative.entitlement.name,
      system: representative.system,
      glyph: sharedLabel ? undefined : representative.system.mark,
      roles: others.length + 1,
      daysLeft,
    } satisfies LauncherTile;
  });

  return { tiles, withoutLink, expiring };
}
