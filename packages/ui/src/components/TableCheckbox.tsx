import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { CheckIcon } from "./Icons";

export interface TableCheckboxProps {
  ariaLabel: string;
  checked: boolean;
  indeterminate?: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
}

/** Compact checkbox for table headers, group headers, and selectable rows. */
export function TableCheckbox({
  ariaLabel,
  checked,
  indeterminate = false,
  onCheckedChange,
  disabled = false,
  id,
  className,
}: TableCheckboxProps) {
  const active = checked || indeterminate;
  return (
    <BaseCheckbox.Root
      id={id}
      aria-label={ariaLabel}
      checked={checked}
      indeterminate={indeterminate}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      nativeButton
      render={<button type="button" />}
      onClick={(event) => event.stopPropagation()}
      className={[
        "relative z-1 inline-flex items-center justify-center flex-none bg-transparent border-0 p-0 disabled:cursor-default",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <span className={active ? "cb on" : "cb"}>
        <BaseCheckbox.Indicator keepMounted={indeterminate}>
          {indeterminate ? (
            <svg width={12} height={12} viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M2.5 6H9.5" stroke="currentColor" strokeWidth={1.8} strokeLinecap="square" />
            </svg>
          ) : (
            <CheckIcon size={12} />
          )}
        </BaseCheckbox.Indicator>
      </span>
    </BaseCheckbox.Root>
  );
}
