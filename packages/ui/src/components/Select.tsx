import { Field as BaseField } from "@base-ui/react/field";
import { Select as BaseSelect } from "@base-ui/react/select";
import { CheckIcon, ChevronDownIcon } from "./Icons";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
}

export interface SelectFieldProps<T extends string = string> {
  label: string;
  options: readonly SelectOption<T>[];
  value: T;
  onValueChange: (value: T) => void;
  hint?: string;
  error?: string;
  compact?: boolean;
  id?: string;
}

export function SelectField<T extends string = string>({
  label,
  options,
  value,
  onValueChange,
  hint,
  error,
  compact = false,
  id,
}: SelectFieldProps<T>) {
  const invalid = Boolean(error);
  const selectedOption = options.find((opt) => opt.value === value);

  return (
    <BaseField.Root invalid={invalid} className="col gap-ui-4">
      <BaseField.Label className="lab" htmlFor={id}>
        {label}
      </BaseField.Label>
      <BaseSelect.Root
        value={value}
        onValueChange={(next) => {
          if (next !== null) {
            onValueChange(next as T);
          }
        }}
      >
        <BaseSelect.Trigger
          title={selectedOption?.label ?? value}
          id={id}
          className={["fld", compact ? "c" : "", invalid ? "bad" : ""].filter(Boolean).join(" ")}
          style={{ justifyContent: "space-between", cursor: "pointer" }}
        >
          <BaseSelect.Value>{selectedOption?.label ?? value}</BaseSelect.Value>
          <BaseSelect.Icon>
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
            <BaseSelect.Popup className="select-popup">
              <BaseSelect.List>
                {options.map((opt) => (
                  <BaseSelect.Item key={opt.value} value={opt.value} className="select-item">
                    <BaseSelect.ItemText>{opt.label}</BaseSelect.ItemText>
                    <BaseSelect.ItemIndicator>
                      <CheckIcon />
                    </BaseSelect.ItemIndicator>
                  </BaseSelect.Item>
                ))}
              </BaseSelect.List>
            </BaseSelect.Popup>
          </BaseSelect.Positioner>
        </BaseSelect.Portal>
      </BaseSelect.Root>
      {error ? (
        <BaseField.Error className="hint err-tx" match>
          {error}
        </BaseField.Error>
      ) : hint ? (
        <BaseField.Description className="hint">{hint}</BaseField.Description>
      ) : null}
    </BaseField.Root>
  );
}
