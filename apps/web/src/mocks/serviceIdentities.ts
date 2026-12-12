import { sealServiceCredential } from "@dopusk/connector-kit";
import {
  AGENT_SCOPES,
  type AgentCredential,
  type CreateAgentCredentialBody,
  type CreateServiceIdentityBody,
  issueServiceCredentialBodySchema,
  type PeopleListResponse,
  type PersonCard,
  type PersonSummary,
  ROUTES,
  type ServiceCredential,
  type ServiceIdentity,
  type SetServiceIdentityOwnerBody,
} from "@dopusk/contract";
import {
  createErrorEnvelope,
  createPersonCard,
  createPersonDirectoryItem,
  createPersonSummary,
  createRequestDetail,
} from "@dopusk/contract/testing";
import { getResponse, HttpResponse, http } from "msw";
import { decodeBase64Url, encodeBase64Url } from "../lib/recipientKeys";
import { getMockScenario } from "./controller";
import { devPeopleHandlers, getMockPersonById } from "./people";
import { getMockActor } from "./sessionHandlers";

const DAY_MS = 86_400_000;
const DEMO_SERVICE_IDENTITY_ID = 5;
const DEMO_SERVICE_CREDENTIAL_GRANT_ID = 115;

interface MockCredentialTask {
  grantId: number;
  credentialId: number;
  ownerPersonId: number;
  createdAt: string;
  polled: boolean;
}

interface MockCredentialPickup {
  grantId: number;
  taskId: number;
  ownerPersonId: number;
  sealed: string;
}

function initialServiceCredentials(): ServiceCredential[] {
  return [
    {
      id: 30_001,
      grantId: DEMO_SERVICE_CREDENTIAL_GRANT_ID,
      externalId: "401",
      issuedAt: "2026-11-15T10:00:00.000Z",
      expiresAt: "2027-02-15T10:00:00.000Z",
    },
  ];
}

function toPersonSummaryFromDirectory(id: number): PersonSummary | undefined {
  const found = getMockPersonById(id);
  if (!found) return undefined;
  return createPersonSummary({
    id: found.id,
    login: found.login,
    fullName: found.fullName,
    kind: found.kind,
    status: found.status,
    title: found.title,
    team: found.team,
  });
}

function initialServiceIdentities(): ServiceIdentity[] {
  const defaultOwner = toPersonSummaryFromDirectory(1) ?? createPersonSummary();
  return [
    {
      id: 5,
      login: "svc-gitlab-runner",
      fullName: "GitLab CI Runner",
      status: "active",
      owner: defaultOwner,
      purpose: "Runs GitLab CI pipelines for release artifacts",
      createdAt: "2026-01-10T09:00:00.000Z",
    },
  ];
}

function initialAgentCredentials(): AgentCredential[] {
  return [
    {
      id: "8d8a2a71-6e2b-4c5c-9c4c-26c1d3e7a901",
      label: "Local IDE assistant",
      scopes: ["mcp:read", "mcp:request"],
      createdAt: "2026-11-20T09:00:00.000Z",
      expiresAt: "2027-02-18T09:00:00.000Z",
    },
  ];
}

export function createServiceIdentitiesMockHandlers() {
  const serviceIdentities = new Map<number, ServiceIdentity>(
    initialServiceIdentities().map((item) => [item.id, item]),
  );
  let nextServiceIdentityId = 900;
  let nextRetireRequestId = 9500;
  let nextCredentialId = 30_002;
  let nextCredentialTaskId = 31_000;
  const agentCredentials: AgentCredential[] = initialAgentCredentials();
  const credentialsByGrant = new Map<number, ServiceCredential[]>([
    [DEMO_SERVICE_CREDENTIAL_GRANT_ID, initialServiceCredentials()],
  ]);
  const credentialTasks = new Map<number, MockCredentialTask>();
  const credentialPickups = new Map<number, MockCredentialPickup>();
  const url = (key: keyof typeof ROUTES) => `*${ROUTES[key].path}`;

  const revokeCredentialsForServiceIdentity = (serviceIdentityId: number, now: string) => {
    if (serviceIdentityId !== DEMO_SERVICE_IDENTITY_ID) return;
    const list = credentialsByGrant.get(DEMO_SERVICE_CREDENTIAL_GRANT_ID);
    if (!list) return;
    credentialsByGrant.set(
      DEMO_SERVICE_CREDENTIAL_GRANT_ID,
      list.map((item) => (item.revokedAt ? item : { ...item, revokedAt: now })),
    );
    for (const [credId, pickup] of credentialPickups) {
      if (pickup.grantId === DEMO_SERVICE_CREDENTIAL_GRANT_ID) {
        credentialPickups.delete(credId);
      }
    }
  };

  const sortedServiceIdentities = (): ServiceIdentity[] =>
    [...serviceIdentities.values()].sort((a, b) => {
      const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      return diff !== 0 ? diff : b.id - a.id;
    });

  return [
    http.get("*/api/settings/effective", () => {
      if (getMockScenario() !== "default") return undefined;
      return HttpResponse.json({
        requestForOthers: true,
        justificationRequired: {
          standard: false,
          privileged: true,
        },
        terms: {
          standard: {
            perpetualDefault: false,
            defaultDays: 90,
            maxDays: 180,
          },
          privileged: {
            perpetualDefault: false,
            defaultDays: 30,
            maxDays: 90,
          },
        },
        accessVisibility: "all",
        requestVisibility: "all",
        serviceIdentitiesEnabled: true,
        agentsEnabled: true,
      });
    }),

    http.get("*/api/me/service-identities", () => {
      if (getMockScenario() !== "default") return undefined;
      const actor = getMockActor();
      return HttpResponse.json({
        items: sortedServiceIdentities().filter((item) => item.owner?.id === actor.person.id),
      });
    }),

    http.post("*/api/me/service-identities", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const actor = getMockActor();
      const body = (await request.json().catch(() => null)) as CreateServiceIdentityBody | null;
      const login = body?.login?.trim() ?? "";
      const fullName = body?.fullName?.trim() ?? "";
      const purpose = body?.purpose?.trim() ?? "";
      if (!login || !fullName || !purpose) {
        return HttpResponse.json(
          createErrorEnvelope("validation", { message: "Invalid service identity" }),
          { status: 422 },
        );
      }
      if ([...serviceIdentities.values()].some((item) => item.login === login)) {
        return HttpResponse.json(
          createErrorEnvelope("conflict", {
            message: "Login is already taken",
            details: { reason: "login_taken" },
          }),
          { status: 409 },
        );
      }
      const created: ServiceIdentity = {
        id: nextServiceIdentityId++,
        login,
        fullName,
        status: "active",
        owner: actor.person,
        purpose,
        createdAt: new Date().toISOString(),
      };
      serviceIdentities.set(created.id, created);
      return HttpResponse.json(created, { status: 201 });
    }),

    http.post("*/api/me/service-identities/:id/retire", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const actor = getMockActor();
      const id = Number(params.id);
      const target = serviceIdentities.get(id);
      if (!target || target.owner?.id !== actor.person.id) {
        return HttpResponse.json(
          createErrorEnvelope("not_found", { message: "Service identity not found" }),
          { status: 404 },
        );
      }
      const now = new Date().toISOString();
      serviceIdentities.set(id, { ...target, status: "disabled", disabledAt: now });
      revokeCredentialsForServiceIdentity(id, now);
      return HttpResponse.json(
        createRequestDetail({
          id: nextRetireRequestId++,
          kind: "offboarding",
          status: "completed",
          author: actor.person,
          beneficiary: createPersonSummary({
            id: target.id,
            login: target.login,
            fullName: target.fullName,
            kind: "service",
            status: "disabled",
          }),
          items: [],
          createdAt: now,
          closedAt: now,
        }),
        { status: 201 },
      );
    }),

    http.get("*/api/admin/service-identities", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") {
        return HttpResponse.json(
          createErrorEnvelope("forbidden", {
            message: "Admin required",
            details: { reason: "admin_required" },
          }),
          { status: 403 },
        );
      }
      const ownerIdParam = new URL(request.url).searchParams.get("ownerId");
      const ownerId = ownerIdParam ? Number(ownerIdParam) : undefined;
      const items = sortedServiceIdentities().filter(
        (item) => ownerId === undefined || item.owner?.id === ownerId,
      );
      return HttpResponse.json({ items, nextCursor: null });
    }),

    http.put("*/api/admin/service-identities/:id/owner", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") {
        return HttpResponse.json(
          createErrorEnvelope("forbidden", {
            message: "Admin required",
            details: { reason: "admin_required" },
          }),
          { status: 403 },
        );
      }
      const id = Number(params.id);
      const target = serviceIdentities.get(id);
      if (!target) {
        return HttpResponse.json(
          createErrorEnvelope("not_found", { message: "Service identity not found" }),
          { status: 404 },
        );
      }
      const body = (await request.json().catch(() => null)) as SetServiceIdentityOwnerBody | null;
      const nextOwner = body?.ownerId ? toPersonSummaryFromDirectory(body.ownerId) : undefined;
      if (
        nextOwner?.status !== "active" ||
        (nextOwner.kind !== "employee" && nextOwner.kind !== "guest")
      ) {
        return HttpResponse.json(
          createErrorEnvelope("conflict", {
            message: "Owner must be an active employee or guest",
            details: { reason: "owner_not_eligible" },
          }),
          { status: 409 },
        );
      }
      const updated: ServiceIdentity = { ...target, owner: nextOwner };
      serviceIdentities.set(id, updated);
      return HttpResponse.json(updated);
    }),

    http.post("*/api/admin/service-identities/:id/retire", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const actor = getMockActor();
      if (actor.role !== "admin") {
        return HttpResponse.json(
          createErrorEnvelope("forbidden", {
            message: "Admin required",
            details: { reason: "admin_required" },
          }),
          { status: 403 },
        );
      }
      const id = Number(params.id);
      const target = serviceIdentities.get(id);
      if (!target) {
        return HttpResponse.json(
          createErrorEnvelope("not_found", { message: "Service identity not found" }),
          { status: 404 },
        );
      }
      const now = new Date().toISOString();
      serviceIdentities.set(id, { ...target, status: "disabled", disabledAt: now });
      revokeCredentialsForServiceIdentity(id, now);
      return HttpResponse.json(
        createRequestDetail({
          id: nextRetireRequestId++,
          kind: "offboarding",
          status: "completed",
          author: actor.person,
          beneficiary: createPersonSummary({
            id: target.id,
            login: target.login,
            fullName: target.fullName,
            kind: "service",
            status: "disabled",
          }),
          items: [],
          createdAt: now,
          closedAt: now,
        }),
        { status: 201 },
      );
    }),

    http.get("*/api/me/agent-credentials", () => {
      if (getMockScenario() !== "default") return undefined;
      return HttpResponse.json({ items: [...agentCredentials] });
    }),

    http.post("*/api/me/agent-credentials", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const actor = getMockActor();
      const body = (await request.json().catch(() => null)) as CreateAgentCredentialBody | null;
      const scopes = AGENT_SCOPES.filter((scope) => body?.scopes?.includes(scope));
      if (scopes.length === 0) {
        return HttpResponse.json(
          createErrorEnvelope("validation", { message: "Select at least one scope" }),
          { status: 422 },
        );
      }
      if (scopes.includes("mcp:drift") && actor.role !== "admin") {
        return HttpResponse.json(
          createErrorEnvelope("forbidden", {
            message: "Scope exceeds role",
            details: { reason: "scope_beyond_role" },
          }),
          { status: 403 },
        );
      }
      const ttlDays = Math.min(90, Math.max(1, Number(body?.ttlDays ?? 30)));
      const now = Date.now();
      const label = body?.label?.trim();
      const credential: AgentCredential = {
        id: crypto.randomUUID(),
        ...(label ? { label } : {}),
        scopes,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlDays * DAY_MS).toISOString(),
      };
      agentCredentials.unshift(credential);
      const token = `dpsk_ag_${"DemoAgentKey0123456789abcdefghijklmnopqrstu"}`;
      return HttpResponse.json(
        { credential, token },
        { status: 201, headers: { "Cache-Control": "no-store" } },
      );
    }),

    http.delete("*/api/me/agent-credentials/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = String(params.id);
      const index = agentCredentials.findIndex((item) => item.id === id && !item.revokedAt);
      if (index === -1) {
        return HttpResponse.json(
          createErrorEnvelope("not_found", { message: "Credential not found" }),
          { status: 404 },
        );
      }
      const existing = agentCredentials[index];
      if (existing) {
        agentCredentials[index] = { ...existing, revokedAt: new Date().toISOString() };
      }
      return HttpResponse.json({ revoked: true });
    }),

    http.get(url("serviceCredentials.list"), ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const grantId = Number(params.id);
      const credentials = credentialsByGrant.get(grantId);
      if (!credentials) return undefined;
      const actor = getMockActor();
      const si = serviceIdentities.get(DEMO_SERVICE_IDENTITY_ID);
      if (actor.role !== "admin" && si?.owner?.id !== actor.person.id) {
        return HttpResponse.json(
          createErrorEnvelope("not_found", { message: "Service credential grant not found" }),
          { status: 404 },
        );
      }
      return HttpResponse.json({ items: [...credentials] });
    }),

    http.post(url("serviceCredentials.issue"), async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const grantId = Number(params.id);
      const credentials = credentialsByGrant.get(grantId);
      if (!credentials) return undefined;
      const actor = getMockActor();
      const si = serviceIdentities.get(DEMO_SERVICE_IDENTITY_ID);
      if (!si || si.owner?.id !== actor.person.id) {
        return HttpResponse.json(
          createErrorEnvelope("not_found", { message: "Service credential grant not found" }),
          { status: 404 },
        );
      }
      if (si.status === "disabled") {
        return HttpResponse.json(
          createErrorEnvelope(
            "conflict",
            { message: "Service identity is disabled" },
            "person_disabled",
          ),
          { status: 409 },
        );
      }
      const parsed = issueServiceCredentialBodySchema.safeParse(
        await request.json().catch(() => undefined),
      );
      if (!parsed.success) {
        return HttpResponse.json(
          createErrorEnvelope("validation", { message: "Invalid service credential request" }),
          { status: 422 },
        );
      }
      const active = credentials.find((item) => item.revokedAt === undefined);
      if (!active) {
        return HttpResponse.json(
          createErrorEnvelope(
            "conflict",
            { message: "No active service credential exists for this grant" },
            "credential_inactive",
          ),
          { status: 409 },
        );
      }
      const taskId = nextCredentialTaskId++;
      const credentialId = nextCredentialId++;
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + 90 * DAY_MS).toISOString();
      let sealed: Uint8Array<ArrayBuffer>;
      try {
        sealed = await sealServiceCredential(
          `dopusk-demo-token-${credentialId}`,
          decodeBase64Url(parsed.data.recipientKey),
          {
            credentialId: String(credentialId),
            grantId: String(grantId),
            taskId: String(taskId),
            ownerPersonId: String(actor.person.id),
          },
        );
      } catch {
        return HttpResponse.json(
          createErrorEnvelope("validation", { message: "Invalid recipient key" }),
          { status: 422 },
        );
      }
      const updatedList: ServiceCredential[] = [
        {
          id: credentialId,
          grantId,
          externalId: String(credentialId),
          issuedAt: now,
          expiresAt,
          issuedBy: actor.person,
        },
        ...credentials.map((item) => (item.revokedAt ? item : { ...item, revokedAt: now })),
      ];
      credentialsByGrant.set(grantId, updatedList);
      credentialTasks.set(taskId, {
        grantId,
        credentialId,
        ownerPersonId: actor.person.id,
        createdAt: now,
        polled: false,
      });
      credentialPickups.set(credentialId, {
        grantId,
        taskId,
        ownerPersonId: actor.person.id,
        sealed: encodeBase64Url(sealed),
      });
      return HttpResponse.json({ taskId }, { status: 202 });
    }),

    http.get(url("tasks.get"), ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const task = credentialTasks.get(id);
      if (!task) return undefined;
      const actor = getMockActor();
      if (task.ownerPersonId !== actor.person.id && actor.role !== "admin") {
        return HttpResponse.json(createErrorEnvelope("not_found", { message: "Task not found" }), {
          status: 404,
        });
      }
      const done = task.polled;
      task.polled = true;
      return HttpResponse.json({
        id,
        operation: "issue_credential",
        status: done ? "done" : "queued",
        attempts: done ? 1 : 0,
        createdAt: task.createdAt,
        ...(done
          ? {
              finishedAt: task.createdAt,
              result: { credentialId: task.credentialId },
            }
          : {}),
      });
    }),

    http.post(url("serviceCredentials.pickup"), ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const pickup = credentialPickups.get(id);
      const task = pickup ? credentialTasks.get(pickup.taskId) : undefined;
      const actor = getMockActor();
      const si = serviceIdentities.get(DEMO_SERVICE_IDENTITY_ID);
      if (
        !pickup ||
        !task?.polled ||
        pickup.ownerPersonId !== actor.person.id ||
        si?.status !== "active" ||
        si.owner?.id !== actor.person.id
      ) {
        return HttpResponse.json(
          createErrorEnvelope("not_found", { message: "Service credential not available" }),
          { status: 404 },
        );
      }
      credentialPickups.delete(id);
      const now = new Date().toISOString();
      const list = credentialsByGrant.get(pickup.grantId);
      if (list) {
        credentialsByGrant.set(
          pickup.grantId,
          list.map((item) => (item.id === id ? { ...item, deliveredAt: now } : item)),
        );
      }
      return HttpResponse.json(
        { sealed: pickup.sealed },
        { headers: { "Cache-Control": "no-store" } },
      );
    }),

    http.get("*/api/people", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const baseResponse = await getResponse(devPeopleHandlers, request.clone());
      if (!baseResponse?.ok) return baseResponse;
      const data = (await baseResponse.json()) as PeopleListResponse;
      const existingIds = new Set(data.items.map((item) => item.id));
      const url = new URL(request.url);
      const kind = url.searchParams.get("kind");
      const status = url.searchParams.get("status");
      const q = url.searchParams.get("q")?.trim().toLowerCase();

      const enriched = data.items.map((item) => {
        const si = serviceIdentities.get(item.id);
        if (!si) return item;
        return {
          ...item,
          status: si.status,
          ...(si.owner ? { owner: si.owner } : {}),
        };
      });

      const extra = sortedServiceIdentities()
        .filter((si) => {
          if (existingIds.has(si.id)) return false;
          if (kind && kind !== "service") return false;
          if (status && status !== si.status) return false;
          if (q && !si.fullName.toLowerCase().includes(q) && !si.login.toLowerCase().includes(q)) {
            return false;
          }
          return true;
        })
        .map((si) =>
          createPersonDirectoryItem({
            id: si.id,
            login: si.login,
            fullName: si.fullName,
            kind: "service",
            status: si.status,
            title: undefined,
            team: undefined,
            email: undefined,
            ...(si.owner ? { owner: si.owner } : {}),
          }),
        );

      return HttpResponse.json({ ...data, items: [...enriched, ...extra] });
    }),

    http.get("*/api/people/:id", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      if (!Number.isInteger(id) || id <= 0) return undefined;
      const actor = getMockActor();
      const si = serviceIdentities.get(id);
      const baseResponse = await getResponse(devPeopleHandlers, request.clone());

      if (!baseResponse || baseResponse.status === 404) {
        if (!si) return baseResponse;
        const card = createPersonCard({
          person: {
            ...createPersonDirectoryItem({
              id: si.id,
              login: si.login,
              fullName: si.fullName,
              kind: "service",
              status: si.status,
              title: undefined,
              team: undefined,
              email: undefined,
              ...(si.owner ? { owner: si.owner } : {}),
            }),
            ...(si.purpose ? { purpose: si.purpose } : {}),
            createdAt: si.createdAt,
            ...(si.disabledAt ? { disabledAt: si.disabledAt } : {}),
          },
          owns: [],
          ownedSystems: [],
          grants: [],
          history: [],
          ...(actor.role === "admin" ? { accounts: [], authUser: undefined } : {}),
        });
        return HttpResponse.json(card);
      }

      if (!baseResponse.ok) return baseResponse;
      const card = (await baseResponse.json()) as PersonCard;
      const nextPerson = si
        ? {
            ...card.person,
            status: si.status,
            ...(si.owner ? { owner: si.owner } : {}),
            ...(si.purpose ? { purpose: si.purpose } : {}),
            ...(si.disabledAt ? { disabledAt: si.disabledAt } : {}),
          }
        : card.person;
      const canSeeOwnedList = actor.role === "admin" || actor.person.id === id;
      const ownedServiceIdentities = canSeeOwnedList
        ? sortedServiceIdentities().filter((item) => item.owner?.id === id)
        : undefined;

      return HttpResponse.json({
        ...card,
        person: nextPerson,
        ...(ownedServiceIdentities !== undefined
          ? { serviceIdentities: ownedServiceIdentities }
          : {}),
      });
    }),
  ];
}
