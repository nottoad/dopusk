import { FilterSelect, SelectField } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";
import type { SystemFilterModel, SystemSelection } from "../applications/applicationOptions";

interface SystemFilterProps {
  model: SystemFilterModel;
  label: string;
  onSelect: (selection: SystemSelection) => void;
}

export function SystemFilterSelect({
  model,
  label,
  onSelect,
  className,
}: SystemFilterProps & { className?: string }) {
  const { t } = useI18n();
  return (
    <FilterSelect
      label={label}
      options={model.options}
      groups={model.groups}
      value={model.value}
      onValueChange={(value) => onSelect(model.selectionOf(value))}
      active={model.value !== ""}
      renderValue={(option, value) => (value === "" ? t("common.all") : (option?.label ?? value))}
      className={className}
    />
  );
}

export function SystemFilterField({
  model,
  label,
  onSelect,
  id,
}: SystemFilterProps & { id: string }) {
  return (
    <SelectField
      id={id}
      label={label}
      options={model.fieldOptions}
      value={model.value}
      onValueChange={(value) => onSelect(model.selectionOf(value))}
    />
  );
}
