import type { Actor } from "../actor";
import { requireAdmin } from "../auth";
import { isDelegatedAgent, type RequestPrincipal } from "../requests/common";

export function requireOffboardAdmin(actor: Actor | null): RequestPrincipal {
  return isDelegatedAgent(actor) && actor.role === "admin" ? actor : requireAdmin(actor);
}
