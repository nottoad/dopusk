import { type Locale, localeSchema } from "@dopusk/contract";

// The contract lists the languages the panel shows; a value outside it cannot be one of them.
export function supportedLocale(value: unknown): Locale | undefined {
  const parsed = localeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
