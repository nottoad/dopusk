import type { SetupStateResponse } from "@dopusk/contract";
import { formatDate, formatNumber, selectPlural } from "@dopusk/i18n";
import {
  ConfirmDialog,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  StatusBadge,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouteContext } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSettingsQueryOptions,
  completeSetupMutationOptions,
  meQueryOptions,
  reconcileSummaryQueryOptions,
  setupKeys,
} from "../../services";
import { linkInText, PersonLink } from "../links";
import { useSignInLabels } from "../settings/SignInGroup";
import { BlockErrorState } from "../shell/StateScreens";
import { HelpPanel, StepActions, StepFrame } from "./SetupLayout";
import { getCheckedStepStatuses, type SetupStepStatus, type SummaryStepId } from "./setupModel";

export interface StepLink {
  to: string;
  search?: Record<string, string>;
}

interface SummaryRow {
  id: SummaryStepId;
  label: string;
  facts: ReactNode;
  status: SetupStepStatus;
  href: StepLink;
}

export interface SetupSummaryStepProps {
  state: SetupStateResponse | undefined;
  signInConfirmed: boolean;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  onBack: () => void;
  stepHref: (step: SummaryStepId) => StepLink;
}

export function SetupSummaryStep({
  state,
  signInConfirmed,
  loading,
  error,
  onRetry,
  onBack,
  stepHref,
}: SetupSummaryStepProps) {
  const { t, locale } = useI18n();
  const { productName } = useRouteContext({ from: "__root__" });
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQueryOptions());
  const labels = useSignInLabels();
  const settingsQuery = useQuery(adminSettingsQueryOptions());
  const driftQuery = useQuery(reconcileSummaryQueryOptions());
  const completeMutation = useMutation(completeSetupMutationOptions());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);

  const help = (
    <HelpPanel title={t("setup.summary.flowTitle")}>
      <p>{t("setup.summary.flowChoose")}</p>
      <p>{t("setup.summary.flowApprove")}</p>
      <p>{t("setup.summary.flowGrant")}</p>
      {productName === "dopusk" ? (
        <p>
          {t("setup.summary.starNote")}{" "}
          <a href="https://github.com/nottoad/dopusk" target="_blank" rel="noopener noreferrer">
            {t("setup.summary.starLink")}
          </a>
        </p>
      ) : null}
    </HelpPanel>
  );

  if (loading) {
    return (
      <StepFrame help={help} actions={<StepActions onBack={onBack} />}>
        <Panel>
          <PanelHeader title={t("setup.summary.title")} />
          <PanelBody>
            <SkeletonRows rows={4} />
          </PanelBody>
        </Panel>
      </StepFrame>
    );
  }

  if (!state) {
    return (
      <StepFrame help={help} actions={<StepActions onBack={onBack} />}>
        <Panel>
          <BlockErrorState
            description={getErrorDisplay(error, locale).description}
            onRetry={onRetry}
          />
        </Panel>
      </StepFrame>
    );
  }

  const statuses = getCheckedStepStatuses(state, {
    settingsRevision: settingsQuery.data?.revision,
    confirmed: signInConfirmed,
  });
  const settings = settingsQuery.data?.settings;
  const signInFacts = settings
    ? t("setup.summary.signInFacts", {
        rule: labels.registrationModeLabel(settings.registration.mode),
        language:
          locale === "ru"
            ? labels.languageLabel(settings.defaultLanguage).toLowerCase()
            : labels.languageLabel(settings.defaultLanguage),
      })
    : "";

  const catalogCount = { count: formatNumber(state.catalog.entitlements, locale) };
  const rows: SummaryRow[] = [
    {
      id: "sign-in",
      label: t("setup.step.signIn"),
      facts: settingsQuery.data?.telemetry
        ? `${signInFacts} · ${t(
            !settingsQuery.data.settings.telemetry.enabled ||
              settingsQuery.data.telemetry.reason === "config" ||
              settingsQuery.data.telemetry.reason === "stand"
              ? "settings.telemetry.summaryOff"
              : "settings.telemetry.summaryOn",
          )}`
        : signInFacts,
      status: statuses["sign-in"],
      href: stepHref("sign-in"),
    },
    {
      id: "systems",
      label: t("setup.step.systems"),
      facts:
        state.systems.total === 0
          ? t("setup.summary.systemsNone")
          : t("setup.summary.systemsFacts", {
              ready: formatNumber(state.systems.ready, locale),
              total: formatNumber(state.systems.total, locale),
            }),
      status: statuses.systems,
      href: stepHref("systems"),
    },
    {
      id: "import",
      label: t("setup.step.import"),
      facts:
        state.catalog.entitlements === 0
          ? t("setup.summary.importNone")
          : t("setup.summary.importFacts", {
              items: selectPlural(state.catalog.entitlements, locale, {
                one: t("common.ofItemsOne", catalogCount),
                few: t("common.ofItemsFew", catalogCount),
                other: t("common.ofItemsOther", catalogCount),
              }),
            }),
      status: statuses.import,
      href: stepHref("import"),
    },
    {
      id: "people",
      label: t("setup.step.people"),
      facts: t("setup.summary.peopleFacts", {
        admins: formatNumber(state.admins, locale),
        count: formatNumber(state.catalog.withoutOwners, locale),
      }),
      status: statuses.people,
      href: stepHref("people"),
    },
  ];

  const openSteps = rows.filter((row) => row.status === "open").length;
  const completed = state.completedAt !== undefined;
  const observing = (driftQuery.data?.systems ?? []).filter((item) => item.ceiling === "observe");
  const observedDrift = observing.reduce((sum, item) => sum + item.openDriftCount, 0);

  const finish = () => {
    setDialogError(undefined);
    completeMutation.mutate(undefined, {
      onSuccess: () => {
        setConfirmOpen(false);
        void queryClient.invalidateQueries({ queryKey: setupKeys.all });
        toast.showSuccess(t("setup.summary.toastDone"));
      },
      onError: (err) => setDialogError(getErrorDisplay(err, locale).description),
    });
  };

  const requestFinish = () => {
    if (openSteps > 0) {
      setConfirmOpen(true);
      return;
    }
    finish();
  };

  return (
    <>
      <StepFrame
        help={help}
        actions={
          <StepActions
            primary={
              completed
                ? undefined
                : {
                    label: t("setup.summary.finish"),
                    busy: completeMutation.isPending && !confirmOpen,
                    busyLabel: t("common.sending"),
                    onClick: requestFinish,
                  }
            }
            onBack={onBack}
          />
        }
      >
        {dialogError && !confirmOpen ? (
          <div className="sunk setup-note" role="alert">
            <span className="sm st err">
              {t("setup.summary.finishFailed", { reason: dialogError })}
            </span>
          </div>
        ) : null}
        {state.completedAt && state.completedBy ? (
          <div className="sunk setup-note">
            <span className="sm">
              {linkInText(
                t("setup.summary.finishedNote", {
                  date: formatDate(state.completedAt, locale, "short"),
                }),
                "person",
                <PersonLink person={state.completedBy} viewer={{ me }} variant="inline" />,
              )}
            </span>
          </div>
        ) : null}
        <Panel>
          <PanelHeader title={t("setup.summary.title")} />
          <PanelBody>
            {rows.map((row) => (
              <div key={row.id} className="li setup-row">
                <div className="setup-facts col gap-ui-4">
                  <span className="b">{row.label}</span>
                  <span className="sm mu">{row.facts}</span>
                </div>
                {row.status === "done" ? (
                  <StatusBadge label={t("setup.summary.statusDone")} tone="default" shape="check" />
                ) : (
                  <StatusBadge label={t("setup.summary.statusOpen")} tone="warn" shape="circle" />
                )}
                <Link
                  to={row.href.to as "/"}
                  search={row.href.search as never}
                  className="btn s"
                  aria-label={t("setup.summary.openAria", { step: row.label })}
                >
                  {t("setup.summary.open")}
                </Link>
              </div>
            ))}
          </PanelBody>
          {state.catalog.notRequestable > 0 ? (
            <PanelFooter
              note={
                <>
                  {t("setup.summary.notRequestable", {
                    count: formatNumber(state.catalog.notRequestable, locale),
                  })}{" "}
                  ·{" "}
                  <Link to="/catalog" search={{ tab: "manage", notRequestable: true }}>
                    {t("nav.catalogAdmin")}
                  </Link>
                </>
              }
            />
          ) : null}
        </Panel>
        {observing.length > 0 ? (
          <Panel>
            <PanelHeader title={t("nav.reconciliation")} />
            <PanelBody pad>
              <div className="col gap-ui-8">
                <span>{t("setup.summary.driftNote")}</span>
                <span>
                  {t("setup.summary.openDrift", { count: formatNumber(observedDrift, locale) })} ·{" "}
                  <Link to="/drift">{t("nav.reconciliation")}</Link>
                </span>
              </div>
            </PanelBody>
          </Panel>
        ) : null}
      </StepFrame>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          if (completeMutation.isPending) return;
          setConfirmOpen(next);
          if (!next) setDialogError(undefined);
        }}
        title={t("setup.summary.finishTitle", { count: openSteps })}
        description={t("setup.summary.finishBody")}
        confirmLabel={t("setup.summary.finish")}
        cancelLabel={t("setup.back")}
        busy={completeMutation.isPending}
        busyLabel={t("common.sending")}
        error={dialogError}
        onConfirm={finish}
      />
    </>
  );
}
