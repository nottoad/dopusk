function storageKey(personId: number) {
  return `dopusk.home.pins.${personId}`;
}

export function readPins(personId: number): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey(personId)) ?? "[]");
    if (Array.isArray(value)) {
      return [...new Set(value.filter((url): url is string => typeof url === "string"))];
    }
  } catch {
    return [];
  }
  return [];
}

export function writePins(personId: number, pins: readonly string[]) {
  try {
    window.localStorage.setItem(storageKey(personId), JSON.stringify(pins));
  } catch {
    // Keep the current selection when storage is unavailable.
  }
}
