import type { SelectOption } from "./Select";

export interface PillGroupProps<T extends string = string> {
  label?: string;
  options: readonly SelectOption<T>[];
  value: T;
  onValueChange: (value: T) => void;
}

export function PillGroup<T extends string = string>({
  label,
  options,
  value,
  onValueChange,
}: PillGroupProps<T>) {
  return (
    <fieldset className="pills border-0 m-0 p-0" aria-label={label}>
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={selected}
            className={selected ? "pill on" : "pill"}
            onClick={() => onValueChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </fieldset>
  );
}
