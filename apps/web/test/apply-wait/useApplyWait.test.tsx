import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../../src/lib/errors";
import { useApplyWait } from "../../src/lib/useApplyWait";

type ApplyResult =
  { status: "pending" | "applied" } | { status: "failed"; errorCode: "system_unavailable" };

const pending: ApplyResult = { status: "pending" };
const queryKey = ["apply"] as const;

function renderApplyWait(
  queryFn: () => Promise<ApplyResult>,
  limits?: { maxPolls: number; maxDurationMs: number },
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderHook(
    () => {
      const refetchInterval = useApplyWait<ApplyResult>({
        isPending: (data) => data?.status === "pending",
        ...limits,
      });
      return useQuery({ queryKey, queryFn, refetchInterval });
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  return () => client.getQueryState<ApplyResult, ApiError>(queryKey);
}

async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each<ApplyResult>([
  { status: "applied" },
  { status: "failed", errorCode: "system_unavailable" },
])("stops polling when the apply result is $status", async (terminal) => {
  const queryFn = vi.fn<() => Promise<ApplyResult>>().mockResolvedValue(pending);
  const getState = renderApplyWait(queryFn);
  await advance(0);

  await advance(2000);
  expect(queryFn).toHaveBeenCalledTimes(2);
  await advance(2000);
  expect(queryFn).toHaveBeenCalledTimes(3);

  await advance(4999);
  expect(queryFn).toHaveBeenCalledTimes(3);
  queryFn.mockResolvedValue(terminal);
  await advance(1);
  expect(getState()?.data).toEqual(terminal);

  await advance(10_000);
  expect(queryFn).toHaveBeenCalledTimes(4);
});

it("stops after a query error even when the cached apply is pending", async () => {
  const error = new ApiError({
    status: 403,
    code: "forbidden",
    message: "Forbidden",
    details: { reason: "visibility" },
  });
  const queryFn = vi
    .fn<() => Promise<ApplyResult>>()
    .mockResolvedValueOnce(pending)
    .mockRejectedValue(error);
  const getState = renderApplyWait(queryFn);
  await advance(0);

  await advance(2000);
  expect(getState()?.data).toEqual(pending);
  expect(getState()?.error).toBe(error);
  expect(getState()?.error?.code).toBe("forbidden");

  await advance(10_000);
  expect(queryFn).toHaveBeenCalledTimes(2);
});

it.each([
  { limit: "duration", maxPolls: 60, maxDurationMs: 9000 },
  { limit: "poll count", maxPolls: 3, maxDurationMs: 300_000 },
])("stops at the $limit limit while the apply is pending", async ({ maxPolls, maxDurationMs }) => {
  const queryFn = vi.fn<() => Promise<ApplyResult>>().mockResolvedValue(pending);
  const getState = renderApplyWait(queryFn, { maxPolls, maxDurationMs });
  await advance(0);

  await advance(8999);
  expect(queryFn).toHaveBeenCalledTimes(3);
  await advance(1);
  expect(queryFn).toHaveBeenCalledTimes(4);
  expect(getState()?.data).toEqual(pending);

  await advance(30_000);
  expect(queryFn).toHaveBeenCalledTimes(4);
});
