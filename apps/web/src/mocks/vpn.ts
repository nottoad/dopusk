import { ROUTES } from "@dopusk/contract";
import { createErrorEnvelope } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockActor } from "./sessionHandlers";

export const vpnDevHandlers = [
  http.get(`*${ROUTES["vpn.personDevices"].path}`, () => {
    if (getMockActor().role === "admin") return undefined;
    return HttpResponse.json(
      createErrorEnvelope("forbidden", { message: "Admin role required" }, "admin_required"),
      { status: 403 },
    );
  }),
];
