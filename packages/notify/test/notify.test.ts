import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { AppError, TaskError } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  createNotificationAdapter,
  createNotifier,
  NOTIFICATION_EVENTS,
  type NotifyEventInput,
  notify,
  renderNotification,
} from "../src/index";

const SAMPLE_DATE = "2026-11-27T12:40:05.000Z";
const SAMPLE_EXPIRES = "2027-02-25T00:00:00.000Z";

function makeSampleEvents(): NotifyEventInput[] {
  return [
    {
      event: "vpn.device_created",
      dedupeKey: "evt-vpn-device",
      payload: {
        grantId: "301",
        deviceId: "302",
        deviceName: "Browser device",
        resource: "Example VPN",
        occurredAt: SAMPLE_DATE,
      },
    },
    {
      event: "vpn.profile_failed",
      dedupeKey: "evt-vpn-profile",
      payload: {
        entitlementId: "301",
        resource: "Example VPN",
        occurredAt: SAMPLE_DATE,
        reasonCode: "smtp_rejected",
      },
    },
    {
      event: "request.awaiting_approval",
      dedupeKey: "evt-1",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        requesterName: "Elena Sokolova",
        expiresAt: SAMPLE_EXPIRES,
        step: 1,
        totalSteps: 2,
      },
    },
    {
      event: "item.approved",
      dedupeKey: "evt-2",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        approverName: "Oleg Kuznetsov",
        decidedAt: SAMPLE_DATE,
      },
    },
    {
      event: "item.rejected",
      dedupeKey: "evt-3",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        approverName: "Oleg Kuznetsov",
        decidedAt: SAMPLE_DATE,
        comment: "Wrong environment requested",
      },
    },
    {
      event: "grant.active",
      dedupeKey: "evt-4",
      payload: {
        grantId: 1,
        resource: "Grafana Editor",
        recipientName: "Elena Sokolova",
        expiresAt: null,
      },
    },
    {
      event: "grant.level_change_failed",
      dedupeKey: "evt-level-change-failed",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        reasonCode: "group_missing",
      },
    },
    {
      event: "grant.failed",
      dedupeKey: "evt-5",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        recipientName: "Elena Sokolova",
        occurredAt: SAMPLE_DATE,
        reasonCode: "group_missing",
      },
    },
    {
      event: "revoke.failed",
      dedupeKey: "evt-6",
      payload: {
        personId: "12",
        resource: "Grafana Editor",
        holderName: "Elena Sokolova",
        occurredAt: SAMPLE_DATE,
        reasonCode: "system_unavailable",
      },
    },
    {
      event: "grant.expiry_reminder",
      dedupeKey: "evt-7",
      payload: {
        grantId: "99",
        resource: "Grafana Editor",
        holderName: "Elena Sokolova",
        daysRemaining: 7,
        expiresAt: SAMPLE_EXPIRES,
      },
    },
    {
      event: "grant.revoked",
      dedupeKey: "evt-8",
      payload: {
        grantId: 1,
        resource: "Grafana Editor",
        holderName: "Elena Sokolova",
        revokedAt: SAMPLE_DATE,
        reasonCode: "expired",
      },
    },
    {
      event: "request.auto_cancelled",
      dedupeKey: "evt-9",
      payload: {
        requestId: "214",
        requesterName: "Elena Sokolova",
        cancelledAt: SAMPLE_DATE,
        days: 14,
      },
    },
    {
      event: "offboarding.completed",
      dedupeKey: "evt-11",
      payload: {
        personId: "12",
        personName: "Elena Sokolova",
        completedAt: SAMPLE_DATE,
        revokedCount: 3,
        failedCount: 0,
      },
    },
    {
      event: "drift.detected",
      dedupeKey: "evt-12",
      payload: {
        systemName: "Keycloak",
        detectedAt: SAMPLE_DATE,
        extraCount: 2,
        missingCount: 1,
      },
    },
    {
      event: "drift.extra_removed",
      dedupeKey: "evt-13",
      payload: {
        resource: "Grafana Editor",
        personName: "Elena Sokolova",
        systemName: "Keycloak",
        resolvedAt: SAMPLE_DATE,
      },
    },
    {
      event: "drift.regrant_failed",
      dedupeKey: "evt-14",
      payload: {
        driftEventId: "55",
        resource: "Grafana Editor",
        systemName: "Keycloak",
        occurredAt: SAMPLE_DATE,
        reasonCode: "group_missing",
      },
    },
    {
      event: "drift.account_enabled",
      dedupeKey: "evt-account-enabled",
      payload: {
        personName: "Elena Sokolova",
        systemName: "Keycloak",
        resolvedAt: SAMPLE_DATE,
      },
    },
    {
      event: "drift.account_disabled",
      dedupeKey: "evt-account-disabled",
      payload: {
        personName: "Elena Sokolova",
        systemName: "GitLab",
        resolvedAt: SAMPLE_DATE,
      },
    },
    {
      event: "drift.account_failed",
      dedupeKey: "evt-account-failed",
      payload: {
        driftEventId: "77",
        personName: "Elena Sokolova",
        systemName: "GitLab",
        occurredAt: SAMPLE_DATE,
        reasonCode: "account_ldap_blocked",
      },
    },
    {
      event: "secret.expiring",
      dedupeKey: "evt-15",
      payload: {
        systemName: "GitLab",
        credentialName: "GITLAB_ADMIN_TOKEN",
        daysRemaining: 7,
        expiresAt: SAMPLE_EXPIRES,
      },
    },
    {
      event: "secret.rejected",
      dedupeKey: "evt-16",
      payload: {
        systemName: "GitLab",
        credentialName: "GITLAB_ADMIN_TOKEN",
        occurredAt: SAMPLE_DATE,
      },
    },
    {
      event: "role.granted",
      dedupeKey: "evt-17",
      payload: {
        personName: "Elena Sokolova",
        actorName: "Oleg Kuznetsov",
        occurredAt: SAMPLE_DATE,
      },
    },
    {
      event: "role.removed",
      dedupeKey: "evt-18",
      payload: {
        personName: "Elena Sokolova",
        actorName: "Oleg Kuznetsov",
        occurredAt: SAMPLE_DATE,
      },
    },
    {
      event: "role.first_admin",
      dedupeKey: "evt-19",
      payload: {
        personName: "Oleg Kuznetsov",
        occurredAt: SAMPLE_DATE,
      },
    },
    {
      event: "cli.role_changed",
      dedupeKey: "evt-20",
      payload: {
        personName: "Elena Sokolova",
        role: "admin",
        occurredAt: SAMPLE_DATE,
      },
    },
    {
      event: "cli.person_reactivated",
      dedupeKey: "evt-21",
      payload: {
        personId: "12",
        personName: "Elena Sokolova",
        occurredAt: SAMPLE_DATE,
      },
    },
    {
      event: "account.linked",
      dedupeKey: "evt-22",
      payload: {
        personId: "12",
        personName: "Elena Sokolova",
        actorName: "Oleg Kuznetsov",
        accountLogin: "esokolova",
        systemName: "GitLab",
        occurredAt: SAMPLE_DATE,
      },
    },
    {
      event: "account.failed",
      dedupeKey: "evt-23",
      payload: {
        personId: "12",
        personName: "Elena Sokolova",
        systemName: "Keycloak",
        occurredAt: SAMPLE_DATE,
        reasonCode: "email_missing",
      },
    },
    {
      event: "drift.accepted",
      dedupeKey: "evt-24",
      payload: {
        resource: "Grafana Editor",
        personName: "Elena Sokolova",
        actorName: "Oleg Kuznetsov",
        acceptedAt: SAMPLE_DATE,
      },
    },
    {
      event: "entitlement.apply_failed",
      dedupeKey: "evt-32",
      payload: {
        entitlementId: "42",
        resource: "Grafana Editor",
        systemName: "Keycloak",
        occurredAt: SAMPLE_DATE,
        reasonCode: "role_missing",
      },
    },
    {
      event: "entitlement.roles_changed",
      dedupeKey: "evt-25",
      payload: {
        resource: "Grafana Editor",
        systemName: "Keycloak",
        actorName: "Oleg Kuznetsov",
        changedAt: SAMPLE_DATE,
      },
    },
    {
      event: "settings.changed",
      dedupeKey: "evt-26",
      payload: {
        actorName: "Oleg Kuznetsov",
        changedAt: SAMPLE_DATE,
        changedCount: 3,
      },
    },
    {
      event: "request.for_recipient",
      dedupeKey: "evt-27",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        requesterName: "Oleg Kuznetsov",
        expiresAt: SAMPLE_EXPIRES,
        requestedAt: SAMPLE_DATE,
      },
    },
    {
      event: "item.cancelled_by_requester",
      dedupeKey: "evt-28",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        requesterName: "Oleg Kuznetsov",
        cancelledAt: SAMPLE_DATE,
      },
    },
    {
      event: "item.cancelled_retired",
      dedupeKey: "evt-29",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        retiredAt: SAMPLE_DATE,
      },
    },
    {
      event: "extension.cancelled_retired",
      dedupeKey: "evt-30",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        retiredAt: SAMPLE_DATE,
        expiresAt: SAMPLE_EXPIRES,
      },
    },
    {
      event: "extension.cancelled_grant_revoked",
      dedupeKey: "evt-31",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        cancelledAt: SAMPLE_DATE,
      },
    },
    {
      event: "item.cancelled_grant_revoked",
      dedupeKey: "evt-grant-change-cancelled",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        cancelledAt: SAMPLE_DATE,
      },
    },
    {
      event: "request.submitted",
      dedupeKey: "evt-33",
      payload: {
        requestId: "214",
        resources: ["Grafana Editor", "Grafana Viewer"],
        beneficiaryName: "Elena Sokolova",
        requestedAt: SAMPLE_DATE,
      },
    },
  ];
}

describe("@dopusk/notify templates and adapters", () => {
  it("renders object drift counts and defaults older queued notifications to zero", () => {
    const payload = {
      systemName: "Example System",
      detectedAt: SAMPLE_DATE,
      extraCount: 2,
      missingCount: 1,
    };
    for (const locale of ["en", "ru"] as const) {
      const input = {
        event: "drift.detected",
        channel: "access-ops",
        baseUrl: "https://dopusk.example.com",
        locale,
        occurredAt: new Date(SAMPLE_DATE),
      };
      const count = 53;
      const rendered = renderNotification({
        ...input,
        payload: { ...payload, objectCount: count },
      });
      const legacy = renderNotification({ ...input, payload });
      const zero = renderNotification({ ...input, payload: { ...payload, objectCount: 0 } });
      expect(rendered.body).toContain(String(count));
      expect(legacy.body).toBe(zero.body);

      const accountCount = 47;
      const withAccount = renderNotification({
        ...input,
        payload: { ...payload, objectCount: 0, accountCount },
      });
      expect(withAccount.body).toContain(String(accountCount));
      const explicitZeroAccount = renderNotification({
        ...input,
        payload: { ...payload, objectCount: 0, accountCount: 0 },
      });
      expect(legacy.body).toBe(explicitZeroAccount.body);
    }
  });

  it("renders all notification events in RU and EN per WRITING.md with UI links and translated reasons", () => {
    const samples = makeSampleEvents();
    expect(samples.map((s) => s.event).sort()).toEqual([...NOTIFICATION_EVENTS].sort());

    for (const sample of samples) {
      for (const locale of ["ru", "en"] as const) {
        const rendered = renderNotification({
          event: sample.event,
          payload: sample.payload,
          channel: "access-ops",
          baseUrl: "https://dopusk.example.com",
          locale,
          occurredAt: new Date(SAMPLE_DATE),
        });

        expect(rendered.title).toContain(": ");
        expect(rendered.title.endsWith(".")).toBe(false);
        expect(rendered.title).not.toContain("..");
        expect(rendered.body.length).toBeGreaterThan(0);
        expect(rendered.body).not.toContain("..");
        expect(rendered.link).toStartWith("https://dopusk.example.com/");
        if (sample.event === "grant.active" || sample.event === "grant.revoked") {
          expect(rendered.link).toBe("https://dopusk.example.com/access");
        }
        if (sample.event === "grant.expiry_reminder") {
          expect(rendered.link).toBe(
            `https://dopusk.example.com/access?extend=${sample.payload.grantId}`,
          );
        }
        if (sample.event === "entitlement.roles_changed") {
          expect(rendered.link).toBe("https://dopusk.example.com/catalog?tab=manage");
        }
        expect(rendered.message).toBe(
          `${rendered.title}\n${rendered.body}\n${rendered.linkLabel}: ${rendered.link}`,
        );
      }
    }

    const activeTimedRu = renderNotification({
      event: "grant.active",
      payload: {
        grantId: 1,
        resource: "Grafana Editor",
        recipientName: "Elena Sokolova",
        expiresAt: SAMPLE_EXPIRES,
      },
      channel: "access-ops",
      baseUrl: "https://dopusk.example.com",
      locale: "ru",
      occurredAt: new Date(SAMPLE_DATE),
    });
    expect(activeTimedRu.body).not.toContain("..");
    expect(activeTimedRu.body).toContain("25 февраля 2027 г. ");

    const activePerpetualRu = renderNotification({
      event: "grant.active",
      payload: {
        grantId: 1,
        resource: "Grafana Editor",
        recipientName: "Elena Sokolova",
        expiresAt: null,
      },
      channel: "access-ops",
      baseUrl: "https://dopusk.example.com",
      locale: "ru",
      occurredAt: new Date(SAMPLE_DATE),
    });
    expect(activePerpetualRu.body).toContain("срок: бессрочно. ");

    const rejectedWithEllipsis = renderNotification({
      event: "item.rejected",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        approverName: "Oleg Kuznetsov",
        decidedAt: SAMPLE_DATE,
        comment: "Need more details...",
      },
      channel: "access-ops",
      baseUrl: "https://dopusk.example.com",
      locale: "ru",
      occurredAt: new Date(SAMPLE_DATE),
    });
    expect(rejectedWithEllipsis.body).toContain("«Need more details...».");

    const protectedEn = renderNotification({
      event: "grant.failed",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        recipientName: "Elena Sokolova",
        occurredAt: SAMPLE_DATE,
        reasonCode: "protected_account",
      },
      channel: "access-ops",
      baseUrl: "https://dopusk.example.com",
      locale: "en",
      occurredAt: new Date(SAMPLE_DATE),
    });
    expect(protectedEn.body).toEndWith(": account is protected.");
    expect(protectedEn.body).not.toContain("See the audit log for details");

    const protectedRu = renderNotification({
      event: "grant.failed",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        recipientName: "Elena Sokolova",
        occurredAt: SAMPLE_DATE,
        reasonCode: "protected_account",
      },
      channel: "access-ops",
      baseUrl: "https://dopusk.example.com",
      locale: "ru",
      occurredAt: new Date(SAMPLE_DATE),
    });
    expect(protectedRu.body).toEndWith(": учётная запись защищена.");
    expect(protectedRu.body).not.toContain("журнале аудита");

    const driftFailureRu = renderNotification({
      event: "drift.regrant_failed",
      payload: {
        driftEventId: "55",
        resource: "Grafana Editor",
        systemName: "Keycloak",
        occurredAt: SAMPLE_DATE,
        reasonCode: "group_missing",
      },
      channel: "access-ops",
      baseUrl: "https://dopusk.example.com",
      locale: "ru",
      occurredAt: new Date(SAMPLE_DATE),
    });
    expect(driftFailureRu.body).toContain("в\u00a0системе нет группы");
    expect(driftFailureRu.body).not.toContain("group_missing");
    expect(driftFailureRu.link).toBe("https://dopusk.example.com/drift?item=55");

    const unknownFailureEn = renderNotification({
      event: "grant.failed",
      payload: {
        requestId: "214",
        resource: "Grafana Editor",
        recipientName: "Elena Sokolova",
        occurredAt: SAMPLE_DATE,
        reasonCode: "raw_internal_sql_error",
      },
      channel: "access-ops",
      baseUrl: "https://dopusk.example.com",
      locale: "en",
      occurredAt: new Date(SAMPLE_DATE),
    });
    expect(unknownFailureEn.body).toContain("cause not identified");
    expect(unknownFailureEn.body).not.toContain("raw_internal_sql_error");
  });

  it("renders all notification events in ZH and JA in their own text", () => {
    for (const sample of makeSampleEvents()) {
      for (const locale of ["zh", "ja"] as const) {
        const input = {
          event: sample.event,
          payload: sample.payload,
          channel: "access-ops",
          baseUrl: "https://dopusk.example.com",
          occurredAt: new Date(SAMPLE_DATE),
        };
        const rendered = renderNotification({ ...input, locale });
        const english = renderNotification({ ...input, locale: "en" });
        expect(rendered.title).not.toBe(english.title);
        expect(rendered.body).not.toBe(english.body);
        expect(rendered.title).not.toMatch(/\{[A-Za-z0-9_]+\}/);
        expect(rendered.body).not.toMatch(/\{[A-Za-z0-9_]+\}/);
        expect(`${rendered.title}${rendered.body}`).not.toMatch(/。。|\.。|。\./);
        expect(rendered.title).not.toContain("..");
        expect(rendered.linkLabel.length).toBeGreaterThan(0);
        expect(rendered.link).toStartWith("https://dopusk.example.com/");
      }
    }
  });

  it("renders drift.account_enabled, drift.account_disabled, and drift.account_failed in EN and RU", () => {
    for (const locale of ["en", "ru"] as const) {
      const enabled = renderNotification({
        event: "drift.account_enabled",
        payload: {
          personName: "Elena Sokolova",
          systemName: "Keycloak",
          resolvedAt: SAMPLE_DATE,
        },
        channel: "access-ops",
        baseUrl: "https://dopusk.example.com",
        locale,
        occurredAt: new Date(SAMPLE_DATE),
      });
      expect(enabled.title).toContain("Elena Sokolova");
      expect(enabled.body).toContain("Keycloak");
      expect(enabled.link).toBe("https://dopusk.example.com/drift");

      const disabled = renderNotification({
        event: "drift.account_disabled",
        payload: {
          personName: "Elena Sokolova",
          systemName: "GitLab",
          resolvedAt: SAMPLE_DATE,
        },
        channel: "access-ops",
        baseUrl: "https://dopusk.example.com",
        locale,
        occurredAt: new Date(SAMPLE_DATE),
      });
      expect(disabled.title).toContain("Elena Sokolova");
      expect(disabled.body).toContain("GitLab");
      expect(disabled.link).toBe("https://dopusk.example.com/drift");

      const failed = renderNotification({
        event: "drift.account_failed",
        payload: {
          driftEventId: "77",
          personName: "Elena Sokolova",
          systemName: "GitLab",
          occurredAt: SAMPLE_DATE,
          reasonCode: "account_ldap_blocked",
        },
        channel: "access-ops",
        baseUrl: "https://dopusk.example.com",
        locale,
        occurredAt: new Date(SAMPLE_DATE),
      });
      expect(failed.title).toContain("Elena Sokolova");
      expect(failed.body).toContain("GitLab");
      expect(failed.body).not.toContain("account_ldap_blocked");
      expect(failed.link).toBe("https://dopusk.example.com/drift?item=77");
    }
  });

  it("delivers via pachka, webhook, log, and none adapters and redacts webhook URLs on failure", async () => {
    const rendered = renderNotification({
      event: "grant.active",
      payload: {
        grantId: 1,
        resource: "Grafana Editor",
        recipientName: "Elena Sokolova",
        expiresAt: null,
      },
      channel: "ops",
      baseUrl: "https://dopusk.example.com",
      locale: "en",
      occurredAt: new Date(SAMPLE_DATE),
    });

    const received: Array<{ path: string; body: unknown }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/fail-500") {
          return new Response("down", { status: 500 });
        }
        if (url.pathname === "/fail-400") {
          return new Response("bad", { status: 400 });
        }
        if (url.pathname === "/slow-secret-token") {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1_500);
            req.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            });
          });
          return new Response("too late", { status: 200 });
        }
        received.push({ path: url.pathname, body: await req.json() });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    try {
      const pachkaUrl = `http://127.0.0.1:${server.port}/pachka-secret-hook`;
      const webhookUrl = `http://127.0.0.1:${server.port}/generic-secret-hook`;

      const pachka = createNotificationAdapter(
        { name: "ops", adapter: "pachka", webhookUrlEnv: "PACHKA_URL" },
        { webhookUrl },
      );
      const pachkaDirect = createNotificationAdapter(
        { name: "ops", adapter: "pachka", webhookUrlEnv: "PACHKA_URL" },
        { webhookUrl: pachkaUrl },
      );
      await pachkaDirect.send(rendered, new AbortController().signal);
      expect(received[0]).toEqual({
        path: "/pachka-secret-hook",
        body: {
          message: `**${rendered.title}**\n${rendered.body}\n${rendered.linkLabel}: ${rendered.link}`,
        },
      });

      const generic = createNotificationAdapter(
        { name: "hook", adapter: "webhook", webhookUrlEnv: "HOOK_URL" },
        { webhookUrl },
      );
      await generic.send(rendered, new AbortController().signal);
      expect(received[1]?.path).toBe("/generic-secret-hook");
      expect(received[1]?.body).toMatchObject({
        event: "grant.active",
        channel: "ops",
        locale: "en",
        title: rendered.title,
        link: rendered.link,
      });

      // Log adapter
      const logs: unknown[] = [];
      const logAdapter = createNotificationAdapter(
        { name: "stand-log", adapter: "log" },
        {
          logger: {
            info: (msg, details) => logs.push({ msg, details }),
            error: (msg, details) => logs.push({ msg, details }),
          },
        },
      );
      await logAdapter.send(rendered, new AbortController().signal);
      expect(logs.length).toBe(1);

      // None adapter makes no network call
      const noneAdapter = createNotificationAdapter({ name: "silent", adapter: "none" });
      await noneAdapter.send(rendered, new AbortController().signal);

      // 500 -> retryable without leaking URL
      const fail500Url = `http://127.0.0.1:${server.port}/fail-500`;
      const fail500Adapter = createNotificationAdapter(
        { name: "ops", adapter: "pachka", webhookUrlEnv: "PACHKA_URL" },
        { webhookUrl: fail500Url },
      );
      let caught500: unknown;
      try {
        await fail500Adapter.send(rendered, new AbortController().signal);
      } catch (err) {
        caught500 = err;
      }
      expect(caught500).toBeInstanceOf(TaskError);
      expect((caught500 as TaskError).kind).toBe("retryable");
      expect((caught500 as Error).message).not.toContain(fail500Url);

      // 400 -> permanent without leaking URL
      const fail400Url = `http://127.0.0.1:${server.port}/fail-400`;
      const fail400Adapter = createNotificationAdapter(
        { name: "ops", adapter: "webhook", webhookUrlEnv: "HOOK_URL" },
        { webhookUrl: fail400Url },
      );
      let caught400: unknown;
      try {
        await fail400Adapter.send(rendered, new AbortController().signal);
      } catch (err) {
        caught400 = err;
      }
      expect(caught400).toBeInstanceOf(TaskError);
      expect((caught400 as TaskError).kind).toBe("permanent");
      expect((caught400 as Error).message).not.toContain(fail400Url);

      // Thrown fetch error containing secret URL is redacted
      const throwingSecretUrl = "https://hooks.example.com/secret-token-xyz-999";
      const throwingAdapter = createNotificationAdapter(
        { name: "ops", adapter: "pachka", webhookUrlEnv: "PACHKA_URL" },
        {
          webhookUrl: throwingSecretUrl,
          fetch: async () => {
            throw new Error(`connect ECONNREFUSED ${throwingSecretUrl}`);
          },
        },
      );
      let caughtThrow: unknown;
      try {
        await throwingAdapter.send(rendered, new AbortController().signal);
      } catch (err) {
        caughtThrow = err;
      }
      expect(caughtThrow).toBeInstanceOf(TaskError);
      expect((caughtThrow as TaskError).kind).toBe("retryable");
      expect((caughtThrow as Error).message).not.toContain(throwingSecretUrl);
      expect((caughtThrow as Error).message).toContain("***");

      // Slow webhook timeout -> retryable without leaking URL
      const slowSecretUrl = `http://127.0.0.1:${server.port}/slow-secret-token`;
      const slowAdapter = createNotificationAdapter(
        { name: "ops", adapter: "webhook", webhookUrlEnv: "HOOK_URL" },
        { webhookUrl: slowSecretUrl, requestTimeoutMs: 100 },
      );
      let caughtTimeout: unknown;
      try {
        await slowAdapter.send(rendered, new AbortController().signal);
      } catch (err) {
        caughtTimeout = err;
      }
      expect(caughtTimeout).toBeInstanceOf(TaskError);
      expect((caughtTimeout as TaskError).kind).toBe("retryable");
      expect((caughtTimeout as TaskError).code).toBe("webhook_unreachable");
      expect((caughtTimeout as Error).message).not.toContain(slowSecretUrl);
      expect((caughtTimeout as Error).message).not.toContain("slow-secret-token");
      void pachka;
    } finally {
      server.stop(true);
    }
  });
});

describe("@dopusk/notify transactional enqueue and dedupe", () => {
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("writes notification and notify outbox task atomically, skips rolled-back transactions, and deduplicates by dedupeKey", async () => {
    const config = loadConfig(
      {},
      {
        yaml: `
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
notify:
  channels:
    - name: access-ops
      adapter: none
  routes:
    "*": access-ops
`,
      },
    );

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    try {
      const notifier = createNotifier({ boss: apiBoss, config });
      const rolledBackKey = "notify-rollback-1";

      const countTasks = async (): Promise<number> => {
        const row = await tdb.appDb
          .selectFrom("outbox_task")
          .select((eb) => eb.fn.countAll<string>().as("count"))
          .where("operation", "=", "notify")
          .executeTakeFirstOrThrow();
        return Number(row.count);
      };

      const countBossNotifyJobs = async (): Promise<number> => {
        const res = await sql<{ count: string }>`
          SELECT count(*)::text AS count FROM pgboss.job WHERE name = 'outbox.notify'
        `.execute(tdb.appDb);
        return Number(res.rows[0]?.count ?? 0);
      };

      const tasksBeforeRollback = await countTasks();
      const jobsBeforeRollback = await countBossNotifyJobs();

      await expect(
        tdb.appDb.transaction().execute(async (trx) => {
          await notifier.notify(trx, {
            event: "grant.active",
            dedupeKey: rolledBackKey,
            payload: {
              grantId: 1,
              resource: "Grafana Editor",
              recipientName: "Elena Sokolova",
              expiresAt: null,
            },
          });
          throw new Error("rollback business transaction");
        }),
      ).rejects.toThrow("rollback business transaction");

      const rolledBackRow = await tdb.appDb
        .selectFrom("notification")
        .selectAll()
        .where("dedupe_key", "=", rolledBackKey)
        .executeTakeFirst();
      expect(rolledBackRow).toBeUndefined();
      expect(await countTasks()).toBe(tasksBeforeRollback);
      expect(await countBossNotifyJobs()).toBe(jobsBeforeRollback);

      const dedupeKey = "notify-dedupe-1"; // gitleaks:allow
      const firstResult = await tdb.appDb.transaction().execute(async (trx) => {
        const res1 = await notifier.notify(trx, {
          event: "grant.active",
          dedupeKey,
          payload: {
            grantId: 1,
            resource: "Grafana Editor",
            recipientName: "Elena Sokolova",
            expiresAt: null,
          },
        });
        // Same dedupeKey inside the same transaction must not abort the transaction
        const res2 = await notifier.notify(trx, {
          event: "grant.active",
          dedupeKey,
          payload: {
            grantId: 1,
            resource: "Grafana Editor",
            recipientName: "Elena Sokolova",
            expiresAt: null,
          },
        });
        return { res1, res2 };
      });

      expect(firstResult.res1.status).toBe("enqueued");
      expect(firstResult.res2).toEqual({
        status: "duplicate",
        dedupeKey,
        channel: "access-ops",
        emails: 0,
      });

      // Second transaction with the same dedupeKey is also silently skipped
      const thirdResult = await tdb.appDb.transaction().execute((trx) =>
        notify(
          trx,
          {
            event: "grant.active",
            dedupeKey,
            payload: {
              grantId: 1,
              resource: "Grafana Editor",
              recipientName: "Elena Sokolova",
              expiresAt: null,
            },
          },
          { boss: apiBoss, config },
        ),
      );
      expect(thirdResult).toEqual({
        status: "duplicate",
        dedupeKey,
        channel: "access-ops",
        emails: 0,
      });

      const notifications = await tdb.appDb
        .selectFrom("notification")
        .selectAll()
        .where("dedupe_key", "=", dedupeKey)
        .execute();
      expect(notifications.length).toBe(1);

      const tasks = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("notification_id", "=", notifications[0]?.id ?? "-1")
        .execute();
      expect(tasks.length).toBe(1);
      expect(tasks[0]?.operation).toBe("notify");

      // Empty dedupeKey is rejected
      await expect(
        tdb.appDb.transaction().execute((trx) =>
          notifier.notify(trx, {
            event: "grant.active",
            dedupeKey: "   ",
            payload: {
              grantId: 1,
              resource: "Grafana Editor",
              recipientName: "Elena Sokolova",
              expiresAt: null,
            },
          }),
        ),
      ).rejects.toThrow(AppError);
    } finally {
      await apiBoss.stop();
    }
  }, 30_000);

  it("enqueues every event in NOTIFICATION_EVENTS via notify()", async () => {
    const config = loadConfig(
      {},
      {
        yaml: `
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
notify:
  channels:
    - name: access-ops
      adapter: none
  routes:
    "*": access-ops
`,
      },
    );

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    try {
      const notifier = createNotifier({ boss: apiBoss, config });
      const samples = makeSampleEvents();
      expect(samples.map((s) => s.event).sort()).toEqual([...NOTIFICATION_EVENTS].sort());

      const results = await tdb.appDb.transaction().execute(async (trx) => {
        const out = [];
        for (const sample of samples) {
          const res = await notifier.notify(trx, {
            ...sample,
            dedupeKey: `all-events-${sample.event}`,
          });
          out.push({ event: sample.event, res });
        }
        return out;
      });

      const emailOnly = new Set(["request.submitted", "vpn.device_created"]);
      for (const item of results) {
        expect(item.res.status).toBe(emailOnly.has(item.event) ? "unrouted" : "enqueued");
      }

      const persisted = await tdb.appDb
        .selectFrom("notification")
        .select("event")
        .where("dedupe_key", "like", "all-events-%")
        .execute();
      expect(persisted.length).toBe(NOTIFICATION_EVENTS.length - emailOnly.size);
    } finally {
      await apiBoss.stop();
    }
  }, 30_000);

  it("serializes concurrent transactions on the same dedupeKey for both commit and rollback", async () => {
    const config = loadConfig(
      {},
      {
        yaml: `
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
notify:
  channels:
    - name: access-ops
      adapter: none
  routes:
    "*": access-ops
`,
      },
    );

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    try {
      const notifier = createNotifier({ boss: apiBoss, config });

      // Race 1: first transaction commits -> second resolves as duplicate
      const commitKey = "race-commit-1";
      let releaseA: () => void = () => {};
      const holdA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let aEntered: () => void = () => {};
      const waitAEntered = new Promise<void>((resolve) => {
        aEntered = resolve;
      });

      const txA = tdb.appDb.transaction().execute(async (trx) => {
        const res = await notifier.notify(trx, {
          event: "grant.active",
          dedupeKey: commitKey,
          payload: {
            grantId: 1,
            resource: "Grafana Editor",
            recipientName: "Elena Sokolova",
            expiresAt: null,
          },
        });
        aEntered();
        await holdA;
        return res;
      });

      await waitAEntered;

      let bResolvedWhileAOpen = false;
      const txB = tdb.appDb
        .transaction()
        .execute((trx) =>
          notifier.notify(trx, {
            event: "grant.active",
            dedupeKey: commitKey,
            payload: {
              grantId: 1,
              resource: "Grafana Editor",
              recipientName: "Elena Sokolova",
              expiresAt: null,
            },
          }),
        )
        .then((res) => {
          bResolvedWhileAOpen = true;
          return res;
        });

      await Bun.sleep(150);
      expect(bResolvedWhileAOpen).toBe(false);

      releaseA();
      const [resA, resB] = await Promise.all([txA, txB]);
      expect(resA.status).toBe("enqueued");
      expect(resB).toEqual({
        status: "duplicate",
        dedupeKey: commitKey,
        channel: "access-ops",
        emails: 0,
      });

      const commitRows = await tdb.appDb
        .selectFrom("notification")
        .select("id")
        .where("dedupe_key", "=", commitKey)
        .execute();
      expect(commitRows.length).toBe(1);

      const commitTasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("notification_id", "=", commitRows[0]?.id ?? "-1")
        .execute();
      expect(commitTasks.length).toBe(1);

      // Race 2: first transaction rolls back -> second succeeds as enqueued
      const rollbackKey = "race-rollback-1";
      let abortA: (err: Error) => void = () => {};
      const holdRollbackA = new Promise<void>((_resolve, reject) => {
        abortA = reject;
      });
      let aRollbackEntered: () => void = () => {};
      const waitARollbackEntered = new Promise<void>((resolve) => {
        aRollbackEntered = resolve;
      });

      const txARollback = tdb.appDb.transaction().execute(async (trx) => {
        await notifier.notify(trx, {
          event: "grant.active",
          dedupeKey: rollbackKey,
          payload: {
            grantId: 1,
            resource: "Grafana Editor",
            recipientName: "Elena Sokolova",
            expiresAt: null,
          },
        });
        aRollbackEntered();
        await holdRollbackA;
      });

      await waitARollbackEntered;

      const txBWinner = tdb.appDb.transaction().execute((trx) =>
        notifier.notify(trx, {
          event: "grant.active",
          dedupeKey: rollbackKey,
          payload: {
            grantId: 1,
            resource: "Grafana Editor",
            recipientName: "Elena Sokolova",
            expiresAt: null,
          },
        }),
      );

      await Bun.sleep(150);
      abortA(new Error("abort race tx A"));

      await expect(txARollback).rejects.toThrow("abort race tx A");
      const resBWinner = await txBWinner;
      expect(resBWinner.status).toBe("enqueued");

      const rollbackRaceRows = await tdb.appDb
        .selectFrom("notification")
        .select("id")
        .where("dedupe_key", "=", rollbackKey)
        .execute();
      expect(rollbackRaceRows.length).toBe(1);
    } finally {
      await apiBoss.stop();
    }
  }, 30_000);
});
