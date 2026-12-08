import { catalogListResponseSchema, entitlementHoldersResponseSchema } from "@dopusk/contract";
import { getResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { demoMockHandlers } from "../../src/mocks/registry";

// Grant terms are counted from the clock on each request, so the demo is asked long after the
// dates its data was written on.
const LATER = new Date("2028-06-01T00:00:00Z");

async function getJson(path: string): Promise<unknown> {
  const response = await getResponse(demoMockHandlers, new Request(`http://localhost${path}`));
  if (!response) throw new Error(`No demo mock answers GET ${path}`);
  return response.json();
}

async function catalogFor(personId: number) {
  const body = await getJson(`/api/catalog?for=${personId}`);
  return catalogListResponseSchema.parse(body).items;
}

beforeEach(() => {
  vi.setSystemTime(LATER);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("browser mocks shipped in the demo", () => {
  it("keeps catalog grants, coverage hints and holder terms active long after the authored dates", async () => {
    const now = LATER.getTime();

    for (const [personId, granted] of [
      [2, [10]],
      [3, [10, 13]],
      [1, [15]],
    ] as const) {
      const items = await catalogFor(personId);
      for (const id of granted) {
        const mine = items.find((item) => item.id === id)?.mine;
        expect(
          Date.parse(mine?.expiresAt ?? ""),
          `grant on ${id} for person ${personId}`,
        ).toBeGreaterThan(now);
      }
    }

    // Grafana Observer (51) is covered by the grant on Grafana Editor (10).
    for (const personId of [2, 3]) {
      const covered = (await catalogFor(personId)).find((item) => item.id === 51)?.covered;
      expect(Date.parse(covered?.until ?? ""), `coverage for person ${personId}`).toBeGreaterThan(
        now,
      );
    }

    const { items: holders } = entitlementHoldersResponseSchema.parse(
      await getJson("/api/entitlements/10/holders"),
    );
    for (const { grantId, validFrom, expiresAt } of holders) {
      expect(Date.parse(validFrom), `grant ${grantId} started`).toBeLessThan(now);
      if (expiresAt !== undefined) {
        expect(Date.parse(expiresAt), `grant ${grantId} ends`).toBeGreaterThan(now);
      }
    }
  });
});
