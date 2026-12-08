import { type CatalogDetail, type ConnectorErrorReason, parseResourceLink } from "@dopusk/contract";
import {
  Button,
  ConfirmDialog,
  InfoDialog,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  SystemMark,
  Tag,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminEntitlementQueryOptions,
  adminKeys,
  applyEntitlementMutationOptions,
  catalogKeys,
  deleteEntitlementMutationOptions,
  meQueryOptions,
  restoreEntitlementMutationOptions,
  retireEntitlementMutationOptions,
  useEffectiveSettings,
} from "../../services";
import { ApplicationMark } from "../applications/ApplicationMark";
import { AssignApplicationDialog } from "../applications/AssignApplicationDialog";
import { isInheritedOnlyOwner } from "../catalog/owners";
import {
  formatTermSummary,
  getApplyStateHint,
  getApprovalClassLabel,
  getModeLabel,
  isApplyPending,
  renderApplyState,
  renderEntitlementState,
} from "../catalog-admin/CatalogAdminShared";
import { getConnectorActionHint } from "../drift/driftHelpers";
import { type EntityLinkViewer, PersonLink, SystemLink } from "../links";
import { accessLevelLabel } from "../request-form/accessLevel";
import { BlockErrorState } from "../shell/StateScreens";
import { useJobPoll } from "../tasks/useJobPoll";
import { HierarchyLinks } from "./HierarchyLinks";

export interface ResourceSidebarProps {
  detail: CatalogDetail;
  viewer: EntityLinkViewer;
  isOwnerOrAdmin: boolean;
  isAdmin: boolean;
  showLifecycle?: boolean;
}

type LifecycleConfirmKind = "retire" | "restore" | "delete";

export function ResourceSidebar({
  detail,
  viewer,
  isOwnerOrAdmin,
  isAdmin,
  showLifecycle = false,
}: ResourceSidebarProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQueryOptions());
  const { data: settings } = useEffectiveSettings();

  const adminDetailQuery = useQuery({
    ...adminEntitlementQueryOptions(detail.id),
    enabled: isOwnerOrAdmin,
  });

  const applyMutation = useMutation(applyEntitlementMutationOptions());
  const retireMutation = useMutation(retireEntitlementMutationOptions());
  const restoreMutation = useMutation(restoreEntitlementMutationOptions());
  const deleteMutation = useMutation(deleteEntitlementMutationOptions());

  const [applyError, setApplyError] = useState<ConnectorErrorReason | null>(null);
  const [applicationDialog, setApplicationDialog] = useState(false);
  const [lifecycleConfirm, setLifecycleConfirm] = useState<{
    kind: LifecycleConfirmKind;
    error?: string;
  } | null>(null);

  const applyPoll = useJobPoll({
    invalidateQueryKeys: [
      catalogKeys.all,
      catalogKeys.detail(detail.id),
      catalogKeys.adminDetail(detail.id),
      adminKeys.audit({ objectType: "entitlement", objectId: detail.id }),
    ],
    onSuccess: () => {
      setApplyError(null);
      toast.showSuccess(t("catalogAdmin.toast.applied"));
    },
    onError: (task) => {
      setApplyError(task?.error ?? "unknown");
    },
  });

  useEffect(() => {
    if (detail.applyState === "applied" || isApplyPending(detail.applyState)) {
      setApplyError(null);
    }
  }, [detail.applyState]);

  const handleRetryApply = () => {
    setApplyError(null);
    applyMutation.mutate(detail.id, {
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

  const adminDetail = adminDetailQuery.data;
  const hasAdminDetail = Boolean(adminDetail && !adminDetailQuery.isError);
  const activeGrantsCount = adminDetail?.activeGrantsCount ?? 0;
  const pendingItemsCount = adminDetail?.pendingItemsCount ?? 0;
  const canDelete = hasAdminDetail && activeGrantsCount === 0 && pendingItemsCount === 0;
  const isLifecycleBusy =
    retireMutation.isPending || restoreMutation.isPending || deleteMutation.isPending;

  const effectiveApplyState =
    applyPoll.isPolling && detail.applyState !== "retrying"
      ? "pending"
      : applyError
        ? "failed"
        : detail.applyState;
  const effectiveApplyError = applyError ?? detail.lastApplyError;
  const applyHint =
    effectiveApplyState === "failed"
      ? isAdmin
        ? getConnectorActionHint(locale, effectiveApplyError ?? "unknown")
        : null
      : effectiveApplyState && getApplyStateHint(effectiveApplyState, detail.system.name, t);
  const effectiveMode = detail.effectiveMode ?? detail.reconcileMode;
  const maxLevel = detail.levels?.at(-1);
  const address = detail.link ? parseResourceLink(detail.link.url) : undefined;

  const handleLifecycleConfirm = () => {
    if (!lifecycleConfirm || !adminDetail) return;
    const revision = adminDetail.revision;
    if (lifecycleConfirm.kind === "retire") {
      retireMutation.mutate(
        { id: detail.id, body: { revision } },
        {
          onSuccess: (res) => {
            setLifecycleConfirm(null);
            void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
            void queryClient.invalidateQueries({ queryKey: catalogKeys.detail(detail.id) });
            void queryClient.invalidateQueries({ queryKey: catalogKeys.adminDetail(detail.id) });
            void queryClient.invalidateQueries({
              queryKey: adminKeys.audit({ objectType: "entitlement", objectId: detail.id }),
            });
            toast.showSuccess(t("catalogAdmin.toast.retired", { count: res.cancelledItems }));
          },
          onError: (err) => {
            setLifecycleConfirm((prev) =>
              prev ? { ...prev, error: getErrorDisplay(err, locale).description } : null,
            );
          },
        },
      );
      return;
    }

    if (lifecycleConfirm.kind === "restore") {
      restoreMutation.mutate(
        { id: detail.id, body: { revision } },
        {
          onSuccess: () => {
            setLifecycleConfirm(null);
            void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
            void queryClient.invalidateQueries({ queryKey: catalogKeys.detail(detail.id) });
            void queryClient.invalidateQueries({ queryKey: catalogKeys.adminDetail(detail.id) });
            void queryClient.invalidateQueries({
              queryKey: adminKeys.audit({ objectType: "entitlement", objectId: detail.id }),
            });
            toast.showSuccess(t("catalogAdmin.toast.restored", { name: adminDetail.name }));
          },
          onError: (err) => {
            setLifecycleConfirm((prev) =>
              prev ? { ...prev, error: getErrorDisplay(err, locale).description } : null,
            );
          },
        },
      );
      return;
    }

    deleteMutation.mutate(detail.id, {
      onSuccess: () => {
        setLifecycleConfirm(null);
        void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
        toast.showSuccess(t("catalogAdmin.toast.deleted", { name: adminDetail.name }));
        void navigate({ to: "/catalog", search: { tab: "manage" } });
      },
      onError: (err) => {
        const message = getErrorDisplay(err, locale).description;
        setLifecycleConfirm((prev) => (prev ? { ...prev, error: message } : null));
      },
    });
  };

  return (
    <aside className="stack">
      <Panel>
        <PanelHeader title={t("resourceCard.sidebar.properties")} />
        <PanelBody pad>
          <dl className="dl">
            <div>
              <dt>{t("resourceCard.sidebar.system")}</dt>
              <dd>
                <span className="row gap-ui-8">
                  <SystemMark
                    name={detail.system.name}
                    code={detail.system.code}
                    mark={detail.system.mark}
                    iconAt={detail.system.iconAt}
                    size={24}
                  />
                  <SystemLink system={detail.system} viewer={viewer} />
                </span>
              </dd>
            </div>
            <div>
              <dt>{t("resourceCard.sidebar.code")}</dt>
              <dd className="mono13">{detail.code}</dd>
            </div>
            {detail.application || (isAdmin && !detail.retired) ? (
              <div>
                <dt>{t("applications.label")}</dt>
                <dd>
                  <span className="row gap-ui-8">
                    {detail.application ? (
                      <>
                        <ApplicationMark application={detail.application} />
                        <Link
                          to="/catalog"
                          search={{ applicationId: detail.application.id }}
                          className="cut"
                          title={detail.application.name}
                        >
                          {detail.application.name}
                        </Link>
                      </>
                    ) : null}
                    {isAdmin && !detail.retired ? (
                      <Button
                        variant="tertiary"
                        size="sm"
                        onClick={() => setApplicationDialog(true)}
                      >
                        {t(
                          detail.application
                            ? "applications.assign.change"
                            : "applications.actionAssign",
                        )}
                      </Button>
                    ) : null}
                  </span>
                </dd>
              </div>
            ) : null}
            {address ? (
              <div>
                <dt>{t("resourceCard.sidebar.address")}</dt>
                <dd>
                  <a
                    className="mono underline wrap-anywhere"
                    href={address.href}
                    title={address.href}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {address.host}
                  </a>
                </dd>
              </div>
            ) : null}
            {detail.tags.length ? (
              <div>
                <dt>{t("catalog.tags.label")}</dt>
                <dd className="catalog-tags">
                  {detail.tags.map((tag) => (
                    <Link
                      key={tag}
                      to="/catalog"
                      search={{ tag }}
                      className="tag catalog-tag-action"
                      title={tag}
                    >
                      <span className="cut">{tag}</span>
                    </Link>
                  ))}
                </dd>
              </div>
            ) : null}
            <div>
              <dt>{t("resourceCard.sidebar.approvalClass")}</dt>
              <dd>{getApprovalClassLabel(detail.approvalClass, t)}</dd>
            </div>
            <div>
              <dt>{t("resourceCard.sidebar.approvals")}</dt>
              <dd>
                {detail.approvalsRequired === 2
                  ? t("catalogAdmin.form.approvalsTwo")
                  : t("catalogAdmin.form.approvalsOne")}
              </dd>
            </div>
            {detail.defaultLevel && maxLevel ? (
              <>
                <div>
                  <dt>{t("common.defaultAccessLevel")}</dt>
                  <dd>{accessLevelLabel(detail.defaultLevel, t)}</dd>
                </div>
                <div>
                  <dt>{t("common.maxAccessLevel")}</dt>
                  <dd>{accessLevelLabel(maxLevel, t)}</dd>
                </div>
              </>
            ) : null}
            <div>
              <dt>{t("common.managedBy")}</dt>
              <dd>{t(`common.managedBy.${detail.managedBy}`)}</dd>
            </div>
            <div>
              <dt>{t("resourceCard.sidebar.duration")}</dt>
              <dd>{formatTermSummary(detail.term, locale, t)}</dd>
            </div>
            <div>
              <dt>{t("resourceCard.sidebar.requestable")}</dt>
              <dd>{detail.isRequestable ? t("catalogAdmin.yes") : t("catalogAdmin.no")}</dd>
            </div>
            {isOwnerOrAdmin && effectiveApplyState ? (
              <div>
                <dt>{t("resourceCard.sidebar.applyState")}</dt>
                <dd>
                  <div className="col gap-2">
                    {detail.retired
                      ? renderEntitlementState(
                          {
                            retired: Boolean(detail.retired),
                            retiredAt: detail.retiredAt,
                            draft: Boolean(detail.draft),
                            applyState: effectiveApplyState,
                            lastApplyError: effectiveApplyError,
                          },
                          locale,
                          t,
                        )
                      : renderApplyState(effectiveApplyState, effectiveApplyError, locale, t)}
                    {applyHint && !detail.retired ? <p className="sm mu">{applyHint}</p> : null}
                    {isAdmin &&
                    effectiveApplyState === "failed" &&
                    !detail.retired &&
                    !applyPoll.isPolling ? (
                      <span className="acts">
                        <Button
                          variant="secondary"
                          size="sm"
                          busy={applyMutation.isPending || applyPoll.isPolling}
                          busyLabel={t("common.sending")}
                          onClick={handleRetryApply}
                        >
                          {t("common.retry")}
                        </Button>
                      </span>
                    ) : null}
                  </div>
                </dd>
              </div>
            ) : null}
            {isOwnerOrAdmin && detail.reconcileMode ? (
              <div>
                <dt>{t("resourceCard.sidebar.reconciliation")}</dt>
                <dd>
                  <span className="col gap-ui-4">
                    <span>{getModeLabel(detail.reconcileMode, t)}</span>
                    {detail.effectiveMode && detail.effectiveMode !== detail.reconcileMode ? (
                      <span className="sm mu">
                        {t("catalogAdmin.effectiveMode", {
                          mode: getModeLabel(detail.effectiveMode, t),
                        })}
                      </span>
                    ) : null}
                    {detail.ceiling ? (
                      <span className="sm mu">
                        {t("catalogAdmin.form.systemCeiling", {
                          system: detail.system.name,
                          mode: getModeLabel(detail.ceiling, t),
                        })}
                      </span>
                    ) : null}
                    {effectiveMode ? (
                      <span className="sm mu">
                        {t(`resourceCard.sidebar.modeHint.${effectiveMode}`)}
                      </span>
                    ) : null}
                  </span>
                </dd>
              </div>
            ) : null}
          </dl>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader
          title={t("resourceCard.sidebar.owners")}
          subtitle={detail.owners.length > 0 ? String(detail.owners.length) : undefined}
        />
        <PanelBody pad={detail.owners.length === 0}>
          {detail.owners.length === 0 ? (
            <p className="sm mu">{t("resourceCard.sidebar.ownersEmpty")}</p>
          ) : (
            <div>
              {detail.owners.map((owner) => (
                <div key={owner.id} className="li">
                  <PersonLink
                    person={owner}
                    viewer={{ me, settings }}
                    avatarSize={24}
                    showLogin
                    className="b flex-fill"
                  />
                  {isInheritedOnlyOwner(owner) ? (
                    <Tag>{t("catalogAdmin.form.inheritedFromSystem")}</Tag>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </PanelBody>
      </Panel>

      {isOwnerOrAdmin && adminDetail?.covers ? (
        <HierarchyLinks
          detail={adminDetail}
          canEdit={isAdmin && !detail.levels && !detail.retired}
        />
      ) : null}

      {isAdmin && showLifecycle ? (
        <Panel>
          <PanelHeader title={t("catalogAdmin.form.sectionLifecycle")} />
          <PanelBody pad={hasAdminDetail}>
            {adminDetailQuery.isLoading ? (
              <SkeletonRows rows={3} />
            ) : adminDetailQuery.isError || !adminDetail ? (
              <BlockErrorState
                description={
                  adminDetailQuery.error
                    ? getErrorDisplay(adminDetailQuery.error, locale).description
                    : t("state.loadErrorBody")
                }
                onRetry={() => void adminDetailQuery.refetch()}
              />
            ) : (
              <dl className="dl">
                <div>
                  <dt>{t("catalogAdmin.form.activeAccess")}</dt>
                  <dd className="b">{activeGrantsCount}</dd>
                </div>
                <div>
                  <dt>{t("catalogAdmin.form.pendingRequests")}</dt>
                  <dd className="b">{pendingItemsCount}</dd>
                </div>
                <div>
                  <dt>{t("catalogAdmin.form.deletion")}</dt>
                  <dd className="sm mu">
                    {canDelete
                      ? t("catalogAdmin.form.deletionAllowed")
                      : t("catalogAdmin.form.deletionBlocked")}
                  </dd>
                </div>
              </dl>
            )}
          </PanelBody>
          {hasAdminDetail && adminDetail ? (
            <PanelFooter>
              <div className="acts">
                {adminDetail.retired ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setLifecycleConfirm({ kind: "restore" })}
                  >
                    {t("catalogAdmin.actionRestore")}
                  </Button>
                ) : (
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() => setLifecycleConfirm({ kind: "retire" })}
                  >
                    {t("catalogAdmin.actionRetire")}
                  </Button>
                )}
                {canDelete ? (
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() => setLifecycleConfirm({ kind: "delete" })}
                  >
                    {t("catalogAdmin.actionDelete")}
                  </Button>
                ) : null}
              </div>
            </PanelFooter>
          ) : null}
        </Panel>
      ) : null}

      <AssignApplicationDialog
        entitlementIds={applicationDialog ? [detail.id] : []}
        currentApplicationId={detail.application?.id}
        onClose={() => setApplicationDialog(false)}
      />

      {lifecycleConfirm && adminDetail ? (
        lifecycleConfirm.kind === "delete" && !canDelete ? (
          <InfoDialog
            open
            onOpenChange={(open) => {
              if (!open) setLifecycleConfirm(null);
            }}
            title={t("catalogAdmin.dialog.deleteTitle", { name: detail.name })}
            description={t("catalogAdmin.form.deletionBlocked")}
            error={lifecycleConfirm.error}
            closeLabel={t("common.back")}
          />
        ) : (
          <ConfirmDialog
            open
            onOpenChange={(open) => {
              if (!open && !isLifecycleBusy) setLifecycleConfirm(null);
            }}
            title={
              lifecycleConfirm.kind === "retire"
                ? t("catalogAdmin.dialog.retireTitle", { name: detail.name })
                : lifecycleConfirm.kind === "restore"
                  ? t("catalogAdmin.dialog.restoreTitle", { name: detail.name })
                  : t("catalogAdmin.dialog.deleteTitle", { name: detail.name })
            }
            description={
              lifecycleConfirm.kind === "retire"
                ? t("catalogAdmin.dialog.retireBody", {
                    pending: pendingItemsCount,
                    active: activeGrantsCount,
                  })
                : lifecycleConfirm.kind === "restore"
                  ? t("catalogAdmin.dialog.restoreBody")
                  : t("catalogAdmin.dialog.deleteBody")
            }
            confirmLabel={
              lifecycleConfirm.kind === "retire"
                ? t("catalogAdmin.dialog.retireConfirm")
                : lifecycleConfirm.kind === "restore"
                  ? t("catalogAdmin.dialog.restoreConfirm")
                  : t("catalogAdmin.dialog.deleteConfirm")
            }
            cancelLabel={lifecycleConfirm.kind === "restore" ? t("common.back") : t("common.keep")}
            intent={lifecycleConfirm.kind === "restore" ? "default" : "destructive"}
            busy={isLifecycleBusy}
            busyLabel={t("common.sending")}
            error={lifecycleConfirm.error}
            onConfirm={handleLifecycleConfirm}
          />
        )
      ) : null}
    </aside>
  );
}
