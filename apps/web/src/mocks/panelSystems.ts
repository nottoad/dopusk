import { ROUTES } from "@dopusk/contract";
import { createErrorEnvelope } from "@dopusk/contract/testing";
import { type HttpHandler, HttpResponse, http } from "msw";
import { getMockActor } from "./sessionHandlers";

// Panel system routes are for administrators only; an administrator falls through to the answer
// of the contract mock.
function denyNonAdmin() {
  if (getMockActor().role !== "admin") {
    return HttpResponse.json(createErrorEnvelope("forbidden", {}, "admin_required"), {
      status: 403,
    });
  }
}

const PANEL_SYSTEM_ROUTES = [
  "adminPanelSystems.list",
  "adminPanelSystems.create",
  "adminPanelSystems.get",
  "adminPanelSystems.update",
  "adminPanelSystems.check",
  "adminPanelSystems.enable",
  "adminPanelSystems.disable",
] as const;

export const panelSystemAccess: HttpHandler[] = PANEL_SYSTEM_ROUTES.map((key) =>
  http.all(`*${ROUTES[key].path}`, denyNonAdmin),
);
