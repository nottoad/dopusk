import { expect, test } from "bun:test";
import { runConnectorContract } from "@dopusk/connector-kit/testing";
import { createSentryConnector, type SentryConnectorOptions } from "../src";
import type { SentryExternalRef } from "../src/schema";
import { createSentryStub } from "../testing";

function connector(stub: ReturnType<typeof createSentryStub>, connection = stub.connection) {
  return createSentryConnector(
    { connection, secrets: stub.secrets },
    { fetch: stub.fetch, now: () => Date.parse("2026-12-09T10:00:00Z") },
  );
}

test("calls the API under the base URL with the token as a Bearer credential", async () => {
  const stub = createSentryStub();
  const credentials: (string | null)[] = [];
  const fetch: NonNullable<SentryConnectorOptions["fetch"]> = async (url, init) => {
    credentials.push(new Headers(init.headers).get("authorization"));
    return stub.fetch(url, init);
  };
  const connection = { ...stub.connection, baseUrl: "https://gateway.example.com/sentry" };
  const target = createSentryConnector(
    { connection, secrets: stub.secrets },
    { fetch, now: () => Date.parse("2026-12-09T10:00:00Z") },
  );

  expect(await target.check()).toEqual({ reachable: true, missingPermissions: [], warnings: [] });
  expect(stub.requests).toEqual([
    "GET /sentry/api/0/organizations/example-org/",
    "GET /sentry/api/0/organizations/example-org/teams/?per_page=1",
    "GET /sentry/api/0/organizations/example-org/members/?per_page=1",
  ]);
  expect(credentials).toEqual([
    "Bearer example-sentry-token",
    "Bearer example-sentry-token",
    "Bearer example-sentry-token",
  ]);
  expect(connector(stub).describe().type).toBe("sentry");
});

runConnectorContract<SentryExternalRef>(({ failOnPage } = {}) => {
  const stub = createSentryStub({ failOnPage, pageSize: 1 });
  return {
    connector: connector(stub),
    account: { externalId: "15", login: "dave@example.com" },
    ref: { object: "team:frontend" },
    missingRef: { object: "team:missing" },
    missingAccount: { externalId: "999", login: "missing@example.com" },
  };
});
