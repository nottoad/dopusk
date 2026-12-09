// Linear in the length of the value: an address never makes a pattern backtrack.
export function isEmail(value: string): boolean {
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@") || at === value.length - 1) return false;
  if ([...value].some((char) => char.trim() === "")) return false;
  const labels = value.slice(at + 1).split(".");
  return labels.length >= 2 && labels.every((label) => label.length > 0);
}
