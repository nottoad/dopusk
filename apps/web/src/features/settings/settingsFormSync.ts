import type { AdminSettings, AdminSettingsResponse } from "@dopusk/contract";
import {
  adminSettingsToFormValues,
  DEFAULT_ADMIN_SETTINGS,
  getModifiedFieldSet,
  rebaseFormValues,
  type SettingsFormValues,
} from "./settingsModel";

interface ConflictDetails {
  person?: string;
  at?: string;
}

interface SettingsFormPair {
  base: AdminSettingsResponse | undefined;
  values: SettingsFormValues;
}

interface ReloadRequest {
  generation: SettingsFormPair;
}

interface SettingsFormState {
  pair: SettingsFormPair;
  // The cache can regress when a GET finishes after a newer PUT.
  latest: AdminSettingsResponse | undefined;
  saving: boolean;
  reload: ReloadRequest | undefined;
  conflict: ConflictDetails | null;
  previousServerSettings: AdminSettings | null;
  submitAttempted: boolean;
}

type SettingsFormEvent =
  | { type: "received"; snapshot: AdminSettingsResponse }
  | { type: "edited"; update: (values: SettingsFormValues) => SettingsFormValues }
  | { type: "reset" }
  | { type: "reloadStarted"; request: ReloadRequest }
  | { type: "reloadFinished"; request: ReloadRequest; snapshot: AdminSettingsResponse | undefined }
  | { type: "submitAttempted" }
  | { type: "saveStarted" }
  | { type: "saveSucceeded"; snapshot: AdminSettingsResponse }
  | { type: "saveFailed"; conflict?: ConflictDetails };

export function createSettingsFormState(
  snapshot: AdminSettingsResponse | undefined,
): SettingsFormState {
  return {
    pair: {
      base: snapshot,
      values: adminSettingsToFormValues(snapshot?.settings ?? DEFAULT_ADMIN_SETTINGS),
    },
    latest: snapshot,
    saving: false,
    reload: undefined,
    conflict: null,
    previousServerSettings: null,
    submitAttempted: false,
  };
}

function hasDraft({ base, values }: SettingsFormPair): boolean {
  return base !== undefined && getModifiedFieldSet(base.settings, values).size > 0;
}

function newest(snapshot: AdminSettingsResponse, other: AdminSettingsResponse | undefined) {
  return other && other.revision > snapshot.revision ? other : snapshot;
}

function accept(state: SettingsFormState, snapshot: AdminSettingsResponse): SettingsFormState {
  return {
    ...state,
    pair: { base: snapshot, values: adminSettingsToFormValues(snapshot.settings) },
    latest: snapshot,
    conflict: null,
    previousServerSettings: null,
    submitAttempted: false,
  };
}

function followLatest(state: SettingsFormState): SettingsFormState {
  const { latest, pair, saving } = state;
  if (saving || !latest || (pair.base && latest.revision <= pair.base.revision)) return state;
  if (!hasDraft(pair)) return accept(state, latest);
  return state.conflict ? state : { ...state, conflict: {} };
}

export function reduceSettingsForm(
  state: SettingsFormState,
  event: SettingsFormEvent,
): SettingsFormState {
  switch (event.type) {
    case "received":
      if (state.latest && event.snapshot.revision <= state.latest.revision) return state;
      return followLatest({ ...state, latest: event.snapshot });
    case "edited":
      return followLatest({
        ...state,
        pair: { ...state.pair, values: event.update(state.pair.values) },
      });
    case "reset":
      return state.latest ? accept(state, state.latest) : state;
    case "reloadStarted":
      return state.saving ? state : { ...state, reload: event.request };
    case "reloadFinished": {
      if (state.reload !== event.request) return state;
      const { pair } = state;
      const { base } = pair;
      const next = { ...state, reload: undefined };
      if (!base || !event.snapshot || event.snapshot.revision < base.revision) return next;

      const snapshot = newest(event.snapshot, state.latest);
      if (
        pair !== event.request.generation &&
        snapshot.revision === base.revision &&
        !state.conflict
      ) {
        return next;
      }
      if (!hasDraft(pair)) return accept(next, snapshot);

      return {
        ...next,
        pair: {
          base: snapshot,
          values: rebaseFormValues(base.settings, snapshot.settings, pair.values),
        },
        latest: snapshot,
        conflict: null,
        previousServerSettings: base.settings,
      };
    }
    case "submitAttempted":
      return { ...state, submitAttempted: true };
    case "saveStarted":
      return { ...state, saving: true, reload: undefined };
    case "saveSucceeded":
      return accept({ ...state, saving: false }, newest(event.snapshot, state.latest));
    case "saveFailed":
      return followLatest({
        ...state,
        saving: false,
        conflict: event.conflict ?? state.conflict,
      });
  }
}
