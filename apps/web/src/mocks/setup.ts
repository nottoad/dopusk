import type { CompleteSetupResponse } from "@dopusk/contract";
import { createSetupCompletion, createSetupState } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";

// Browser-only: the installation starts with setup open, and finishing it sticks until reload.
let completion: CompleteSetupResponse | undefined;

export const setupDevHandlers = [
  http.get("*/api/admin/setup", () => HttpResponse.json({ ...createSetupState(), ...completion })),
  http.post("*/api/admin/setup/complete", () => {
    completion ??= createSetupCompletion();
    return HttpResponse.json(completion);
  }),
];
