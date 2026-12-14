import { Select as BaseSelect } from "@base-ui/react/select";
import type { ReactNode } from "react";
import { CheckIcon, ChevronDownIcon } from "./Icons";
import type { SelectOption } from "./Select";

export interface FilterSelectOption<T extends string = string> extends SelectOption<T> {
  caption?: string;
  indented?: boolean;
  title?: string;
}

export interface FilterSelectGroup<T extends string = string> {
  label?: string;
  options: readonly FilterSelectOption<T>[];
}

export interface FilterSelectProps<T extends string = string> {
  ariaLabel?: string;
  label?: string;
  icon?: ReactNode;
  options?: readonly FilterSelectOption<T>[];
  groups?: readonly FilterSelectGroup<T>[];
  value: T;
  onValueChange: (value: T) => void;
  active?: boolean;
  renderValue?: (option: FilterSelectOption<T> | undefined, value: T) => ReactNode;
  title?: string;
  className?: string;
  id?: string;
}

export function FilterSelect<T extends string = string>({
  ariaLabel,
  label,
  icon,
  options,
  groups,
  value,
  onValueChange,
  active = false,
  renderValue,
  title,
  className,
  id,
}: FilterSelectProps<T>) {
  const flatOptions = options ?? [];
  const nonEmptyGroups = (groups ?? []).filter((group) => group.options.length > 0);
  const allOptions = [...flatOptions, ...nonEmptyGroups.flatMap((group) => group.options)];
  const selectedOption = allOptions.find((opt) => opt.value === value);
  const selectedLabel = selectedOption?.label ?? value;
  const displayValue = renderValue ? renderValue(selectedOption, value) : selectedLabel;
  const hasGroups = nonEmptyGroups.length > 0;
  const hasRichItems =
    hasGroups || allOptions.some((opt) => Boolean(opt.caption) || Boolean(opt.indented));

  const computedTitle =
    title ??
    selectedOption?.title ??
    (label
      ? `${label}: ${selectedLabel}`
      : icon && ariaLabel
        ? `${ariaLabel}: ${selectedLabel}`
        : selectedLabel);

  const triggerClassName = ["fld", "c", "fsel", active ? "on" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");

  const renderOption = (opt: FilterSelectOption<T>) => (
    <BaseSelect.Item
      key={opt.value}
      value={opt.value}
      label={opt.label}
      className={opt.indented ? "select-item fsel-sub" : "select-item"}
    >
      <BaseSelect.ItemText className="fsel-o">{opt.label}</BaseSelect.ItemText>
      {opt.caption ? <span className="fsel-c">{opt.caption}</span> : null}
      <span className="fsel-ck">
        <BaseSelect.ItemIndicator>
          <CheckIcon />
        </BaseSelect.ItemIndicator>
      </span>
    </BaseSelect.Item>
  );

  return (
    <BaseSelect.Root
      value={value}
      onValueChange={(next) => {
        if (next !== null) {
          onValueChange(next as T);
        }
      }}
    >
      <BaseSelect.Trigger
        title={computedTitle}
        id={id}
        aria-label={ariaLabel ?? label}
        className={triggerClassName}
      >
        <span className="fsel-t">
          {label ? (
            <span className="fsel-l">{label}</span>
          ) : icon ? (
            <span className="fsel-l fsel-icon">{icon}</span>
          ) : null}
          <BaseSelect.Value className="fsel-v">{displayValue}</BaseSelect.Value>
        </span>
        <BaseSelect.Icon className="fsel-i">
          <ChevronDownIcon />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner
          className="select-positioner"
          sideOffset={4}
          align="start"
          alignItemWithTrigger={false}
        >
          <BaseSelect.Popup className={hasRichItems ? "select-popup fsel-pop" : "select-popup"}>
            <BaseSelect.List>
              {hasGroups ? (
                <>
                  {flatOptions.length > 0 ? (
                    <div className="fsel-g">{flatOptions.map(renderOption)}</div>
                  ) : null}
                  {nonEmptyGroups.map((group, idx) => {
                    const groupKey = group.label ? `${group.label}-${idx}` : `group-${idx}`;
                    return group.label ? (
                      <BaseSelect.Group key={groupKey} className="fsel-g">
                        <BaseSelect.GroupLabel className="fsel-gl">
                          {group.label}
                        </BaseSelect.GroupLabel>
                        {group.options.map(renderOption)}
                      </BaseSelect.Group>
                    ) : (
                      <div key={groupKey} className="fsel-g">
                        {group.options.map(renderOption)}
                      </div>
                    );
                  })}
                </>
              ) : (
                flatOptions.map(renderOption)
              )}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
