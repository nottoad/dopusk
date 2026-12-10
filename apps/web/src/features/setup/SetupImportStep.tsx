import type { AdminSystemSummary } from "@dopusk/contract";
import { formatNumber } from "@dopusk/i18n";
import {
  Button,
  EmptyState,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  SystemMark,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { SpaHrefLink } from "../../lib/SpaHrefLink";
import {
  adminSystemsQueryOptions,
  importGroupsPreviewQueryOptions,
  setupStateQueryOptions,
} from "../../services";
import { supportsPeopleImport } from "../people-import/PeopleImportView";
import { BlockErrorState } from "../shell/StateScreens";
import { SnapshotData } from "../snapshot/SnapshotData";
import { HelpPanel, StepActions, StepFrame } from "./SetupLayout";

function ImportRow({ system, inCatalog }: { system: AdminSystemSummary; inCatalog: number }) {
  const { t, locale } = useI18n();
  const previewQuery = useQuery({
    ...importGroupsPreviewQueryOptions({ system: system.code }),
    enabled: !system.snapshotMissing,
  });

  const importable = (previewQuery.data?.groups ?? []).filter(
    (group) => group.state !== "excluded",
  );
  const newCount = importable.filter((group) => group.state === "new").length;
  const toSystemsStep = (
    <Link to="/admin/setup" search={{ step: "systems" }}>
      {t("setup.import.toSystemsStep")}
    </Link>
  );

  const facts = (() => {
    if (system.snapshotMissing) {
      return (
        <span className="sm mu">
          {t("setup.import.noSnapshot")} · {toSystemsStep}
        </span>
      );
    }
    if (previewQuery.isLoading) {
      return <SkeletonRows rows={1} />;
    }
    if (previewQuery.isError) {
      return (
        <span className="sm st err">
          {getErrorDisplay(previewQuery.error, locale).description}{" "}
          <Button variant="tertiary" size="sm" onClick={() => void previewQuery.refetch()}>
            {t("common.retry")}
          </Button>
        </span>
      );
    }
    const stamp = (
      <SnapshotData
        snapshotAt={previewQuery.data?.snapshotAt}
        snapshotMissing={previewQuery.data?.snapshotMissing}
      />
    );
    if (importable.length === 0) {
      return (
        <>
          <span className="sm mu">
            {t("setup.import.noGroups")} · {toSystemsStep}
          </span>
          {stamp}
        </>
      );
    }
    return (
      <>
        <span className="sm mu">
          {t("setup.import.groups", {
            total: formatNumber(importable.length, locale),
            new: formatNumber(newCount, locale),
          })}
        </span>
        {stamp}
      </>
    );
  })();

  return (
    <div className="li setup-sys">
      <SystemMark
        name={system.name}
        code={system.code}
        mark={system.mark}
        iconAt={system.iconAt}
        size={32}
      />
      <div className="setup-sys-main">
        <span className="b cut" title={system.name}>
          {system.name}
        </span>
        {facts}
      </div>
      <div className="setup-sys-state">
        <span className="sm mu">
          {t("setup.import.inCatalog", { count: formatNumber(inCatalog, locale) })}
        </span>
      </div>
      {supportsPeopleImport(system.type) ? (
        <SpaHrefLink
          href={`/people/import?system=${encodeURIComponent(system.code)}`}
          className="btn s"
        >
          {t("peopleImport.title")}
        </SpaHrefLink>
      ) : null}
      {!system.snapshotMissing && importable.length > 0 ? (
        <div className="setup-sys-act">
          <Link
            to="/admin/import"
            search={{ system: system.code, returnTo: "setup" } as never}
            className="btn s"
            aria-label={t("setup.import.actionAria", { system: system.name })}
          >
            {t("setup.import.action")}
          </Link>
        </div>
      ) : null}
    </div>
  );
}

export interface SetupImportStepProps {
  onNext: () => void;
  onBack: () => void;
  open: boolean;
}

export function SetupImportStep({ onNext, onBack, open }: SetupImportStepProps) {
  const { t, locale } = useI18n();
  const systemsQuery = useQuery(adminSystemsQueryOptions());
  const setupQuery = useQuery(setupStateQueryOptions());
  const systems = systemsQuery.data?.items ?? [];
  const perSystem = new Map(
    (setupQuery.data?.catalog.bySystem ?? []).map((row) => [row.system, row.entitlements]),
  );

  return (
    <StepFrame
      help={
        <HelpPanel title={t("setup.import.helpTitle")}>
          <p>{t("setup.import.helpGroups")}</p>
          <p>{t("setup.import.helpMembers")}</p>
          <p>{t("setup.import.helpManual")}</p>
        </HelpPanel>
      }
      actions={
        <StepActions
          primary={{ label: t("setup.continue"), onClick: onNext }}
          onBack={onBack}
          hint={open ? t("setup.notDoneHint") : undefined}
        />
      }
    >
      <Panel>
        <PanelHeader title={t("setup.import.title")} />
        <PanelBody>
          {systemsQuery.isLoading ? (
            <SkeletonRows rows={3} />
          ) : systemsQuery.isError && !systemsQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(systemsQuery.error, locale).description}
              onRetry={() => void systemsQuery.refetch()}
            />
          ) : systems.length === 0 ? (
            <EmptyState
              art="empty"
              title={t("setup.import.emptyTitle")}
              description={t("setup.import.emptyBody")}
            />
          ) : (
            systems.map((system) => (
              <ImportRow
                key={system.code}
                system={system}
                inCatalog={perSystem.get(system.code) ?? 0}
              />
            ))
          )}
        </PanelBody>
        {systems.length > 0 ? <PanelFooter note={t("setup.import.footer")} /> : null}
      </Panel>
    </StepFrame>
  );
}
