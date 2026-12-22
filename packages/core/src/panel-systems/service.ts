import { isHostAllowedByPanelSystems, redactSecrets, systemClock } from "@dopusk/config";
import type { TaskAccepted } from "@dopusk/contract";
import {
  type AuditAction,
  type CreatePanelSystemBody,
  type GovernancePending,
  PANEL_SECRET_FILE_NAME_RE,
  PANEL_SYSTEM_STATUSES,
  PANEL_SYSTEM_TYPES,
  type PanelSecretStatuses,
  type PanelSystemCeiling,
  type PanelSystemStatus,
  type PanelSystemType,
  panelSecretRefsSchema,
  panelSecretStatusesSchema,
  type UpdatePanelSystemBody,
} from "@dopusk/contract";
import { type DB, type DopuskDatabase, type Json, pickSystemGlyph } from "@dopusk/db";
import type { Selectable, Transaction } from "kysely";
import type { PgBoss } from "pg-boss";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditLogger,
  type AuditReceipt,
  auditedTransaction,
  type RecordAuditInput,
  validateAuditDetails,
} from "../audit";
import { requireAdmin, type UserActor } from "../auth";
import type { Clock } from "../clock";
import { getConnectorSchema } from "../connector-schemas";
import { AppError, type ValidationIssue } from "../errors";
import { createGovernanceRequest } from "../governance/request";
import { type EnqueueOptions, enqueueOutboxTask } from "../outbox";
import { lockSettings, readReconcileModeRequiresApproval } from "../settings/read-key";

const PANEL_SYSTEM_CODE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PANEL_SYSTEM_NAME_MAX = 200;
const PANEL_SYSTEM_CEILINGS: readonly string[] = ["off", "observe"];
const URL_LIKE_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

type PanelExecutor = DopuskDatabase | Transaction<DB>;
type PanelRow = Selectable<DB["target_system"]>;

export interface PanelSystemRecord {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly type: PanelSystemType;
  readonly status: PanelSystemStatus;
  readonly reconcileCeiling: PanelSystemCeiling;
  readonly connection: Readonly<Record<string, unknown>>;
  readonly scope: Readonly<Record<string, unknown>> | null;
  readonly credentialRefs: Readonly<Record<string, string>>;
  readonly lastCheckedAt: string | null;
  readonly lastCheckOk: boolean | null;
  readonly revision: number;
}

export interface PanelSystemsSettings {
  readonly enabled: boolean;
  readonly allowedHosts: readonly string[];
}

export interface PanelSystemOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

interface PanelFieldsInput {
  readonly connection: unknown;
  readonly scope?: unknown;
  readonly secretRefs: unknown;
}

interface PanelFields {
  readonly connection: Record<string, unknown>;
  readonly scope: Record<string, unknown> | null;
  readonly secretRefs: Record<string, string>;
}

class UnchangedPanelSystem extends Error {
  readonly record?: PanelSystemRecord;
  constructor(record?: PanelSystemRecord) {
    super();
    this.record = record;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPanelSystemType(value: string): value is PanelSystemType {
  return (PANEL_SYSTEM_TYPES as readonly string[]).includes(value);
}

function isPanelSystemStatus(value: string): value is PanelSystemStatus {
  return (PANEL_SYSTEM_STATUSES as readonly string[]).includes(value);
}

function isPanelSystemCeiling(value: string): value is PanelSystemCeiling {
  return PANEL_SYSTEM_CEILINGS.includes(value);
}

function validationError(issues: readonly ValidationIssue[]): AppError {
  return new AppError("validation", issues[0]?.message ?? "Invalid panel system", { issues });
}

function notFound(): never {
  throw new AppError("not_found", "Panel system not found");
}

function staleRevision(currentRevision: number): AppError {
  return new AppError("conflict", "Panel system revision conflict", {
    reason: "stale_revision",
    currentRevision,
  });
}

function toJson(value: unknown): Json {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(toJson);
  }
  if (isPlainRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, toJson(entry)]));
  }
  throw new AppError("internal", "Panel system field is not a JSON value");
}

function jsonObject(value: Json | null, field: string): Record<string, unknown> | null {
  if (value === null) {
    return null;
  }
  if (!isPlainRecord(value)) {
    throw new AppError("internal", `Panel system ${field} is not a JSON object`);
  }
  return value;
}

function targetBinding(record: PanelSystemRecord) {
  const keys = [
    "baseUrl",
    "org",
    "installationId",
    "domain",
    "customerId",
    "tailnet",
    "oauthClientId",
  ];
  return {
    connection: Object.fromEntries(
      keys.filter((key) => key in record.connection).map((key) => [key, record.connection[key]]),
    ),
    scope: record.scope,
  };
}

// The key order of a jsonb round trip differs from the parsed input; compare by content.
function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function snapshotOf(record: PanelSystemRecord) {
  return {
    code: record.code,
    name: record.name,
    connectorType: record.type,
    panelStatus: record.status,
    reconcileCeiling: record.reconcileCeiling,
    connection: record.connection,
    scope: record.scope,
    credentialRefs: record.credentialRefs,
    lastCheckedAt: record.lastCheckedAt,
    lastCheckOk: record.lastCheckOk,
  };
}

function toRecord(row: PanelRow): PanelSystemRecord {
  const connection = jsonObject(row.panel_connection_json, "connection");
  const refs = jsonObject(row.panel_secret_refs_json, "credential references");
  if (
    row.source !== "panel" ||
    row.panel_status === null ||
    row.reconcile_ceiling === null ||
    connection === null ||
    refs === null ||
    !isPanelSystemType(row.connector_type) ||
    !isPanelSystemStatus(row.panel_status) ||
    !isPanelSystemCeiling(row.reconcile_ceiling)
  ) {
    throw new AppError("internal", "Panel system row is incomplete");
  }
  const credentialRefs: Record<string, string> = {};
  for (const [key, name] of Object.entries(refs)) {
    if (typeof name !== "string") {
      throw new AppError("internal", "Panel system credential reference is not a file name");
    }
    credentialRefs[key] = name;
  }
  return {
    id: Number(row.id),
    code: row.code,
    name: row.name,
    type: row.connector_type,
    status: row.panel_status,
    reconcileCeiling: row.reconcile_ceiling,
    connection,
    scope: jsonObject(row.panel_scope_json, "scope"),
    credentialRefs,
    lastCheckedAt:
      row.last_checked_at === null ? null : new Date(row.last_checked_at).toISOString(),
    lastCheckOk: row.last_check_ok,
    revision: row.revision,
  };
}

async function selectRecord(db: PanelExecutor, id: number): Promise<PanelSystemRecord> {
  const row = await db
    .selectFrom("target_system")
    .selectAll()
    .where("id", "=", String(id))
    .where("source", "=", "panel")
    .executeTakeFirst();
  return row ? toRecord(row) : notFound();
}

async function lockRecord(trx: Transaction<DB>, id: number): Promise<PanelSystemRecord> {
  const row = await trx
    .selectFrom("target_system")
    .selectAll()
    .where("id", "=", String(id))
    .forUpdate()
    .executeTakeFirst();
  return row?.source === "panel" ? toRecord(row) : notFound();
}

function requirePanelSystems(settings: PanelSystemsSettings): void {
  if (!settings.enabled) {
    throw new AppError(
      "forbidden",
      "Panel systems are disabled in the installation configuration",
      {
        reason: "panel_systems_disabled",
        issues: [{ path: "panelSystems.enabled", message: "Panel systems are disabled" }],
      },
    );
  }
}

function parseCeiling(value: string): PanelSystemCeiling {
  if (!PANEL_SYSTEM_CEILINGS.includes(value)) {
    throw validationError([
      {
        path: "reconcileCeiling",
        message: 'Expected "off" or "observe"; enforce is configuration-only',
      },
    ]);
  }
  return value as PanelSystemCeiling;
}

function parseName(value: string, secretValues: readonly string[]): string {
  const name = value.trim();
  if (name.length === 0 || name.length > PANEL_SYSTEM_NAME_MAX) {
    throw validationError([
      { path: "name", message: `Expected a name of 1 to ${PANEL_SYSTEM_NAME_MAX} characters` },
    ]);
  }
  try {
    // The audit log only masks a match under its "name" key, so check under a neutral one.
    validateAuditDetails({ value: name }, secretValues);
  } catch (error) {
    if (error instanceof AppError && error.code === "validation") {
      throw validationError([
        { path: "name", message: "Panel system name must not contain secrets" },
      ]);
    }
    throw error;
  }
  return name;
}

// Stored settings take the strict form of the audit rules: a credential-shaped value is refused.
function rejectSecrets(
  input: PanelFieldsInput,
  secretValues: readonly string[],
): { connection: Record<string, unknown>; scope: Record<string, unknown> | undefined } {
  let clean: Record<string, unknown>;
  try {
    clean = validateAuditDetails(
      {
        connection: input.connection,
        scope: input.scope ?? undefined,
        credentialRefs: input.secretRefs,
      },
      secretValues,
      { strict: true },
    );
  } catch (error) {
    if (error instanceof AppError && error.code === "validation") {
      throw new AppError("validation", "Panel system fields must not contain secrets", {
        issues: (error.details?.issues ?? []).map((issue) => ({
          path: issue.path.replace(/^details\./, "").replace(/^credentialRefs\./, "secretRefs."),
          message: issue.message,
        })),
      });
    }
    throw error;
  }
  const { connection, scope } = clean;
  if (!isPlainRecord(connection) || (scope !== undefined && !isPlainRecord(scope))) {
    throw new AppError("internal", "Panel system fields lost their shape");
  }
  return { connection, scope };
}

function collectAddresses(
  value: unknown,
  path: string,
  visit: (address: string, path: string) => void,
): void {
  if (typeof value === "string") {
    if (URL_LIKE_RE.test(value)) {
      visit(value, path);
    }
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      collectAddresses(item, `${path}.${index}`, visit);
    }
  } else if (isPlainRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      collectAddresses(item, `${path}.${key}`, visit);
    }
  }
}

function addressIssues(
  connection: unknown,
  scope: unknown,
  allowedHosts: readonly string[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const [value, path] of [
    [connection, "connection"],
    [scope, "scope"],
  ] as const) {
    collectAddresses(value, path, (address, at) => {
      if (!isHostAllowedByPanelSystems(address, allowedHosts)) {
        issues.push({ path: at, message: "Address is not an allowed panel system host" });
      }
    });
  }
  return issues;
}

function validatePanelFields(
  type: PanelSystemType,
  input: PanelFieldsInput,
  settings: PanelSystemsSettings,
  secretValues: readonly string[],
): PanelFields {
  if (!isPlainRecord(input.connection)) {
    throw validationError([{ path: "connection", message: "Expected a connection object" }]);
  }
  if (Object.hasOwn(input.connection, "scope")) {
    throw validationError([
      { path: "connection.scope", message: "Pass the scope in the scope field" },
    ]);
  }
  if (input.scope !== undefined && input.scope !== null && !isPlainRecord(input.scope)) {
    throw validationError([{ path: "scope", message: "Expected a scope object or null" }]);
  }
  if (!isPlainRecord(input.secretRefs)) {
    throw validationError([{ path: "secretRefs", message: "Expected credential file references" }]);
  }
  const clean = rejectSecrets(input, secretValues);
  const schema = getConnectorSchema(type);
  if (schema?.connectionSchema === undefined) {
    throw validationError([{ path: "type", message: `Unsupported panel system type "${type}"` }]);
  }
  const parsed = schema.connectionSchema.safeParse(
    clean.scope === undefined ? clean.connection : { ...clean.connection, scope: clean.scope },
  );
  if (!parsed.success) {
    throw validationError(
      parsed.error.issues.map((issue) => ({
        path: ["connection", ...issue.path].map(String).join("."),
        message: redactSecrets(issue.message, secretValues),
      })),
    );
  }
  if (!isPlainRecord(parsed.data)) {
    throw new AppError("internal", "Connector schema returned no connection object");
  }
  const { scope, ...connection } = parsed.data;
  const issues: ValidationIssue[] = [];
  const panelScope = scope === undefined ? null : scope;
  if (panelScope !== null && !isPlainRecord(panelScope)) {
    issues.push({ path: "scope", message: "Expected a scope object" });
  }
  issues.push(...addressIssues(connection, panelScope, settings.allowedHosts));
  const slots = new Set([...(schema.secretKeys ?? []), ...(schema.optionalSecretKeys ?? [])]);
  const secretRefs: Record<string, string> = {};
  for (const [key, name] of Object.entries(input.secretRefs)) {
    if (!slots.has(key)) {
      issues.push({ path: `secretRefs.${key}`, message: "Unknown credential slot for this type" });
    }
    if (typeof name !== "string" || !PANEL_SECRET_FILE_NAME_RE.test(name)) {
      issues.push({ path: `secretRefs.${key}`, message: "Expected a secret file name" });
    } else {
      secretRefs[key] = name;
    }
  }
  for (const key of schema.secretKeys ?? []) {
    if (!(key in input.secretRefs)) {
      issues.push({
        path: `secretRefs.${key}`,
        message: "A credential file reference is required",
      });
    }
  }
  if (issues.length > 0) {
    throw validationError(issues);
  }
  return {
    connection,
    scope: panelScope === null ? null : { ...panelScope },
    secretRefs,
  };
}

// Connection fields go together with the lifecycle they belong to: an unverified draft.
function connectionColumns(fields: PanelFields, status: PanelSystemStatus) {
  return {
    panel_status: status,
    panel_connection_json: toJson(fields.connection),
    panel_scope_json: fields.scope === null ? null : toJson(fields.scope),
    panel_secret_refs_json: toJson(fields.secretRefs),
    last_checked_at: null,
    last_check_ok: null,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "23505";
}

function codeTaken(code: string): AppError {
  return new AppError("conflict", `System code "${code}" is already taken`, {
    reason: "system_code_taken",
    issues: [
      {
        path: "code",
        message: "A system with this code exists; the configuration wins on a code conflict",
      },
    ],
  });
}

function auditOptions(admin: Actor, options: PanelSystemOptions) {
  return {
    actor: admin,
    clock: options.clock ?? systemClock,
    correlationId: options.correlationId,
    logger: options.logger,
    secretValues: options.secretValues ?? [],
  };
}

function recordAudit(
  audit: (input: RecordAuditInput) => Promise<AuditReceipt>,
  action: AuditAction,
  record: PanelSystemRecord,
  details: { before: unknown; after: unknown },
): Promise<AuditReceipt> {
  return audit({
    action,
    objectType: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
    objectId: record.id,
    details,
  });
}

export async function createPanelSystem(
  db: DopuskDatabase,
  actor: Actor | null,
  settings: PanelSystemsSettings,
  input: Readonly<CreatePanelSystemBody>,
  options: PanelSystemOptions = {},
): Promise<PanelSystemRecord> {
  const admin = requireAdmin(actor);
  requirePanelSystems(settings);
  const code = input.code.trim();
  if (!PANEL_SYSTEM_CODE_RE.test(code)) {
    throw validationError([
      { path: "code", message: "Expected 1 to 64 lowercase letters, digits, - or _" },
    ]);
  }
  const name = parseName(input.name, options.secretValues ?? []);
  if (!isPanelSystemType(input.type)) {
    throw validationError([{ path: "type", message: "Unsupported panel system type" }]);
  }
  const reconcileCeiling = parseCeiling(input.reconcileCeiling);
  const fields = validatePanelFields(input.type, input, settings, options.secretValues ?? []);

  return auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit }) => {
    const panel = trx;
    const existing = await panel.selectFrom("target_system").select(["code", "mark"]).execute();
    if (existing.some((row) => row.code === code)) {
      throw codeTaken(code);
    }
    const inserted = await panel
      .insertInto("target_system")
      .values({
        code,
        name,
        connector_type: input.type,
        mark: pickSystemGlyph(
          name,
          existing.map((row) => row.mark),
        ),
        source: "panel",
        reconcile_ceiling: reconcileCeiling,
        ...connectionColumns(fields, "draft"),
      })
      .returning("id")
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        if (isUniqueViolation(error)) {
          throw codeTaken(code);
        }
        throw error;
      });
    const stored = await selectRecord(panel, Number(inserted.id));
    const receipt = await recordAudit(audit, AUDIT_ACTION.PANEL_SYSTEM_CREATED, stored, {
      before: null,
      after: snapshotOf(stored),
    });
    return { result: stored, audit: receipt };
  });
}

export async function updatePanelSystem(
  db: DopuskDatabase,
  actor: Actor | null,
  settings: PanelSystemsSettings,
  id: number,
  input: Readonly<UpdatePanelSystemBody>,
  options: PanelSystemOptions = {},
): Promise<PanelSystemRecord | GovernancePending> {
  const admin = requireAdmin(actor);
  try {
    return await auditedTransaction(db, auditOptions(admin, options), (ctx) =>
      updatePanelSystemInTransaction(ctx, admin, settings, id, input, options, false),
    );
  } catch (error) {
    if (error instanceof UnchangedPanelSystem && error.record) return error.record;
    throw error;
  }
}

export async function updatePanelSystemInTransaction(
  ctx: AuditedTransactionContext,
  admin: UserActor,
  settings: PanelSystemsSettings,
  id: number,
  input: Readonly<UpdatePanelSystemBody>,
  options: PanelSystemOptions,
  approved: boolean,
  expectedPreviousMode?: PanelSystemCeiling,
  expectedTarget?: unknown,
): Promise<{ result: PanelSystemRecord | GovernancePending; audit: AuditReceipt }> {
  requirePanelSystems(settings);
  const name =
    input.name === undefined ? undefined : parseName(input.name, options.secretValues ?? []);
  const reconcileCeiling =
    input.reconcileCeiling === undefined ? undefined : parseCeiling(input.reconcileCeiling);
  const touchesConnection =
    input.connection !== undefined || input.scope !== undefined || input.secretRefs !== undefined;
  if (name === undefined && reconcileCeiling === undefined && !touchesConnection) {
    throw validationError([{ path: "name", message: "At least one field must be provided" }]);
  }
  const { trx, audit } = ctx;
  await lockSettings(trx);
  const panel = trx;
  const current = await lockRecord(panel, id);
  if (!approved && input.revision !== current.revision) {
    throw staleRevision(current.revision);
  }
  if (
    approved &&
    expectedPreviousMode !== undefined &&
    (current.reconcileCeiling !== expectedPreviousMode ||
      !sameJson(targetBinding(current), expectedTarget))
  ) {
    throw new AppError("conflict", "Governance request is stale", { reason: "stale_revision" });
  }
  let fields: PanelFields | null = null;
  if (touchesConnection) {
    const next = validatePanelFields(
      current.type,
      {
        connection: input.connection === undefined ? current.connection : input.connection,
        scope: input.scope === undefined ? current.scope : input.scope,
        secretRefs: input.secretRefs === undefined ? current.credentialRefs : input.secretRefs,
      },
      settings,
      options.secretValues ?? [],
    );
    const changed =
      !sameJson(current.connection, next.connection) ||
      !sameJson(current.scope, next.scope) ||
      !sameJson(current.credentialRefs, next.secretRefs);
    fields = changed ? next : null;
  } else {
    // The allowlist may have narrowed since the system was saved.
    const issues = addressIssues(current.connection, current.scope, settings.allowedHosts);
    if (issues.length > 0) {
      throw validationError(issues);
    }
  }
  const status: PanelSystemStatus = fields ? "draft" : current.status;
  const next: PanelSystemRecord = {
    ...current,
    status,
    ...(name !== undefined ? { name } : {}),
    ...(reconcileCeiling !== undefined ? { reconcileCeiling } : {}),
    ...(fields
      ? {
          connection: fields.connection,
          scope: fields.scope,
          credentialRefs: fields.secretRefs,
          lastCheckedAt: null,
          lastCheckOk: null,
        }
      : {}),
  };
  if (sameJson(snapshotOf(current), snapshotOf(next))) {
    throw new UnchangedPanelSystem(current);
  }
  if (
    !approved &&
    reconcileCeiling !== undefined &&
    reconcileCeiling !== current.reconcileCeiling &&
    (await readReconcileModeRequiresApproval(trx))
  ) {
    if ((name !== undefined && name !== current.name) || fields !== null) {
      throw new AppError(
        "conflict",
        "Submit the ceiling change for approval before saving other changes",
        { reason: "governance_separate_change" },
      );
    }
    return createGovernanceRequest(ctx, admin, {
      kind: "system_ceiling",
      systemId: String(id),
      previousMode: current.reconcileCeiling,
      targetMode: reconcileCeiling,
      payload: {
        input: { reconcileCeiling, revision: current.revision },
        target: toJson(targetBinding(current)),
      },
      summary: { code: current.code, name: current.name },
    });
  }
  await panel
    .updateTable("target_system")
    .set({
      ...(name !== undefined ? { name } : {}),
      ...(reconcileCeiling !== undefined ? { reconcile_ceiling: reconcileCeiling } : {}),
      ...(fields ? connectionColumns(fields, status) : {}),
      revision: current.revision + 1,
    })
    .where("id", "=", String(id))
    .execute();
  const stored = await selectRecord(panel, id);
  const receipt = await recordAudit(audit, AUDIT_ACTION.PANEL_SYSTEM_CHANGED, stored, {
    before: snapshotOf(current),
    after: snapshotOf(stored),
  });
  return { result: stored, audit: receipt };
}

export async function enablePanelSystem(
  db: DopuskDatabase,
  actor: Actor | null,
  settings: PanelSystemsSettings,
  id: number,
  options: PanelSystemOptions = {},
): Promise<PanelSystemRecord> {
  const admin = requireAdmin(actor);
  requirePanelSystems(settings);
  let before: PanelSystemRecord | undefined;
  try {
    return await auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit }) => {
      const panel = trx;
      const current = await lockRecord(panel, id);
      before = current;
      if (current.status === "enabled") {
        throw new UnchangedPanelSystem();
      }
      const issues = addressIssues(current.connection, current.scope, settings.allowedHosts);
      if (issues.length > 0) {
        throw validationError(issues);
      }
      if (current.lastCheckOk !== true) {
        throw new AppError("conflict", "Panel system must pass the connection check first", {
          reason: "panel_system_unchecked",
          issues: [{ path: "status", message: "Run the connection check before enabling" }],
        });
      }
      await panel
        .updateTable("target_system")
        .set({ panel_status: "enabled" })
        .where("id", "=", String(id))
        .execute();
      const stored = await selectRecord(panel, id);
      const receipt = await recordAudit(audit, AUDIT_ACTION.PANEL_SYSTEM_ENABLED, stored, {
        before: snapshotOf(current),
        after: snapshotOf(stored),
      });
      return { result: stored, audit: receipt };
    });
  } catch (error) {
    if (error instanceof UnchangedPanelSystem && before) {
      return before;
    }
    throw error;
  }
}

export async function disablePanelSystem(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  options: PanelSystemOptions = {},
): Promise<PanelSystemRecord> {
  const admin = requireAdmin(actor);
  let before: PanelSystemRecord | undefined;
  try {
    return await auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit }) => {
      const panel = trx;
      const current = await lockRecord(panel, id);
      before = current;
      if (current.status === "disabled") {
        throw new UnchangedPanelSystem();
      }
      await panel
        .updateTable("target_system")
        .set({ panel_status: "disabled" })
        .where("id", "=", String(id))
        .execute();
      const stored = await selectRecord(panel, id);
      const receipt = await recordAudit(audit, AUDIT_ACTION.PANEL_SYSTEM_DISABLED, stored, {
        before: snapshotOf(current),
        after: snapshotOf(stored),
      });
      return { result: stored, audit: receipt };
    });
  } catch (error) {
    if (error instanceof UnchangedPanelSystem && before) {
      return before;
    }
    throw error;
  }
}

// Called by the worker with the outcome of the connection check. The check runs outside the
// transaction, so the result is tied to the fields it was started with.
export async function recordPanelSystemCheck(
  db: DopuskDatabase,
  id: number,
  checked: Readonly<Pick<PanelSystemRecord, "connection" | "scope" | "credentialRefs">>,
  ok: boolean,
  options: PanelSystemOptions = {},
): Promise<{ record: PanelSystemRecord; recorded: boolean }> {
  const checkedAt = (options.clock ?? systemClock).now();
  return db.transaction().execute(async (trx) => {
    const panel = trx;
    const current = await lockRecord(panel, id);
    if (
      !sameJson(current.connection, checked.connection) ||
      !sameJson(current.scope, checked.scope) ||
      !sameJson(current.credentialRefs, checked.credentialRefs)
    ) {
      return { record: current, recorded: false };
    }
    await panel
      .updateTable("target_system")
      .set({ last_checked_at: checkedAt, last_check_ok: ok })
      .where("id", "=", String(id))
      .execute();
    return {
      record: { ...current, lastCheckedAt: checkedAt.toISOString(), lastCheckOk: ok },
      recorded: true,
    };
  });
}

export async function getPanelSystem(
  db: DopuskDatabase,
  id: number,
): Promise<PanelSystemRecord | undefined> {
  const row = await db
    .selectFrom("target_system")
    .selectAll()
    .where("id", "=", String(id))
    .where("source", "=", "panel")
    .executeTakeFirst();
  return row ? toRecord(row) : undefined;
}

export async function listPanelSystems(db: DopuskDatabase): Promise<PanelSystemRecord[]> {
  const rows = await db
    .selectFrom("target_system")
    .selectAll()
    .where("source", "=", "panel")
    .orderBy("code")
    .execute();
  return rows.map(toRecord);
}

// The worker reports whether each credential file exists, with the names it looked at, in the
// result of its latest connection check; the files themselves are read only by the worker. A status
// is kept only for a slot whose file name is still the one that check looked at.
export async function panelSecretStatuses(
  db: DopuskDatabase,
  systems: readonly Pick<PanelSystemRecord, "id" | "credentialRefs">[],
): Promise<Map<number, PanelSecretStatuses>> {
  const statuses = new Map<number, PanelSecretStatuses>();
  if (systems.length === 0) {
    return statuses;
  }
  const rows = await db
    .selectFrom("outbox_task")
    .distinctOn("system_id")
    .select(["system_id", "result"])
    .where(
      "system_id",
      "in",
      systems.map(({ id }) => String(id)),
    )
    .where("operation", "=", "check_connection")
    .where("status", "=", "done")
    .orderBy("system_id", "asc")
    .orderBy("id", "desc")
    .execute();
  const current = new Map(systems.map(({ id, credentialRefs }) => [id, credentialRefs]));
  for (const row of rows) {
    const result = isPlainRecord(row.result) ? row.result : {};
    const reported = panelSecretStatusesSchema.safeParse(result.secrets);
    const checked = panelSecretRefsSchema.safeParse(result.credentialRefs);
    const refs = row.system_id === null ? undefined : current.get(Number(row.system_id));
    if (refs !== undefined && reported.success && checked.success) {
      statuses.set(
        Number(row.system_id),
        Object.fromEntries(
          Object.entries(reported.data).filter(([slot]) => checked.data[slot] === refs[slot]),
        ),
      );
    }
  }
  return statuses;
}

// The check itself runs in the worker, which is the only process that reads the credential files.
export async function requestPanelSystemCheck(
  db: DopuskDatabase,
  boss: PgBoss,
  actor: Actor | null,
  settings: PanelSystemsSettings,
  id: number,
  options?: EnqueueOptions,
): Promise<TaskAccepted> {
  const admin = requireAdmin(actor);
  requirePanelSystems(settings);
  const task = await db.transaction().execute(async (trx) => {
    const system = await selectRecord(trx, id);
    return enqueueOutboxTask(
      trx,
      boss,
      { operation: "check_connection", systemId: String(system.id), requestedBy: admin.personId },
      options,
    );
  });
  return { taskId: Number(task.id) };
}
