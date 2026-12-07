import type { EffectiveSettingsResponse, MeResponse } from "@dopusk/contract";

export type EntityTarget =
  | { kind: "person"; id?: number; canOpenCard?: boolean }
  | { kind: "resource"; id?: number; admin?: boolean }
  | { kind: "system"; code?: string }
  | { kind: "request"; id?: number; isParticipant?: boolean };

export interface EntityLinkViewer {
  me?: Pick<MeResponse, "role"> & { person: Pick<MeResponse["person"], "id"> };
  settings?: Pick<EffectiveSettingsResponse, "accessVisibility" | "requestVisibility">;
}

export interface EntityLinkContext extends EntityLinkViewer {
  currentPathname: string;
}

export function canLinkToEntity(
  target: EntityTarget,
  { me, settings, currentPathname }: EntityLinkContext,
): string | null {
  if (!me) return null;

  const isAdmin = me.role === "admin";
  let href: string;
  if (target.kind === "system") {
    const code = target.code;
    if (!isAdmin || !code?.trim() || code === "." || code === "..") return null;
    href = `/systems/${encodeURIComponent(code)}`;
  } else {
    const id = target.id;
    if (id === undefined || !Number.isSafeInteger(id) || id <= 0) return null;
    switch (target.kind) {
      case "person": {
        const isPublic =
          settings?.accessVisibility === "all" && settings.requestVisibility === "all";
        if (!isAdmin && id !== me.person.id && !isPublic && !target.canOpenCard) return null;
        href = `/people/${id}`;
        break;
      }
      case "resource":
        if (target.admin && !isAdmin) return null;
        href = `${target.admin ? "/admin/catalog" : "/catalog"}/${id}`;
        break;
      case "request":
        if (!isAdmin && !target.isParticipant && settings?.requestVisibility !== "all") {
          return null;
        }
        href = `/requests/${id}`;
        break;
    }
  }

  return currentPathname.replace(/\/$/, "") === href ? null : href;
}
