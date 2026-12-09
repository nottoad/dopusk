import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROUTE_KEYS } from "@dopusk/contract";
import { contractHandlerMap, createContractMocks } from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runEdenLint } from "../scripts/lint-eden";
import { SnapshotData } from "../src/features/snapshot/SnapshotData";
import { JobStatus } from "../src/features/tasks/JobStatus";
import { useJobPoll } from "../src/features/tasks/useJobPoll";
import { buildSignInUrl, readReturnToFromSearch, sanitizeReturnTo } from "../src/lib/authRedirect";
import { DataProvider } from "../src/lib/DataProvider";
import { ApiError, getErrorDisplay } from "../src/lib/errors";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { resetMockState, setMockScenario } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { assertAllRoutesMocked } from "../src/mocks/verify";
import {
  adminSystemsQueryOptions,
  catalogListQueryOptions,
  createRequestMutationOptions,
  refreshSystemSnapshotMutationOptions,
  useEffectiveSettings,
} from "../src/services";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dopusk-web-eden-lint-"));
  tempDirs.push(dir);
  return dir;
}

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  mockServer.resetHandlers();
  resetMockState();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  mockServer.close();
});

describe("@dopusk/web data layer", () => {
  it("forbids calling Eden or lib/api from components and passes on repo", () => {
    expect(runEdenLint()).toEqual([]);

    const badRoot = makeTempDir();
    const routesDir = join(badRoot, "apps", "web", "src", "routes");
    const featuresDir = join(badRoot, "apps", "web", "src", "features");
    mkdirSync(routesDir, { recursive: true });
    mkdirSync(featuresDir, { recursive: true });

    writeFileSync(
      join(routesDir, "DirectEden.tsx"),
      'import { treaty } from "@elysiajs/eden";\nexport const x = treaty;\n',
      "utf8",
    );
    writeFileSync(
      join(featuresDir, "DirectApi.tsx"),
      'import { api } from "../lib/api";\nexport const x = api;\n',
      "utf8",
    );

    const errors = runEdenLint(badRoot);
    expect(errors.some((e) => e.includes("DirectEden.tsx"))).toBe(true);
    expect(errors.some((e) => e.includes("DirectApi.tsx"))).toBe(true);
  });

  it("fails verification when any contract route lacks an MSW mock", () => {
    expect(assertAllRoutesMocked(contractHandlerMap)).toBeDefined();

    const firstKey = ROUTE_KEYS[0] ?? "me.get";
    const incomplete: Partial<typeof contractHandlerMap> = { ...contractHandlerMap };
    delete incomplete[firstKey];

    expect(() => assertAllRoutesMocked(incomplete)).toThrow(firstKey);
  });

  it("redirects to sign-in with return URL on unauthenticated query or mutation and restores page", async () => {
    window.history.replaceState({}, "", "/catalog?system=gitlab");
    const onUnauthenticated = vi.fn();
    const queryClient = createQueryClient({ onUnauthenticated, retry: false });

    mockServer.use(
      http.get("*/api/catalog", () =>
        HttpResponse.json({ code: "unauthenticated", message: "Session expired" }, { status: 401 }),
      ),
    );

    function Probe() {
      const query = useQuery(catalogListQueryOptions({ system: "gitlab" }));
      return <span data-testid="state">{query.status}</span>;
    }

    render(
      <DataProvider client={queryClient}>
        <Probe />
      </DataProvider>,
    );

    await waitFor(() => {
      expect(onUnauthenticated).toHaveBeenCalledWith("/catalog?system=gitlab");
    });

    const signInUrl = buildSignInUrl("/catalog?system=gitlab");
    expect(signInUrl).toBe("/login?returnTo=%2Fcatalog%3Fsystem%3Dgitlab");
    expect(readReturnToFromSearch(signInUrl.split("?")[1] ?? "")).toBe("/catalog?system=gitlab");
    expect(sanitizeReturnTo("//evil.example.com")).toBe("/");

    onUnauthenticated.mockClear();
    mockServer.use(
      http.post("*/api/requests", () =>
        HttpResponse.json({ code: "unauthenticated", message: "Expired" }, { status: 401 }),
      ),
    );

    function MutationProbe() {
      const mutation = useMutation(createRequestMutationOptions());
      return (
        <button
          type="button"
          onClick={() => mutation.mutate({ items: [{ entitlementId: 10, perpetual: true }] })}
        >
          send
        </button>
      );
    }

    render(
      <DataProvider client={queryClient}>
        <MutationProbe />
      </DataProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await waitFor(() => {
      expect(onUnauthenticated).toHaveBeenCalledWith("/catalog?system=gitlab");
    });
  });

  it("polls job until completion without page reload and surfaces failed reason codes", async () => {
    const queryClient = createQueryClient({ retry: false });

    function JobProbe() {
      const refresh = useMutation(refreshSystemSnapshotMutationOptions());
      const poll = useJobPoll({ pollIntervalsMs: [10, 10] });

      return (
        <div>
          <button
            type="button"
            onClick={() => refresh.mutate("keycloak", { onSuccess: (r) => poll.start(r.taskId) })}
          >
            start
          </button>
          <JobStatus
            status={poll.status}
            finishedAt={poll.task?.finishedAt}
            errorCode={poll.errorCode}
          />
        </div>
      );
    }

    render(
      <DataProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ThemeProvider>
            <ToastProvider closeLabel="Close">
              <JobProbe />
            </ToastProvider>
          </ThemeProvider>
        </I18nProvider>
      </DataProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "start" }));

    await waitFor(() => {
      expect(screen.getByText("Granting")).toBeDefined();
    });

    await waitFor(() => {
      expect(screen.getByText("Granted")).toBeDefined();
    });

    const failedMocks = createContractMocks({
      taskPollSequence: ["queued", "failed"],
    });
    mockServer.use(...failedMocks.handlers);

    cleanup();
    const failedQueryClient = createQueryClient({ retry: false });
    render(
      <DataProvider client={failedQueryClient}>
        <I18nProvider initialLocale="en">
          <ThemeProvider>
            <ToastProvider closeLabel="Close">
              <JobProbe />
            </ToastProvider>
          </ThemeProvider>
        </I18nProvider>
      </DataProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "start" }));
    await waitFor(() => {
      expect(screen.getByText("Not granted")).toBeDefined();
      expect(screen.getByText("the system is unavailable")).toBeDefined();
    });
  });

  it("renders snapshot data in fresh, stale, and missing states from mock responses", async () => {
    const queryClient = createQueryClient({ retry: false });
    const now = new Date("2026-11-27T12:45:00Z");

    function SnapshotProbe() {
      const systems = useQuery(adminSystemsQueryOptions());
      const first = systems.data?.items[0];
      if (!first) return <span>loading</span>;
      return (
        <SnapshotData
          snapshotAt={first.snapshotAt}
          snapshotMissing={first.snapshotMissing}
          now={now}
          onRefresh={() => {}}
        />
      );
    }

    const { rerender } = render(
      <DataProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ThemeProvider>
            <SnapshotData snapshotAt="2026-11-27T12:40:00Z" now={now} onRefresh={() => {}} />
          </ThemeProvider>
        </I18nProvider>
      </DataProvider>,
    );
    expect(screen.getByText(/Data as of/)).toBeDefined();
    expect(screen.queryByText("snapshot older than an hour")).toBeNull();

    rerender(
      <DataProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ThemeProvider>
            <SnapshotData snapshotAt="2026-11-27T09:15:00Z" now={now} onRefresh={() => {}} />
          </ThemeProvider>
        </I18nProvider>
      </DataProvider>,
    );
    expect(screen.getByText("snapshot older than an hour")).toBeDefined();

    setMockScenario("snapshotMissing");
    render(
      <DataProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ThemeProvider>
            <SnapshotProbe />
          </ThemeProvider>
        </I18nProvider>
      </DataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("No data yet")).toBeDefined();
    });
  });

  it("loads effective settings via useEffectiveSettings and formats forbidden/conflict/validation errors", async () => {
    const queryClient = createQueryClient({ retry: false });

    function SettingsProbe() {
      const { data } = useEffectiveSettings();
      if (!data) return null;
      return (
        <span data-testid="settings">
          {`${String(data.requestForOthers)}:${data.accessVisibility}:${data.requestVisibility}`}
        </span>
      );
    }

    render(
      <DataProvider client={queryClient}>
        <SettingsProbe />
      </DataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("settings").textContent).toBe("true:all:all");
    });

    const forbidden = getErrorDisplay(
      new ApiError({
        status: 403,
        code: "forbidden",
        message: "Forbidden",
        details: { reason: "own_request" },
      }),
      "en",
    );
    expect(forbidden.title).toBe("No access");
    expect(forbidden.description).toBe(
      "You cannot approve or reject your own request: another approver decides",
    );

    const conflict = getErrorDisplay(
      new ApiError({
        status: 409,
        code: "conflict",
        message: "Conflict",
        details: { reason: "already_decided", person: "Oleg Kuznetsov" },
      }),
      "en",
    );
    expect(conflict.description).toBe("Already decided by Oleg Kuznetsov");

    const validation = getErrorDisplay(
      new ApiError({
        status: 422,
        code: "validation",
        message: "Validation failed",
        details: {
          issues: [
            { path: "justification", message: "Justification must be at least 10 characters" },
          ],
        },
      }),
      "en",
    );
    expect(validation.fieldErrors.justification).toBe(
      "Justification must be at least 10 characters",
    );
  });

  it("stops job polling when maxPolls or maxDurationMs is reached on a stuck queued task", async () => {
    let taskCalls = 0;
    const onError = vi.fn();
    mockServer.use(
      http.get("*/api/tasks/:id", ({ params }) => {
        taskCalls += 1;
        return HttpResponse.json({
          id: Number(params.id),
          operation: "refresh_snapshot",
          status: "queued",
          attempts: 0,
          createdAt: "2026-11-27T12:40:00Z",
        });
      }),
    );

    const queryClient = createQueryClient({ retry: false });

    function StuckPollProbe() {
      const poll = useJobPoll({
        taskId: 777,
        pollIntervalsMs: [10, 10],
        maxPolls: 3,
        onError,
      });
      return (
        <span data-testid="poll-state">
          {`${poll.status}:${String(poll.isPolling)}:${String(poll.isFailed)}:${String(poll.errorCode)}`}
        </span>
      );
    }

    render(
      <DataProvider client={queryClient}>
        <StuckPollProbe />
      </DataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("poll-state").textContent).toBe("failed:false:true:unknown");
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(taskCalls).toBe(3);
    expect(onError).toHaveBeenCalledTimes(1);

    cleanup();
    let timedCalls = 0;
    const onTimeoutError = vi.fn();
    mockServer.use(
      http.get("*/api/tasks/:id", ({ params }) => {
        timedCalls += 1;
        return HttpResponse.json({
          id: Number(params.id),
          operation: "refresh_snapshot",
          status: "queued",
          attempts: 0,
          createdAt: "2026-11-27T12:40:00Z",
        });
      }),
    );

    function TimedPollProbe() {
      const poll = useJobPoll({
        taskId: 779,
        pollIntervalsMs: [15, 15],
        maxPolls: 50,
        maxDurationMs: 40,
        onError: onTimeoutError,
      });
      return (
        <span data-testid="timed-state">
          {`${poll.status}:${String(poll.isPolling)}:${String(poll.isFailed)}`}
        </span>
      );
    }

    render(
      <DataProvider client={createQueryClient({ retry: false })}>
        <TimedPollProbe />
      </DataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("timed-state").textContent).toBe("failed:false:true");
    });
    const callsAtStop = timedCalls;
    await new Promise((r) => setTimeout(r, 60));
    expect(timedCalls).toBe(callsAtStop);
    expect(onTimeoutError).toHaveBeenCalledTimes(1);
  });

  it("stops job polling and calls onError when tasks.get returns an HTTP error", async () => {
    let taskCalls = 0;
    const onError = vi.fn();
    mockServer.use(
      http.get("*/api/tasks/:id", () => {
        taskCalls += 1;
        return HttpResponse.json({ code: "internal", message: "Internal error" }, { status: 500 });
      }),
    );

    const queryClient = createQueryClient({ retry: false });

    function ErrorPollProbe() {
      const poll = useJobPoll({
        taskId: 778,
        pollIntervalsMs: [10, 10],
        onError,
      });
      return (
        <span data-testid="err-poll-state">
          {`${poll.status}:${String(poll.isPolling)}:${String(poll.isFailed)}:${String(poll.errorCode)}`}
        </span>
      );
    }

    render(
      <DataProvider client={queryClient}>
        <ErrorPollProbe />
      </DataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("err-poll-state").textContent).toBe("failed:false:true:unknown");
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(taskCalls).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("maps conflict, validation, not_found, and unauthenticated error displays without leaking raw codes or placeholders", () => {
    const conflictNoPerson = getErrorDisplay(
      new ApiError({
        status: 409,
        code: "conflict",
        message: "Conflict",
        details: { reason: "already_decided" },
      }),
      "en",
    );
    expect(conflictNoPerson.description).not.toContain("{person}");
    expect(conflictNoPerson.description).toBe(
      "Another admin changed this record. Reload and repeat the edit.",
    );

    const conflictTermPassed = getErrorDisplay(
      new ApiError({
        status: 409,
        code: "conflict",
        message: "Conflict",
        details: { reason: "term_passed" },
      }),
      "en",
    );
    expect(conflictTermPassed.description).toBe("requested expiry date has passed");

    const conflictAlreadyGranted = getErrorDisplay(
      new ApiError({
        status: 409,
        code: "conflict",
        message: "Conflict",
        details: { reason: "already_granted" },
      }),
      "ru",
    );
    expect(conflictAlreadyGranted.description).toBe("доступ уже выдан");

    const validationFieldReason = getErrorDisplay(
      new ApiError({
        status: 422,
        code: "validation",
        message: "Validation failed",
        details: { field: "expiresAt", reason: "term_passed" },
      }),
      "en",
    );
    expect(validationFieldReason.fieldErrors.expiresAt).toBe("requested expiry date has passed");
    expect(validationFieldReason.title).toBe("requested expiry date has passed");
    expect(validationFieldReason.description).toBe("requested expiry date has passed");

    const notFound = getErrorDisplay(
      new ApiError({
        status: 404,
        code: "not_found",
        message: "Not found",
      }),
      "en",
    );
    expect(notFound.title).toBe("Not found");
    expect(notFound.description).toBe("This page doesn’t exist or is unavailable.");

    const unauthPlain = getErrorDisplay(
      new ApiError({
        status: 401,
        code: "unauthenticated",
        message: "Session expired",
      }),
      "en",
    );
    expect(unauthPlain.description).not.toBe(
      "Sign-in is open only to registered employees. Contact an admin.",
    );
    expect(unauthPlain.title).toBe("Session expired");
  });

  it("sanitizes returnTo paths with allowlist and rejects open-redirect vectors", () => {
    const cases: ReadonlyArray<readonly [string | null | undefined, string]> = [
      // Allowed local relative paths
      ["/", "/"],
      ["/catalog", "/catalog"],
      ["/catalog?system=gitlab", "/catalog?system=gitlab"],
      ["/admin/systems?q=key", "/admin/systems?q=key"],
      ["/__kit?tab=all&tableMode=rows", "/__kit?tab=all&tableMode=rows"],
      ["/requests/42#item-1", "/requests/42#item-1"],
      ["/people/elena.sokolova", "/people/elena.sokolova"],
      // Empty / login loop
      [undefined, "/"],
      [null, "/"],
      ["", "/"],
      ["/login", "/"],
      ["/login?reason=expired", "/"],
      ["/login/callback", "/"],
      // Protocol-relative & host forms
      ["//evil.example.com", "/"],
      ["//evil.example.com/phish", "/"],
      ["///evil.example.com/phish", "/"],
      ["/@evil.example.com", "/"],
      // Schemes
      ["https://evil.example.com/phish", "/"],
      ["http://evil.example.com", "/"],
      ["javascript:alert(1)", "/"],
      ["data:text/html,<script>", "/"],
      ["/https://evil.example.com", "/"],
      // Backslashes
      ["/\\evil.example.com/phish", "/"],
      ["\\/evil.example.com/phish", "/"],
      ["\\\\evil.example.com", "/"],
      ["/catalog\\evil", "/"],
      // Encoded forms
      ["%2f%2fevil.example.com", "/"],
      ["%2Fcatalog", "/"],
      ["/%2fevil.example.com", "/"],
      ["/%2f/evil.example.com", "/"],
      ["/%5cevil.example.com/phish", "/"],
      ["/%252f%252fevil.example.com", "/"],
      ["/%0aevil", "/"],
      ["/%00/catalog", "/"],
      ["/catalog/%2e%2e/admin", "/"],
      // Whitespace and control characters
      [" /catalog", "/"],
      ["/catalog ", "/"],
      ["/catalog evil", "/"],
      ["/\tevil.example.com", "/"],
      ["/\nevil.example.com", "/"],
      ["/\revil.example.com", "/"],
      ["/\x00/catalog", "/"],
      ["/\u007fevil", "/"],
      // Path traversal
      ["/../evil", "/"],
      ["/catalog/../admin", "/"],
    ];

    for (const [input, expected] of cases) {
      expect(sanitizeReturnTo(input), `sanitizeReturnTo(${JSON.stringify(input)})`).toBe(expected);
    }

    expect(readReturnToFromSearch("?returnTo=%2F%2Fevil.example.com%2Fphish")).toBe("/");
    expect(readReturnToFromSearch("?returnTo=%2F%5Cevil.example.com%2Fphish")).toBe("/");
    expect(readReturnToFromSearch("?returnTo=%2F%252fevil.example.com")).toBe("/");
    expect(readReturnToFromSearch("?returnTo=%2Fadmin%2Fsystems%3Fq%3Dkey")).toBe(
      "/admin/systems?q=key",
    );
  });

  it("renders a single Sending indicator when SnapshotData is refreshing with onRefresh", () => {
    render(
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <SnapshotData snapshotAt="2026-11-27T12:40:00Z" isRefreshing onRefresh={() => {}} />
        </ThemeProvider>
      </I18nProvider>,
    );
    expect(screen.getAllByText("Sending…")).toHaveLength(1);
  });

  it("shows the snapshot time when Eden hands over snapshotAt as a Date", () => {
    vi.stubEnv("TZ", "UTC");
    const now = new Date("2026-11-27T12:45:00Z");
    const { rerender } = render(
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <SnapshotData snapshotAt={new Date("2026-11-27T12:40:00Z")} now={now} />
        </ThemeProvider>
      </I18nProvider>,
    );
    expect(screen.getByText("Data as of 12:40")).toBeDefined();
    expect(screen.queryByText("No data yet")).toBeNull();
    expect(screen.queryByText("snapshot older than an hour")).toBeNull();

    rerender(
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <SnapshotData snapshotAt={new Date("2026-11-27T09:15:00Z")} now={now} />
        </ThemeProvider>
      </I18nProvider>,
    );
    expect(screen.getByText("Data as of 09:15")).toBeDefined();
    expect(screen.getByText("snapshot older than an hour")).toBeDefined();
  });
});
