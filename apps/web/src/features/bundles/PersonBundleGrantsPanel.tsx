import type { BundleGrant, BundleGrantComponent } from "@dopusk/contract";
import { formatUtcDate } from "@dopusk/i18n";
import {
  Button,
  Panel,
  PanelBody,
  PanelHeader,
  StatusBadge,
  SystemMark,
  Tag,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { bundleKeys, grantKeys, peopleKeys, retryGrantMutationOptions } from "../../services";
import { type EntityLinkViewer, ResourceLink } from "../links";
import { accessLevelLabel } from "../request-form/accessLevel";
import { useJobPoll } from "../tasks/useJobPoll";
import { getBundleComponentBadge, getBundleStateBadge } from "./bundleBadges";
import { RevokeBundleGrantDialog } from "./RevokeBundleGrantDialog";

function FailedComponentRetryButton({
  component,
  viewer: _viewer,
}: {
  component: BundleGrantComponent;
  viewer: EntityLinkViewer;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const retryMutation = useMutation(retryGrantMutationOptions());
  const poll = useJobPoll({
    invalidateQueryKeys: [peopleKeys.all, bundleKeys.all, grantKeys.all],
    onSuccess: () => {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: peopleKeys.all }),
        queryClient.invalidateQueries({ queryKey: bundleKeys.all }),
        queryClient.invalidateQueries({ queryKey: grantKeys.all }),
      ]);
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
    },
  });

  const busy = retryMutation.isPending || poll.isPolling;

  return (
    <Button
      variant="secondary"
      size="sm"
      busy={busy}
      busyLabel={t("common.sending")}
      onClick={() => {
        retryMutation.mutate(component.grantId, {
          onSuccess: (accepted) => {
            toast.showSuccess(
              t("people.bundles.retryToast", { resource: component.entitlement.name }),
            );
            poll.start(accepted.taskId);
          },
          onError: (err) => {
            toast.showConflict(getErrorDisplay(err, locale).description);
            void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
          },
        });
      }}
    >
      {t("people.bundles.retryAction")}
    </Button>
  );
}

export interface PersonBundleGrantsPanelProps {
  personName: string;
  bundleGrants: readonly BundleGrant[];
  isAdmin: boolean;
  readOnly?: boolean;
  viewer: EntityLinkViewer;
}

export function PersonBundleGrantsPanel({
  personName,
  bundleGrants,
  isAdmin,
  readOnly = false,
  viewer,
}: PersonBundleGrantsPanelProps) {
  const { t, locale } = useI18n();
  const [revokeTarget, setRevokeTarget] = useState<BundleGrant | null>(null);

  if (bundleGrants.length === 0) {
    return null;
  }

  return (
    <>
      <Panel>
        <PanelHeader title={t("people.bundles.title")} />
        <PanelBody pad>
          <div className="col gap-ui-12">
            {bundleGrants.map((bg) => {
              const stateBadge = getBundleStateBadge(bg.state, t);
              return (
                <article key={bg.id} className="bundle-grant-card">
                  <div className="bundle-grant-head">
                    <div className="bundle-grant-info">
                      <div className="bundle-grant-title-row">
                        <span className="b">{bg.bundle.name}</span>
                        <StatusBadge
                          label={stateBadge.label}
                          tone={stateBadge.tone}
                          shape={stateBadge.shape}
                        />
                      </div>
                      <div className="bundle-grant-meta">
                        <span>
                          {bg.expiresAt
                            ? `${t("approvals.untilPrefix")} ${formatUtcDate(bg.expiresAt, locale)}`
                            : t("common.noExpiry")}
                        </span>
                        {bg.pendingExtensionRequestId ? (
                          <Link
                            to="/requests/$id"
                            params={{ id: String(bg.pendingExtensionRequestId) }}
                            className="sm"
                          >
                            {t("myAccess.pendingRequestLink", {
                              id: bg.pendingExtensionRequestId,
                            })}
                          </Link>
                        ) : null}
                      </div>
                    </div>

                    {isAdmin && !readOnly && bg.status === "active" ? (
                      <Button variant="danger" size="sm" onClick={() => setRevokeTarget(bg)}>
                        {t("people.bundles.revokeAction")}
                      </Button>
                    ) : null}
                  </div>

                  <div className="bundle-grant-components">
                    {bg.components.map((component) => {
                      const compBadge = getBundleComponentBadge(component.state, t);
                      return (
                        <div key={component.grantId} className="bundle-grant-component-row">
                          <div className="bundle-grant-component-main">
                            <SystemMark
                              name={component.entitlement.system.name}
                              code={component.entitlement.system.code}
                              mark={component.entitlement.system.mark}
                              iconAt={component.entitlement.system.iconAt}
                              size={24}
                            />
                            <ResourceLink
                              resource={component.entitlement}
                              viewer={viewer}
                              className="b"
                            />
                            <span className="mu">{component.entitlement.system.name}</span>
                            {component.level ? (
                              <Tag>{accessLevelLabel(component.level, t)}</Tag>
                            ) : null}
                          </div>
                          <div className="bundle-grant-component-actions">
                            <StatusBadge
                              label={compBadge.label}
                              tone={compBadge.tone}
                              shape={compBadge.shape}
                            />
                            {isAdmin && !readOnly && component.state === "failed" ? (
                              <FailedComponentRetryButton component={component} viewer={viewer} />
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </article>
              );
            })}
          </div>
        </PanelBody>
      </Panel>

      <RevokeBundleGrantDialog
        personName={personName}
        bundleGrant={revokeTarget}
        onClose={() => setRevokeTarget(null)}
      />
    </>
  );
}
