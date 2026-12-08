import type { SetupStateResponse } from "@dopusk/contract";

export const SETUP_STEPS = ["sign-in", "systems", "import", "people", "summary"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export const SETUP_CONFIG_STEPS = ["sign-in", "systems", "import", "people"] as const;
export type SummaryStepId = (typeof SETUP_CONFIG_STEPS)[number];

export type SetupCheckedStep = "systems" | "import" | "people";
export type SetupStepStatus = "done" | "open";

// Mirrors the server rule in packages/core/src/setup/service.ts.
const MIN_ADMINS = 2;

export function getCheckedStepStatuses(
  state: SetupStateResponse,
): Record<SetupCheckedStep, SetupStepStatus>;
export function getCheckedStepStatuses(
  state: SetupStateResponse,
  signIn: SignInStepInput,
): Record<SummaryStepId, SetupStepStatus>;
export function getCheckedStepStatuses(state: SetupStateResponse, signIn?: SignInStepInput) {
  const systemsReady = state.systems.total > 0 && state.systems.ready === state.systems.total;
  const importDone = state.catalog.entitlements > 0;
  const peopleDone = state.admins >= MIN_ADMINS && state.catalog.withoutOwners === 0;
  const checked: Record<SetupCheckedStep, SetupStepStatus> = {
    systems: systemsReady ? "done" : "open",
    import: importDone ? "done" : "open",
    people: peopleDone ? "done" : "open",
  };
  return signIn ? { "sign-in": isSignInStepDone(signIn) ? "done" : "open", ...checked } : checked;
}

const SETUP_SIGN_IN_CONFIRMED_STORAGE_KEY = "dopusk.setup.signInConfirmed";

export function isSignInStepConfirmed(): boolean {
  try {
    return window.localStorage.getItem(SETUP_SIGN_IN_CONFIRMED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markSignInStepConfirmed(): void {
  try {
    window.localStorage.setItem(SETUP_SIGN_IN_CONFIRMED_STORAGE_KEY, "1");
  } catch {
    // Storage can be unavailable; saving settings on the server still marks the step done.
  }
}

export interface SignInStepInput {
  settingsRevision?: number;
  confirmed?: boolean;
}

export function isSignInStepDone({ settingsRevision, confirmed }: SignInStepInput): boolean {
  return (settingsRevision !== undefined && settingsRevision > 1) || confirmed === true;
}

export type SetupStepHint =
  | { kind: "sign-in-unconfirmed" }
  | { kind: "no-systems" }
  | { kind: "systems-not-ready"; ready: number; total: number }
  | { kind: "empty-catalog" }
  | { kind: "need-second-admin" }
  | { kind: "without-owners"; count: number };

export function getIncompleteStepHints(
  state: SetupStateResponse | undefined,
  signIn: SignInStepInput & { known?: boolean },
): Record<SummaryStepId, SetupStepHint[]> {
  const hints: Record<SummaryStepId, SetupStepHint[]> = {
    "sign-in": [],
    systems: [],
    import: [],
    people: [],
  };

  const signInKnown =
    signIn.known ?? (signIn.settingsRevision !== undefined || signIn.confirmed === true);
  if (signInKnown && !isSignInStepDone(signIn)) {
    hints["sign-in"].push({ kind: "sign-in-unconfirmed" });
  }

  if (!state) {
    return hints;
  }

  if (state.systems.total === 0) {
    hints.systems.push({ kind: "no-systems" });
  } else if (state.systems.ready < state.systems.total) {
    hints.systems.push({
      kind: "systems-not-ready",
      ready: state.systems.ready,
      total: state.systems.total,
    });
  }

  if (state.catalog.entitlements === 0) {
    hints.import.push({ kind: "empty-catalog" });
  }

  if (state.admins < MIN_ADMINS) {
    hints.people.push({ kind: "need-second-admin" });
  }
  if (state.catalog.withoutOwners > 0) {
    hints.people.push({ kind: "without-owners", count: state.catalog.withoutOwners });
  }

  return hints;
}

export const SETUP_DEFERRED_STORAGE_KEY = "dopusk.setup.deferred";

export function isSetupDeferred(): boolean {
  try {
    return window.sessionStorage.getItem(SETUP_DEFERRED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markSetupDeferred(): void {
  try {
    window.sessionStorage.setItem(SETUP_DEFERRED_STORAGE_KEY, "1");
  } catch {
    // Storage can be unavailable; the wizard then opens again on the next visit to "/".
  }
}

export interface AutoOpenInput {
  isAdmin: boolean;
  // undefined until the setup state has loaded.
  completed: boolean | undefined;
  deferred: boolean;
  hasSearch: boolean;
}

// Only a bare "/" opens the wizard; deep links such as "/?extend=7" never do.
export function shouldAutoOpenSetup({ isAdmin, completed, deferred, hasSearch }: AutoOpenInput) {
  return isAdmin && completed === false && !deferred && !hasSearch;
}
