import type { CatalogItem, PersonKind } from "@dopusk/contract";
import { selectPlural } from "@dopusk/i18n";
import {
  Button,
  EmptyState,
  PageHead,
  Panel,
  PanelBody,
  PanelHeader,
  PillGroup,
  SkeletonRows,
  TextAreaField,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSystemsQueryOptions,
  createOnboardingMutationOptions,
  effectiveSettingsQueryOptions,
  meQueryOptions,
  onboardingCheckQueryOptions,
  peopleKeys,
  refreshSystemSnapshotMutationOptions,
  requestKeys,
  systemKeys,
} from "../../services";
import { CatalogSidePanel } from "../catalog/CatalogSidePanel";
import { CatalogView } from "../catalog/CatalogView";
import {
  catalogItemToDraftItem,
  type DraftCatalogItem,
  dateStrToApiIso,
  isItemPerpetual,
  resolveItemExpiryDateStr,
} from "../catalog/draftStore";
import { useDraftReconcile } from "../catalog/useDraftReconcile";
import {
  RequestDurationsPanel,
  validateDraftItemDurations,
} from "../request-form/RequestStep2View";
import { BlockErrorState, NoAccessState } from "../shell/StateScreens";
import { SnapshotData } from "../snapshot/SnapshotData";
import { useJobPoll } from "../tasks/useJobPoll";

export interface OnboardingViewProps {
  catalogPanelOpen: boolean;
  onCatalogPanelChange: (open: boolean) => void;
  onCreated: (requestId: number) => void;
}

type OnboardingPersonKind = Extract<PersonKind, "employee" | "guest">;

interface OnboardingFormValues {
  fullName: string;
  login: string;
  email: string;
  kind: OnboardingPersonKind;
  justification: string;
}

interface OnboardingDraft {
  values: OnboardingFormValues;
  items: DraftCatalogItem[];
}

type LastLoadedCatalog = ReadonlyMap<number, CatalogItem> | null;

const ONBOARDING_DRAFT_PREFIX = "dopusk.onboardingDraft.v1:";
const LOGIN_FORMAT_RE = /^[a-z0-9](?:[a-z0-9.]*[a-z0-9])?$/i;
// A 409 names the busy field by `details.reason`; the form shows its own text with a suggestion.
type TakenField = "login" | "email";

function getTakenField(reason: string | undefined): TakenField | null {
  if (reason === "login_taken") return "login";
  if (reason === "email_taken") return "email";
  return null;
}

function isLoginFormatValid(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !trimmed.includes("..") && LOGIN_FORMAT_RE.test(trimmed);
}

function isEmailFormatValid(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && z.email().safeParse(trimmed).success;
}

function suggestAlternativeLogin(login: string): string {
  const base = login.trim();
  const match = /^(.*?)(\d+)$/.exec(base);
  if (match?.[1] && match[2]) {
    return `${match[1]}${Number(match[2]) + 1}`;
  }
  return `${base}2`;
}

function normalizeIsoTimestamp(value: string | Date | null | undefined): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  return null;
}

function readOnboardingDraft(userId: number | undefined): OnboardingDraft | null {
  if (userId === undefined || typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(`${ONBOARDING_DRAFT_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OnboardingDraft>;
    if (!parsed || typeof parsed !== "object" || !parsed.values) return null;
    return {
      values: {
        fullName: typeof parsed.values.fullName === "string" ? parsed.values.fullName : "",
        login: typeof parsed.values.login === "string" ? parsed.values.login : "",
        email: typeof parsed.values.email === "string" ? parsed.values.email : "",
        kind: parsed.values.kind === "guest" ? "guest" : "employee",
        justification:
          typeof parsed.values.justification === "string" ? parsed.values.justification : "",
      },
      items: Array.isArray(parsed.items) ? parsed.items : [],
    };
  } catch {
    return null;
  }
}

function writeOnboardingDraft(userId: number | undefined, draft: OnboardingDraft): void {
  if (userId === undefined || typeof window === "undefined") return;
  try {
    const hasContent =
      draft.values.fullName.length > 0 ||
      draft.values.login.length > 0 ||
      draft.values.email.length > 0 ||
      draft.values.kind !== "employee" ||
      draft.values.justification.length > 0 ||
      draft.items.length > 0;
    const key = `${ONBOARDING_DRAFT_PREFIX}${userId}`;
    if (!hasContent) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, JSON.stringify(draft));
    }
  } catch {
    // Ignore storage quota or security errors in restricted contexts.
  }
}

function clearOnboardingDraft(userId: number | undefined): void {
  if (userId === undefined || typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(`${ONBOARDING_DRAFT_PREFIX}${userId}`);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

const DEFAULT_FORM_VALUES: OnboardingFormValues = {
  fullName: "",
  login: "",
  email: "",
  kind: "employee",
  justification: "",
};

export function OnboardingView({
  catalogPanelOpen,
  onCatalogPanelChange,
  onCreated,
}: OnboardingViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const meQuery = useQuery(meQueryOptions());
  const settingsQuery = useQuery(effectiveSettingsQueryOptions());
  const me = meQuery.data;
  const isAdmin = me?.role === "admin";
  const effectiveSettings = settingsQuery.data;

  const systemsQuery = useQuery({
    ...adminSystemsQueryOptions(),
    enabled: Boolean(isAdmin),
  });
  const identitySystem = useMemo(() => {
    const systems = systemsQuery.data?.items ?? [];
    return systems.find((s) => s.type === "keycloak") ?? systems[0];
  }, [systemsQuery.data?.items]);
  const identitySystemCode = identitySystem?.code ?? "keycloak";

  const hydratedUserIdRef = useRef<number | undefined>(undefined);
  const [selectedItems, setSelectedItems] = useState<DraftCatalogItem[]>([]);
  const [itemErrors, setItemErrors] = useState<Record<number, string>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [serverFieldErrors, setServerFieldErrors] = useState<Record<string, string>>({});
  const [serverTakenField, setServerTakenField] = useState<TakenField | null>(null);
  const [submitBannerError, setSubmitBannerError] = useState<string | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);

  const [loginInput, setLoginInput] = useState("");
  const [emailInput, setEmailInput] = useState("");
  const [debouncedLogin, setDebouncedLogin] = useState("");
  const [debouncedEmail, setDebouncedEmail] = useState("");

  useEffect(() => {
    const trimmed = loginInput.trim();
    if (!isLoginFormatValid(trimmed)) {
      setDebouncedLogin("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedLogin(trimmed);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [loginInput]);

  useEffect(() => {
    const trimmed = emailInput.trim();
    if (!isEmailFormatValid(trimmed)) {
      setDebouncedEmail("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedEmail(trimmed);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [emailInput]);

  const baseCheckQuery = useQuery({
    ...onboardingCheckQueryOptions({}),
    enabled: Boolean(isAdmin),
  });

  const loginCheckQuery = useQuery({
    ...onboardingCheckQueryOptions({ login: debouncedLogin }),
    enabled: Boolean(isAdmin && debouncedLogin.length > 0),
  });

  const emailCheckQuery = useQuery({
    ...onboardingCheckQueryOptions({ email: debouncedEmail }),
    enabled: Boolean(isAdmin && debouncedEmail.length > 0),
  });

  const refreshMutation = useMutation(refreshSystemSnapshotMutationOptions());
  const refreshPoll = useJobPoll({
    invalidateQueryKeys: [systemKeys.adminList, peopleKeys.all],
    onSuccess: () => {
      toast.showSuccess(t("onboarding.toastSnapshotRefreshed"));
    },
  });

  const createMutation = useMutation(createOnboardingMutationOptions());

  // A draft or a stale catalog can still hold an item that was retired or closed since.
  // The last fully loaded catalog decides until the next one is fully loaded.
  const { catalogItemsById, catalogLoaded } = useDraftReconcile(
    undefined,
    Boolean(me) && selectedItems.length > 0,
  );
  const [lastLoadedCatalogItemsById, setLastLoadedCatalogItemsById] =
    useState<LastLoadedCatalog>(null);
  if (catalogLoaded && lastLoadedCatalogItemsById !== catalogItemsById) {
    setLastLoadedCatalogItemsById(catalogItemsById);
  }
  const excludedIds = useMemo(
    () =>
      new Set(
        selectedItems
          .filter(
            (item) =>
              lastLoadedCatalogItemsById !== null &&
              !lastLoadedCatalogItemsById.has(item.entitlementId),
          )
          .map((item) => item.entitlementId),
      ),
    [selectedItems, lastLoadedCatalogItemsById],
  );
  const sendableItems = useMemo(
    () => selectedItems.filter((item) => !excludedIds.has(item.entitlementId)),
    [selectedItems, excludedIds],
  );

  const validateField = (name: keyof OnboardingFormValues, value: string): string | undefined => {
    const trimmed = value.trim();
    switch (name) {
      case "fullName":
        return trimmed.length === 0 ? t("onboarding.errFullNameRequired") : undefined;
      case "login":
        if (trimmed.length === 0) return t("onboarding.errLoginRequired");
        if (!isLoginFormatValid(trimmed)) return t("onboarding.errLoginFormat");
        return undefined;
      case "email":
        if (trimmed.length === 0) return t("onboarding.errEmailRequired");
        if (!isEmailFormatValid(trimmed)) return t("onboarding.errEmailFormat");
        return undefined;
      case "justification":
        if (trimmed.length === 0) return t("requestForm.errJustificationRequired");
        if (trimmed.length < 10) return t("requestForm.errJustificationMin");
        return undefined;
      case "kind":
        return undefined;
    }
  };

  const loginAvailabilityError = useMemo(() => {
    if (!debouncedLogin || debouncedLogin !== loginInput.trim()) return undefined;
    const data = loginCheckQuery.data;
    if (!data) return undefined;
    const suggestion = suggestAlternativeLogin(debouncedLogin);
    if (data.takenInSnapshot) {
      return t("onboarding.loginTakenSnapshot", { login: debouncedLogin, suggestion });
    }
    if (data.takenInDopusk) {
      return t("onboarding.loginTakenDopusk", { login: debouncedLogin, suggestion });
    }
    return undefined;
  }, [debouncedLogin, loginCheckQuery.data, loginInput, t]);

  const emailAvailabilityError = useMemo(() => {
    if (!debouncedEmail || debouncedEmail !== emailInput.trim()) return undefined;
    const data = emailCheckQuery.data;
    if (!data) return undefined;
    if (data.takenInSnapshot) {
      return t("onboarding.emailTakenSnapshot", { email: debouncedEmail });
    }
    if (data.takenInDopusk) {
      return t("onboarding.emailTakenDopusk", { email: debouncedEmail });
    }
    return undefined;
  }, [debouncedEmail, emailCheckQuery.data, emailInput, t]);

  const form = useForm({
    defaultValues: DEFAULT_FORM_VALUES,
    onSubmit: async ({ value }) => {
      setSubmitAttempted(true);
      setSubmitBannerError(null);
      setServerFieldErrors({});
      setServerTakenField(null);

      const nextFieldErrors: Record<string, string> = {};
      for (const fieldName of ["fullName", "login", "email", "justification"] as const) {
        const err = validateField(fieldName, value[fieldName]);
        if (err) nextFieldErrors[fieldName] = err;
      }
      if (!nextFieldErrors.login && loginAvailabilityError) {
        nextFieldErrors.login = loginAvailabilityError;
      }
      if (!nextFieldErrors.email && emailAvailabilityError) {
        nextFieldErrors.email = emailAvailabilityError;
      }

      const nextItemErrors = validateDraftItemDurations(sendableItems, locale, t);
      setFieldErrors(nextFieldErrors);
      setItemErrors(nextItemErrors);

      const firstFieldKey = Object.keys(nextFieldErrors)[0];
      const firstItemKey = Object.keys(nextItemErrors)[0];
      if (firstFieldKey || firstItemKey || sendableItems.length === 0) {
        if (firstFieldKey) {
          document.getElementById(`onboarding-${firstFieldKey}`)?.focus();
        } else if (firstItemKey) {
          document.getElementById(`item-duration-${firstItemKey}`)?.focus();
        }
        return;
      }

      const payloadItems = sendableItems.map((item) => {
        if (isItemPerpetual(item.term) || item.durationMode === "perpetual") {
          return { entitlementId: item.entitlementId, perpetual: true };
        }
        const dateStr = resolveItemExpiryDateStr(item);
        return {
          entitlementId: item.entitlementId,
          perpetual: false,
          requestedUntil: dateStr ? dateStrToApiIso(dateStr) : undefined,
        };
      });

      createMutation.mutate(
        {
          login: value.login.trim(),
          fullName: value.fullName.trim(),
          email: value.email.trim(),
          kind: value.kind,
          justification: value.justification.trim(),
          items: payloadItems,
        },
        {
          onSuccess: (created) => {
            clearOnboardingDraft(me?.person.id);
            void queryClient.invalidateQueries({ queryKey: requestKeys.all });
            void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
            toast.showSuccess(t("requestForm.toastSent", { id: created.id }), {
              label: t("common.open"),
              onClick: () => onCreated(created.id),
            });
            onCreated(created.id);
          },
          onError: (err) => {
            if (err instanceof ApiError) {
              const display = getErrorDisplay(err, locale);
              const takenField = getTakenField(err.reason);
              const nextServerFields: Record<string, string> = {};
              const nextServerItems: Record<number, string> = {};

              for (const [path, message] of Object.entries(display.fieldErrors)) {
                if (path === takenField) continue;
                const itemMatch = /^items\.(\d+)(?:\.|$)/.exec(path);
                if (itemMatch?.[1] !== undefined) {
                  const target = sendableItems[Number(itemMatch[1])];
                  if (target) {
                    nextServerItems[target.entitlementId] = message;
                  }
                } else {
                  nextServerFields[path] = message;
                }
              }

              if (takenField === "login") {
                nextServerFields.login = t("onboarding.loginTaken", {
                  login: value.login.trim(),
                  suggestion: suggestAlternativeLogin(value.login),
                });
              }
              if (takenField === "email") {
                nextServerFields.email = t("onboarding.emailTaken", {
                  email: value.email.trim(),
                });
              }

              setServerFieldErrors(nextServerFields);
              setServerTakenField(takenField);
              if (Object.keys(nextServerItems).length > 0) {
                setItemErrors((prev) => ({ ...prev, ...nextServerItems }));
              }

              const firstServerField = Object.keys(nextServerFields)[0];
              if (firstServerField) {
                document.getElementById(`onboarding-${firstServerField}`)?.focus();
              } else if (Object.keys(nextServerItems).length > 0) {
                const itemKey = Object.keys(nextServerItems)[0];
                document.getElementById(`item-duration-${itemKey}`)?.focus();
              } else {
                setSubmitBannerError(display.description);
              }
              return;
            }
            setSubmitBannerError(t("requestForm.submitErrorNetwork"));
          },
        },
      );
    },
  });

  // Hydrate draft once user identity loads
  useEffect(() => {
    if (!me || hydratedUserIdRef.current === me.person.id) return;
    hydratedUserIdRef.current = me.person.id;
    const saved = readOnboardingDraft(me.person.id);
    if (!saved) return;
    form.setFieldValue("fullName", saved.values.fullName);
    form.setFieldValue("login", saved.values.login);
    form.setFieldValue("email", saved.values.email);
    form.setFieldValue("kind", saved.values.kind);
    form.setFieldValue("justification", saved.values.justification);
    setLoginInput(saved.values.login);
    setEmailInput(saved.values.email);
    setSelectedItems(saved.items);
  }, [me, form]);

  const persistDraft = (nextValues: OnboardingFormValues, nextItems: DraftCatalogItem[]) => {
    if (!me) return;
    writeOnboardingDraft(me.person.id, { values: nextValues, items: nextItems });
  };

  const selectedIdsSet = useMemo(
    () => new Set(selectedItems.map((item) => item.entitlementId)),
    [selectedItems],
  );

  const handleToggleCatalogItem = (item: CatalogItem) => {
    setSelectedItems((prev) => {
      const exists = prev.some((entry) => entry.entitlementId === item.id);
      const next = exists
        ? prev.filter((entry) => entry.entitlementId !== item.id)
        : [...prev, catalogItemToDraftItem(item)];
      persistDraft(form.state.values, next);
      return next;
    });
    setItemErrors((prev) => {
      if (prev[item.id] === undefined) return prev;
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
  };

  const handleRemoveItem = (entitlementId: number) => {
    setSelectedItems((prev) => {
      const next = prev.filter((entry) => entry.entitlementId !== entitlementId);
      persistDraft(form.state.values, next);
      return next;
    });
    setItemErrors((prev) => {
      if (prev[entitlementId] === undefined) return prev;
      const next = { ...prev };
      delete next[entitlementId];
      return next;
    });
  };

  const handleUpdateDuration = (
    entitlementId: number,
    patch: Partial<Pick<DraftCatalogItem, "durationMode" | "durationDays" | "requestedUntilDate">>,
  ) => {
    let updatedItem: DraftCatalogItem | undefined;
    setSelectedItems((prev) => {
      const next = prev.map((item) => {
        if (item.entitlementId !== entitlementId) return item;
        updatedItem = { ...item, ...patch };
        return updatedItem;
      });
      persistDraft(form.state.values, next);
      return next;
    });
    if (updatedItem && (submitAttempted || itemErrors[entitlementId] !== undefined)) {
      const nextErr = validateDraftItemDurations([updatedItem], locale, t)[entitlementId];
      setItemErrors((prev) => {
        const next = { ...prev };
        if (nextErr) {
          next[entitlementId] = nextErr;
        } else {
          delete next[entitlementId];
        }
        return next;
      });
    }
  };

  const handleApplyToAll = (sourceItem: DraftCatalogItem) => {
    const patchItem = (item: DraftCatalogItem): DraftCatalogItem => {
      if (isItemPerpetual(item.term)) return item;
      if (sourceItem.durationMode === "date") {
        return {
          ...item,
          durationMode: "date",
          requestedUntilDate: sourceItem.requestedUntilDate,
        };
      }
      const desiredDays = sourceItem.durationDays ?? 90;
      const clamped =
        item.term.maxDays !== undefined ? Math.min(desiredDays, item.term.maxDays) : desiredDays;
      return {
        ...item,
        durationMode: "days",
        durationDays: clamped,
      };
    };

    let nextItemsSnapshot: DraftCatalogItem[] = [];
    setSelectedItems((prev) => {
      nextItemsSnapshot = prev.map(patchItem);
      persistDraft(form.state.values, nextItemsSnapshot);
      return nextItemsSnapshot;
    });

    if (submitAttempted || Object.keys(itemErrors).length > 0) {
      const nextErrors = validateDraftItemDurations(
        nextItemsSnapshot.filter((item) => !excludedIds.has(item.entitlementId)),
        locale,
        t,
      );
      if (submitAttempted) {
        setItemErrors(nextErrors);
      } else {
        setItemErrors((prev) => {
          const next: Record<number, string> = {};
          for (const idStr of Object.keys(prev)) {
            const id = Number(idStr);
            if (nextErrors[id] !== undefined) {
              next[id] = nextErrors[id];
            }
          }
          return next;
        });
      }
    }
  };

  const handleRefreshSnapshot = () => {
    refreshMutation.mutate(identitySystemCode, {
      onSuccess: (accepted) => {
        refreshPoll.start(accepted.taskId);
      },
      onError: (err) => {
        setSubmitBannerError(getErrorDisplay(err, locale).description);
      },
    });
  };

  if (meQuery.isLoading) {
    return (
      <div className="stack">
        <PageHead title={t("onboarding.title")} lead={t("onboarding.lead")} />
        <Panel>
          <SkeletonRows rows={4} />
        </Panel>
      </div>
    );
  }

  if (meQuery.isError && !me) {
    return (
      <div className="stack">
        <PageHead title={t("onboarding.title")} lead={t("onboarding.lead")} />
        <Panel>
          <BlockErrorState
            description={getErrorDisplay(meQuery.error, locale).description}
            onRetry={() => void meQuery.refetch()}
          />
        </Panel>
      </div>
    );
  }

  if (me && me.role !== "admin") {
    return <NoAccessState requiredAccess="admin" />;
  }

  const effectiveLoginError =
    serverFieldErrors.login ?? fieldErrors.login ?? loginAvailabilityError;
  const effectiveEmailError =
    serverFieldErrors.email ?? fieldErrors.email ?? emailAvailabilityError;
  const effectiveFullNameError = serverFieldErrors.fullName ?? fieldErrors.fullName;
  const effectiveJustificationError = serverFieldErrors.justification ?? fieldErrors.justification;

  const isLoginTakenError = Boolean(loginAvailabilityError || serverTakenField === "login");

  const errorSummaryLinks: Array<{ targetId: string; message: string }> = [];
  if (effectiveFullNameError) {
    errorSummaryLinks.push({ targetId: "onboarding-fullName", message: effectiveFullNameError });
  }
  if (effectiveLoginError) {
    errorSummaryLinks.push({ targetId: "onboarding-login", message: effectiveLoginError });
  }
  if (effectiveEmailError) {
    errorSummaryLinks.push({ targetId: "onboarding-email", message: effectiveEmailError });
  }
  if (effectiveJustificationError) {
    errorSummaryLinks.push({
      targetId: "onboarding-justification",
      message: effectiveJustificationError,
    });
  }
  for (const [id, message] of Object.entries(itemErrors)) {
    // An excluded row shows no error, so a link to it would lead nowhere.
    if (!excludedIds.has(Number(id))) {
      errorSummaryLinks.push({ targetId: `item-duration-${id}`, message });
    }
  }

  const showErrorBanner =
    Boolean(submitBannerError) || (submitAttempted && errorSummaryLinks.length > 0);

  const latestCheckData =
    (debouncedLogin ? loginCheckQuery.data : undefined) ??
    (debouncedEmail ? emailCheckQuery.data : undefined) ??
    baseCheckQuery.data;
  const snapshotAt =
    normalizeIsoTimestamp(latestCheckData?.snapshotAt) ??
    normalizeIsoTimestamp(identitySystem?.snapshotAt);
  const snapshotMissing =
    latestCheckData !== undefined
      ? latestCheckData.snapshotMissing
      : Boolean(identitySystem?.snapshotMissing);

  const selectedCountLabel = selectPlural(sendableItems.length, locale, {
    one: `${sendableItems.length}\u00a0${t("catalog.summaryUnitOne")}`,
    few: `${sendableItems.length}\u00a0${t("catalog.summaryUnitFew")}`,
    other: `${sendableItems.length}\u00a0${t("catalog.summaryUnitOther")}`,
  });

  const loginFormatValid = isLoginFormatValid(loginInput);
  const loginHintText =
    loginFormatValid && debouncedLogin === loginInput.trim() && loginCheckQuery.isFetching
      ? t("onboarding.checkingAvailability")
      : loginFormatValid &&
          debouncedLogin === loginInput.trim() &&
          loginCheckQuery.data &&
          !loginCheckQuery.data.takenInDopusk &&
          !loginCheckQuery.data.takenInSnapshot
        ? loginCheckQuery.data.snapshotMissing
          ? t("onboarding.loginAvailableDopuskOnly")
          : t("onboarding.loginAvailable")
        : t("onboarding.loginHint");

  return (
    <div className="form-stack">
      <PageHead title={t("onboarding.title")} lead={t("onboarding.lead")} />

      <div className="fcols">
        <form
          className="stack"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void form.handleSubmit();
          }}
        >
          {showErrorBanner ? (
            <div className="ban err" role="alert">
              <div className="col gap-ui-4">
                <span className="b">
                  {submitBannerError ??
                    (isLoginTakenError
                      ? t("onboarding.errSummaryLoginTaken")
                      : t("requestForm.errorSummaryTitle"))}
                </span>
                {errorSummaryLinks.map((err) => (
                  <a
                    key={err.targetId}
                    href={`#${err.targetId}`}
                    className="sm"
                    onClick={(ev) => {
                      ev.preventDefault();
                      document.getElementById(err.targetId)?.focus();
                    }}
                  >
                    {err.targetId === "onboarding-login" && isLoginTakenError
                      ? `${err.message} · ${t("onboarding.errSummaryGoToField")}`
                      : err.message}
                  </a>
                ))}
              </div>
            </div>
          ) : null}

          <Panel>
            <PanelHeader title={t("onboarding.personSectionTitle")} />
            <PanelBody pad>
              <div className="col gap-ui-16">
                <form.Field name="fullName">
                  {(field) => (
                    <TextField
                      id="onboarding-fullName"
                      label={t("onboarding.fullNameLabel")}
                      placeholder={t("onboarding.fullNamePlaceholder")}
                      value={field.state.value}
                      error={effectiveFullNameError}
                      onBlur={() => {
                        field.handleBlur();
                        const err = validateField("fullName", field.state.value);
                        setFieldErrors((prev) => {
                          const next = { ...prev };
                          if (err) next.fullName = err;
                          else delete next.fullName;
                          return next;
                        });
                      }}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        field.handleChange(nextVal);
                        setServerFieldErrors((prev) => {
                          if (!prev.fullName) return prev;
                          const next = { ...prev };
                          delete next.fullName;
                          return next;
                        });
                        if (submitAttempted || fieldErrors.fullName !== undefined) {
                          const err = validateField("fullName", nextVal);
                          setFieldErrors((prev) => {
                            const next = { ...prev };
                            if (err) next.fullName = err;
                            else delete next.fullName;
                            return next;
                          });
                        }
                        persistDraft({ ...form.state.values, fullName: nextVal }, selectedItems);
                      }}
                    />
                  )}
                </form.Field>

                <div className="col gap-ui-8">
                  <form.Field name="login">
                    {(field) => (
                      <TextField
                        id="onboarding-login"
                        label={t("onboarding.loginLabel")}
                        placeholder={t("onboarding.loginPlaceholder")}
                        hint={loginHintText}
                        value={field.state.value}
                        error={effectiveLoginError}
                        onBlur={() => {
                          field.handleBlur();
                          const err = validateField("login", field.state.value);
                          setFieldErrors((prev) => {
                            const next = { ...prev };
                            if (err) next.login = err;
                            else delete next.login;
                            return next;
                          });
                        }}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          field.handleChange(nextVal);
                          setLoginInput(nextVal);
                          setServerFieldErrors((prev) => {
                            if (!prev.login) return prev;
                            const next = { ...prev };
                            delete next.login;
                            return next;
                          });
                          setServerTakenField((prev) => (prev === "login" ? null : prev));
                          if (submitAttempted || fieldErrors.login !== undefined) {
                            const err = validateField("login", nextVal);
                            setFieldErrors((prev) => {
                              const next = { ...prev };
                              if (err) next.login = err;
                              else delete next.login;
                              return next;
                            });
                          }
                          persistDraft({ ...form.state.values, login: nextVal }, selectedItems);
                        }}
                      />
                    )}
                  </form.Field>

                  <SnapshotData
                    snapshotAt={snapshotAt}
                    snapshotMissing={snapshotMissing}
                    isRefreshing={refreshMutation.isPending || refreshPoll.isPolling}
                    errorCode={refreshPoll.errorCode}
                    refreshAriaLabel={t("onboarding.snapshotRefreshAria")}
                    onRefresh={handleRefreshSnapshot}
                  />
                </div>

                <form.Field name="email">
                  {(field) => (
                    <TextField
                      id="onboarding-email"
                      type="email"
                      label={t("onboarding.emailLabel")}
                      placeholder={t("onboarding.emailPlaceholder")}
                      hint={t("onboarding.emailHint")}
                      value={field.state.value}
                      error={effectiveEmailError}
                      onBlur={() => {
                        field.handleBlur();
                        const err = validateField("email", field.state.value);
                        setFieldErrors((prev) => {
                          const next = { ...prev };
                          if (err) next.email = err;
                          else delete next.email;
                          return next;
                        });
                      }}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        field.handleChange(nextVal);
                        setEmailInput(nextVal);
                        setServerFieldErrors((prev) => {
                          if (!prev.email) return prev;
                          const next = { ...prev };
                          delete next.email;
                          return next;
                        });
                        setServerTakenField((prev) => (prev === "email" ? null : prev));
                        if (submitAttempted || fieldErrors.email !== undefined) {
                          const err = validateField("email", nextVal);
                          setFieldErrors((prev) => {
                            const next = { ...prev };
                            if (err) next.email = err;
                            else delete next.email;
                            return next;
                          });
                        }
                        persistDraft({ ...form.state.values, email: nextVal }, selectedItems);
                      }}
                    />
                  )}
                </form.Field>

                <form.Field name="kind">
                  {(field) => (
                    <div className="col gap-ui-4">
                      <span className="lab">{t("onboarding.kindLabel")}</span>
                      <PillGroup
                        label={t("onboarding.kindLabel")}
                        value={field.state.value}
                        onValueChange={(nextKind) => {
                          field.handleChange(nextKind);
                          persistDraft({ ...form.state.values, kind: nextKind }, selectedItems);
                        }}
                        options={[
                          { value: "employee", label: t("onboarding.kindEmployee") },
                          { value: "guest", label: t("onboarding.kindGuest") },
                        ]}
                      />
                    </div>
                  )}
                </form.Field>

                <form.Field name="justification">
                  {(field) => (
                    <TextAreaField
                      id="onboarding-justification"
                      label={t("onboarding.justificationLabel")}
                      placeholder={t("onboarding.justificationPlaceholder")}
                      hint={
                        effectiveSettings?.requestVisibility === "all"
                          ? t("requestForm.justificationHintAll")
                          : t("requestForm.justificationHintParticipants")
                      }
                      value={field.state.value}
                      error={effectiveJustificationError}
                      onBlur={() => {
                        field.handleBlur();
                        const err = validateField("justification", field.state.value);
                        setFieldErrors((prev) => {
                          const next = { ...prev };
                          if (err) next.justification = err;
                          else delete next.justification;
                          return next;
                        });
                      }}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        field.handleChange(nextVal);
                        setServerFieldErrors((prev) => {
                          if (!prev.justification) return prev;
                          const next = { ...prev };
                          delete next.justification;
                          return next;
                        });
                        if (submitAttempted || fieldErrors.justification !== undefined) {
                          const err = validateField("justification", nextVal);
                          setFieldErrors((prev) => {
                            const next = { ...prev };
                            if (err) next.justification = err;
                            else delete next.justification;
                            return next;
                          });
                        }
                        persistDraft(
                          { ...form.state.values, justification: nextVal },
                          selectedItems,
                        );
                      }}
                    />
                  )}
                </form.Field>
              </div>
            </PanelBody>
          </Panel>

          <RequestDurationsPanel
            title={t("onboarding.accessSectionTitle")}
            subtitle={t("onboarding.accessSectionSub")}
            headerActions={
              selectedItems.length > 0 ? (
                <Button variant="secondary" size="sm" onClick={() => onCatalogPanelChange(true)}>
                  {t("onboarding.chooseInCatalog")}
                </Button>
              ) : undefined
            }
            items={selectedItems}
            liveCatalogItems={lastLoadedCatalogItemsById ?? undefined}
            itemErrors={itemErrors}
            excludedIds={excludedIds}
            currentUserId={me?.person.id ?? 0}
            allowRemoveLast
            hideSelfOwnerWarning
            footerNote={t("onboarding.approverSelfSubmitNote")}
            emptyContent={
              <EmptyState
                variant="inline"
                title={t("onboarding.accessEmptyTitle")}
                description={t("onboarding.accessEmptyBody")}
                action={
                  <Button variant="secondary" size="sm" onClick={() => onCatalogPanelChange(true)}>
                    {t("onboarding.chooseInCatalog")}
                  </Button>
                }
              />
            }
            onUpdateDuration={handleUpdateDuration}
            onBlurDate={(item) => {
              const err = validateDraftItemDurations([item], locale, t)[item.entitlementId];
              setItemErrors((prev) => {
                const next = { ...prev };
                if (err) next[item.entitlementId] = err;
                else delete next[item.entitlementId];
                return next;
              });
            }}
            onApplyToAll={handleApplyToAll}
            onRemoveItem={handleRemoveItem}
          />

          <Panel>
            <div className="panel-b btns">
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={sendableItems.length === 0}
                busy={createMutation.isPending}
                busyLabel={t("common.sending")}
              >
                {t("onboarding.submitButton")}
              </Button>
              <span className="sm mu">{t("onboarding.submitNote")}</span>
            </div>
          </Panel>
        </form>

        <aside className="stack">
          <Panel>
            <PanelHeader title={t("requestForm.whatHappensNext")} />
            <PanelBody pad>
              <ul className="col gap-ui-8">
                <li>{t("onboarding.nextStep1")}</li>
                <li>{t("onboarding.nextStep2")}</li>
                <li>{t("onboarding.nextStep3")}</li>
              </ul>
            </PanelBody>
          </Panel>
        </aside>
      </div>

      <CatalogSidePanel
        open={catalogPanelOpen}
        onOpenChange={onCatalogPanelChange}
        title={t("onboarding.catalogPanelTitle")}
        subtitle={t("onboarding.catalogPanelSubtitle")}
        closeLabel={t("common.close")}
        pad={false}
        footer={
          <div className="row justify-between gap-ui-12">
            <span className="sm b">
              {sendableItems.length > 0 ? selectedCountLabel : t("onboarding.accessEmptyTitle")}
            </span>
            <Button variant="primary" size="md" onClick={() => onCatalogPanelChange(false)}>
              {t("onboarding.catalogPanelDone")}
            </Button>
          </div>
        }
      >
        <CatalogView
          picker={{
            selectedIds: selectedIdsSet,
            onToggleItem: handleToggleCatalogItem,
          }}
        />
      </CatalogSidePanel>
    </div>
  );
}
