import type { Locale } from "@dopusk/contract";

export type ActorKind = "user" | "system" | "agent";

export type UserRole = "admin" | "user";

export type Actor =
  | {
      kind: "user";
      userId: string;
      sessionId?: string;
      personId: number;
      login: string;
      role: UserRole;
      locale?: Locale;
    }
  | {
      kind: "system";
      login: string;
    }
  | {
      kind: "agent";
      agentId: string;
      login: string;
      personId?: number;
      role?: UserRole;
    };
