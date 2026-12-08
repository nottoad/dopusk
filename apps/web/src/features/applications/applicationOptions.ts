import type { ApplicationSummary } from "@dopusk/contract";
import type { SelectOption } from "@dopusk/ui";

// The first option stands for "no application"; its label depends on the control.
export function applicationOptions(
  applications: readonly ApplicationSummary[] | undefined,
  emptyLabel: string,
): SelectOption[] {
  return [
    { value: "", label: emptyLabel },
    ...(applications ?? []).map(({ id, name }) => ({ value: id, label: name })),
  ];
}
