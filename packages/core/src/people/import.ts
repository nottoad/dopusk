import { type AppConfig, normalizeEmail, systemClock } from "@dopusk/config";
import type {
  PeopleImportApplyBody,
  PeopleImportApplyResponse,
  PeopleImportPreviewResponse,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditReceipt, auditedTransaction } from "../audit";
import { requireAdmin } from "../auth";
import { parseImportAccountList } from "../catalog-import/account-lists";
import { linkedMemberImportScope } from "../catalog-import/groups";
import {
  type AccountRow,
  draftPerson,
  loadPeopleForMembers,
  lockImportPeople,
  matchExistingPerson,
  type PlannedMember,
  RetryImportWithPeopleError,
  registerPerson,
} from "../catalog-import/person-match";
import type { Clock } from "../clock";
import { getConnectorSchema } from "../connector-schemas";
import { AppError } from "../errors";
import { clearPasswordAccountInstance } from "../external-accounts/set-person";
import { getSystemSnapshotMeta } from "../snapshot";
import { composeFullName } from "./sync";

type ImportDb = DopuskDatabase | Transaction<DB>;
type Skip = PeopleImportApplyResponse["skipped"][number];
type Candidate = PeopleImportPreviewResponse["candidates"][number];

export interface PeopleImportOptions {
  config: AppConfig;
  clock?: Clock;
  correlationId?: string;
  secretValues?: readonly string[];
}

function value(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

class EmptyPeopleImport extends Error {
  readonly result: PeopleImportApplyResponse;

  constructor(result: PeopleImportApplyResponse) {
    super("No people imported");
    this.result = result;
  }
}

async function loadSystem(db: ImportDb, code: string, config: AppConfig) {
  const system = await db
    .selectFrom("target_system")
    .select(["id", "code", "connector_type"])
    .where("code", "=", code)
    .executeTakeFirst();
  if (!system) throw new AppError("not_found", `System "${code}" not found`);
  const configured = config.systems.find(
    (entry) => entry.code === code && entry.type === system.connector_type,
  );
  const schema = configured && getConnectorSchema(configured.type, configured.connection);
  if (
    !configured ||
    !schema ||
    schema.accountDirectory === "derived" ||
    linkedMemberImportScope(schema) !== undefined
  ) {
    throw new AppError("validation", "System does not support people import", {
      issues: [{ path: "system", message: "Select a system with an account directory" }],
    });
  }
  return { system, configured, schema };
}

async function loadPlan(
  db: ImportDb,
  code: string,
  options: PeopleImportOptions,
  ids?: readonly string[],
  lock = false,
  unlinkedOnly = false,
) {
  const { system, configured, schema } = await loadSystem(db, code, options.config);
  const meta = await getSystemSnapshotMeta(db, system.id);
  const identity = code === options.config.auth.identitySystem;
  const signInSystem =
    identity || options.config.auth.providers.some((provider) => provider.system === code);
  const providerIds = options.config.auth.providers
    .filter((provider) => provider.system === undefined || provider.system === code)
    .map((provider) => provider.id);
  const excluded = parseImportAccountList(configured.connection, "excludeAccounts");
  const rules = {
    service: parseImportAccountList(configured.connection, "serviceAccounts"),
    legacy: parseImportAccountList(configured.connection, "legacyAccounts"),
    external: parseImportAccountList(configured.connection, "externalAccounts"),
  };
  let query = db
    .selectFrom("external_account")
    .innerJoin("external_object", (join) =>
      join
        .onRef("external_object.system_id", "=", "external_account.system_id")
        .onRef("external_object.external_id", "=", "external_account.external_id")
        .on("external_object.kind", "=", "account")
        .on("external_object.parent_external_id", "=", ""),
    )
    .select([
      "external_account.id",
      "external_account.external_id",
      "external_account.person_id",
      "external_account.disabled_at",
      "external_account.login",
      "external_object.attrs",
      "external_object.name",
    ])
    .where("external_account.system_id", "=", system.id);
  if (ids) query = query.where("external_account.external_id", "in", [...ids]);
  else if (unlinkedOnly) query = query.where("external_account.person_id", "is", null);
  query = query.orderBy("external_account.id");
  if (lock) query = query.forUpdate("external_account");
  const rows = await query.execute();
  const signedIn =
    rows.length === 0 || providerIds.length === 0
      ? []
      : await db
          .selectFrom("auth_account")
          .innerJoin("auth_user", "auth_user.id", "auth_account.user_id")
          .select("auth_account.account_id")
          .where("auth_user.person_id", "is not", null)
          .where("auth_account.provider_id", "in", providerIds)
          .where(
            "auth_account.account_id",
            "in",
            rows.map((row) => row.external_id),
          )
          .execute();
  const signedInIds = new Set(signedIn.map((row) => row.account_id));
  const accounts = new Map<string, AccountRow>();
  const members: PlannedMember[] = [];
  const verified = new Map<string, boolean | undefined>();
  const skipped: Skip[] = [];
  for (const row of rows) {
    const attrs = record(row.attrs);
    const login = value(row.login) ?? value(attrs.login) ?? value(row.name);
    const reason: Skip["reason"] | undefined =
      row.person_id !== null
        ? "linked_meanwhile"
        : attrs.bot === true
          ? "bot"
          : attrs.tokenAccount === true
            ? "token_account"
            : [row.external_id, login].some((id) => id !== null && excluded.has(normalizeEmail(id)))
              ? "excluded"
              : attrs.external === true
                ? "external_member"
                : attrs.state === "pending"
                  ? "pending"
                  : attrs.enabled === false || row.disabled_at !== null
                    ? "disabled"
                    : schema.importLoginAllowed?.(configured.connection, login) === false
                      ? "login_not_allowed"
                      : signedInIds.has(row.external_id)
                        ? "signed_in"
                        : undefined;
    if (reason) {
      skipped.push({ externalId: row.external_id, ...(login ? { login } : {}), reason });
      continue;
    }
    const rawEmail = value(attrs.email);
    const email = rawEmail ? normalizeEmail(rawEmail) : null;
    if (!signInSystem && !email) {
      skipped.push({
        externalId: row.external_id,
        ...(login ? { login } : {}),
        reason: "no_email",
      });
      continue;
    }
    if (!login && !email) {
      skipped.push({ externalId: row.external_id, reason: "no_email" });
      continue;
    }
    const format = configured.connection?.nameFormat === "firstLast" ? "firstLast" : "lastFirst";
    members.push({
      externalId: row.external_id,
      login,
      email,
      linkByEmail: email !== null && (!identity || attrs.emailVerified === true),
      linkByLogin: false,
      fullName: identity
        ? composeFullName(attrs.firstName, attrs.lastName, format)
        : value(attrs.fullName),
      title: identity ? value(attrs.title) : null,
      team: identity ? value(attrs.team) : null,
      accountId: row.id,
      level: null,
      memberAttrs: undefined,
    });
    verified.set(
      row.external_id,
      typeof attrs.emailVerified === "boolean" ? attrs.emailVerified : undefined,
    );
    accounts.set(row.external_id, row);
  }
  if (ids) {
    const found = new Set(rows.map((row) => row.external_id));
    for (const id of ids) if (!found.has(id)) skipped.push({ externalId: id, reason: "not_found" });
  }
  return { system, meta, signInSystem, rules, accounts, members, skipped, verified };
}

export async function previewPeopleImport(
  db: DopuskDatabase,
  actor: Actor | null,
  system: string,
  options: PeopleImportOptions,
): Promise<PeopleImportPreviewResponse> {
  requireAdmin(actor);
  const plan = await loadPlan(db, system, options);
  const people = await loadPeopleForMembers(db, plan.system.id, plan.members, plan.accounts);
  const candidates: Candidate[] = [];
  for (const member of plan.members) {
    const matched = matchExistingPerson(member, people);
    if (matched?.person.status === "disabled") {
      plan.skipped.push({
        externalId: member.externalId,
        ...(member.login ? { login: member.login } : {}),
        reason: "disabled",
      });
      continue;
    }
    const draft = draftPerson(member, member.email ?? member.externalId, plan.rules, people);
    const state = matched ? "link" : draft.candidate ? "possible_duplicate" : "create";
    const person = matched && people.loginOwners.get(matched.person.login);
    const emailVerified = plan.verified.get(member.externalId);
    candidates.push({
      externalId: member.externalId,
      login: member.login,
      ...(member.fullName ? { fullName: member.fullName } : {}),
      ...(member.email ? { email: member.email } : {}),
      ...(emailVerified === undefined ? {} : { emailVerified }),
      kind: matched ? (matched.person.kind as Candidate["kind"]) : draft.kind,
      state,
      ...(person ? { person } : {}),
      ...(!matched && draft.candidate ? { candidate: draft.candidate } : {}),
    });
    if (matched) {
      people.withAccount.add(matched.person.id);
      people.accountOwner.set(member.externalId, matched.person.id);
    } else if (!draft.candidate)
      registerPerson(
        people,
        member,
        {
          id: `new:${member.externalId}`,
          login: draft.login,
          kind: draft.kind,
          status: "active",
          ownerId: null,
        },
        { login: draft.login, fullName: draft.fullName },
      );
  }
  return {
    system,
    snapshotAt: plan.meta.snapshotAt?.toISOString() ?? null,
    snapshotMissing: plan.meta.snapshotMissing,
    candidates,
    skipped: plan.skipped.filter((item) => item.reason !== "linked_meanwhile"),
  };
}

interface ApplyParams {
  system: string;
  externalIds?: readonly string[];
  createPossibleDuplicates?: boolean;
  source: "manual" | "auto";
}

async function applyAttempt(
  db: DopuskDatabase,
  actor: Actor,
  params: ApplyParams,
  options: PeopleImportOptions,
  forced: ReadonlySet<string>,
): Promise<PeopleImportApplyResponse> {
  const clock = options.clock ?? systemClock;
  const auto = params.source === "auto";
  return auditedTransaction(
    db,
    {
      actor,
      clock,
      correlationId: options.correlationId,
      secretValues: options.secretValues,
    },
    async ({ trx, audit }) => {
      const ids = params.externalIds;
      const initial = await loadPlan(trx, params.system, options, ids, false, auto);
      if (auto && (initial.meta.snapshotMissing || initial.members.length === 0)) {
        throw new EmptyPeopleImport({ created: 0, linked: 0, skipped: initial.skipped });
      }
      if (initial.meta.snapshotMissing)
        throw new AppError("conflict", "System snapshot is missing");
      const initialPeople = await loadPeopleForMembers(
        trx,
        initial.system.id,
        initial.members,
        initial.accounts,
        false,
      );
      const locked = await lockImportPeople(trx, initialPeople, forced);
      const plan = await loadPlan(trx, params.system, options, ids, true, auto);
      const people = await loadPeopleForMembers(trx, plan.system.id, plan.members, plan.accounts);
      const missing = [...people.byId.keys()].filter((id) => !locked.has(id));
      if (missing.length) throw new RetryImportWithPeopleError(missing);
      const result: PeopleImportApplyResponse = { created: 0, linked: 0, skipped: plan.skipped };
      const audits: AuditReceipt[] = [];
      for (const member of plan.members) {
        const matched = matchExistingPerson(member, people);
        if (matched?.person.status === "disabled") {
          result.skipped.push({
            externalId: member.externalId,
            ...(member.login ? { login: member.login } : {}),
            reason: "disabled",
          });
          continue;
        }
        const draft = draftPerson(member, member.email ?? member.externalId, plan.rules, people);
        const kind = matched ? matched.person.kind : draft.kind;
        if (auto && kind !== "employee" && kind !== "guest") {
          continue;
        }
        if (!matched && draft.candidate && (auto || !params.createPossibleDuplicates)) {
          result.skipped.push({
            externalId: member.externalId,
            ...(member.login ? { login: member.login } : {}),
            reason: "possible_duplicate",
          });
          continue;
        }
        let person = matched?.person;
        if (!person) {
          const inserted = await trx
            .insertInto("person")
            .values({
              login: draft.login,
              full_name: draft.fullName,
              email: member.linkByEmail ? member.email : null,
              kind: draft.kind,
              status: "active",
              title: member.title,
              team: member.team,
            })
            .returning("id")
            .executeTakeFirstOrThrow();
          person = {
            id: inserted.id,
            login: draft.login,
            kind: draft.kind,
            status: "active",
            ownerId: null,
          };
        }
        const linked = await trx
          .updateTable("external_account")
          .set({
            person_id: person.id,
            ...(matched
              ? {}
              : {
                  person_imported_at: clock.now(),
                  synced_email: plan.signInSystem && member.linkByEmail ? member.email : null,
                }),
          })
          .where("id", "=", member.accountId ?? "")
          .where("person_id", "is", null)
          .returning("id")
          .executeTakeFirst();
        if (!linked) {
          if (!matched) await trx.deleteFrom("person").where("id", "=", person.id).execute();
          result.skipped.push({
            externalId: member.externalId,
            ...(member.login ? { login: member.login } : {}),
            reason: "linked_meanwhile",
          });
          continue;
        }
        await clearPasswordAccountInstance(trx, linked.id, clock.now());
        if (matched) {
          result.linked += 1;
          people.withAccount.add(person.id);
          people.accountOwner.set(member.externalId, person.id);
        } else {
          result.created += 1;
          registerPerson(people, member, person, {
            id: Number(person.id),
            login: person.login,
            fullName: draft.fullName,
          });
        }
        audits.push(
          await audit({
            action: AUDIT_ACTION.PERSON_IMPORTED,
            objectType: AUDIT_OBJECT_TYPE.PERSON,
            objectId: Number(person.id),
            details: {
              system: params.system,
              externalId: member.externalId,
              accountLogin: member.login,
              personLogin: person.login,
              personName: people.loginOwners.get(person.login)?.fullName ?? draft.fullName,
              kind: person.kind,
              outcome: matched ? "linked" : "created",
              source: params.source,
            },
          }),
        );
      }
      const [first, ...rest] = audits;
      if (!first) throw new EmptyPeopleImport(result);
      return { result, audits: [first, ...rest] };
    },
  );
}

async function runApplyPeopleImport(
  db: DopuskDatabase,
  actor: Actor,
  params: ApplyParams,
  options: PeopleImportOptions,
): Promise<PeopleImportApplyResponse> {
  const forced = new Set<string>();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      return await applyAttempt(db, actor, params, options, forced);
    } catch (error) {
      if (error instanceof EmptyPeopleImport) return error.result;
      if (!(error instanceof RetryImportWithPeopleError)) throw error;
      for (const id of error.personIds) forced.add(id);
    }
  }
  throw new AppError("conflict", "People import exceeded lock retry limit");
}

export async function applyPeopleImport(
  db: DopuskDatabase,
  actor: Actor | null,
  body: PeopleImportApplyBody,
  options: PeopleImportOptions,
): Promise<PeopleImportApplyResponse> {
  const admin = requireAdmin(actor);
  return runApplyPeopleImport(
    db,
    admin,
    {
      system: body.system,
      externalIds: [...new Set(body.externalIds)],
      createPossibleDuplicates: body.createPossibleDuplicates,
      source: "manual",
    },
    options,
  );
}

export async function applyAutoPeopleImport(
  db: DopuskDatabase,
  system: string,
  options: PeopleImportOptions,
): Promise<PeopleImportApplyResponse> {
  return runApplyPeopleImport(
    db,
    { kind: "system", login: "system" },
    { system, source: "auto" },
    options,
  );
}
