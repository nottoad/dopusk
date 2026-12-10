import type { Locale, RegistrationMode } from "@dopusk/contract";
import { SUPPORTED_LOCALES } from "@dopusk/i18n";
import {
  Button,
  InlineSelect,
  OwnerChip,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  type SelectOption,
  SettingRow,
} from "@dopusk/ui";
import { type ReactNode, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { LANGUAGE_LABEL_KEY } from "../../lib/language";
import { type DomainDraftResult, parseDomainDraft, type SettingsWarning } from "./settingsModel";

type DomainDraftErrorCode = Extract<DomainDraftResult, { ok: false }>["error"];
export type ServerDomainError = "domainRequired" | "domainInvalid";

export interface DomainDraftState {
  value: string;
  error: DomainDraftErrorCode | undefined;
  setValue: (next: string) => void;
  setError: (next: DomainDraftErrorCode | undefined) => void;
  reset: () => void;
}

export function useDomainDraft(): DomainDraftState {
  const [value, setValue] = useState("");
  const [error, setError] = useState<DomainDraftErrorCode | undefined>(undefined);
  return {
    value,
    error,
    setValue,
    setError,
    reset: () => {
      setValue("");
      setError(undefined);
    },
  };
}

export function useSignInLabels() {
  const { t } = useI18n();
  return {
    registrationModeLabel: (value: RegistrationMode): string => {
      switch (value) {
        case "closed":
          return t("settings.registration.mode.closed");
        case "domain":
          return t("settings.registration.mode.domain");
        case "open":
          return t("settings.registration.mode.open");
      }
    },
    languageLabel: (value: Locale): string => t(LANGUAGE_LABEL_KEY[value]),
    languageOptions: SUPPORTED_LOCALES.map((value) => ({
      value,
      label: t(LANGUAGE_LABEL_KEY[value]),
    })) satisfies readonly SelectOption<Locale>[],
    formatDomains: (domains: readonly string[]): string =>
      domains.length > 0
        ? domains.map((domain) => `@${domain}`).join(", ")
        : t("settings.registration.domains.none"),
  };
}

export function useSettingsWarningText(): (warning: SettingsWarning) => string {
  const { t } = useI18n();
  return (warning) => {
    switch (warning.key) {
      case "accessVisibilityTightened":
        return t("settings.warn.accessVisibilityTightened");
      case "requestVisibilityTightened":
        return t("settings.warn.requestVisibilityTightened");
      case "twoApprovalsEnabled":
        return t("settings.warn.twoApprovalsEnabled");
      case "registrationDomainsAdded":
        return t("settings.warn.registrationDomainsAdded", { domains: warning.domains ?? "" });
      case "registrationOpen":
        return t("settings.warn.registrationOpen");
      case "registrationTightened":
        return t("settings.warn.registrationTightened");
    }
  };
}

export interface SignInGroupProps {
  modeId: string;
  domainInputId: string;
  mode: RegistrationMode;
  domains: readonly string[];
  onModeChange: (next: RegistrationMode) => void;
  onDomainsChange: (next: string[]) => void;
  modeModified: boolean;
  domainsModified: boolean;
  modeMeta?: ReactNode;
  domainsMeta?: ReactNode;
  domainValidationError?: string;
  serverDomainError?: ServerDomainError;
  onServerDomainErrorClear: () => void;
  draft: DomainDraftState;
}

export function SignInGroup({
  modeId,
  domainInputId,
  mode,
  domains,
  onModeChange,
  onDomainsChange,
  modeModified,
  domainsModified,
  modeMeta,
  domainsMeta,
  domainValidationError,
  serverDomainError,
  onServerDomainErrorClear,
  draft,
}: SignInGroupProps) {
  const { t } = useI18n();
  const { registrationModeLabel } = useSignInLabels();

  const draftErr = draft.error
    ? t(`settings.error.${draft.error}`)
    : serverDomainError
      ? t(`settings.error.${serverDomainError}`)
      : undefined;

  const addDomain = () => {
    if (draft.value.trim().length === 0) return;
    const result = parseDomainDraft(draft.value, domains);
    if (!result.ok) {
      draft.setError(result.error);
      return;
    }
    draft.setError(undefined);
    onServerDomainErrorClear();
    onDomainsChange([...domains, result.domain]);
    draft.setValue("");
  };

  return (
    <Panel>
      <PanelHeader title={t("settings.section.signIn")} />
      <PanelBody pad>
        <SettingRow
          label={t("settings.registration.mode.label")}
          htmlFor={modeId}
          description={t("settings.registration.mode.desc")}
          modified={modeModified}
          controlClassName="setting-ctl"
          meta={modeMeta}
        >
          <InlineSelect<RegistrationMode>
            id={modeId}
            ariaLabel={t("settings.registration.mode.label")}
            className="h-auto min-h-9 w-full py-1 text-left [&>span:first-child]:whitespace-normal"
            value={mode}
            onValueChange={onModeChange}
            options={[
              { value: "closed", label: t("settings.registration.mode.closed") },
              { value: "domain", label: t("settings.registration.mode.domain") },
              { value: "open", label: t("settings.registration.mode.open") },
            ]}
          />
        </SettingRow>

        <SettingRow
          label={t("settings.registration.domains.label")}
          htmlFor={domainInputId}
          description={t("settings.registration.domains.desc")}
          modified={domainsModified}
          error={draftErr ?? domainValidationError}
          controlClassName="setting-ctl"
          meta={domainsMeta}
        >
          <div className="col w-full setting-stack">
            {domains.length > 0 ? (
              <div className="acts">
                {domains.map((domain) => (
                  <OwnerChip
                    key={domain}
                    label={domain}
                    removeLabel={t("settings.registration.domains.remove", { domain })}
                    onRemove={() => {
                      onServerDomainErrorClear();
                      onDomainsChange(domains.filter((item) => item !== domain));
                    }}
                  />
                ))}
              </div>
            ) : (
              <span className="sm mu">{t("settings.registration.domains.none")}</span>
            )}
            <div className="row setting-inline">
              <div className={draftErr || domainValidationError ? "fld c bad" : "fld c"}>
                <input
                  id={domainInputId}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t("settings.registration.domains.placeholder")}
                  aria-label={t("settings.registration.domains.addLabel")}
                  value={draft.value}
                  onChange={(e) => {
                    draft.setValue(e.target.value);
                    draft.setError(undefined);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addDomain();
                    }
                  }}
                />
              </div>
              <Button type="button" variant="secondary" size="sm" onClick={addDomain}>
                {t("settings.registration.domains.add")}
              </Button>
            </div>
            {mode !== "domain" && domains.length > 0 ? (
              <span className="hint">
                {t("settings.registration.domains.inactive", {
                  mode: registrationModeLabel(mode),
                })}
              </span>
            ) : null}
          </div>
        </SettingRow>
      </PanelBody>
      <PanelFooter note={t("settings.registration.footnote")} />
    </Panel>
  );
}
