import type { Actor } from "../actor";
import { requireAdmin } from "../auth";
import { isDelegatedAgent } from "../requests/common";

export function requireDriftAdmin(actor: Actor | null) {
  return isDelegatedAgent(actor) && actor.role === "admin" ? actor : requireAdmin(actor);
}
