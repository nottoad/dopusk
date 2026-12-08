import {
  type ApprovalClass,
  approvalClassSchema,
  type CatalogItem,
  type CatalogLocation,
  type CatalogTerm,
  catalogLocationSchema,
  type OwnerPerson,
  type PersonKind,
  type PersonStatus,
  personKindSchema,
  personStatusSchema,
  type SystemSummaryRef,
} from "@dopusk/contract";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";

const DRAFT_STORAGE_PREFIX = "dopusk.requestDraft.v1:";
const DRAFT_CHANGED_EVENT = "dopusk:request-draft-changed";
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export interface DraftPerson {
  id: number;
  login: string;
  fullName: string;
  kind: PersonKind;
  status: PersonStatus;
  title?: string;
  team?: string;
}

type DraftDurationMode = "days" | "date" | "perpetual";

export interface DraftCatalogItem {
  entitlementId: number;
  name: string;
  code: string;
  location?: CatalogLocation;
  system: SystemSummaryRef;
  approvalClass: ApprovalClass;
  approvalsRequired: 1 | 2;
  owners: OwnerPerson[];
  term: CatalogTerm;
  durationMode: DraftDurationMode;
  durationDays?: number;
  requestedUntilDate?: string;
  level?: string;
}

export interface RequestDraft {
  recipientMode: "me" | "other";
  recipient: DraftPerson | null;
  items: DraftCatalogItem[];
  justification: string;
  updatedAt: number;
}

const draftPersonSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  fullName: z.string().min(1),
  kind: personKindSchema,
  status: personStatusSchema,
  title: z.string().optional(),
  team: z.string().optional(),
});

const draftItemSchema = z.object({
  entitlementId: z.number().int().positive(),
  name: z.string().min(1),
  code: z.string().min(1),
  location: catalogLocationSchema.optional(),
  system: z.object({
    code: z.string().min(1),
    name: z.string().min(1),
    mark: z.number().int().min(0).max(11),
    iconAt: z.string().optional(),
  }),
  approvalClass: approvalClassSchema,
  approvalsRequired: z.union([z.literal(1), z.literal(2)]),
  owners: z.array(
    z.object({
      id: z.number().int().positive(),
      login: z.string().min(1),
      fullName: z.string().min(1),
      inherited: z.boolean().optional(),
      direct: z.boolean().optional(),
    }),
  ),
  term: z.object({
    perpetual: z.boolean(),
    defaultDays: z.number().int().positive().optional(),
    maxDays: z.number().int().positive().optional(),
  }),
  durationMode: z.enum(["days", "date", "perpetual"]),
  durationDays: z.number().int().positive().optional(),
  requestedUntilDate: z.string().optional(),
  level: z.string().min(1).optional(),
});

const requestDraftSchema = z.object({
  recipientMode: z.enum(["me", "other"]),
  recipient: draftPersonSchema.nullable(),
  items: z.array(draftItemSchema),
  justification: z.string(),
  updatedAt: z.number().finite(),
});

function createEmptyDraft(now = Date.now()): RequestDraft {
  return {
    recipientMode: "me",
    recipient: null,
    items: [],
    justification: "",
    updatedAt: now,
  };
}

export function isItemPerpetual(term: CatalogTerm): boolean {
  return term.perpetual && term.maxDays === undefined;
}

function getDefaultDurationForTerm(term: CatalogTerm): {
  durationMode: DraftDurationMode;
  durationDays?: number;
} {
  if (isItemPerpetual(term)) {
    return { durationMode: "perpetual" };
  }
  const fallbackDays = term.defaultDays ?? (term.maxDays ? Math.min(90, term.maxDays) : 90);
  const clamped = term.maxDays ? Math.min(fallbackDays, term.maxDays) : fallbackDays;
  return {
    durationMode: "days",
    durationDays: clamped,
  };
}

export function catalogItemToDraftItem(item: CatalogItem): DraftCatalogItem {
  const duration = getDefaultDurationForTerm(item.term);
  return {
    entitlementId: item.id,
    name: item.name,
    code: item.code,
    ...(item.location ? { location: item.location } : {}),
    system: item.system,
    approvalClass: item.approvalClass,
    approvalsRequired: item.approvalsRequired,
    owners: item.owners,
    term: item.term,
    ...duration,
  };
}

export function toLocalIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addDaysLocal(base: Date, days: number): Date {
  const result = new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
  return result;
}

export function getTomorrowDateStr(now: Date = new Date()): string {
  return toLocalIsoDate(addDaysLocal(now, 1));
}

export function getMaxDateStr(
  maxDays: number | undefined,
  now: Date = new Date(),
): string | undefined {
  if (maxDays === undefined) return undefined;
  return toLocalIsoDate(addDaysLocal(now, maxDays));
}

function parseLocalIsoDate(dateStr: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(year, month - 1, day);
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
    return null;
  }
  return dt;
}

export function diffDaysFromToday(dateStr: string, now: Date = new Date()): number | null {
  const parsed = parseLocalIsoDate(dateStr);
  if (!parsed) return null;
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const targetUtc = Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
  return Math.round((targetUtc - todayUtc) / (24 * 60 * 60 * 1000));
}

export function resolveItemExpiryDateStr(
  item: Pick<DraftCatalogItem, "term" | "durationMode" | "durationDays" | "requestedUntilDate">,
  now: Date = new Date(),
): string | undefined {
  if (isItemPerpetual(item.term) || item.durationMode === "perpetual") {
    return undefined;
  }
  if (item.durationMode === "date") {
    return item.requestedUntilDate;
  }
  const days = item.durationDays ?? item.term.defaultDays ?? 90;
  return toLocalIsoDate(addDaysLocal(now, days));
}

export function dateStrToApiIso(dateStr: string): string {
  return `${dateStr}T23:59:59Z`;
}

function getDraftStorageKey(userId: number): string {
  return `${DRAFT_STORAGE_PREFIX}${userId}`;
}

function notifyDraftChanged(userId: number): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(DRAFT_CHANGED_EVENT, { detail: { userId } }));
}

function readRequestDraft(userId: number | undefined, now = Date.now()): RequestDraft {
  if (userId === undefined || typeof window === "undefined") {
    return createEmptyDraft(now);
  }
  const key = getDraftStorageKey(userId);
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) {
      return createEmptyDraft(now);
    }
    const parsedJson: unknown = JSON.parse(raw);
    const parsed = requestDraftSchema.safeParse(parsedJson);
    if (!parsed.success) {
      window.localStorage.removeItem(key);
      return createEmptyDraft(now);
    }
    if (now - parsed.data.updatedAt > THIRTY_DAYS_MS) {
      window.localStorage.removeItem(key);
      return createEmptyDraft(now);
    }
    return parsed.data;
  } catch {
    return createEmptyDraft(now);
  }
}

export function writeRequestDraft(userId: number, draft: RequestDraft): void {
  if (typeof window === "undefined") return;
  const key = getDraftStorageKey(userId);
  const nextDraft: RequestDraft = {
    ...draft,
    updatedAt: Date.now(),
  };
  try {
    const hasContent =
      nextDraft.items.length > 0 ||
      nextDraft.recipient !== null ||
      nextDraft.recipientMode === "other" ||
      nextDraft.justification.trim().length > 0;
    if (!hasContent) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(nextDraft));
    }
  } catch {
    // Ignore storage quota or security errors in restricted contexts.
  }
  notifyDraftChanged(userId);
}

function clearRequestDraft(userId: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(getDraftStorageKey(userId));
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  notifyDraftChanged(userId);
}

export function useRequestDraft(userId: number | undefined) {
  const [draft, setDraftState] = useState<RequestDraft>(() => readRequestDraft(userId));

  useEffect(() => {
    setDraftState(readRequestDraft(userId));
  }, [userId]);

  useEffect(() => {
    if (userId === undefined || typeof window === "undefined") return;

    const handleCustom = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: number }>).detail;
      if (!detail || detail.userId === userId) {
        setDraftState(readRequestDraft(userId));
      }
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === getDraftStorageKey(userId)) {
        setDraftState(readRequestDraft(userId));
      }
    };

    window.addEventListener(DRAFT_CHANGED_EVENT, handleCustom);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(DRAFT_CHANGED_EVENT, handleCustom);
      window.removeEventListener("storage", handleStorage);
    };
  }, [userId]);

  const updateDraft = useCallback(
    (updater: (prev: RequestDraft) => RequestDraft) => {
      if (userId === undefined) return;
      const latest = readRequestDraft(userId);
      const next = updater(latest);
      setDraftState({ ...next, updatedAt: Date.now() });
      writeRequestDraft(userId, next);
    },
    [userId],
  );

  const clearDraft = useCallback(() => {
    if (userId === undefined) return;
    setDraftState(createEmptyDraft());
    clearRequestDraft(userId);
  }, [userId]);

  return { draft, updateDraft, clearDraft };
}

export function useRequestDraftCount(userId: number | undefined): number {
  const { draft } = useRequestDraft(userId);
  return draft.items.length;
}
