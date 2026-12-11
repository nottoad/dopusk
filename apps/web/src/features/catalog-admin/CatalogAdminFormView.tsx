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
import { formatDate, formatUnitDays } from "@dopusk/i18n";
import {
  Banner,
  Button,
  Checkbox,
  ConfirmDialog,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PillGroup,
  SelectField,
  SkeletonRows,
  SystemMark,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useForm, useStore } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { useApplyWait } from "../../lib/useApplyWait";
import {
  adminEntitlementQueryOptions,
  adminSettingsQueryOptions,
  adminSystemsQueryOptions,
  applyEntitlementMutationOptions,
  catalogKeys,
  createEntitlementMutationOptions,
  deleteEntitlementMutationOptions,
  driftKeys,
  meQueryOptions,
  refreshSystemSnapshotMutationOptions,
  restoreEntitlementMutationOptions,
  retireEntitlementMutationOptions,
  setEntitlementOwnersMutationOptions,
  systemKeys,
  updateEntitlementMutationOptions,
} from "../../services";
import { isDirectOwner } from "../catalog/owners";
import { getConnectorActionHint } from "../drift/driftHelpers";
import { governanceErrorDisplay } from "../governance/errors";
import { ModeChangeControl } from "../governance/ModeChangeControl";
import { BlockErrorState, NoAccessState, NotFoundState } from "../shell/StateScreens";
import { SnapshotData } from "../snapshot/SnapshotData";
import { useJobPoll } from "../tasks/useJobPoll";
import { GitLabLevelFields, ReconciliationFields } from "./CatalogAccessFields";
import {
  countRemovedKeycloakRoles,
  ENTITLEMENT_APPLY_WAIT_LIMITS,
  extractKeycloakRoles,
  getApplyStateHint,
  getMembershipFields,
  isApplyPending,
  isEntitlementApplyPending,
  renderApplyState,
  renderEntitlementState,
} from "./CatalogAdminShared";
import { CatalogDetailsField } from "./CatalogDetailsField";
import {
  type CatalogTagDraft,
  CatalogTagInput,
  catalogTagDraftSchema,
  catalogTagErrorText,
  changedCatalogTags,
  collectCatalogTags,
} from "./CatalogTagInput";
import { catalogSnapshotObjectsQueryOptions } from "./catalogSnapshotObjects";
import { GitHubCatalogFields } from "./GitHubCatalogFields";
import { githubCatalogIssues, githubExternalRef } from "./githubCatalogModel";
import { KeycloakGroupSection } from "./KeycloakGroupSection";
import { KubernetesCatalogFields } from "./KubernetesCatalogFields";
import { kubernetesCatalogIssues, kubernetesExternalRef } from "./kubernetesCatalogModel";
import { OwnerPicker } from "./OwnerPicker";
import {
  type ResourceLinkDraft,
  ResourceLinkField,
  resourceLinkDraftError,
  resourceLinkDraftSchema,
} from "./ResourceLinkField";
import { SshCatalogFields } from "./SshCatalogFields";
import {
  buildSshPrincipal,
  getSshCatalogError,
  type SshCatalogDraft,
  splitSshPrincipal,
  sshCatalogFieldsSchema,
} from "./sshCatalogModel";

export interface CatalogAdminFormViewProps {
  mode: "create" | "edit";
  entitlementId?: number;
}

interface ResourceFormValues {
  system: string;
  code: string;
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
}

const CODE_RE = /^[a-z0-9][a-z0-9-]*$/;

function normalizeIsoTimestamp(value: string | Date | null | undefined): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  return null;
}

type PendingConfirmKind = "removeRoles" | "enforce" | "retire" | "restore" | "delete";

interface PendingConfirmState {
  kind: PendingConfirmKind;
  affectedCount?: number;
  error?: string;
}

function buildInitialValues(
  detail: AdminEntitlementDetail | undefined,
  defaultSystem: string,
): ResourceFormValues {
  if (!detail) {
    return {
      system: defaultSystem,
      code: "",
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
    };
  }

  const kcRoles = extractKeycloakRoles(detail.externalRef);
  const level =
    typeof detail.externalRef.level === "string" && detail.externalRef.level.length > 0
      ? detail.externalRef.level
      : "developer";

  return {
    system: detail.system.code,
    code: detail.code,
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
  };
}

export function CatalogAdminFormView(props: CatalogAdminFormViewProps) {
  const [generation, setGeneration] = useState(0);
  return (
    <CatalogAdminForm
      key={generation}
      {...props}
      onModeChanged={() => setGeneration((n) => n + 1)}
    />
  );
}

function CatalogAdminForm({
  mode,
  entitlementId,
  onModeChanged,
}: CatalogAdminFormViewProps & { onModeChanged: () => void }) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const formRef = useRef<HTMLFormElement | null>(null);
  const initializedIdRef = useRef<number | null>(null);
  const forceResetRef = useRef(false);
  const formDetailRef = useRef<AdminEntitlementDetail | undefined>(undefined);

  const meQuery = useQuery(meQueryOptions());
  const isAdmin = meQuery.data?.role === "admin";

  const systemsQuery = useQuery({
    ...adminSystemsQueryOptions(),
    enabled: isAdmin,
  });

  const settingsQuery = useQuery({
    ...adminSettingsQueryOptions(),
    enabled: isAdmin,
  });

  const prevApplyRef = useRef<{
    id: number;
    applyState: AdminEntitlementDetail["applyState"];
  } | null>(null);

  const applyRefetchInterval = useApplyWait<AdminEntitlementDetail>({
    key: entitlementId,
    isPending: (data) =>
      mode === "edit" && Boolean(entitlementId) && isEntitlementApplyPending(data),
    ...ENTITLEMENT_APPLY_WAIT_LIMITS,
  });
  const detailQuery = useQuery({
    ...adminEntitlementQueryOptions(entitlementId ?? 0),
    enabled: isAdmin && mode === "edit" && Boolean(entitlementId),
    refetchInterval: applyRefetchInterval,
  });

  const systems = systemsQuery.data?.items ?? [];
  const defaultSystemCode = systems[0]?.code ?? "";
  const detail = detailQuery.data;

  const [selectedSystemCode, setSelectedSystemCode] = useState<string>("");
  const effectiveSystemCode =
    mode === "edit" && detail ? detail.system.code : selectedSystemCode || defaultSystemCode;
  const selectedSystem = systems.find((s) => s.code === effectiveSystemCode) ?? systems[0];
  const systemType = selectedSystem?.type ?? "";
  const isSshCa = systemType === SSH_CA_CONNECTOR_TYPE;
  const sshConnection = isSshCa ? selectedSystem?.connection : undefined;
  const isGitHub = systemType === GITHUB_CONNECTOR_TYPE;
  const isKubernetes = systemType === KUBERNETES_CONNECTOR_TYPE;
  const kubernetesConnection = isKubernetes ? selectedSystem?.connection : undefined;

  const objectsQuery = useQuery({
    ...catalogSnapshotObjectsQueryOptions(
      effectiveSystemCode,
      isGitHub || isKubernetes ? "group" : undefined,
    ),
    enabled: isAdmin && Boolean(effectiveSystemCode),
  });

  const createMutation = useMutation(createEntitlementMutationOptions());
  const updateMutation = useMutation(updateEntitlementMutationOptions());
  const setOwnersMutation = useMutation(setEntitlementOwnersMutationOptions());
  const applyMutation = useMutation(applyEntitlementMutationOptions());
  const retireMutation = useMutation(retireEntitlementMutationOptions());
  const restoreMutation = useMutation(restoreEntitlementMutationOptions());
  const deleteMutation = useMutation(deleteEntitlementMutationOptions());
  const refreshMutation = useMutation(refreshSystemSnapshotMutationOptions());

  const [customOwners, setCustomOwners] = useState<OwnerPerson[]>([]);
  const [ownersDirty, setOwnersDirty] = useState(false);
  const [createMode, setCreateMode] = useState<ReconcileMode>("observe");
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [serverFieldErrors, setServerFieldErrors] = useState<Record<string, string>>({});
  const [formBannerError, setFormBannerError] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmState | null>(null);
  const [confirmFlags, setConfirmFlags] = useState({ removeRoles: false, enforce: false });
  const [applyError, setApplyError] = useState<ConnectorErrorReason | null>(null);

  const snapshotPoll = useJobPoll({
    invalidateQueryKeys: [systemKeys.adminList, systemKeys.objects(effectiveSystemCode)],
    onSuccess: () => {
      const sysName =
        systems.find((s) => s.code === effectiveSystemCode)?.name ?? effectiveSystemCode;
      toast.showSuccess(t("catalogAdmin.toast.snapshotRefreshed", { system: sysName }));
    },
  });

  const applyPoll = useJobPoll({
    invalidateQueryKeys: [
      catalogKeys.all,
      ...(entitlementId ? [catalogKeys.adminDetail(entitlementId)] : []),
    ],
    onSuccess: () => {
      setApplyError(null);
      toast.showSuccess(t("catalogAdmin.toast.applied"));
    },
    onError: (task) => {
      setApplyError(task?.error ?? "unknown");
    },
  });

  const formSchema = useMemo(
    () =>
      z
        .object({
          system: z.string().min(1),
          code: z
            .string()
            .trim()
            .min(1, t("catalogAdmin.err.codeRequired"))
            .regex(CODE_RE, t("catalogAdmin.err.codeFormat")),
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

  const initialValues = useMemo(
    () => buildInitialValues(detail, defaultSystemCode),
    [detail, defaultSystemCode],
  );

  const buildExternalRef = (values: ResourceFormValues, systemType: string): ExternalRef => {
    if (systemType === SSH_CA_CONNECTOR_TYPE) {
      return { object: buildSshPrincipal(values.ssh) };
    }
    if (systemType === GITHUB_CONNECTOR_TYPE) {
      return githubExternalRef(values);
    }
    if (systemType === KUBERNETES_CONNECTOR_TYPE) {
      return kubernetesExternalRef(values);
    }
    const fields = getMembershipFields(systemType);
    if (fields) {
      return fields.externalRef(values.externalObject, values.memberRole);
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
    return {
      object: values.externalObject.trim(),
    };
  };

  const executeSave = async (
    values: ResourceFormValues,
    flags: { removeRoles: boolean; enforce: boolean },
  ) => {
    setServerFieldErrors({});
    setFormBannerError(null);
    setConflictError(false);
    const detail = formDetailRef.current;

    const sys = systems.find((s) => s.code === values.system);
    const systemType = sys?.type ?? values.system;
    const externalRef = buildExternalRef(values, systemType);
    const reconcileMode = systemType === SSH_CA_CONNECTOR_TYPE ? "off" : createMode;

    if (reconcileMode === "enforce" && !flags.enforce && mode === "create") {
      setPendingConfirm({ kind: "enforce" });
      return;
    }

    if (mode === "edit" && detail && systemType === "keycloak") {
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
      if (mode === "create") {
        const created = await createMutation.mutateAsync({
          system: values.system,
          code: values.code.trim(),
          name: values.name.trim(),
          description: values.description.trim() || undefined,
          tags: collectCatalogTags(values.tags),
          details: values.details.trim() || undefined,
          linkMode,
          link: linkMode === "manual" ? link : undefined,
          externalRef,
          approvalClass: values.approvalClass,
          termPolicy: values.termPolicy,
          defaultTermDays,
          maxTermDays,
          approvalsRequired,
          isRequestable: values.isRequestable,
          managedBy: values.managedBy,
          reconcileMode,
        });

        if (customOwners.length > 0) {
          await setOwnersMutation.mutateAsync({
            id: created.id,
            body: { personIds: customOwners.map((o) => o.id) },
          });
        }

        await queryClient.invalidateQueries({ queryKey: catalogKeys.all });
        toast.showSuccess(t("catalogAdmin.toast.created"));
        void navigate({ to: `/admin/catalog/${created.id}` as "/" });
        return;
      }

      if (!detail || !entitlementId) return;

      const updated = await updateMutation.mutateAsync({
        id: entitlementId,
        body: {
          name: values.name.trim(),
          description:
            values.description === (detail.description ?? "")
              ? undefined
              : values.description.trim() || null,
          details:
            values.details === (detail.details ?? "") ? undefined : values.details.trim() || null,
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
          revision: detail.revision,
          ...(flags.removeRoles ? { confirm: true } : {}),
        },
      });

      if ("requestId" in updated) return;

      if (ownersDirty) {
        await setOwnersMutation.mutateAsync({
          id: entitlementId,
          body: { personIds: customOwners.map((o) => o.id) },
        });
        setOwnersDirty(false);
      }

      setConfirmFlags({ removeRoles: false, enforce: false });
      forceResetRef.current = true;
      form.setFieldValue("tags", { items: updated.tags, input: "" });
      await queryClient.invalidateQueries({ queryKey: catalogKeys.all });
      await queryClient.invalidateQueries({ queryKey: catalogKeys.adminDetail(entitlementId) });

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
          setConflictError(true);
          return;
        }
      }

      const display = governanceErrorDisplay(err, locale);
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
        const parsed = formSchema.safeParse(value);
        if (parsed.success) {
          return undefined;
        }
        const fields: Record<string, string> = {};
        for (const issue of parsed.error.issues) {
          const path = issue.path[0];
          if (typeof path === "string" && !(path in fields)) {
            fields[path] = path === "tags" ? catalogTagErrorText(issue.message, t) : issue.message;
          }
        }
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
  const formDetail = formDetailRef.current;
  const baselineValues = formDetail ? buildInitialValues(formDetail, defaultSystemCode) : undefined;
  const otherFieldsDirty =
    baselineValues !== undefined &&
    (ownersDirty || JSON.stringify(formValues) !== JSON.stringify(baselineValues));

  const resetDetail = (next: AdminEntitlementDetail) => {
    formDetailRef.current = next;
    form.reset(buildInitialValues(next, defaultSystemCode));
    setSelectedSystemCode(next.system.code);
    setCustomOwners(next.owners.filter(isDirectOwner));
    setOwnersDirty(false);
  };
  const refreshDetail = async () => {
    const result = await detailQuery.refetch({ throwOnError: true });
    if (!result.data) throw new Error("Missing access detail");
    resetDetail(result.data);
    setRefreshRequired(false);
  };
  const changeMode = async (reconcileMode: ReconcileMode) => {
    await queryClient.cancelQueries({
      queryKey: catalogKeys.adminDetail(entitlementId ?? 0),
      exact: true,
    });
    if (!detailQuery.data || !entitlementId) return;
    const result = await updateMutation.mutateAsync({
      id: entitlementId,
      body: { revision: detailQuery.data.revision, reconcileMode },
    });
    toast.showSuccess(
      t("requestId" in result ? "governance.pending.submitted" : "catalogAdmin.toast.saved"),
    );
    void queryClient.invalidateQueries({ queryKey: ["governance"] });
    void queryClient.invalidateQueries({ queryKey: catalogKeys.adminList() });
    void queryClient.invalidateQueries({ queryKey: driftKeys.list() });
    void queryClient.resetQueries({
      queryKey: catalogKeys.adminDetail(entitlementId),
      exact: true,
    });
    void queryClient.resetQueries({ queryKey: catalogKeys.detail(entitlementId), exact: true });
    onModeChanged();
  };

  useEffect(() => {
    if (mode === "edit" && detail) {
      if (initializedIdRef.current === detail.id && !forceResetRef.current) return;
      initializedIdRef.current = detail.id;
      forceResetRef.current = false;
      formDetailRef.current = detail;
      form.reset(buildInitialValues(detail, defaultSystemCode));
      setSelectedSystemCode(detail.system.code);
      setCustomOwners(detail.owners.filter(isDirectOwner));
      setOwnersDirty(false);
      setConflictError(false);
      setServerFieldErrors({});
      setFormBannerError(null);
    }
  }, [detail, defaultSystemCode, form, mode]);

  useEffect(() => {
    const firstSys = systems[0];
    if (mode === "create" && firstSys && !selectedSystemCode) {
      setSelectedSystemCode(firstSys.code);
      form.setFieldValue("system", firstSys.code);
    }
  }, [form, mode, selectedSystemCode, systems]);

  useEffect(() => {
    if (!detail) {
      prevApplyRef.current = null;
      return;
    }
    const prev = prevApplyRef.current;
    if (prev && prev.id === detail.id && isApplyPending(prev.applyState)) {
      if (detail.applyState === "applied") {
        setApplyError(null);
        toast.showSuccess(t("catalogAdmin.toast.applied"));
        void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
      } else if (detail.applyState === "failed") {
        setApplyError(detail.lastApplyError ?? "unknown");
        void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
      }
    }
    prevApplyRef.current = { id: detail.id, applyState: detail.applyState };
  }, [detail, queryClient, t, toast]);

  if (meQuery.data && !isAdmin) {
    return <NoAccessState requiredAccess="admin" />;
  }

  if (
    mode === "edit" &&
    detailQuery.error instanceof ApiError &&
    detailQuery.error.is("not_found")
  ) {
    return <NotFoundState />;
  }

  if (
    mode === "edit" &&
    detailQuery.error instanceof ApiError &&
    detailQuery.error.is("forbidden")
  ) {
    return (
      <NoAccessState
        requiredAccess="admin"
        description={getErrorDisplay(detailQuery.error, locale).description}
      />
    );
  }

  if (systemsQuery.isLoading || (mode === "edit" && detailQuery.isLoading)) {
    return (
      <div className="stack">
        <PageHead
          title={
            mode === "create"
              ? t("catalogAdmin.form.createTitle")
              : t("catalogAdmin.form.editTitle", { name: "…" })
          }
        />
        <Panel>
          <SkeletonRows rows={6} />
        </Panel>
      </div>
    );
  }

  if (systemsQuery.isError && !systemsQuery.data) {
    return (
      <Panel>
        <BlockErrorState
          description={getErrorDisplay(systemsQuery.error, locale).description}
          onRetry={() => void systemsQuery.refetch()}
        />
      </Panel>
    );
  }

  if (mode === "edit" && (refreshRequired || !detail)) {
    return (
      <Panel>
        <BlockErrorState
          description={getErrorDisplay(detailQuery.error, locale).description}
          onRetry={() => void refreshDetail().catch(() => setRefreshRequired(true))}
        />
      </Panel>
    );
  }

  const membershipFields = getMembershipFields(systemType);
  const systemCeiling = detail?.ceiling ?? selectedSystem?.effectiveCeiling ?? "observe";
  const activeGrantsCount = detail?.activeGrantsCount ?? 0;
  const pendingItemsCount = detail?.pendingItemsCount ?? 0;
  const canDelete = mode === "edit" && activeGrantsCount === 0 && pendingItemsCount === 0;
  const inheritedOwners: OwnerPerson[] = detail
    ? detail.owners.filter((o) => o.inherited)
    : (selectedSystem?.owners?.map((o) => ({ ...o, inherited: true })) ?? []);
  const effectiveApplyState =
    applyPoll.isPolling && detail?.applyState !== "retrying"
      ? "pending"
      : applyError
        ? "failed"
        : detail?.applyState;
  const effectiveApplyError = applyError ?? detail?.lastApplyError;
  const applyHint =
    effectiveApplyState === "failed"
      ? getConnectorActionHint(locale, effectiveApplyError ?? "unknown")
      : detail &&
        effectiveApplyState &&
        getApplyStateHint(effectiveApplyState, detail.system.name, t);
  const isSubmitting =
    createMutation.isPending || updateMutation.isPending || setOwnersMutation.isPending;
  const isLifecycleBusy =
    retireMutation.isPending || restoreMutation.isPending || deleteMutation.isPending;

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
    refreshMutation.mutate(effectiveSystemCode, {
      onSuccess: (accepted) => {
        snapshotPoll.start(accepted.taskId);
      },
    });
  };

  const handleRetryApply = () => {
    if (!entitlementId) return;
    setApplyError(null);
    applyMutation.mutate(entitlementId, {
      onSuccess: (accepted) => {
        applyPoll.start(accepted.taskId);
      },
      onError: (err) => {
        const code =
          err instanceof ApiError && err.reason ? (err.reason as ConnectorErrorReason) : "unknown";
        setApplyError(code);
      },
    });
  };

  const handleReloadConflict = async () => {
    setConflictError(false);
    forceResetRef.current = true;
    await detailQuery.refetch();
  };

  const handleConfirmModal = () => {
    if (!pendingConfirm) return;
    const { kind } = pendingConfirm;

    if (kind === "enforce") {
      const nextFlags = { ...confirmFlags, enforce: true };
      setConfirmFlags(nextFlags);
      setPendingConfirm(null);
      void executeSave(form.state.values, nextFlags);
      return;
    }

    if (kind === "removeRoles") {
      const nextFlags = { ...confirmFlags, removeRoles: true };
      setConfirmFlags(nextFlags);
      setPendingConfirm(null);
      void executeSave(form.state.values, nextFlags);
      return;
    }

    if (!entitlementId || !detail) return;

    if (kind === "retire") {
      retireMutation.mutate(
        { id: entitlementId, body: { revision: detail.revision } },
        {
          onSuccess: (res) => {
            setPendingConfirm(null);
            void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
            void queryClient.invalidateQueries({
              queryKey: catalogKeys.adminDetail(entitlementId),
            });
            toast.showSuccess(t("catalogAdmin.toast.retired", { count: res.cancelledItems }));
          },
          onError: (err) => {
            setPendingConfirm((prev) =>
              prev ? { ...prev, error: getErrorDisplay(err, locale).description } : null,
            );
          },
        },
      );
      return;
    }

    if (kind === "restore") {
      restoreMutation.mutate(
        { id: entitlementId, body: { revision: detail.revision } },
        {
          onSuccess: () => {
            setPendingConfirm(null);
            void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
            void queryClient.invalidateQueries({
              queryKey: catalogKeys.adminDetail(entitlementId),
            });
            toast.showSuccess(t("catalogAdmin.toast.restored", { name: detail.name }));
          },
          onError: (err) => {
            setPendingConfirm((prev) =>
              prev ? { ...prev, error: getErrorDisplay(err, locale).description } : null,
            );
          },
        },
      );
      return;
    }

    deleteMutation.mutate(entitlementId, {
      onSuccess: () => {
        setPendingConfirm(null);
        void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
        toast.showSuccess(t("catalogAdmin.toast.deleted", { name: detail.name }));
        void navigate({ to: "/catalog", search: { tab: "manage" } });
      },
      onError: (err) => {
        const message = getErrorDisplay(err, locale).description;
        setPendingConfirm((prev) => (prev ? { ...prev, error: message } : null));
      },
    });
  };

  return (
    <div className="stack">
      <PageHead
        crumbs={
          <>
            <Link to="/catalog" search={{ tab: "manage" }}>
              {t("catalogAdmin.form.crumbsCatalog")}
            </Link>
            <span aria-hidden="true">/</span>
            <span>
              {mode === "create" ? t("catalogAdmin.form.crumbsNew") : (detail?.name ?? "")}
            </span>
          </>
        }
        title={
          mode === "create"
            ? t("catalogAdmin.form.createTitle")
            : t("catalogAdmin.form.editTitle", { name: detail?.name ?? "" })
        }
        who={
          mode === "edit" && detail ? (
            <>
              <SystemMark
                name={detail.system.name}
                code={detail.system.code}
                mark={detail.system.mark}
                iconAt={detail.system.iconAt}
                size={24}
              />
              <span>{detail.system.name}</span>
              <span aria-hidden="true">·</span>
              <span className="mono">{detail.code}</span>
            </>
          ) : undefined
        }
        actions={
          mode === "edit" && detail ? (
            <Link to={`/catalog/${detail.id}` as "/"} className="btn s">
              {t("catalogAdmin.actionOpenCard")}
            </Link>
          ) : undefined
        }
      />

      {conflictError ? (
        <Banner
          tone="err"
          action={
            <Button variant="tertiary" size="sm" onClick={() => void handleReloadConflict()}>
              {t("catalogAdmin.form.conflictReload")}
            </Button>
          }
        >
          {t("catalogAdmin.form.conflictTitle")}
        </Banner>
      ) : null}

      {formBannerError ? <Banner tone="err">{formBannerError}</Banner> : null}

      <div className="fcols">
        <form
          ref={formRef}
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void form.handleSubmit();
          }}
        >
          <fieldset className="stack border-0 m-0 p-0">
            <Panel>
              <PanelHeader title={t("catalogAdmin.form.sectionProperties")} />
              <PanelBody pad>
                <div className="col gap-ui-16">
                  {mode === "create" ? (
                    <form.Field name="system">
                      {(field) => (
                        <SelectField
                          id="catalog-admin-system"
                          label={t("catalogAdmin.form.system")}
                          value={field.state.value}
                          options={systems.map((sys) => ({ value: sys.code, label: sys.name }))}
                          onValueChange={(nextSys) => {
                            field.handleChange(nextSys);
                            setSelectedSystemCode(nextSys);
                            form.setFieldValue("externalObject", "");
                            form.setFieldValue("githubLevel", "");
                            form.setFieldValue("githubMaxLevel", "");
                            form.setFieldValue("kubernetesLevel", "");
                            form.setFieldValue("kubernetesMaxLevel", "");
                            form.setFieldValue("ssh", splitSshPrincipal(""));
                            form.setFieldValue("realmRoles", []);
                            form.setFieldValue("clientRoles", {});
                          }}
                        />
                      )}
                    </form.Field>
                  ) : (
                    <TextField
                      id="catalog-admin-system-ro"
                      label={t("catalogAdmin.form.system")}
                      value={detail?.system.name ?? ""}
                      readOnly
                    />
                  )}

                  <form.Field name="code">
                    {(field) => {
                      const err =
                        serverFieldErrors.code ??
                        (field.state.meta.errors[0]
                          ? String(field.state.meta.errors[0])
                          : undefined);
                      return (
                        <TextField
                          id="catalog-admin-code"
                          label={t("catalogAdmin.form.code")}
                          placeholder={t("catalogAdmin.form.codePlaceholder")}
                          hint={mode === "create" ? t("catalogAdmin.form.codeHint") : undefined}
                          value={field.state.value}
                          readOnly={mode === "edit"}
                          error={err}
                          onBlur={field.handleBlur}
                          onChange={(e) => field.handleChange(e.target.value)}
                        />
                      );
                    }}
                  </form.Field>

                  <form.Field name="name">
                    {(field) => {
                      const err =
                        serverFieldErrors.name ??
                        (field.state.meta.errors[0]
                          ? String(field.state.meta.errors[0])
                          : undefined);
                      return (
                        <TextField
                          id="catalog-admin-name"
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
                        id="catalog-admin-description"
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
                        id="catalog-admin-tags"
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
                        id="catalog-admin-details"
                        value={field.state.value}
                        error={
                          serverFieldErrors.details ??
                          (field.state.meta.errors[0]
                            ? String(field.state.meta.errors[0])
                            : undefined)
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
                              id="catalog-admin-link"
                              value={field.state.value}
                              preview={object === detail?.externalRef.object ? detail : undefined}
                              systemName={selectedSystem?.name ?? effectiveSystemCode}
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
                        id="catalog-admin-requestable"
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
                                  {
                                    value: "perpetual",
                                    label: t("catalogAdmin.form.termPerpetual"),
                                  },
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
                                    id="catalog-admin-default-days"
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
                                    id="catalog-admin-max-days"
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
                    errorCode={snapshotPoll.errorCode}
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
                        readOnly={mode === "edit" && activeGrantsCount > 0}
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
                                idPrefix="catalog-admin"
                                connection={selectedSystem?.connection}
                                snapshotObjects={objectsQuery.data?.items ?? []}
                                isLoadingObjects={objectsQuery.isLoading}
                                objectLocked={mode === "edit" && activeGrantsCount > 0}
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
                                idPrefix="catalog-admin"
                                connection={kubernetesConnection}
                                snapshotObjects={objectsQuery.data?.items ?? []}
                                isLoadingObjects={objectsQuery.isLoading}
                                namespaceLocked={mode === "edit" && activeGrantsCount > 0}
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
                              isPathLocked={mode === "edit" && activeGrantsCount > 0}
                              snapshotObjects={objectsQuery.data?.items ?? []}
                              snapshotMissing={Boolean(
                                objectsQuery.data !== undefined
                                  ? objectsQuery.data.snapshotMissing
                                  : selectedSystem?.snapshotMissing,
                              )}
                              isLoadingObjects={objectsQuery.isLoading}
                              isRefreshingSnapshot={
                                refreshMutation.isPending || snapshotPoll.isPolling
                              }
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
                          (field.state.meta.errors[0]
                            ? String(field.state.meta.errors[0])
                            : undefined);
                        return (
                          <TextField
                            id="catalog-admin-external-object"
                            label={t(
                              membershipFields?.label ?? "catalogAdmin.form.externalObjectPath",
                            )}
                            placeholder={t(
                              membershipFields?.placeholder ??
                                "catalogAdmin.form.externalObjectPlaceholder",
                            )}
                            hint={
                              mode === "edit" && activeGrantsCount > 0
                                ? t("catalogAdmin.form.groupPathLocked")
                                : t(
                                    membershipFields?.hint ??
                                      "catalogAdmin.form.externalObjectHint",
                                  )
                            }
                            value={
                              membershipFields
                                ? field.state.value.replace(/^group:/, "")
                                : field.state.value
                            }
                            readOnly={mode === "edit" && activeGrantsCount > 0}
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
                            id="catalog-admin-member-role"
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
                                idPrefix="catalog-admin"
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
                  <ReconciliationFields
                    managedBy={managedBy.state.value}
                    initialManagedBy={detail?.managedBy ?? "dopusk"}
                    leadsManagementEnabled={
                      settingsQuery.data?.settings.leadsManagementEnabled === true
                    }
                    mode={detail?.reconcileMode ?? createMode}
                    reconcileOffOnly={isSshCa}
                    systemName={selectedSystem?.name ?? effectiveSystemCode}
                    systemCeiling={systemCeiling}
                    modeControl={
                      mode === "edit" && detail ? (
                        <ModeChangeControl
                          value={detail.reconcileMode}
                          modes={reconcileModeSchema.options.filter((value) =>
                            isSshCa
                              ? value === "off"
                              : detail.managedBy === "dopusk" || value !== "enforce",
                          )}
                          label={t("catalogAdmin.form.reconcileMode")}
                          disabled={otherFieldsDirty || isSubmitting}
                          onSave={changeMode}
                          enforceDescription={
                            systemCeiling === "enforce"
                              ? t("catalogAdmin.dialog.enforceBody")
                              : systemCeiling === "off"
                                ? t("catalogAdmin.dialog.enforceBodyCeilingOff", {
                                    system: selectedSystem?.name ?? detail.system.name,
                                  })
                                : t("catalogAdmin.dialog.enforceBodyCeiling", {
                                    system: selectedSystem?.name ?? detail.system.name,
                                  })
                          }
                        />
                      ) : undefined
                    }
                    onManagedByChange={(value) => {
                      if (!detail && value === "leads" && createMode === "enforce") {
                        setCreateMode("observe");
                        setConfirmFlags((prev) => ({ ...prev, enforce: false }));
                      }
                      managedBy.handleChange(value);
                    }}
                    onModeChange={(value) => {
                      setCreateMode(value);
                      setConfirmFlags((prev) => ({ ...prev, enforce: false }));
                    }}
                  />
                )}
              </form.Field>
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
                {mode === "create"
                  ? t("catalogAdmin.form.createBtn")
                  : t("catalogAdmin.form.saveBtn")}
              </Button>
              <Link to="/catalog" search={{ tab: "manage" }} className="btn t m">
                {t("common.cancel")}
              </Link>
              {mode === "create" ? (
                <span className="sm mu">{t("catalogAdmin.form.afterSaveBody")}</span>
              ) : null}
            </div>
          </Panel>
        </form>

        <aside className="stack">
          {mode === "create" ? (
            <Panel>
              <PanelHeader title={t("catalogAdmin.form.afterSaveTitle")} />
              <PanelBody pad>
                <p className="sm mu">{t("catalogAdmin.form.afterSaveBody")}</p>
              </PanelBody>
            </Panel>
          ) : detail ? (
            <>
              <Panel>
                <PanelHeader title={t("catalogAdmin.colState")} />
                <PanelBody pad>
                  <div className="col gap-ui-12">
                    {detail.retired
                      ? renderEntitlementState(detail, locale, t)
                      : effectiveApplyState &&
                        renderApplyState(effectiveApplyState, effectiveApplyError, locale, t)}
                    {applyHint && !detail.retired ? <p className="sm mu">{applyHint}</p> : null}

                    {effectiveApplyState === "failed" && !detail.retired && !applyPoll.isPolling ? (
                      <div>
                        <Button
                          variant="secondary"
                          size="sm"
                          busy={applyMutation.isPending || applyPoll.isPolling}
                          busyLabel={t("common.sending")}
                          onClick={handleRetryApply}
                        >
                          {t("common.retry")}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </PanelBody>
              </Panel>

              <Panel>
                <PanelHeader title={t("catalogAdmin.form.sectionLifecycle")} />
                <PanelBody pad>
                  <dl className="dl">
                    <div>
                      <dt>{t("catalogAdmin.form.activeAccess")}</dt>
                      <dd className="b">{activeGrantsCount}</dd>
                    </div>
                    <div>
                      <dt>{t("catalogAdmin.form.pendingRequests")}</dt>
                      <dd className="b">{pendingItemsCount}</dd>
                    </div>
                    {detail.retired ? (
                      <div>
                        <dt>{t("catalogAdmin.colState")}</dt>
                        <dd>
                          {detail.retiredAt
                            ? t("catalogAdmin.state.retired", {
                                date: formatDate(detail.retiredAt, locale, "shortMonth"),
                              })
                            : t("catalogAdmin.state.retiredNoDate")}
                        </dd>
                      </div>
                    ) : null}
                    <div>
                      <dt>{t("catalogAdmin.form.deletion")}</dt>
                      <dd className="sm mu">
                        {canDelete
                          ? t("catalogAdmin.form.deletionAllowed")
                          : t("catalogAdmin.form.deletionBlocked")}
                      </dd>
                    </div>
                  </dl>
                </PanelBody>
                <PanelFooter>
                  <div className="acts">
                    {detail.retired ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setPendingConfirm({ kind: "restore" })}
                      >
                        {t("catalogAdmin.actionRestore")}
                      </Button>
                    ) : (
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={() => setPendingConfirm({ kind: "retire" })}
                      >
                        {t("catalogAdmin.actionRetire")}
                      </Button>
                    )}
                    {canDelete ? (
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={() => setPendingConfirm({ kind: "delete" })}
                      >
                        {t("catalogAdmin.actionDelete")}
                      </Button>
                    ) : null}
                  </div>
                </PanelFooter>
              </Panel>
            </>
          ) : null}
        </aside>
      </div>

      {pendingConfirm ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open && !isSubmitting && !isLifecycleBusy) {
              setPendingConfirm(null);
            }
          }}
          title={
            pendingConfirm.kind === "removeRoles"
              ? t("catalogAdmin.dialog.removeRoleTitle", {
                  count: pendingConfirm.affectedCount ?? 0,
                })
              : pendingConfirm.kind === "enforce"
                ? t("catalogAdmin.dialog.enforceTitle", {
                    name: form.state.values.name || detail?.name || "",
                  })
                : pendingConfirm.kind === "retire"
                  ? t("catalogAdmin.dialog.retireTitle", { name: detail?.name ?? "" })
                  : pendingConfirm.kind === "restore"
                    ? t("catalogAdmin.dialog.restoreTitle", { name: detail?.name ?? "" })
                    : t("catalogAdmin.dialog.deleteTitle", { name: detail?.name ?? "" })
          }
          description={
            pendingConfirm.kind === "removeRoles"
              ? t("catalogAdmin.dialog.removeRoleBody", {
                  count: pendingConfirm.affectedCount ?? 0,
                })
              : pendingConfirm.kind === "enforce"
                ? systemCeiling === "enforce"
                  ? t("catalogAdmin.dialog.enforceBody")
                  : systemCeiling === "off"
                    ? t("catalogAdmin.dialog.enforceBodyCeilingOff", {
                        system: selectedSystem?.name ?? effectiveSystemCode,
                      })
                    : t("catalogAdmin.dialog.enforceBodyCeiling", {
                        system: selectedSystem?.name ?? effectiveSystemCode,
                      })
                : pendingConfirm.kind === "retire"
                  ? t("catalogAdmin.dialog.retireBody", {
                      pending: pendingItemsCount,
                      active: activeGrantsCount,
                    })
                  : pendingConfirm.kind === "restore"
                    ? t("catalogAdmin.dialog.restoreBody")
                    : t("catalogAdmin.dialog.deleteBody")
          }
          confirmLabel={
            pendingConfirm.kind === "removeRoles"
              ? t("catalogAdmin.dialog.removeRoleConfirm")
              : pendingConfirm.kind === "enforce"
                ? t("catalogAdmin.dialog.enforceConfirm")
                : pendingConfirm.kind === "retire"
                  ? t("catalogAdmin.dialog.retireConfirm")
                  : pendingConfirm.kind === "restore"
                    ? t("catalogAdmin.dialog.restoreConfirm")
                    : t("catalogAdmin.dialog.deleteConfirm")
          }
          cancelLabel={
            pendingConfirm.kind === "enforce" || pendingConfirm.kind === "restore"
              ? t("common.back")
              : t("common.keep")
          }
          intent={
            pendingConfirm.kind === "enforce" || pendingConfirm.kind === "restore"
              ? "default"
              : "destructive"
          }
          busy={isSubmitting || isLifecycleBusy}
          busyLabel={t("common.sending")}
          error={pendingConfirm.error}
          onConfirm={handleConfirmModal}
        />
      ) : null}
    </div>
  );
}
