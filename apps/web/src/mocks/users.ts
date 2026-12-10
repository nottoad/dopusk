import type { AdminUser, UserSession } from "@dopusk/contract";
import {
  createAdminUser,
  createErrorEnvelope,
  createPersonSummary,
  createSecondPersonSummary,
  createUserSession,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";
import { matchesMockPersonSearch } from "./demoPeople";

const CURRENT_USER_ID = "user-1";

function createInitialUsers(): AdminUser[] {
  return [
    createAdminUser({
      id: "user-1",
      name: "Elena Sokolova",
      email: "elena.sokolova@example.com",
      person: createPersonSummary(),
      role: "admin",
      banned: false,
      lastSignInAt: "2026-11-27T12:40:00Z",
    }),
    createAdminUser({
      id: "user-2",
      name: "Oleg Kuznetsov",
      email: "oleg.kuznetsov@example.com",
      person: createSecondPersonSummary(),
      role: "admin",
      banned: false,
      lastSignInAt: "2026-11-27T11:15:00Z",
    }),
    createAdminUser({
      id: "user-3",
      name: "Maria Orlova",
      email: "maria.orlova@example.com",
      person: createPersonSummary({
        id: 3,
        login: "maria.orlova",
        fullName: "Maria Orlova",
        title: "Security Lead",
        team: "Security",
      }),
      role: "user",
      banned: false,
      lastSignInAt: "2026-11-27T10:05:00Z",
    }),
    createAdminUser({
      id: "user-4",
      name: "Pavel Zaitsev",
      email: "pavel.zaitsev@example.com",
      person: createPersonSummary({
        id: 4,
        login: "pavel.zaitsev",
        fullName: "Pavel Zaitsev",
        title: "Backend Engineer",
        team: "Core",
      }),
      role: "user",
      banned: true,
      banReason: "Extended leave",
      lastSignInAt: "2026-11-20T09:30:00Z",
    }),
    createAdminUser({
      id: "user-5",
      name: "Dmitry Volkov",
      email: "dmitry.volkov@example.com",
      person: createPersonSummary({
        id: 5,
        login: "dmitry.volkov",
        fullName: "Dmitry Volkov",
        title: "Frontend Engineer",
        team: "Product",
      }),
      role: "user",
      banned: false,
      lastSignInAt: "2026-11-26T18:22:00Z",
    }),
    createAdminUser({
      id: "user-6",
      name: "Anna Smirnova",
      email: "anna.smirnova@example.com",
      person: createPersonSummary({
        id: 6,
        login: "anna.smirnova",
        fullName: "Anna Smirnova",
        title: "QA Engineer",
        team: "Platform",
      }),
      role: "user",
      banned: false,
      lastSignInAt: undefined,
    }),
    createAdminUser({
      id: "user-7",
      name: "Timur Akhmetov",
      email: "timur.akhmetov@example.com",
      person: createPersonSummary({
        id: 7,
        login: "timur.akhmetov",
        fullName: "Timur Akhmetov",
        title: "SRE",
        team: "Infrastructure",
      }),
      role: "user",
      banned: false,
      lastSignInAt: "2026-11-27T08:45:00Z",
    }),
    createAdminUser({
      id: "user-8",
      name: "Alex Contractor",
      email: "alex.contractor@example.com",
      person: undefined,
      role: "user",
      banned: false,
      lastSignInAt: "2026-11-25T16:10:00Z",
    }),
    ...Array.from({ length: 48 }, (_, index) => {
      const n = index + 9;
      return createAdminUser({
        id: `user-${n}`,
        name: `User ${n}`,
        email: `user.${n}@example.com`,
        person: createPersonSummary({
          id: n + 100,
          login: `user.${n}`,
          fullName: `User ${n}`,
          title: "Engineer",
          team: "Platform",
        }),
        role: "user",
        banned: false,
        lastSignInAt: "2026-11-24T10:00:00Z",
      });
    }),
  ];
}

function createInitialSessions(): Record<string, UserSession[]> {
  return {
    "user-1": [
      createUserSession({
        id: "sess-101",
        createdAt: "2026-11-27T09:00:00Z",
        expiresAt: "2026-11-28T09:00:00Z",
        ipAddress: "198.51.100.14",
        userAgent: "Firefox 132 · macOS",
      }),
    ],
    "user-2": [
      createUserSession({
        id: "sess-201",
        createdAt: "2026-11-27T11:15:00Z",
        expiresAt: "2026-11-28T11:15:00Z",
        ipAddress: "198.51.100.22",
        userAgent: "Chrome 131 · macOS",
      }),
      createUserSession({
        id: "sess-202",
        createdAt: "2026-11-26T14:30:00Z",
        expiresAt: "2026-11-27T14:30:00Z",
        ipAddress: "198.51.100.45",
        userAgent: "Safari 18 · iOS",
      }),
    ],
    "user-3": [
      createUserSession({
        id: "sess-301",
        createdAt: "2026-11-27T10:05:00Z",
        expiresAt: "2026-11-28T10:05:00Z",
        ipAddress: "203.0.113.18",
        userAgent: "Chrome 131 · Linux",
      }),
      createUserSession({
        id: "sess-302",
        createdAt: "2026-11-26T08:12:00Z",
        expiresAt: "2026-11-27T08:12:00Z",
        ipAddress: "203.0.113.19",
        userAgent: "Firefox 132 · Linux",
      }),
      createUserSession({
        id: "sess-303",
        createdAt: "2026-11-25T19:40:00Z",
        expiresAt: "2026-11-26T19:40:00Z",
        ipAddress: "203.0.113.20",
        userAgent: "Safari 18 · macOS",
      }),
    ],
    "user-4": [],
    "user-5": [
      createUserSession({
        id: "sess-501",
        createdAt: "2026-11-26T18:22:00Z",
        expiresAt: "2026-11-27T18:22:00Z",
        ipAddress: "192.0.2.55",
        userAgent: "Chrome 131 · Windows",
      }),
    ],
    "user-6": [],
    "user-7": [
      createUserSession({
        id: "sess-701",
        createdAt: "2026-11-27T08:45:00Z",
        expiresAt: "2026-11-28T08:45:00Z",
        ipAddress: "192.0.2.77",
        userAgent: "Firefox 132 · Linux",
      }),
    ],
    "user-8": [
      createUserSession({
        id: "sess-801",
        createdAt: "2026-11-25T16:10:00Z",
        expiresAt: "2026-11-26T16:10:00Z",
        ipAddress: "192.0.2.88",
        userAgent: "Chrome 131 · macOS",
      }),
    ],
  };
}

const mockUsers = createInitialUsers();
const mockSessions = createInitialSessions();

export function getMockAdminCount(): number {
  return mockUsers.filter((u) => u.role === "admin").length;
}

export function getMockActiveAdminCount(users: readonly AdminUser[] = mockUsers): number {
  return users.filter((u) => u.role === "admin" && !u.banned && u.person?.status === "active")
    .length;
}

function findUserIndex(id: string): number {
  return mockUsers.findIndex((u) => u.id === id);
}

function notFoundResponse() {
  return HttpResponse.json(createErrorEnvelope("not_found", { message: "Not found" }), {
    status: 404,
  });
}

export const usersStatefulHandlers = [
  http.get("*/api/admin/users", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const url = new URL(request.url);
    const q = url.searchParams.get("q")?.trim().toLowerCase() ?? "";
    const role = url.searchParams.get("role");

    const filtered = mockUsers.filter((user) => {
      if (role === "admin" || role === "user") {
        if (user.role !== role) return false;
      }
      return (
        !q ||
        matchesMockPersonSearch(q, {
          name: user.name,
          email: user.email,
          fullName: user.person?.fullName,
          login: user.person?.login,
        })
      );
    });

    const limitRaw = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
    const cursorRaw = Number(url.searchParams.get("cursor") ?? "0");
    const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
    const slice = filtered.slice(offset, offset + limit);
    const nextCursor =
      offset + slice.length < filtered.length ? String(offset + slice.length) : null;

    return HttpResponse.json({
      items: slice,
      nextCursor,
    });
  }),

  http.get("*/api/admin/users/:id/sessions", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = String(params.id ?? "");
    if (findUserIndex(id) === -1) {
      return notFoundResponse();
    }
    return HttpResponse.json({
      items: mockSessions[id] ?? [],
    });
  }),

  http.post("*/api/admin/users/:id/grant-admin", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = String(params.id ?? "");
    const idx = findUserIndex(id);
    const current = mockUsers[idx];
    if (!current) return notFoundResponse();
    if (id === CURRENT_USER_ID) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { message: "Cannot change own role" }, "own_role"),
        { status: 403 },
      );
    }
    const updated: AdminUser = { ...current, role: "admin" };
    mockUsers[idx] = updated;
    return HttpResponse.json(updated);
  }),

  http.post("*/api/admin/users/:id/revoke-admin", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = String(params.id ?? "");
    const idx = findUserIndex(id);
    const current = mockUsers[idx];
    if (!current) return notFoundResponse();
    if (id === CURRENT_USER_ID) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { message: "Cannot change own role" }, "own_role"),
        { status: 403 },
      );
    }
    if (current.role === "admin" && getMockAdminCount() <= 1) {
      return HttpResponse.json(
        createErrorEnvelope("conflict", { message: "Cannot remove last admin" }, "last_admin"),
        { status: 409 },
      );
    }
    const updated: AdminUser = { ...current, role: "user" };
    mockUsers[idx] = updated;
    return HttpResponse.json(updated);
  }),

  http.post("*/api/admin/users/:id/ban", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = String(params.id ?? "");
    const idx = findUserIndex(id);
    const current = mockUsers[idx];
    if (!current) return notFoundResponse();
    if (id === CURRENT_USER_ID) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { message: "Cannot block own sign-in" }, "own_role"),
        { status: 403 },
      );
    }
    if (current.role === "admin" && getMockAdminCount() <= 1) {
      return HttpResponse.json(
        createErrorEnvelope("conflict", { message: "Cannot block last admin" }, "last_admin"),
        { status: 409 },
      );
    }
    const body = (await request.json().catch(() => ({}))) as { reason?: unknown };
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (reason.length === 0) {
      return HttpResponse.json(
        createErrorEnvelope("validation", {
          message: "Reason is required",
          details: { issues: [{ path: "reason", message: "Reason is required" }] },
        }),
        { status: 422 },
      );
    }
    const updated: AdminUser = { ...current, banned: true, banReason: reason };
    mockUsers[idx] = updated;
    mockSessions[id] = [];
    return HttpResponse.json(updated);
  }),

  http.post("*/api/admin/users/:id/unban", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = String(params.id ?? "");
    const idx = findUserIndex(id);
    const current = mockUsers[idx];
    if (!current) return notFoundResponse();
    const updated: AdminUser = { ...current, banned: false, banReason: undefined };
    mockUsers[idx] = updated;
    return HttpResponse.json(updated);
  }),

  http.post("*/api/admin/users/:id/sessions/revoke", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = String(params.id ?? "");
    if (findUserIndex(id) === -1) {
      return notFoundResponse();
    }
    const count = (mockSessions[id] ?? []).length;
    mockSessions[id] = [];
    return HttpResponse.json({ revoked: count });
  }),
];
