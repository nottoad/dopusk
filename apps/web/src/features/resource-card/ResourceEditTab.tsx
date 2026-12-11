import { GITHUB_CONNECTOR_TYPE } from "@dopusk/connector-github/schema";
import { KUBERNETES_CONNECTOR_TYPE } from "@dopusk/connector-kubernetes/schema";
import { SSH_CA_CONNECTOR_TYPE } from "@dopusk/connector-ssh-ca/schema";
import {
  type AdminEntitlementDetail,
  type ApprovalClass,
  approvalClassSchema,
  type ConnectorErrorReason,
  type ExternalRef,
  type ManagedBy,
  managedBySchema,
  type OwnerPerson,
  type PersonDirectoryItem,
  type ReconcileMode,
  reconcileModeSchema,
  type TermPolicy,
  termPolicySchema,
} from "@dopusk/contract";
import { formatUnitDays } from "@dopusk/i18n";
import {
  Banner,
  Button,
  Checkbox,
  ConfirmDialog,
  Panel,
  PanelBody,
  PanelHeader,
  PillGroup,
  SelectField,
  SkeletonRows,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useForm, useStore } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminEntitlementQueryOptions,
  adminKeys,
  adminSettingsQueryOptions,
  adminSystemsQueryOptions,
  catalogKeys,
  invalidateGovernanceChanges,
  refreshSystemSnapshotMutationOptions,
  setEntitlementOwnersMutationOptions,
  systemKeys,
  systemObjectsQueryOptions,
  updateEntitlementMutationOptions,
} from "../../services";
import { isDirectOwner } from "../catalog/owners";
import { GitLabLevelFields, ReconciliationFields } from "../catalog-admin/CatalogAccessFields";
import {
  countRemovedKeycloakRoles,
  extractKeycloakRoles,
  getMembershipFields,
  isApplyPending,
} from "../catalog-admin/CatalogAdminShared";
import { CatalogDetailsField } from "../catalog-admin/CatalogDetailsField";
import {
  type CatalogTagDraft,
  CatalogTagInput,
  catalogTagDraftSchema,
  catalogTagErrorText,
  changedCatalogTags,
} from "../catalog-admin/CatalogTagInput";
import { catalogSnapshotObjectsQueryOptions } from "../catalog-admin/catalogSnapshotObjects";
import { GitHubCatalogFields } from "../catalog-admin/GitHubCatalogFields";
import { githubCatalogIssues, githubExternalRef } from "../catalog-admin/githubCatalogModel";
import { KeycloakGroupSection } from "../catalog-admin/KeycloakGroupSection";
import { KubernetesCatalogFields } from "../catalog-admin/KubernetesCatalogFields";
import {
  kubernetesCatalogIssues,
  kubernetesExternalRef,
} from "../catalog-admin/kubernetesCatalogModel";
import { OwnerPicker } from "../catalog-admin/OwnerPicker";
import {
  type ResourceLinkDraft,
  ResourceLinkField,
  resourceLinkDraftError,
  resourceLinkDraftSchema,
} from "../catalog-admin/ResourceLinkField";
import { SshCatalogFields } from "../catalog-admin/SshCatalogFields";
import {
  buildSshPrincipal,
  getSshCatalogError,
  type SshCatalogDraft,
  splitSshPrincipal,
  sshCatalogFieldsSchema,
} from "../catalog-admin/sshCatalogModel";
import { governanceErrorDisplay } from "../governance/errors";
import { BlockErrorState } from "../shell/StateScreens";
import { SnapshotData } from "../snapshot/SnapshotData";
import { useJobPoll } from "../tasks/useJobPoll";

export interface ResourceEditTabProps {
  entitlementId: number;
  onCancel: () => void;
  suppressErrorBanner?: boolean;
  onErrorBannerChange?: (visible: boolean) => void;
}

interface EditFormValues {
  name: string;
  description: string;
  tags: CatalogTagDraft;
  details: string;
  resourceLink: ResourceLinkDraft;
  isRequestable: boolean;
  approvalClass: ApprovalClass;
  approvalsChoice: "class" | "1" | "2";
  termPolicy: TermPolicy;
  defaultTermDays: string;
  maxTermDays: string;
  externalObject: string;
  ssh: SshCatalogDraft;
  realmRoles: string[];
  clientRoles: Record<string, string[]>;
  gitlabLevel: string;
  gitlabMaxLevel: string;
  githubLevel: string;
  githubMaxLevel: string;
  kubernetesLevel: string;
  kubernetesMaxLevel: string;
  managedBy: ManagedBy;
  memberRole: string;
  reconcileMode: ReconcileMode;
}

type PendingEditConfirm = { kind: "enforce" } | { kind: "removeRoles"; affectedCount: number };

function normalizeIsoTimestamp(value: string | Date | null | undefined): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  return null;
}

function buildEditValues(detail: AdminEntitlementDetail | undefined): EditFormValues {
  if (!detail) {
    return {
      name: "",
      description: "",
      tags: { items: [], input: "" },
      details: "",
      resourceLink: { linkMode: "auto", link: "" },
      isRequestable: true,
      approvalClass: "standard",
      approvalsChoice: "class",
      termPolicy: "class",
      defaultTermDays: "30",
      maxTermDays: "90",
      externalObject: "",
      ssh: splitSshPrincipal(""),
      realmRoles: [],
      clientRoles: {},
      gitlabLevel: "developer",
      gitlabMaxLevel: "",
      githubLevel: "",
      githubMaxLevel: "",
      kubernetesLevel: "",
      kubernetesMaxLevel: "",
      managedBy: "dopusk",
      memberRole: "MEMBER",
      reconcileMode: "observe",
    };
  }

  const kcRoles = extractKeycloakRoles(detail.externalRef);
  const level =
    typeof detail.externalRef.level === "string" && detail.externalRef.level.length > 0
      ? detail.externalRef.level
      : "developer";

  return {
    name: detail.name,
    description: detail.description ?? "",
    tags: { items: detail.tags, input: "" },
    details: detail.details ?? "",
    resourceLink: { linkMode: detail.linkMode, link: detail.link ?? "" },
    isRequestable: detail.isRequestable,
    approvalClass: detail.approvalClass,
    approvalsChoice: detail.configuredApprovalsRequired
      ? (String(detail.configuredApprovalsRequired) as "1" | "2")
      : "class",
    termPolicy: detail.termPolicy,
    defaultTermDays: String(detail.defaultTermDays ?? detail.term.defaultDays ?? 30),
    maxTermDays: String(detail.maxTermDays ?? detail.term.maxDays ?? 90),
    externalObject: detail.externalRef.object || detail.externalObject,
    ssh: splitSshPrincipal(detail.externalRef.object || detail.externalObject),
    realmRoles: kcRoles.realmRoles,
    clientRoles: kcRoles.clientRoles,
    gitlabLevel: level,
    gitlabMaxLevel: detail.externalRef.maxLevel ?? "",
    githubLevel: detail.externalRef.level ?? "",
    githubMaxLevel: detail.externalRef.maxLevel ?? "",
    kubernetesLevel: detail.externalRef.level ?? "",
    kubernetesMaxLevel: detail.externalRef.maxLevel ?? "",
    managedBy: detail.managedBy,
    memberRole: detail.externalRef.memberRole === "MANAGER" ? "MANAGER" : "MEMBER",
    reconcileMode: detail.reconcileMode,
  };
}

export function ResourceEditTab({
  entitlementId,
  onCancel,
  suppressErrorBanner = false,
  onErrorBannerChange,
}: ResourceEditTabProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const formRef = useRef<HTMLFormElement | null>(null);
  const initializedIdRef = useRef<number | null>(null);
  const forceResetRef = useRef(false);
  const formDetailRef = useRef<AdminEntitlementDetail | undefined>(undefined);

  const detailQuery = useQuery(adminEntitlementQueryOptions(entitlementId));
  const systemsQuery = useQuery(adminSystemsQueryOptions());
  const settingsQuery = useQuery(adminSettingsQueryOptions());

  const detail = detailQuery.data;
  const systems = systemsQuery.data?.items ?? [];
  const selectedSystem = systems.find((s) => s.code === detail?.system.code);
  const systemCode = detail?.system.code ?? "";
  const systemType = selectedSystem?.type ?? systemCode;
  const isSshCa = systemType === SSH_CA_CONNECTOR_TYPE;
  const sshConnection = isSshCa ? selectedSystem?.connection : undefined;
  const isGitHub = systemType === GITHUB_CONNECTOR_TYPE;
  const isKubernetes = systemType === KUBERNETES_CONNECTOR_TYPE;
  const kubernetesConnection = isKubernetes ? selectedSystem?.connection : undefined;
  const membershipFields = getMembershipFields(systemType);
  const systemCeiling = detail?.ceiling ?? selectedSystem?.effectiveCeiling ?? "observe";

  const needsGroupSnapshot = isGitHub || isKubernetes;
  const singlePageObjectsQuery = useQuery({
    ...systemObjectsQueryOptions(systemCode),
    enabled: Boolean(systemCode) && !needsGroupSnapshot,
  });
  const groupObjectsQuery = useQuery({
    ...catalogSnapshotObjectsQueryOptions(systemCode, "group"),
    enabled: needsGroupSnapshot,
  });
  const objectsQuery = needsGroupSnapshot ? groupObjectsQuery : singlePageObjectsQuery;

  const updateMutation = useMutation(updateEntitlementMutationOptions());
  const setOwnersMutation = useMutation(setEntitlementOwnersMutationOptions());
  const refreshMutation = useMutation(refreshSystemSnapshotMutationOptions());

  const [customOwners, setCustomOwners] = useState<OwnerPerson[]>([]);
  const [ownersDirty, setOwnersDirty] = useState(false);
  const [serverFieldErrors, setServerFieldErrors] = useState<Record<string, string>>({});
  const [formBannerError, setFormBannerError] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingEditConfirm | null>(null);
  const [confirmFlags, setConfirmFlags] = useState({ removeRoles: false, enforce: false });
  const [snapshotRefreshError, setSnapshotRefreshError] = useState<ConnectorErrorReason | null>(
    null,
  );

  const snapshotPoll = useJobPoll({
    invalidateQueryKeys: [systemKeys.adminList, systemKeys.objects(systemCode)],
    onSuccess: () => {
      setSnapshotRefreshError(null);
      const sysName = selectedSystem?.name ?? systemCode;
      toast.showSuccess(t("catalogAdmin.toast.snapshotRefreshed", { system: sysName }));
    },
  });

  const formSchema = useMemo(
    () =>
      z
        .object({
          name: z.string().trim().min(1, t("catalogAdmin.err.nameRequired")),
          description: z.string(),
          tags: catalogTagDraftSchema,
          details: z.string().max(4000, t("catalogAdmin.err.detailsLength")),
          resourceLink: resourceLinkDraftSchema,
          isRequestable: z.boolean(),
          approvalClass: approvalClassSchema,
          approvalsChoice: z.enum(["class", "1", "2"]),
          termPolicy: termPolicySchema,
          defaultTermDays: z.string(),
          maxTermDays: z.string(),
          externalObject: z
            .string()
            .trim()
            .min(isSshCa || isKubernetes || isGitHub ? 0 : 1, t("catalogAdmin.err.objectRequired")),
          ssh: sshCatalogFieldsSchema,
          realmRoles: z.array(z.string()),
          clientRoles: z.record(z.string(), z.array(z.string())),
          gitlabLevel: z.string(),
          gitlabMaxLevel: z.string(),
          githubLevel: z.string(),
          githubMaxLevel: z.string(),
          kubernetesLevel: z.string(),
          kubernetesMaxLevel: z.string(),
          managedBy: managedBySchema,
          memberRole: z.enum(["MEMBER", "MANAGER"]),
          reconcileMode: reconcileModeSchema,
        })
        .superRefine((val, ctx) => {
          const linkError = resourceLinkDraftError(val.resourceLink);
          if (linkError) {
            ctx.addIssue({ code: "custom", path: ["resourceLink"], message: t(linkError) });
          }
          if (isSshCa) {
            const error = getSshCatalogError(val.ssh, sshConnection);
            if (error) ctx.addIssue({ code: "custom", path: ["ssh"], message: t(error) });
          }
          if (isGitHub) {
            for (const [field, error] of githubCatalogIssues(val)) {
              ctx.addIssue({ code: "custom", path: [field], message: t(error) });
            }
          }
          if (isKubernetes) {
            for (const [field, error] of kubernetesCatalogIssues(val, kubernetesConnection)) {
              ctx.addIssue({ code: "custom", path: [field], message: t(error) });
            }
          }
          if (val.termPolicy === "fixed") {
            const defNum = Number(val.defaultTermDays);
            const maxNum = Number(val.maxTermDays);
            if (!Number.isInteger(defNum) || defNum <= 0) {
              ctx.addIssue({
                code: "custom",
                path: ["defaultTermDays"],
                message: t("catalogAdmin.err.defaultDaysPositive"),
              });
            }
            if (!Number.isInteger(maxNum) || maxNum <= 0) {
              ctx.addIssue({
                code: "custom",
                path: ["maxTermDays"],
                message: t("catalogAdmin.err.maxDaysPositive"),
              });
            }
            if (
              Number.isInteger(defNum) &&
              Number.isInteger(maxNum) &&
              defNum > 0 &&
              maxNum > 0 &&
              defNum > maxNum
            ) {
              ctx.addIssue({
                code: "custom",
                path: ["defaultTermDays"],
                message: t("catalogAdmin.err.defaultGtMax"),
              });
            }
          }
        }),
    [isGitHub, isKubernetes, isSshCa, kubernetesConnection, sshConnection, t],
  );

  const initialValues = useMemo(() => buildEditValues(detail), [detail]);

  const buildExternalRef = (values: EditFormValues): ExternalRef => {
    if (isSshCa) {
      return { object: buildSshPrincipal(values.ssh) };
    }
    if (isGitHub) {
      return githubExternalRef(values);
    }
    if (isKubernetes) {
      return kubernetesExternalRef(values);
    }
    if (membershipFields) {
      return membershipFields.externalRef(values.externalObject, values.memberRole);
    }
    if (systemType === "keycloak") {
      return {
        object: values.externalObject.trim(),
        realmRoles: values.realmRoles,
        clientRoles: values.clientRoles,
      };
    }
    if (systemType === "gitlab") {
      return {
        object: values.externalObject.trim(),
        level: values.gitlabLevel,
        maxLevel: values.gitlabMaxLevel || undefined,
      };
    }
    return { object: values.externalObject.trim() };
  };

  const executeSave = async (
    values: EditFormValues,
    flags: { removeRoles: boolean; enforce: boolean },
  ) => {
    const detail = formDetailRef.current;
    if (!detail) return;
    setServerFieldErrors({});
    setFormBannerError(null);
    setConflictError(false);

    const externalRef = buildExternalRef(values);
    const reconcileMode = isSshCa ? "off" : values.reconcileMode;

    if (reconcileMode === "enforce" && !flags.enforce && detail.reconcileMode !== "enforce") {
      setPendingConfirm({ kind: "enforce" });
      return;
    }

    const modeOnly =
      settingsQuery.data?.settings.reconcileModeRequiresApproval === true &&
      reconcileMode !== detail.reconcileMode;

    if (modeOnly && detail) {
      const baseline = buildEditValues(detail);
      if (
        ownersDirty ||
        JSON.stringify({ ...values, reconcileMode: baseline.reconcileMode }) !==
          JSON.stringify(baseline)
      ) {
        setFormBannerError(t("governance.pending.saveOtherChanges"));
        return;
      }
    }

    if (!modeOnly && systemType === "keycloak") {
      const initialKc = extractKeycloakRoles(detail.externalRef);
      const removedCount = countRemovedKeycloakRoles(initialKc, {
        realmRoles: values.realmRoles,
        clientRoles: values.clientRoles,
      });
      const activeCount = detail.activeGrantsCount ?? 0;
      if (removedCount > 0 && activeCount > 0 && !flags.removeRoles) {
        setPendingConfirm({ kind: "removeRoles", affectedCount: activeCount });
        return;
      }
    }

    const approvalsRequired =
      values.approvalsChoice === "class" ? undefined : (Number(values.approvalsChoice) as 1 | 2);
    const defaultTermDays =
      values.termPolicy === "fixed" ? Number(values.defaultTermDays) : undefined;
    const maxTermDays = values.termPolicy === "fixed" ? Number(values.maxTermDays) : undefined;
    const { linkMode, link } = values.resourceLink;

    try {
      const updated = await updateMutation.mutateAsync({
        id: entitlementId,
        body: modeOnly
          ? { revision: detail.revision, reconcileMode }
          : {
              name: values.name.trim(),
              description:
                values.description === (detail.description ?? "")
                  ? undefined
                  : values.description.trim() || null,
              details:
                values.details === (detail.details ?? "")
                  ? undefined
                  : values.details.trim() || null,
              tags: changedCatalogTags(values.tags, detail.tags),
              linkMode,
              link: linkMode === "manual" ? link : null,
              externalRef,
              approvalClass: values.approvalClass,
              termPolicy: values.termPolicy,
              defaultTermDays: values.termPolicy === "fixed" ? defaultTermDays : null,
              maxTermDays: values.termPolicy === "fixed" ? maxTermDays : null,
              approvalsRequired: approvalsRequired ?? null,
              isRequestable: values.isRequestable,
              managedBy: values.managedBy === detail.managedBy ? undefined : values.managedBy,
              reconcileMode,
              revision: detail.revision,
              ...(flags.removeRoles ? { confirm: true } : {}),
            },
      });

      if (modeOnly || "requestId" in updated) {
        const refreshed = await detailQuery.refetch();
        if (refreshed.data) {
          formDetailRef.current = refreshed.data;
          form.reset(buildEditValues(refreshed.data));
          setCustomOwners(refreshed.data.owners.filter(isDirectOwner));
          setOwnersDirty(false);
        }
        await invalidateGovernanceChanges(queryClient);
        toast.showSuccess(
          "requestId" in updated
            ? t("governance.pending.submitted")
            : t("catalogAdmin.toast.saved"),
        );
        return;
      }

      if (ownersDirty) {
        await setOwnersMutation.mutateAsync({
          id: entitlementId,
          body: { personIds: customOwners.map((o) => o.id) },
        });
        setOwnersDirty(false);
      }

      setConfirmFlags({ removeRoles: false, enforce: false });
      forceResetRef.current = true;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
        queryClient.invalidateQueries({ queryKey: catalogKeys.detail(entitlementId) }),
        queryClient.invalidateQueries({ queryKey: catalogKeys.adminDetail(entitlementId) }),
        queryClient.invalidateQueries({
          queryKey: adminKeys.audit({ objectType: "entitlement", objectId: entitlementId }),
        }),
      ]);

      toast.showSuccess(
        isApplyPending(updated.applyState)
          ? t("catalogAdmin.toast.savedApplying")
          : t("catalogAdmin.toast.saved"),
      );
    } catch (err) {
      if (err instanceof ApiError && err.is("conflict")) {
        const affected =
          typeof err.details?.affected === "number" ? err.details.affected : undefined;
        if (affected !== undefined && !flags.removeRoles) {
          setPendingConfirm({ kind: "removeRoles", affectedCount: affected });
          return;
        }
        if (err.reason === "stale_revision") {
          setFormBannerError(null);
          setConflictError(true);
          return;
        }
      }

      const display = governanceErrorDisplay(err, locale);
      setConflictError(false);
      if (Object.keys(display.fieldErrors).length > 0) {
        const mapped: Record<string, string> = {};
        for (const [k, v] of Object.entries(display.fieldErrors)) {
          const field =
            k === "externalRef.object" ? "externalObject" : k.startsWith("tags.") ? "tags" : k;
          mapped[field] ??= k === "details" ? t("catalogAdmin.err.detailsCharacters") : v;
        }
        setServerFieldErrors(mapped);
        setFormBannerError(t("catalogAdmin.form.errorSummary"));
      } else {
        setFormBannerError(display.description);
      }
    }
  };

  const form = useForm({
    defaultValues: initialValues,
    validators: {
      onSubmit: ({ value }) => {
        if (
          detail &&
          settingsQuery.data?.settings.reconcileModeRequiresApproval &&
          value.reconcileMode !== detail.reconcileMode
        )
          return undefined;
        const parsed = formSchema.safeParse(value);
        if (parsed.success) return undefined;
        const fields: Record<string, string> = {};
        for (const issue of parsed.error.issues) {
          const path = issue.path[0];
          if (typeof path === "string" && !(path in fields)) {
            fields[path] = path === "tags" ? catalogTagErrorText(issue.message, t) : issue.message;
          }
        }
        setConflictError(false);
        setFormBannerError(t("catalogAdmin.form.errorSummary"));
        window.setTimeout(() => {
          const firstInvalid = formRef.current?.querySelector<HTMLElement>(
            "[aria-invalid='true'], .fld.bad input",
          );
          firstInvalid?.focus();
        }, 0);
        return { fields };
      },
    },
    onSubmit: async ({ value }) => {
      await executeSave(value, confirmFlags);
    },
  });

  const formValues = useStore(form.store, (state) => state.values);
  const selectedMode = formValues.reconcileMode;
  const formDetail = formDetailRef.current;
  const baselineValues = formDetail ? buildEditValues(formDetail) : undefined;
  const otherFieldsDirty =
    baselineValues !== undefined &&
    (ownersDirty ||
      JSON.stringify({ ...formValues, reconcileMode: baselineValues.reconcileMode }) !==
        JSON.stringify(baselineValues));
  const modeDisabled =
    settingsQuery.data?.settings.reconcileModeRequiresApproval === true &&
    otherFieldsDirty &&
    selectedMode === formDetail?.reconcileMode;
  const modeOnly =
    detail !== undefined &&
    settingsQuery.data?.settings.reconcileModeRequiresApproval === true &&
    selectedMode !== (formDetail?.reconcileMode ?? detail.reconcileMode);

  useEffect(() => {
    if (!detail) return;
    if (initializedIdRef.current !== detail.id || forceResetRef.current) {
      initializedIdRef.current = detail.id;
      forceResetRef.current = false;
      formDetailRef.current = detail;
      form.reset(buildEditValues(detail));
      setCustomOwners(detail.owners.filter(isDirectOwner));
      setOwnersDirty(false);
      setConflictError(false);
      setServerFieldErrors({});
      setFormBannerError(null);
      setSnapshotRefreshError(null);
    }
  }, [detail, form]);

  const hasErrorBanner = Boolean(conflictError || formBannerError);
  useEffect(() => {
    onErrorBannerChange?.(hasErrorBanner);
  }, [hasErrorBanner, onErrorBannerChange]);

  useEffect(() => {
    return () => {
      onErrorBannerChange?.(false);
    };
  }, [onErrorBannerChange]);

  if (detailQuery.isLoading) {
    return (
      <Panel>
        <PanelHeader title={t("resourceCard.tabs.edit")} />
        <SkeletonRows rows={6} />
      </Panel>
    );
  }

  if (detailQuery.isError || !detail) {
    return (
      <Panel>
        <BlockErrorState
          description={
            detailQuery.error
              ? getErrorDisplay(detailQuery.error, locale).description
              : t("state.loadErrorBody")
          }
          onRetry={() => void detailQuery.refetch()}
        />
      </Panel>
    );
  }

  const activeGrantsCount = detail.activeGrantsCount ?? 0;
  const inheritedOwners = detail.owners.filter((o) => o.inherited);
  const isSubmitting = updateMutation.isPending || setOwnersMutation.isPending;

  const classSettings = settingsQuery.data?.settings;
  const getClassDurationSummary = (cls: ApprovalClass): string => {
    const cfg =
      cls === "privileged" ? classSettings?.terms.privileged : classSettings?.terms.standard;
    if (!cfg) {
      return cls === "privileged" ? formatUnitDays(30, locale) : t("common.noExpiry");
    }
    if (cfg.perpetualDefault) return t("common.noExpiry");
    if (cfg.defaultDays && cfg.maxDays) {
      return `${formatUnitDays(cfg.defaultDays, locale)} / ${formatUnitDays(cfg.maxDays, locale)}`;
    }
    return formatUnitDays(cfg.defaultDays ?? cfg.maxDays ?? 30, locale);
  };

  const getClassApprovalsCount = (cls: ApprovalClass): number => {
    if (cls === "privileged") {
      return classSettings?.approvals.privilegedRequired ?? 1;
    }
    return classSettings?.approvals.standardMode === "owner_then_admin" ? 2 : 1;
  };

  const handleRefreshSnapshot = () => {
    if (!systemCode) return;
    setSnapshotRefreshError(null);
    refreshMutation.mutate(systemCode, {
      onSuccess: (accepted) => {
        snapshotPoll.start(accepted.taskId);
      },
      onError: (err) => {
        const code =
          err instanceof ApiError && err.reason ? (err.reason as ConnectorErrorReason) : "unknown";
        setSnapshotRefreshError(code);
      },
    });
  };

  return (
    <form
      ref={formRef}
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation();
        void form.handleSubmit();
      }}
    >
      {suppressErrorBanner ? null : conflictError ? (
        <Banner
          tone="err"
          action={
            <Button
              variant="tertiary"
              size="sm"
              onClick={() => {
                setConflictError(false);
                forceResetRef.current = true;
                void detailQuery.refetch().then((res) => {
                  if (res.data) {
                    forceResetRef.current = false;
                    formDetailRef.current = res.data;
                    form.reset(buildEditValues(res.data));
                    setCustomOwners(res.data.owners.filter(isDirectOwner));
                    setOwnersDirty(false);
                    setServerFieldErrors({});
                    setFormBannerError(null);
                  }
                });
              }}
            >
              {t("catalogAdmin.form.conflictReload")}
            </Button>
          }
        >
          {t("catalogAdmin.form.conflictTitle")}
        </Banner>
      ) : formBannerError ? (
        <Banner tone="err">{formBannerError}</Banner>
      ) : null}

      <fieldset disabled={modeOnly} className="stack border-0 m-0 p-0">
        <Panel>
          <PanelHeader title={t("catalogAdmin.form.sectionProperties")} />
          <PanelBody pad>
            <div className="col gap-ui-16">
              <TextField
                id="resource-edit-system"
                label={t("catalogAdmin.form.system")}
                value={detail.system.name}
                readOnly
              />
              <TextField
                id="resource-edit-code"
                label={t("catalogAdmin.form.code")}
                value={detail.code}
                readOnly
              />
              <form.Field name="name">
                {(field) => {
                  const err =
                    serverFieldErrors.name ??
                    (field.state.meta.errors[0] ? String(field.state.meta.errors[0]) : undefined);
                  return (
                    <TextField
                      id="resource-edit-name"
                      label={t("catalogAdmin.form.name")}
                      placeholder={t("catalogAdmin.form.namePlaceholder")}
                      hint={t("catalogAdmin.form.nameHint")}
                      value={field.state.value}
                      error={err}
                      onBlur={field.handleBlur}
                      onChange={(e) => field.handleChange(e.target.value)}
                    />
                  );
                }}
              </form.Field>
              <form.Field name="description">
                {(field) => (
                  <TextField
                    id="resource-edit-description"
                    label={t("catalogAdmin.form.description")}
                    maxLength={200}
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                  />
                )}
              </form.Field>
              <form.Field name="tags">
                {(field) => (
                  <CatalogTagInput
                    id="resource-edit-tags"
                    value={field.state.value}
                    error={serverFieldErrors.tags || field.state.meta.errors[0]}
                    onChange={(value) => {
                      setServerFieldErrors((prev) => ({ ...prev, tags: "" }));
                      field.handleChange(value);
                    }}
                    onBlur={field.handleBlur}
                  />
                )}
              </form.Field>
              <form.Field name="details">
                {(field) => (
                  <CatalogDetailsField
                    id="resource-edit-details"
                    value={field.state.value}
                    error={
                      serverFieldErrors.details ??
                      (field.state.meta.errors[0] ? String(field.state.meta.errors[0]) : undefined)
                    }
                    onChange={field.handleChange}
                    onBlur={field.handleBlur}
                  />
                )}
              </form.Field>
              <form.Subscribe
                selector={({ values }) =>
                  isSshCa ? buildSshPrincipal(values.ssh) : values.externalObject.trim()
                }
              >
                {(object) => (
                  <form.Field name="resourceLink">
                    {(field) => {
                      const linkError = field.state.meta.isBlurred
                        ? resourceLinkDraftError(field.state.value)
                        : undefined;
                      return (
                        <ResourceLinkField
                          id="resource-edit-link"
                          value={field.state.value}
                          preview={object === detail.externalRef.object ? detail : undefined}
                          systemName={detail.system.name}
                          error={
                            serverFieldErrors.link ||
                            (linkError ? t(linkError) : field.state.meta.errors[0])
                          }
                          onChange={(value) => {
                            setServerFieldErrors((prev) => ({ ...prev, link: "" }));
                            field.handleChange(value);
                          }}
                          onBlur={field.handleBlur}
                        />
                      );
                    }}
                  </form.Field>
                )}
              </form.Subscribe>
              <form.Field name="isRequestable">
                {(field) => (
                  <Checkbox
                    id="resource-edit-requestable"
                    label={t("catalogAdmin.form.requestable")}
                    checked={field.state.value}
                    onCheckedChange={field.handleChange}
                  />
                )}
              </form.Field>
            </div>
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader title={t("catalogAdmin.form.sectionApproval")} />
          <PanelBody pad>
            <div className="col gap-ui-16">
              <form.Field name="approvalClass">
                {(field) => (
                  <div className="col gap-ui-4">
                    <span className="lab">{t("catalogAdmin.form.approvalClass")}</span>
                    <PillGroup
                      label={t("catalogAdmin.form.approvalClass")}
                      value={field.state.value}
                      onValueChange={field.handleChange}
                      options={[
                        { value: "standard", label: t("common.standard") },
                        { value: "privileged", label: t("common.privileged") },
                      ]}
                    />
                  </div>
                )}
              </form.Field>

              <form.Subscribe selector={(s) => s.values.approvalClass}>
                {(approvalClass) => (
                  <form.Field name="approvalsChoice">
                    {(field) => (
                      <div className="col gap-ui-4">
                        <span className="lab">{t("catalogAdmin.form.approvalsCount")}</span>
                        <PillGroup
                          label={t("catalogAdmin.form.approvalsCount")}
                          value={field.state.value}
                          onValueChange={field.handleChange}
                          options={[
                            {
                              value: "class",
                              label: t("catalogAdmin.form.approvalsDefault", {
                                count: getClassApprovalsCount(approvalClass),
                              }),
                            },
                            { value: "1", label: t("catalogAdmin.form.approvalsOne") },
                            { value: "2", label: t("catalogAdmin.form.approvalsTwo") },
                          ]}
                        />
                      </div>
                    )}
                  </form.Field>
                )}
              </form.Subscribe>

              <form.Subscribe
                selector={(s) => ({
                  termPolicy: s.values.termPolicy,
                  approvalClass: s.values.approvalClass,
                })}
              >
                {({ termPolicy, approvalClass }) => (
                  <div className="col gap-ui-12">
                    <form.Field name="termPolicy">
                      {(field) => (
                        <div className="col gap-ui-4">
                          <span className="lab">{t("catalogAdmin.form.termPolicy")}</span>
                          <PillGroup
                            label={t("catalogAdmin.form.termPolicy")}
                            value={field.state.value}
                            onValueChange={field.handleChange}
                            options={[
                              { value: "class", label: t("catalogAdmin.form.termClass") },
                              { value: "fixed", label: t("catalogAdmin.form.termFixed") },
                              { value: "perpetual", label: t("catalogAdmin.form.termPerpetual") },
                            ]}
                          />
                          {termPolicy === "class" ? (
                            <span className="hint">
                              {t("catalogAdmin.form.termClassHint", {
                                summary: getClassDurationSummary(approvalClass),
                              })}
                            </span>
                          ) : null}
                        </div>
                      )}
                    </form.Field>

                    {termPolicy === "fixed" ? (
                      <div className="col gap-ui-12">
                        <form.Field name="defaultTermDays">
                          {(field) => {
                            const err =
                              serverFieldErrors.defaultTermDays ??
                              (field.state.meta.errors[0]
                                ? String(field.state.meta.errors[0])
                                : undefined);
                            return (
                              <TextField
                                id="resource-edit-default-days"
                                type="number"
                                min={1}
                                label={t("catalogAdmin.form.defaultDays")}
                                value={field.state.value}
                                error={err}
                                onBlur={field.handleBlur}
                                onChange={(e) => field.handleChange(e.target.value)}
                              />
                            );
                          }}
                        </form.Field>
                        <form.Field name="maxTermDays">
                          {(field) => {
                            const err =
                              serverFieldErrors.maxTermDays ??
                              (field.state.meta.errors[0]
                                ? String(field.state.meta.errors[0])
                                : undefined);
                            return (
                              <TextField
                                id="resource-edit-max-days"
                                type="number"
                                min={1}
                                label={t("catalogAdmin.form.maxDays")}
                                hint={t("catalogAdmin.form.customTermHint")}
                                value={field.state.value}
                                error={err}
                                onBlur={field.handleBlur}
                                onChange={(e) => field.handleChange(e.target.value)}
                              />
                            );
                          }}
                        </form.Field>
                      </div>
                    ) : null}
                  </div>
                )}
              </form.Subscribe>
            </div>
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader
            title={
              isSshCa
                ? t("catalogAdmin.form.sectionSsh")
                : isGitHub
                  ? t("github.catalog.title")
                  : isKubernetes
                    ? t("catalogAdmin.form.sectionKubernetes")
                    : systemType === "keycloak"
                      ? t("catalogAdmin.form.sectionKeycloak")
                      : t(membershipFields?.title ?? "catalogAdmin.form.sectionExternal")
            }
            actions={
              <SnapshotData
                snapshotAt={normalizeIsoTimestamp(
                  objectsQuery.data !== undefined
                    ? objectsQuery.data.snapshotAt
                    : selectedSystem?.snapshotAt,
                )}
                snapshotMissing={
                  objectsQuery.data !== undefined
                    ? objectsQuery.data.snapshotMissing
                    : selectedSystem?.snapshotMissing
                }
                isRefreshing={refreshMutation.isPending || snapshotPoll.isPolling}
                errorCode={snapshotRefreshError ?? snapshotPoll.errorCode}
                onRefresh={handleRefreshSnapshot}
              />
            }
          />
          <PanelBody pad>
            {isSshCa ? (
              <form.Field name="ssh">
                {(field) => (
                  <SshCatalogFields
                    value={field.state.value}
                    connection={sshConnection}
                    error={
                      serverFieldErrors.externalObject ?? field.state.meta.errors[0]?.toString()
                    }
                    readOnly={activeGrantsCount > 0}
                    onBlur={field.handleBlur}
                    onChange={field.handleChange}
                  />
                )}
              </form.Field>
            ) : isGitHub ? (
              <form.Field name="externalObject">
                {(object) => (
                  <form.Field name="githubLevel">
                    {(level) => (
                      <form.Field name="githubMaxLevel">
                        {(maxLevel) => (
                          <GitHubCatalogFields
                            idPrefix="resource-edit"
                            connection={selectedSystem?.connection}
                            snapshotObjects={objectsQuery.data?.items ?? []}
                            isLoadingObjects={objectsQuery.isLoading}
                            objectLocked={activeGrantsCount > 0}
                            object={object.state.value}
                            level={level.state.value}
                            maxLevel={maxLevel.state.value}
                            objectError={
                              serverFieldErrors.externalObject ??
                              object.state.meta.errors[0]?.toString()
                            }
                            levelError={
                              serverFieldErrors["externalRef.level"] ??
                              level.state.meta.errors[0]?.toString()
                            }
                            maxLevelError={
                              serverFieldErrors["externalRef.maxLevel"] ??
                              maxLevel.state.meta.errors[0]?.toString()
                            }
                            onObjectChange={object.handleChange}
                            onLevelChange={level.handleChange}
                            onMaxLevelChange={maxLevel.handleChange}
                          />
                        )}
                      </form.Field>
                    )}
                  </form.Field>
                )}
              </form.Field>
            ) : isKubernetes ? (
              <form.Field name="externalObject">
                {(object) => (
                  <form.Field name="kubernetesLevel">
                    {(level) => (
                      <form.Field name="kubernetesMaxLevel">
                        {(maxLevel) => (
                          <KubernetesCatalogFields
                            idPrefix="resource-edit"
                            connection={kubernetesConnection}
                            snapshotObjects={objectsQuery.data?.items ?? []}
                            isLoadingObjects={objectsQuery.isLoading}
                            namespaceLocked={activeGrantsCount > 0}
                            object={object.state.value}
                            level={level.state.value}
                            maxLevel={maxLevel.state.value}
                            objectError={
                              serverFieldErrors.externalObject ??
                              object.state.meta.errors[0]?.toString()
                            }
                            levelError={
                              serverFieldErrors["externalRef.level"] ??
                              level.state.meta.errors[0]?.toString()
                            }
                            maxLevelError={
                              serverFieldErrors["externalRef.maxLevel"] ??
                              maxLevel.state.meta.errors[0]?.toString()
                            }
                            onObjectChange={object.handleChange}
                            onLevelChange={level.handleChange}
                            onMaxLevelChange={maxLevel.handleChange}
                          />
                        )}
                      </form.Field>
                    )}
                  </form.Field>
                )}
              </form.Field>
            ) : systemType === "keycloak" ? (
              <form.Subscribe
                selector={(s) => ({
                  externalObject: s.values.externalObject,
                  realmRoles: s.values.realmRoles,
                  clientRoles: s.values.clientRoles,
                })}
              >
                {({ externalObject, realmRoles, clientRoles }) => (
                  <form.Field name="externalObject">
                    {(objField) => {
                      const objErr =
                        serverFieldErrors.externalObject ??
                        (objField.state.meta.errors[0]
                          ? String(objField.state.meta.errors[0])
                          : undefined);
                      return (
                        <KeycloakGroupSection
                          groupPath={externalObject}
                          onGroupPathChange={(next) => objField.handleChange(next)}
                          groupPathError={objErr}
                          isPathLocked={activeGrantsCount > 0}
                          snapshotObjects={objectsQuery.data?.items ?? []}
                          snapshotMissing={Boolean(
                            objectsQuery.data !== undefined
                              ? objectsQuery.data.snapshotMissing
                              : selectedSystem?.snapshotMissing,
                          )}
                          isLoadingObjects={objectsQuery.isLoading}
                          isRefreshingSnapshot={refreshMutation.isPending || snapshotPoll.isPolling}
                          onRefreshSnapshot={handleRefreshSnapshot}
                          roles={{ realmRoles, clientRoles }}
                          onRolesChange={(nextRoles) => {
                            form.setFieldValue("realmRoles", nextRoles.realmRoles);
                            form.setFieldValue("clientRoles", nextRoles.clientRoles);
                            setConfirmFlags((prev) => ({ ...prev, removeRoles: false }));
                          }}
                        />
                      );
                    }}
                  </form.Field>
                )}
              </form.Subscribe>
            ) : (
              <div className="col gap-ui-16">
                <form.Field name="externalObject">
                  {(field) => {
                    const err =
                      serverFieldErrors.externalObject ??
                      (field.state.meta.errors[0] ? String(field.state.meta.errors[0]) : undefined);
                    return (
                      <TextField
                        id="resource-edit-external-object"
                        label={t(membershipFields?.label ?? "catalogAdmin.form.externalObjectPath")}
                        placeholder={t(
                          membershipFields?.placeholder ??
                            "catalogAdmin.form.externalObjectPlaceholder",
                        )}
                        hint={
                          activeGrantsCount > 0
                            ? t("catalogAdmin.form.groupPathLocked")
                            : t(membershipFields?.hint ?? "catalogAdmin.form.externalObjectHint")
                        }
                        value={
                          membershipFields
                            ? field.state.value.replace(/^group:/, "")
                            : field.state.value
                        }
                        readOnly={activeGrantsCount > 0}
                        error={err}
                        onBlur={field.handleBlur}
                        onChange={(e) => field.handleChange(e.target.value)}
                      />
                    );
                  }}
                </form.Field>

                {membershipFields ? (
                  <form.Field name="memberRole">
                    {(field) => (
                      <SelectField
                        id="resource-edit-member-role"
                        label={t("catalogAdmin.form.googleMemberRole")}
                        value={field.state.value}
                        options={membershipFields.roles.map((value) => ({
                          value,
                          label: t(
                            value === "MANAGER"
                              ? "catalogAdmin.form.googleRole.MANAGER"
                              : "catalogAdmin.form.googleRole.MEMBER",
                          ),
                        }))}
                        onValueChange={field.handleChange}
                      />
                    )}
                  </form.Field>
                ) : null}
                {systemType === "gitlab" ? (
                  <form.Field name="gitlabLevel">
                    {(level) => (
                      <form.Field name="gitlabMaxLevel">
                        {(maxLevel) => (
                          <GitLabLevelFields
                            idPrefix="resource-edit"
                            level={level.state.value}
                            maxLevel={maxLevel.state.value}
                            onLevelChange={level.handleChange}
                            onMaxLevelChange={maxLevel.handleChange}
                            levelError={serverFieldErrors["externalRef.level"]}
                            maxLevelError={serverFieldErrors["externalRef.maxLevel"]}
                          />
                        )}
                      </form.Field>
                    )}
                  </form.Field>
                ) : null}
              </div>
            )}
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader
            title={t("catalogAdmin.form.sectionOwners")}
            subtitle={t("catalogAdmin.form.sectionOwnersSub")}
          />
          <PanelBody pad>
            <OwnerPicker
              inheritedOwners={inheritedOwners}
              customOwners={customOwners}
              onAddOwner={(person: PersonDirectoryItem) => {
                setCustomOwners((prev) => [
                  ...prev,
                  {
                    id: person.id,
                    login: person.login,
                    fullName: person.fullName,
                    inherited: false,
                  },
                ]);
                setOwnersDirty(true);
              }}
              onRemoveOwner={(personId) => {
                setCustomOwners((prev) => prev.filter((o) => o.id !== personId));
                setOwnersDirty(true);
              }}
            />
          </PanelBody>
        </Panel>
      </fieldset>
      <Panel>
        <PanelHeader title={t("catalogAdmin.form.sectionReconcile")} />
        <PanelBody pad>
          <form.Field name="managedBy">
            {(managedBy) => (
              <form.Field name="reconcileMode">
                {(mode) => (
                  <ReconciliationFields
                    managedBy={managedBy.state.value}
                    initialManagedBy={detail.managedBy}
                    leadsManagementEnabled={
                      settingsQuery.data?.settings.leadsManagementEnabled === true
                    }
                    mode={mode.state.value}
                    reconcileOffOnly={isSshCa}
                    systemName={selectedSystem?.name ?? detail.system.name}
                    systemCeiling={systemCeiling}
                    managedByDisabled={modeOnly}
                    modeDisabled={modeDisabled}
                    onManagedByChange={(value) => {
                      if (value === "leads" && mode.state.value === "enforce") {
                        mode.handleChange("observe");
                        setConfirmFlags((prev) => ({ ...prev, enforce: false }));
                        if (settingsQuery.data?.settings.reconcileModeRequiresApproval) return;
                      }
                      managedBy.handleChange(value);
                    }}
                    onModeChange={(value) => {
                      mode.handleChange(value);
                      setConfirmFlags((prev) => ({ ...prev, enforce: false }));
                    }}
                  />
                )}
              </form.Field>
            )}
          </form.Field>
          {modeDisabled ? (
            <span className="hint">{t("governance.pending.saveOtherChanges")}</span>
          ) : null}
          {modeOnly ? <span className="hint">{t("governance.pending.modeOnlyHint")}</span> : null}
        </PanelBody>
      </Panel>

      <Panel>
        <div className="panel-b btns">
          <Button
            type="submit"
            variant="primary"
            size="md"
            busy={isSubmitting}
            busyLabel={t("common.sending")}
          >
            {t("catalogAdmin.form.saveBtn")}
          </Button>
          <Button type="button" variant="tertiary" size="md" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
        </div>
      </Panel>

      {pendingConfirm ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open && !isSubmitting) setPendingConfirm(null);
          }}
          title={
            pendingConfirm.kind === "removeRoles"
              ? t("catalogAdmin.dialog.removeRoleTitle", {
                  count: pendingConfirm.affectedCount,
                })
              : t("catalogAdmin.dialog.enforceTitle", {
                  name: form.state.values.name || detail.name,
                })
          }
          description={
            pendingConfirm.kind === "removeRoles"
              ? t("catalogAdmin.dialog.removeRoleBody", {
                  count: pendingConfirm.affectedCount,
                })
              : systemCeiling === "enforce"
                ? t("catalogAdmin.dialog.enforceBody")
                : systemCeiling === "off"
                  ? t("catalogAdmin.dialog.enforceBodyCeilingOff", {
                      system: selectedSystem?.name ?? detail.system.name,
                    })
                  : t("catalogAdmin.dialog.enforceBodyCeiling", {
                      system: selectedSystem?.name ?? detail.system.name,
                    })
          }
          confirmLabel={
            pendingConfirm.kind === "removeRoles"
              ? t("catalogAdmin.dialog.removeRoleConfirm")
              : t("catalogAdmin.dialog.enforceConfirm")
          }
          cancelLabel={pendingConfirm.kind === "enforce" ? t("common.back") : t("common.keep")}
          intent={pendingConfirm.kind === "enforce" ? "default" : "destructive"}
          busy={isSubmitting}
          busyLabel={t("common.sending")}
          onConfirm={() => {
            const nextFlags =
              pendingConfirm.kind === "enforce"
                ? { ...confirmFlags, enforce: true }
                : { ...confirmFlags, removeRoles: true };
            setConfirmFlags(nextFlags);
            setPendingConfirm(null);
            void executeSave(form.state.values, nextFlags);
          }}
        />
      ) : null}
    </form>
  );
}
