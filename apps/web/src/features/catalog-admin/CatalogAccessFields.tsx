import {
  gitlabImportAccessLevelSchema,
  type ManagedBy,
  managedBySchema,
  type ReconcileMode,
  reconcileModeSchema,
} from "@dopusk/contract";
import { Checkbox, PillGroup, SelectField } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";
import { getModeLabel } from "./CatalogAdminShared";

interface GitLabLevelFieldsProps {
  idPrefix: string;
  level: string;
  maxLevel: string;
  onLevelChange: (level: string) => void;
  onMaxLevelChange: (level: string) => void;
  levelError?: string;
  maxLevelError?: string;
}

export function GitLabLevelFields({
  idPrefix,
  level,
  maxLevel,
  onLevelChange,
  onMaxLevelChange,
  levelError,
  maxLevelError,
}: GitLabLevelFieldsProps) {
  const { t } = useI18n();
  const options = gitlabImportAccessLevelSchema.options.map((value) => ({
    value,
    label: t(`catalogImport.accessLevel.${value}`),
  }));
  const defaultIndex = options.findIndex((option) => option.value === level);
  const maxIndex = options.findIndex((option) => option.value === maxLevel);

  return (
    <>
      <SelectField
        id={`${idPrefix}-gitlab-level`}
        label={t("common.defaultAccessLevel")}
        value={level}
        options={maxIndex < 0 ? options : options.slice(0, maxIndex + 1)}
        onValueChange={onLevelChange}
        error={levelError}
      />
      <SelectField
        id={`${idPrefix}-gitlab-max-level`}
        label={t("common.maxAccessLevel")}
        value={maxLevel}
        options={[
          { value: "", label: t("common.defaultAccessLevelOnly") },
          ...options.slice(Math.max(0, defaultIndex)),
        ]}
        onValueChange={onMaxLevelChange}
        error={maxLevelError}
      />
    </>
  );
}

interface ReconciliationFieldsProps {
  managedBy: ManagedBy;
  initialManagedBy: ManagedBy;
  leadsManagementEnabled: boolean;
  mode: ReconcileMode;
  reconcileOffOnly: boolean;
  systemName: string;
  systemCeiling: ReconcileMode;
  managedByDisabled?: boolean;
  modeDisabled?: boolean;
  onManagedByChange: (value: ManagedBy) => void;
  onModeChange: (value: ReconcileMode) => void;
}

export function ReconciliationFields({
  managedBy,
  initialManagedBy,
  leadsManagementEnabled,
  mode,
  reconcileOffOnly,
  systemName,
  systemCeiling,
  managedByDisabled = false,
  modeDisabled = false,
  onManagedByChange,
  onModeChange,
}: ReconciliationFieldsProps) {
  const { t } = useI18n();
  const modes = reconcileModeSchema.options.filter((value) =>
    reconcileOffOnly ? value === "off" : managedBy === "dopusk" || value !== "enforce",
  );

  const effectiveMode = reconcileOffOnly ? "off" : mode;
  const canSwitchToDopusk = initialManagedBy === "leads" || managedBy === "leads";

  return (
    <div className="col gap-ui-16">
      {leadsManagementEnabled || canSwitchToDopusk ? (
        <fieldset disabled={managedByDisabled} className="col gap-ui-8 border-0 m-0 p-0">
          <span className="lab">{t("common.managedBy")}</span>
          {leadsManagementEnabled ? (
            <PillGroup
              label={t("common.managedBy")}
              value={managedBy}
              options={managedBySchema.options.map((value) => ({
                value,
                label: t(`common.managedBy.${value}`),
              }))}
              onValueChange={onManagedByChange}
            />
          ) : (
            <Checkbox
              label={t("catalogAdmin.form.switchManagementToDopusk")}
              checked={managedBy === "dopusk"}
              onCheckedChange={(checked) =>
                onManagedByChange(checked ? "dopusk" : initialManagedBy)
              }
            />
          )}
        </fieldset>
      ) : null}
      <fieldset disabled={modeDisabled} className="col gap-ui-8 border-0 m-0 p-0">
        <span className="lab">{t("catalogAdmin.form.reconcileMode")}</span>
        <PillGroup
          label={t("catalogAdmin.form.reconcileMode")}
          value={effectiveMode}
          onValueChange={onModeChange}
          options={modes.map((value) => ({ value, label: getModeLabel(value, t) }))}
        />
        <span className="hint">
          {t("catalogAdmin.form.systemCeiling", {
            system: systemName,
            mode: getModeLabel(systemCeiling, t),
          })}
        </span>
        {effectiveMode === "observe" ? (
          <span className="hint">{t("resourceCard.sidebar.modeHint.observe")}</span>
        ) : null}
        {effectiveMode === "enforce" ? (
          <span className="hint">{t("catalogAdmin.form.enforceHint")}</span>
        ) : null}
      </fieldset>
    </div>
  );
}
