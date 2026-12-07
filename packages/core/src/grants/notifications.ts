import type { ConnectorErrorReason } from "@dopusk/contract";
import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";

export type GrantNotifierEvent =
  | {
      event: "grant.level_change_failed";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: { requestId: number; resource: string; reasonCode: ConnectorErrorReason };
    }
  | {
      event: "grant.active";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: {
        grantId: number;
        resource: string;
        recipientName: string;
        connectorType?: string;
        expiresAt: string | null;
      };
    }
  | {
      event: "grant.failed";
      dedupeKey: string;
      payload: {
        requestId: number;
        resource: string;
        recipientName: string;
        occurredAt: string;
        reasonCode: ConnectorErrorReason;
      };
    }
  | {
      event: "revoke.failed";
      dedupeKey: string;
      payload: {
        personId: number;
        resource: string;
        holderName: string;
        occurredAt: string;
        reasonCode: ConnectorErrorReason;
      };
    }
  | {
      event: "grant.revoked";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: {
        grantId: number;
        resource: string;
        holderName: string;
        revokedAt: string;
        reasonCode: string;
      };
    }
  | {
      event: "drift.regrant_failed";
      dedupeKey: string;
      payload: {
        driftEventId: number;
        resource: string;
        systemName: string;
        occurredAt: string;
        reasonCode: ConnectorErrorReason;
      };
    };

export type GrantNotifier = (trx: Transaction<DB>, event: GrantNotifierEvent) => Promise<unknown>;

export async function notifyGrantActive(
  trx: Transaction<DB>,
  notify: GrantNotifier,
  input: {
    grantId: string | number;
    recipientId: number;
    recipients: readonly number[];
    resource: string;
    recipientName: string;
    connectorType: string;
    expiresAt: Date | null;
  },
): Promise<void> {
  await notify(trx, {
    event: "grant.active",
    dedupeKey: `grant.active:${String(input.grantId)}`,
    recipientId: input.recipientId,
    recipients: input.recipients,
    payload: {
      grantId: Number(input.grantId),
      resource: input.resource,
      recipientName: input.recipientName,
      connectorType: input.connectorType,
      expiresAt: input.expiresAt === null ? null : input.expiresAt.toISOString(),
    },
  });
}

export async function notifyGrantFailed(
  trx: Transaction<DB>,
  notify: GrantNotifier,
  input: {
    grantId: string | number;
    taskId: string | number;
    requestId: number;
    resource: string;
    recipientName: string;
    occurredAt: Date;
    reasonCode: ConnectorErrorReason;
  },
): Promise<void> {
  await notify(trx, {
    event: "grant.failed",
    dedupeKey: `grant.failed:${String(input.grantId)}:${String(input.taskId)}`,
    payload: {
      requestId: input.requestId,
      resource: input.resource,
      recipientName: input.recipientName,
      occurredAt: input.occurredAt.toISOString(),
      reasonCode: input.reasonCode,
    },
  });
}

export async function notifyRevokeFailed(
  trx: Transaction<DB>,
  notify: GrantNotifier,
  input: {
    grantId: string | number;
    taskId: string | number;
    personId: number;
    resource: string;
    holderName: string;
    occurredAt: Date;
    reasonCode: ConnectorErrorReason;
  },
): Promise<void> {
  await notify(trx, {
    event: "revoke.failed",
    dedupeKey: `revoke.failed:${String(input.grantId)}:${String(input.taskId)}`,
    payload: {
      personId: input.personId,
      resource: input.resource,
      holderName: input.holderName,
      occurredAt: input.occurredAt.toISOString(),
      reasonCode: input.reasonCode,
    },
  });
}

export async function notifyGrantRevoked(
  trx: Transaction<DB>,
  notify: GrantNotifier,
  input: {
    grantId: string | number;
    recipientId: number;
    resource: string;
    holderName: string;
    revokedAt: Date;
    reasonCode: string;
  },
): Promise<void> {
  await notify(trx, {
    event: "grant.revoked",
    dedupeKey: `grant.revoked:${String(input.grantId)}`,
    recipientId: input.recipientId,
    recipients: [input.recipientId],
    payload: {
      grantId: Number(input.grantId),
      resource: input.resource,
      holderName: input.holderName,
      revokedAt: input.revokedAt.toISOString(),
      reasonCode: input.reasonCode,
    },
  });
}

export async function notifyDriftRegrantFailed(
  trx: Transaction<DB>,
  notify: GrantNotifier,
  input: {
    driftEventId: number;
    resource: string;
    systemName: string;
    occurredAt: Date;
    reasonCode: ConnectorErrorReason;
  },
): Promise<void> {
  await notify(trx, {
    event: "drift.regrant_failed",
    dedupeKey: `drift.regrant_failed:${input.driftEventId}`,
    payload: {
      driftEventId: input.driftEventId,
      resource: input.resource,
      systemName: input.systemName,
      occurredAt: input.occurredAt.toISOString(),
      reasonCode: input.reasonCode,
    },
  });
}
