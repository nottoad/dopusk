import type { BundleGrant, EffectiveSettingsResponse } from "@dopusk/contract";
import { formatUtcDate } from "@dopusk/i18n";
import { Button, Panel, PanelBody, PanelHeader, StatusBadge, SystemMark, Tag } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { myBundleGrantsQueryOptions } from "../../services";
import { accessLevelLabel } from "../request-form/accessLevel";
import { BundleExtendDialog } from "./BundleExtendDialog";
import { BundleGiveUpDialog } from "./BundleGiveUpDialog";
import {
  getBundleComponentBadge,
  getBundleStateBadge,
  matchesBundleGrantQuery,
} from "./bundleBadges";

export interface MyBundlesSectionProps {
  tab: "active" | "history";
  queryText: string;
  effectiveSettings?: EffectiveSettingsResponse;
}

export function MyBundlesSection({ tab, queryText, effectiveSettings }: MyBundlesSectionProps) {
  const { t, locale } = useI18n();
  const [extendTarget, setExtendTarget] = useState<BundleGrant | null>(null);
  const [giveUpTarget, setGiveUpTarget] = useState<BundleGrant | null>(null);

  const grantsQuery = useQuery(
    myBundleGrantsQueryOptions(tab === "history" ? { history: true } : undefined),
  );

  const normalizedQuery = queryText.trim().toLowerCase();
  const items = useMemo(() => {
    const raw = grantsQuery.data?.items ?? [];
    const byTab =
      tab === "history"
        ? raw.filter((bg) => bg.status === "revoked")
        : raw.filter((bg) => bg.status === "active");
    return byTab.filter((bg) => matchesBundleGrantQuery(bg, normalizedQuery));
  }, [grantsQuery.data, tab, normalizedQuery]);

  if (grantsQuery.isLoading || grantsQuery.isError || items.length === 0) {
    return null;
  }

  return (
    <>
      <Panel>
        <PanelHeader title={t("myAccess.bundles.title")} />
        <PanelBody pad>
          <div className="col gap-ui-12">
            {items.map((bg) => {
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
                        {bg.revokedAt ? (
                          <span>
                            {`${t("myAccess.col.revoked")}: ${formatUtcDate(bg.revokedAt, locale)}`}
                          </span>
                        ) : null}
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

                    {bg.status === "active" ? (
                      <div className="bundle-grant-actions">
                        {bg.canExtend && !bg.pendingExtensionRequestId ? (
                          <Button variant="secondary" size="sm" onClick={() => setExtendTarget(bg)}>
                            {t("myAccess.bundles.extend")}
                          </Button>
                        ) : null}
                        <Button variant="tertiary" size="sm" onClick={() => setGiveUpTarget(bg)}>
                          {t("myAccess.bundles.giveUp")}
                        </Button>
                      </div>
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
                            <Link
                              to="/catalog/$id"
                              params={{ id: String(component.entitlement.id) }}
                              className="b row-link"
                            >
                              {component.entitlement.name}
                            </Link>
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

      <BundleExtendDialog
        bundleGrant={extendTarget}
        effectiveSettings={effectiveSettings}
        onClose={() => setExtendTarget(null)}
      />

      <BundleGiveUpDialog bundleGrant={giveUpTarget} onClose={() => setGiveUpTarget(null)} />
    </>
  );
}
