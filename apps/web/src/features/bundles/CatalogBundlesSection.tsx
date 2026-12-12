import type { CatalogBundle } from "@dopusk/contract";
import { formatUnitDays, selectPlural } from "@dopusk/i18n";
import { Button, Panel, PanelBody, PanelHeader, SkeletonRows, SystemMark, Tag } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useI18n } from "../../lib/i18n";
import { SafeMarkdown } from "../../lib/markdown/SafeMarkdown";
import { catalogBundleDetailQueryOptions, catalogBundlesQueryOptions } from "../../services";
import { isItemPerpetual } from "../catalog/draftStore";
import { accessLevelLabel } from "../request-form/accessLevel";

function uniqueSystems(bundle: CatalogBundle) {
  const seen = new Set<string>();
  const systems = [];
  for (const component of bundle.components) {
    const sys = component.entitlement.system;
    if (!seen.has(sys.code)) {
      seen.add(sys.code);
      systems.push(sys);
    }
  }
  return systems;
}

function formatBundleTerm(
  term: CatalogBundle["term"],
  locale: ReturnType<typeof useI18n>["locale"],
  t: ReturnType<typeof useI18n>["t"],
): string {
  if (isItemPerpetual(term)) {
    return t("bundles.catalog.termPerpetual");
  }
  if (
    term.defaultDays !== undefined &&
    term.maxDays !== undefined &&
    term.defaultDays !== term.maxDays
  ) {
    return t("catalog.durationDefaultMax", {
      defaultDays: formatUnitDays(term.defaultDays, locale),
      maxDays: formatUnitDays(term.maxDays, locale),
    });
  }
  const days = term.defaultDays ?? term.maxDays;
  return days !== undefined ? formatUnitDays(days, locale) : t("bundles.catalog.termPerpetual");
}

function BundleDetailsBlock({
  bundleId,
  activeRecipientId,
}: {
  bundleId: number;
  activeRecipientId?: number;
}) {
  const { t } = useI18n();
  const detailQuery = useQuery(catalogBundleDetailQueryOptions(bundleId, activeRecipientId));

  return (
    <div className="bundle-card-details">
      {detailQuery.isLoading ? (
        <SkeletonRows rows={2} />
      ) : detailQuery.data?.details?.trim() ? (
        <SafeMarkdown text={detailQuery.data.details} />
      ) : (
        <p className="hint">{t("catalogAdmin.form.detailsEmpty")}</p>
      )}
    </div>
  );
}

export interface CatalogBundlesSectionProps {
  query?: string;
  activeRecipientId?: number;
  onRequestBundle: (bundle: CatalogBundle) => void;
}

export function CatalogBundlesSection({
  query,
  activeRecipientId,
  onRequestBundle,
}: CatalogBundlesSectionProps) {
  const { t, locale } = useI18n();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<number>>(() => new Set());

  const bundlesQuery = useQuery(
    catalogBundlesQueryOptions({
      q: query || undefined,
      for: activeRecipientId,
    }),
  );

  const items = bundlesQuery.data?.items ?? [];
  if (bundlesQuery.isLoading || bundlesQuery.isError || items.length === 0) {
    return null;
  }

  const toggleDetails = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const countLabel = selectPlural(items.length, locale, {
    one: t("bundles.catalog.countOne", { count: items.length }),
    few: t("bundles.catalog.countFew", { count: items.length }),
    other: t("bundles.catalog.countOther", { count: items.length }),
  });

  return (
    <Panel>
      <PanelHeader title={t("bundles.catalog.heading")} subtitle={countLabel} />
      <PanelBody>
        <div className="bundles-grid">
          {items.map((bundle) => {
            const systems = uniqueSystems(bundle);
            const isExpanded = expandedIds.has(bundle.id);
            const termText = formatBundleTerm(bundle.term, locale, t);

            return (
              <article key={bundle.id} className="bundle-card">
                <div className="bundle-card-head">
                  <div className="col min-w-0 flex-1">
                    <h3 className="bundle-card-title">{bundle.name}</h3>
                    {bundle.description ? (
                      <p className="bundle-card-desc">{bundle.description}</p>
                    ) : null}
                  </div>
                  {systems.length > 0 ? (
                    <div className="bundle-card-systems">
                      {systems.slice(0, 4).map((sys) => (
                        <SystemMark
                          key={sys.code}
                          name={sys.name}
                          code={sys.code}
                          mark={sys.mark}
                          iconAt={sys.iconAt}
                          size={24}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="bundle-card-components">
                  {bundle.components.map((component) => {
                    const levelSuffix = component.level
                      ? ` · ${accessLevelLabel(component.level, t)}`
                      : "";
                    return (
                      <Tag key={component.entitlement.id}>
                        {`${component.entitlement.system.name} · ${component.entitlement.name}${levelSuffix}`}
                      </Tag>
                    );
                  })}
                </div>

                <div className="bundle-card-meta">
                  <span>{t("bundles.catalog.termLabel", { term: termText })}</span>
                  {bundle.componentsHeld > 0 ? (
                    <span>
                      {t("bundles.catalog.heldProgress", {
                        held: bundle.componentsHeld,
                        total: bundle.components.length,
                      })}
                    </span>
                  ) : null}
                </div>

                {isExpanded ? (
                  <BundleDetailsBlock bundleId={bundle.id} activeRecipientId={activeRecipientId} />
                ) : null}

                <div className="bundle-card-actions">
                  <Button variant="tertiary" size="sm" onClick={() => toggleDetails(bundle.id)}>
                    {t(
                      isExpanded ? "bundles.catalog.hideDetails" : "bundles.catalog.detailsToggle",
                    )}
                  </Button>

                  {bundle.heldBundleGrantId !== undefined ? (
                    activeRecipientId ? (
                      <Link
                        to="/people/$id"
                        params={{ id: String(activeRecipientId) }}
                        className="btn s"
                      >
                        {t("bundles.catalog.alreadyGranted")}
                      </Link>
                    ) : (
                      <Link to="/access" className="btn s">
                        {t("bundles.catalog.alreadyGranted")}
                      </Link>
                    )
                  ) : bundle.pendingRequestId !== undefined ? (
                    <Link
                      to="/requests/$id"
                      params={{ id: String(bundle.pendingRequestId) }}
                      className="btn s"
                    >
                      {t("bundles.catalog.openRequest")}
                    </Link>
                  ) : (
                    <Button variant="primary" size="sm" onClick={() => onRequestBundle(bundle)}>
                      {t("bundles.catalog.requestBtn")}
                    </Button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </PanelBody>
    </Panel>
  );
}
