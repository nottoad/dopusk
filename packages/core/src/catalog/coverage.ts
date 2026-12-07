import type { SystemConfig } from "@dopusk/config";
import {
  type AdminSettings,
  type CatalogNameParts,
  type Coverage,
  type CoverSource,
  type EntitlementCovers,
  externalRefSchema,
  NAMING_PATTERN_PRESETS,
  type OwnerPerson,
} from "@dopusk/contract";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";
import { readHierarchySettings } from "../settings/hierarchy";
import { externalObject } from "./external-ref";
import { inferNamingHierarchy } from "./naming";
import { ownersByEntitlement } from "./owners";
import type { CatalogDb } from "./service";

type Position = {
  id: string;
  system_id: string;
  code: string;
  name: string;
  external_ref: unknown;
};
export type CoverTarget = Pick<Position, "id" | "system_id">;
type Viewer = { personId: number | null; isAdmin: boolean };
type Link = { from: Position; to: Position; source: CoverSource };
type Candidate = {
  coverage: Coverage;
  expiresAt: Date | null;
  levelIndex?: number;
};

function linkKey(from: string, to: string): string {
  return `${from}:${to}`;
}

export async function loadCoverageGraph(
  db: CatalogDb,
  systemIds: readonly string[],
  systems?: readonly SystemConfig[],
) {
  const [rows, adjustments, { settings }] = await Promise.all([
    db
      .selectFrom("entitlement")
      .innerJoin("target_system", "target_system.id", "entitlement.system_id")
      .select([
        "entitlement.id",
        "entitlement.system_id",
        "entitlement.code",
        "entitlement.name",
        "entitlement.external_ref",
        "target_system.code as system_code",
        "target_system.connector_type",
      ])
      .where("entitlement.system_id", "in", [...systemIds])
      .orderBy("entitlement.id")
      .execute(),
    db
      .selectFrom("entitlement_cover")
      .innerJoin("entitlement", "entitlement.id", "entitlement_cover.entitlement_id")
      .select(["entitlement_id", "covered_id", "mode"])
      .where("entitlement.system_id", "in", [...systemIds])
      .orderBy("entitlement_id")
      .orderBy("covered_id")
      .execute(),
    readHierarchySettings(db),
  ]);
  const positions = new Map(rows.map((row) => [row.id, row]));
  const bySystem = new Map<string, typeof rows>();
  for (const row of rows) {
    const members = bySystem.get(row.system_id) ?? [];
    members.push(row);
    bySystem.set(row.system_id, members);
  }
  const ladders = new Map<string, readonly string[]>();
  const nameParts = new Map<string, CatalogNameParts>();
  const inferred = new Map<string, Link>();
  const structure = new Map<string, Link>();
  for (const members of bySystem.values()) {
    const system = members[0];
    if (!system) continue;
    const connection = findSystemConnection(systems, system.system_code, system.connector_type);
    const connector = getConnectorSchema(system.connector_type, connection);
    if (!connector) continue;

    const patterns = settings.systems[system.system_code]?.patterns ?? [];
    if (connector.namingPath) {
      const byName = inferNamingHierarchy(
        members,
        connector,
        patterns.length > 0 ? patterns : [NAMING_PATTERN_PRESETS[0]],
        settings.levels,
      );
      for (const position of byName.positions) {
        if ("match" in position) {
          const { pattern, ...parts } = position.match;
          nameParts.set(String(position.id), parts);
        }
      }
      if (patterns.length > 0) {
        for (const { entitlementId, coveredId } of byName.pairs.values()) {
          const from = positions.get(String(entitlementId));
          const to = positions.get(String(coveredId));
          if (from && to) inferred.set(linkKey(from.id, to.id), { from, to, source: "name" });
        }
      }
    }

    const byObject = new Map<string, Position>();
    for (const member of members) {
      const object = externalObject(member.external_ref);
      if (object === null) continue;
      byObject.set(object, member);
      const ladder = connector.levels?.(object);
      if (ladder) ladders.set(member.id, ladder);
    }
    for (const to of members) {
      const object = externalObject(to.external_ref);
      if (object === null) continue;
      for (const ancestor of connector.ancestors?.(object) ?? []) {
        const from = byObject.get(ancestor);
        if (from) structure.set(linkKey(from.id, to.id), { from, to, source: "structure" });
      }
    }
  }
  const links = new Map([...inferred, ...structure]);
  const removed: Link[] = [];
  for (const { entitlement_id, covered_id, mode } of adjustments) {
    const key = linkKey(entitlement_id, covered_id);
    if (mode === "remove") {
      const link = inferred.get(key);
      if (link && !structure.has(key)) {
        links.delete(key);
        removed.push(link);
      }
    } else {
      const from = positions.get(entitlement_id);
      const to = positions.get(covered_id);
      if (
        from &&
        to &&
        from.system_id === to.system_id &&
        !ladders.has(from.id) &&
        !ladders.has(to.id) &&
        !inferred.has(linkKey(to.id, from.id)) &&
        !links.has(key)
      ) {
        links.set(key, { from, to, source: "admin" });
      }
    }
  }
  return { positions, ladders, nameParts, inferred, links, removed, adjustments };
}

type CoverageGraph = Awaited<ReturnType<typeof loadCoverageGraph>>;

export function coverDetails(graph: CoverageGraph, id: string): EntitlementCovers {
  const list = (links: Iterable<Link>, outgoing: boolean) =>
    [...links]
      .filter(({ from, to }) => (outgoing ? from : to).id === id)
      .map(({ from, to, source }) => {
        const position = outgoing ? to : from;
        return { id: Number(position.id), name: position.name, source };
      })
      .sort((a, b) => a.id - b.id);
  return {
    includes: list(graph.links.values(), true),
    includedIn: list(graph.links.values(), false),
    removed: list(graph.removed, true),
  };
}

export function isLinked(links: CoverageGraph["links"], from: string, to: string): boolean {
  return links.has(linkKey(from, to));
}

export function seesOthersAccess(
  settings: AdminSettings,
  viewer: Viewer,
  owners: readonly OwnerPerson[],
): boolean {
  return (
    settings.accessVisibility === "all" ||
    viewer.isAdmin ||
    (settings.accessVisibility === "owners_admins" &&
      owners.some((owner) => owner.id === viewer.personId))
  );
}

export async function loadCoveringGrants(
  db: CatalogDb,
  graph: CoverageGraph,
  targets: readonly CoverTarget[],
  recipientId: string,
  now: Date,
  settings: AdminSettings,
  viewer: Viewer,
) {
  const targetIds = new Set(targets.map(({ id }) => id));
  const incoming = [...graph.links.values()].filter(({ to }) => targetIds.has(to.id));
  const sources = [...new Map(incoming.map(({ from }) => [from.id, from])).values()];
  const all = new Map<string, Candidate[]>();
  const visible = new Map<string, Candidate[]>();
  if (sources.length === 0) return { all, visible };

  const showAll = String(viewer.personId) === recipientId || seesOthersAccess(settings, viewer, []);
  const [rows, owners] = await Promise.all([
    db
      .selectFrom("access_grant")
      .select(["entitlement_id", "expires_at", "level"])
      .where("person_id", "=", recipientId)
      .where(
        "entitlement_id",
        "in",
        sources.map(({ id }) => id),
      )
      .where("status", "=", "active")
      .where("valid_from", "<=", now)
      .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]))
      .execute(),
    !showAll && settings.accessVisibility === "owners_admins"
      ? ownersByEntitlement(db, sources)
      : undefined,
  ]);
  const grants = new Map(rows.map((row) => [row.entitlement_id, row]));
  for (const { from, to, source } of incoming) {
    const grant = grants.get(from.id);
    if (!grant) continue;
    const coverage: Coverage = {
      by: { id: Number(from.id), name: from.name },
      source,
      ...(grant.expires_at ? { until: grant.expires_at.toISOString() } : {}),
    };
    const candidate: Candidate = { coverage, expiresAt: grant.expires_at };
    if (source === "structure") {
      const ref = externalRefSchema.safeParse(from.external_ref);
      const level = grant.level ?? (ref.success ? ref.data.level : undefined);
      const levelIndex =
        level === undefined ? -1 : (graph.ladders.get(to.id)?.indexOf(level) ?? -1);
      if (level === undefined || levelIndex < 0) continue;
      coverage.level = level;
      candidate.levelIndex = levelIndex;
    }

    const candidates = all.get(to.id) ?? [];
    candidates.push(candidate);
    all.set(to.id, candidates);
    if (showAll || seesOthersAccess(settings, viewer, owners?.get(from.id) ?? [])) {
      const readable = visible.get(to.id) ?? [];
      readable.push(candidate);
      visible.set(to.id, readable);
    }
  }
  return { all, visible };
}

function byExpiry(a: Candidate, b: Candidate): number {
  if (a.expiresAt === null && b.expiresAt !== null) return -1;
  if (b.expiresAt === null && a.expiresAt !== null) return 1;
  return (
    (b.expiresAt?.getTime() ?? 0) - (a.expiresAt?.getTime() ?? 0) ||
    a.coverage.by.id - b.coverage.by.id
  );
}

export function bestCoverage(candidates: readonly Candidate[] = []): Coverage | undefined {
  return [...candidates].sort(
    (a, b) => (b.levelIndex ?? -1) - (a.levelIndex ?? -1) || byExpiry(a, b),
  )[0]?.coverage;
}

export function coversLevel(candidate: Candidate, level: string | null): boolean {
  return (
    candidate.coverage.level === level || (candidate.coverage.level === undefined && level === null)
  );
}

export function coversTerm(candidate: Candidate, until: Date | null): boolean {
  return candidate.expiresAt === null || (until !== null && candidate.expiresAt >= until);
}

export function isBelowInherited(
  graph: CoverageGraph,
  id: string,
  level: string | null,
  candidates: readonly Candidate[] = [],
): boolean {
  if (level === null) return false;
  const index = graph.ladders.get(id)?.indexOf(level) ?? -1;
  return (
    index >= 0 &&
    candidates.some(({ levelIndex }) => levelIndex !== undefined && levelIndex > index)
  );
}
