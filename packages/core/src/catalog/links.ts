import {
  type AdminEntitlementDetail,
  autoLinkFromSchema,
  autoLinkMissingSchema,
  type LinkMode,
  linkModeSchema,
  parseResourceLink,
  type ResourceLink,
} from "@dopusk/contract";
import type { Entitlement, Json, JsonObject } from "@dopusk/db";
import type { Selectable } from "kysely";
import { AppError } from "../errors";

type LinkRow = Pick<Selectable<Entitlement>, "link_mode" | "link">;
type AdminLinkFields = Pick<
  AdminEntitlementDetail,
  "linkMode" | "link" | "autoLink" | "autoLinkMissing" | "linkCandidates"
>;

export function linkForWrite(linkMode: LinkMode, value: string | null): LinkRow {
  const url = value === null ? undefined : parseResourceLink(value);
  if (value !== null && !url) {
    throw new AppError("validation", "Invalid resource link", {
      issues: [{ path: "link", message: "invalid_link" }],
    });
  }
  if (linkMode !== "manual") return { link_mode: linkMode, link: null };
  if (!url) {
    throw new AppError("validation", "A manual resource link is required", {
      issues: [{ path: "link", message: "link_required" }],
    });
  }
  return { link_mode: linkMode, link: url.href };
}

function objectAttrs(value: Json | undefined): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}

function snapshotUrl(value: Json | undefined): string | undefined {
  const url = typeof value === "string" ? parseResourceLink(value) : undefined;
  if (!url) return undefined;
  const host = url.hostname.replace(/\.$/, "");
  if (
    /(^|\.)localhost$/.test(host) ||
    /^(127\.|169\.254\.|0\.0\.0\.0$)/.test(host) ||
    /^\[(::1?\]|fe[89ab]|::ffff:(7f[\da-f]{2}:|a9fe:|0:0\]))/.test(host)
  ) {
    return undefined;
  }
  return url.href;
}

export function resolveLink(row: LinkRow, snapshot: Json | undefined): ResourceLink | undefined {
  switch (row.link_mode) {
    case "manual": {
      const url = row.link === null ? undefined : parseResourceLink(row.link);
      return url ? { url: url.href, source: "manual" } : undefined;
    }
    case "auto": {
      const attrs = objectAttrs(snapshot);
      const url = snapshotUrl(attrs?.webUrl);
      if (!url) return undefined;
      const label = attrs?.webUrlLabel;
      return { url, source: "snapshot", ...(typeof label === "string" && label ? { label } : {}) };
    }
    default:
      return undefined;
  }
}

export function adminLinkFields(row: LinkRow, snapshot: Json | undefined): AdminLinkFields {
  const linkMode = linkModeSchema.parse(row.link_mode);
  const link = linkMode === "manual" ? resolveLink(row, undefined)?.url : undefined;
  const attrs = objectAttrs(snapshot);
  const url = snapshotUrl(attrs?.webUrl);
  const from = autoLinkFromSchema.safeParse(attrs?.webUrlFrom).data;
  const missing = autoLinkMissingSchema.safeParse(attrs?.webUrlMissing).data;
  const linkCandidates = Array.isArray(attrs?.webUrlCandidates)
    ? attrs.webUrlCandidates.slice(0, 5).flatMap((value) => {
        const candidate = objectAttrs(value);
        const url = snapshotUrl(candidate?.url);
        const client = candidate?.client;
        return url && typeof client === "string" && client ? [{ url, client }] : [];
      })
    : [];
  return {
    linkMode,
    ...(link ? { link } : {}),
    ...(url
      ? { autoLink: { url, source: "snapshot", ...(from ? { from } : {}) } }
      : { autoLinkMissing: snapshot == null ? "no_snapshot" : (missing ?? "no_url") }),
    ...(linkCandidates.length > 0 ? { linkCandidates } : {}),
  };
}
