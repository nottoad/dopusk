import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import type { PersonMergePreviewResponse } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import type { Actor } from "../actor";
import type { AuditLogger } from "../audit";
import type { Clock } from "../clock";

export interface MergePersonOptions {
  connectorSchemas: ConnectorSchemaMap;
  identitySystem: string;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export async function previewPersonMerge(
  _db: DopuskDatabase,
  _actor: Actor | null,
  _targetId: number,
  _sourceId: number,
  _options: MergePersonOptions,
): Promise<PersonMergePreviewResponse> {
  throw new Error("Not implemented");
}

export async function mergePersons(
  _db: DopuskDatabase,
  _actor: Actor | null,
  _targetId: number,
  _sourceId: number,
  _options: MergePersonOptions,
): Promise<PersonMergePreviewResponse> {
  throw new Error("Not implemented");
}
