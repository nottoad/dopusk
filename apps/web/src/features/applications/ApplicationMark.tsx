import type { ApplicationSummary } from "@dopusk/contract";
import { SystemMark } from "@dopusk/ui";

export const APPLICATION_MARK_COUNT = 12;

const BUILT_IN_MARKS = new Set(
  Array.from({ length: APPLICATION_MARK_COUNT }, (_, index) => String(index)),
);

// The directory stores the number of a built-in mark. Any other value, or none, shows the
// mark derived from the application name.
export function applicationGlyph(mark: string | null): number | undefined {
  return mark !== null && BUILT_IN_MARKS.has(mark) ? Number(mark) : undefined;
}

export function ApplicationMark({
  application,
  size = 24,
}: {
  application: Pick<ApplicationSummary, "name" | "mark">;
  size?: 24 | 32;
}) {
  return (
    <SystemMark name={application.name} mark={applicationGlyph(application.mark)} size={size} />
  );
}
