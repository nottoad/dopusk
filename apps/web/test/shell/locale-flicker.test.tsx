import type { Locale } from "@dopusk/contract";
import { createMeResponse } from "@dopusk/contract/testing";
import { translate } from "@dopusk/i18n";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { type ReactNode, useEffect } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider, useI18n } from "../../src/lib/i18n";
import { LANGUAGE_NAME_KEY } from "../../src/lib/language";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

const RUSSIAN = translate("ru", LANGUAGE_NAME_KEY.ru);
const ENGLISH = translate("en", LANGUAGE_NAME_KEY.en);

// The sidebar button opens the language menu; a language is chosen from its items.
async function chooseLanguage(container: HTMLElement, name: string) {
  fireEvent.click(within(container).getByRole("button", { name: /^Language: |^Язык: / }));
  fireEvent.click(await screen.findByRole("menuitem", { name }));
}

function LocaleRenderRecorder({
  onCommittedLocale,
  children,
}: {
  onCommittedLocale: (locale: Locale) => void;
  children: ReactNode;
}) {
  const { locale } = useI18n();
  useEffect(() => {
    onCommittedLocale(locale);
  }, [locale, onCommittedLocale]);
  return <>{children}</>;
}

function renderWithLocaleRecording(
  options: {
    initialLocale?: Locale;
    defaultLocale?: Locale;
    onUnauthenticated?: (returnTo: string) => void;
  } = {},
) {
  const committedLocales: Locale[] = [];
  const transitions: Locale[] = [];
  const recordLocale = (next: Locale) => {
    committedLocales.push(next);
    if (transitions[transitions.length - 1] !== next) {
      transitions.push(next);
    }
  };

  const history = createMemoryHistory({ initialEntries: ["/"] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({
    retry: false,
    onUnauthenticated: options.onUnauthenticated,
  });

  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale={options.initialLocale} defaultLocale={options.defaultLocale}>
        <LocaleRenderRecorder onCommittedLocale={recordLocale}>
          <RouterProvider router={router} />
        </LocaleRenderRecorder>
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { ...result, queryClient, router, committedLocales, transitions };
}

describe("language switch without flicker (#56)", () => {
  it.each([
    "logout",
    "logout with queued save",
    "new user",
    "new user with an expired old request",
  ])("does not let an old language save affect %s", async (scenario) => {
    const oldUser = createMeResponse({ locale: "en", role: "admin" });
    const newUser = createMeResponse({
      person: { ...oldUser.person, id: oldUser.person.id + 1 },
      locale: "en",
      role: "user",
      owns: [],
    });
    let signedOut = false;
    let signedInAgain = false;
    let patchCount = 0;
    let releasePatch!: () => void;
    const patchGate = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    mockServer.use(
      http.get("*/api/me", () => {
        if (signedOut && !signedInAgain) {
          return HttpResponse.json(
            { code: "unauthenticated", message: "Signed out" },
            { status: 401 },
          );
        }
        return HttpResponse.json(signedInAgain ? newUser : oldUser);
      }),
      http.post("*/api/auth/sign-out", () => {
        signedOut = true;
        return HttpResponse.json({});
      }),
      http.patch("*/api/me", async () => {
        patchCount += 1;
        await patchGate;
        if (scenario === "new user with an expired old request") {
          return HttpResponse.json(
            { code: "unauthenticated", message: "Expired" },
            { status: 401 },
          );
        }
        return HttpResponse.json({ ...oldUser, locale: "ru" });
      }),
    );

    const { queryClient, router } = renderWithLocaleRecording({ initialLocale: "en" });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
    const sidebar = nav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");
    await chooseLanguage(sidebar, RUSSIAN);
    await waitFor(() => expect(patchCount).toBe(1));
    if (scenario === "logout with queued save") {
      await chooseLanguage(sidebar, ENGLISH);
    }
    fireEvent.click(screen.getByRole("button", { name: /Account menu|Меню профиля/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Sign out|Выйти/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));

    const loggedOut = scenario.startsWith("logout");
    if (!loggedOut) {
      signedInAgain = true;
      await router.navigate({ to: "/" });
      await waitFor(() => expect(queryClient.getQueryData(["me"])).toEqual(newUser));
      await waitFor(() => expect(document.documentElement.lang).toBe("en"));
    }

    releasePatch();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(patchCount).toBe(1);
    expect(queryClient.getQueryData(["me"])).toEqual(loggedOut ? undefined : newUser);
    expect(document.documentElement.lang).toBe(scenario === "logout" ? "ru" : "en");
    expect(router.state.location.pathname).toBe(loggedOut ? "/login" : "/");
  });
  it("keeps a new user's save independent when the profile changes in the mounted shell", async () => {
    const oldUser = createMeResponse({ locale: "en" });
    const newUser = createMeResponse({
      person: { ...oldUser.person, id: oldUser.person.id + 1 },
      locale: "en",
      role: "user",
      owns: [],
    });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let patchCount = 0;
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(oldUser)),
      http.patch("*/api/me", async () => {
        patchCount += 1;
        if (patchCount === 1) {
          await oldGate;
          return HttpResponse.json(
            { code: "unauthenticated", message: "Expired" },
            { status: 401 },
          );
        }
        return HttpResponse.json({ ...newUser, locale: "ru" });
      }),
    );
    const { queryClient } = renderWithLocaleRecording({ initialLocale: "en" });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
    const sidebar = nav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");
    await chooseLanguage(sidebar, RUSSIAN);
    await waitFor(() => expect(patchCount).toBe(1));
    queryClient.setQueryData(["me"], newUser);
    await waitFor(() => expect(document.documentElement.lang).toBe("en"));
    await chooseLanguage(sidebar, RUSSIAN);
    await waitFor(() => expect(patchCount).toBe(2));
    await waitFor(() =>
      expect(queryClient.getQueryData(["me"])).toEqual({ ...newUser, locale: "ru" }),
    );
    releaseOld();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(queryClient.getQueryData(["me"])).toEqual({ ...newUser, locale: "ru" });
    expect(document.documentElement.lang).toBe("ru");
  });
  it("keeps selection if a refetch starts during PATCH and resolves afterwards", async () => {
    let savedLocale: Locale = "en";
    let releasePatch!: () => void;
    let releaseGet!: () => void;
    let patchStarted = false;
    let getCount = 0;
    const patchGate = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    mockServer.use(
      http.get("*/api/me", async () => {
        getCount += 1;
        if (getCount === 2) {
          await getGate;
          return HttpResponse.json(createMeResponse({ locale: "en", adminCount: 3 }));
        }
        return HttpResponse.json(createMeResponse({ locale: savedLocale }));
      }),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale };
        patchStarted = true;
        await patchGate;
        savedLocale = body.locale;
        return HttpResponse.json(createMeResponse({ locale: savedLocale }));
      }),
    );
    const { queryClient, transitions } = renderWithLocaleRecording({ initialLocale: "en" });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
    const sidebar = nav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");
    await chooseLanguage(sidebar, RUSSIAN);
    await waitFor(() => expect(patchStarted).toBe(true));
    void queryClient.invalidateQueries({ queryKey: ["me"] });
    await waitFor(() => expect(getCount).toBe(2));
    releasePatch();
    await waitFor(() => expect(savedLocale).toBe("ru"));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    releaseGet();
    await waitFor(() =>
      expect(queryClient.getQueryData(["me"])).toEqual(
        createMeResponse({ locale: "ru", adminCount: 3 }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(getCount).toBe(2);
    expect(transitions).toEqual(["en", "ru"]);
  });

  it("keeps latest selection on the server when PATCH responses could finish in reverse order", async () => {
    let savedLocale: Locale = "en";
    let releaseFirst!: () => void;
    let patchCount = 0;
    let completed = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ locale: savedLocale }))),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale };
        patchCount += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (patchCount === 1) await firstGate;
        savedLocale = body.locale;
        completed += 1;
        inFlight -= 1;
        return HttpResponse.json(createMeResponse({ locale: savedLocale }));
      }),
    );
    const { queryClient, transitions } = renderWithLocaleRecording({ initialLocale: "en" });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
    const sidebar = nav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");
    await chooseLanguage(sidebar, RUSSIAN);
    await waitFor(() => expect(patchCount).toBe(1));
    await chooseLanguage(sidebar, ENGLISH);
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseFirst();
    await waitFor(() => expect(patchCount).toBe(2));
    await waitFor(() => expect(completed).toBe(2));
    await waitFor(() => expect(savedLocale).toBe("en"));
    await queryClient.invalidateQueries({ queryKey: ["me"] });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(maxInFlight).toBe(1);
    expect(savedLocale).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(transitions).toEqual(["en", "ru", "en"]);
  });
  it("switches EN -> RU in a single transition without rolling back while PATCH /api/me is pending", async () => {
    let savedLocale: Locale = "en";
    let resolvePatch!: () => void;
    const patchDone = new Promise<void>((resolve) => {
      resolvePatch = resolve;
    });

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ locale: savedLocale }))),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale };
        await patchDone;
        savedLocale = body.locale;
        return HttpResponse.json(createMeResponse({ locale: savedLocale }));
      }),
    );

    const { transitions } = renderWithLocaleRecording({ initialLocale: "en" });

    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => {
      expect(within(nav).getByText("My access")).toBeDefined();
    });
    expect(transitions).toEqual(["en"]);

    const langChanges: string[] = [];
    const observer = new MutationObserver(() => {
      langChanges.push(document.documentElement.lang);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["lang"],
    });

    await chooseLanguage(document.body, RUSSIAN);

    try {
      // While PATCH /api/me is still pending, locale must already be "ru" and stay "ru".
      await waitFor(() => {
        expect(within(nav).getByText("Мои доступы")).toBeDefined();
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(document.documentElement.lang).toBe("ru");
      expect(transitions).toEqual(["en", "ru"]);
    } finally {
      resolvePatch();
    }

    await waitFor(() => {
      expect(savedLocale).toBe("ru");
      expect(
        screen.getAllByRole("button", { name: "Язык: русский" }).length,
      ).toBeGreaterThanOrEqual(1);
    });

    observer.disconnect();
    expect(transitions).toEqual(["en", "ru"]);
    expect(langChanges).toEqual(["ru"]);
  });

  it("ignores stale GET /api/me refetch that resolves after an optimistic language switch", async () => {
    let savedLocale: Locale = "en";
    let releaseStaleGet!: () => void;
    let getCount = 0;

    mockServer.use(
      http.get("*/api/me", async () => {
        getCount += 1;
        if (getCount === 2) {
          await new Promise<void>((resolve) => {
            releaseStaleGet = resolve;
          });
          return HttpResponse.json(createMeResponse({ locale: "en" }));
        }
        return HttpResponse.json(createMeResponse({ locale: savedLocale }));
      }),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale };
        savedLocale = body.locale;
        return HttpResponse.json(createMeResponse({ locale: savedLocale }));
      }),
    );

    const { queryClient, transitions } = renderWithLocaleRecording({ initialLocale: "en" });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => {
      expect(within(nav).getByText("My access")).toBeDefined();
    });

    // Start a background /api/me refetch before clicking language toggle
    void queryClient.invalidateQueries({ queryKey: ["me"] });
    await waitFor(() => {
      expect(getCount).toBe(2);
    });

    await chooseLanguage(document.body, RUSSIAN);

    await waitFor(() => {
      expect(savedLocale).toBe("ru");
      expect(within(nav).getByText("Мои доступы")).toBeDefined();
    });

    releaseStaleGet();
    await new Promise((r) => setTimeout(r, 30));

    expect(transitions).toEqual(["en", "ru"]);
    expect(within(nav).getByText("Мои доступы")).toBeDefined();
  });

  it("keeps the chosen locale after a failed save and retries the latest choice", async () => {
    let failing = true;
    const patches: Locale[] = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ locale: "en" }))),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale };
        patches.push(body.locale);
        return failing
          ? HttpResponse.json({ code: "internal", message: "Failed" }, { status: 500 })
          : HttpResponse.json(createMeResponse({ locale: body.locale }));
      }),
    );

    const { transitions } = renderWithLocaleRecording({ initialLocale: "en" });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
    const sidebar = nav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");

    await chooseLanguage(sidebar, RUSSIAN);
    expect(await within(sidebar).findByText("Не сохранено в профиле")).toBeDefined();
    expect(document.documentElement.lang).toBe("ru");
    expect(within(nav).getByText("Мои доступы")).toBeDefined();

    await chooseLanguage(sidebar, ENGLISH);
    await waitFor(() => expect(patches).toEqual(["ru", "en"]));
    expect(await within(sidebar).findByText("Not saved to your profile")).toBeDefined();
    expect(document.documentElement.lang).toBe("en");

    failing = false;
    fireEvent.click(within(sidebar).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(within(sidebar).queryByText("Not saved to your profile")).toBeNull(),
    );
    expect(patches).toEqual(["ru", "en", "en"]);
    expect(document.documentElement.lang).toBe("en");
    expect(transitions).toEqual(["en", "ru", "en"]);
  });

  it("persists chosen locale in localStorage across reload so initial render matches without flash", async () => {
    let savedLocale: Locale = "en";
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ locale: savedLocale }))),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale };
        savedLocale = body.locale;
        return HttpResponse.json(createMeResponse({ locale: savedLocale }));
      }),
    );

    renderWithLocaleRecording({ initialLocale: "en" });
    const nav1 = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => {
      expect(within(nav1).getByText("My access")).toBeDefined();
    });

    await chooseLanguage(document.body, RUSSIAN);

    await waitFor(() => {
      expect(savedLocale).toBe("ru");
      expect(within(nav1).getByText("Мои доступы")).toBeDefined();
    });

    cleanup();

    // Simulate reload with defaultLocale="en" (e.g. English browser) while user saved "ru".
    const second = renderWithLocaleRecording({ defaultLocale: "en" });
    const nav2 = await screen.findByRole("navigation", { name: "Основная навигация" });
    await waitFor(() => {
      expect(within(nav2).getByText("Мои доступы")).toBeDefined();
    });
    expect(second.transitions).toEqual(["ru"]);
  });

  it("does not repopulate the profile after sign-out when an old language save finishes", async () => {
    const admin = createMeResponse({ locale: "en", role: "admin" });
    let signedOut = false;
    let getCount = 0;
    let patchStarted = false;
    let releasePatch!: () => void;
    const patchGate = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    const unauthenticated: string[] = [];
    mockServer.use(
      http.get("*/api/me", () => {
        getCount += 1;
        return signedOut
          ? HttpResponse.json({ code: "unauthenticated", message: "Signed out" }, { status: 401 })
          : HttpResponse.json(admin);
      }),
      http.post("*/api/auth/sign-out", () => {
        signedOut = true;
        return HttpResponse.json({});
      }),
      http.patch("*/api/me", async () => {
        patchStarted = true;
        await patchGate;
        return HttpResponse.json({ ...admin, locale: "ru" });
      }),
    );

    const { container, queryClient, router } = renderWithLocaleRecording({
      initialLocale: "en",
      onUnauthenticated: (returnTo) => unauthenticated.push(returnTo),
    });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("Users and roles")).toBeDefined());
    const sidebar = nav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");
    await chooseLanguage(sidebar, RUSSIAN);
    await waitFor(() => expect(patchStarted).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: /Account menu|Меню профиля/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Sign out|Выйти/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));

    releasePatch();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(queryClient.getQueryData(["me"])).toBeUndefined();

    const getsBeforeReturn = getCount;
    await router.navigate({ to: "/" });
    await waitFor(() => expect(unauthenticated).toHaveLength(1));
    expect(getCount).toBe(getsBeforeReturn + 1);
    expect(container.querySelector('a[href="/admin/users"]')).toBeNull();
    expect(queryClient.getQueryData(["me"])).toBeUndefined();
  });

  it("loads the profile after a language click made before it and then saves the choice", async () => {
    let releaseGet!: () => void;
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    let getCount = 0;
    const patches: Locale[] = [];
    mockServer.use(
      http.get("*/api/me", async () => {
        getCount += 1;
        if (getCount === 1) await getGate;
        return HttpResponse.json(createMeResponse({ locale: "en" }));
      }),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale };
        patches.push(body.locale);
        return HttpResponse.json(createMeResponse({ locale: body.locale }));
      }),
    );

    const { queryClient, transitions } = renderWithLocaleRecording({ initialLocale: "en" });
    await waitFor(() => expect(getCount).toBe(1));
    const loadingNav = await screen.findByRole("navigation", { name: "Primary navigation" });
    const sidebar = loadingNav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");
    await chooseLanguage(sidebar, RUSSIAN);
    await waitFor(() => expect(document.documentElement.lang).toBe("ru"));
    expect(patches).toEqual([]);

    releaseGet();
    await waitFor(() => expect(queryClient.getQueryData(["me"])).toBeDefined());
    const nav = await screen.findByRole("navigation", { name: "Основная навигация" });
    await waitFor(() => expect(within(nav).getByText("Мои доступы")).toBeDefined());
    expect(screen.getByRole("button", { name: "Меню профиля" })).toBeDefined();
    await waitFor(() => expect(patches).toEqual(["ru"]));
    expect(queryClient.getQueryData(["me"])).toEqual(createMeResponse({ locale: "ru" }));
    expect(getCount).toBe(1);
    expect(transitions).toEqual(["en", "ru"]);
  });

  it("does not send a queued save of an unmounted shell in the next session", async () => {
    const oldUser = createMeResponse({ locale: "en" });
    const newUser = createMeResponse({
      person: { ...oldUser.person, id: oldUser.person.id + 1 },
      locale: "ru",
    });
    let user = oldUser;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const writes: string[] = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(user)),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale };
        writes.push(`${user.person.id}:${body.locale}`);
        if (writes.length === 1) await firstGate;
        return HttpResponse.json({ ...user, locale: body.locale });
      }),
    );
    const { router, queryClient } = renderWithLocaleRecording({ initialLocale: "en" });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
    const sidebar = nav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");
    await chooseLanguage(sidebar, RUSSIAN);
    await waitFor(() => expect(writes).toHaveLength(1));
    await chooseLanguage(sidebar, ENGLISH);
    await router.navigate({ to: "/login" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    queryClient.removeQueries({ queryKey: ["me"] });
    user = newUser;
    await router.navigate({ to: "/" });
    await waitFor(() => expect(queryClient.getQueryData(["me"])).toEqual(newUser));

    releaseFirst();
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toEqual([`${oldUser.person.id}:ru`]);
  });

  it("does not send a save paused offline once another user's profile has arrived", async () => {
    const oldUser = createMeResponse({ locale: "en" });
    const newUser = createMeResponse({
      person: { ...oldUser.person, id: oldUser.person.id + 1 },
      locale: "en",
    });
    let user = oldUser;
    const writes: string[] = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(user)),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale };
        writes.push(`${user.person.id}:${body.locale}`);
        return HttpResponse.json({ ...user, locale: body.locale });
      }),
    );
    const { queryClient } = renderWithLocaleRecording({ initialLocale: "en" });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
    const sidebar = nav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");
    try {
      onlineManager.setOnline(false);
      await chooseLanguage(sidebar, RUSSIAN);
      await waitFor(() => expect(document.documentElement.lang).toBe("ru"));
      await waitFor(() =>
        expect(queryClient.getMutationCache().getAll()[0]?.state.isPaused).toBe(true),
      );
      user = newUser;
      queryClient.setQueryData(["me"], newUser);
      await waitFor(() => expect(document.documentElement.lang).toBe("en"));

      onlineManager.setOnline(true);
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(writes).toEqual([]);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("does not save a choice to another user's profile when the session changed before that profile arrived", async () => {
    const oldUser = createMeResponse({ locale: "en" });
    const newUser = createMeResponse({
      person: { ...oldUser.person, id: oldUser.person.id + 1 },
      locale: "en",
    });
    let user = oldUser;
    const writes: string[] = [];
    const refused: string[] = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(user)),
      http.patch("*/api/me", async ({ request }) => {
        const body = (await request.json()) as { locale: Locale; expectedPersonId?: number };
        if (body.expectedPersonId !== undefined && body.expectedPersonId !== user.person.id) {
          refused.push(`${body.expectedPersonId}:${body.locale}`);
          return HttpResponse.json(
            {
              code: "conflict",
              message: "The session belongs to another user",
              details: { reason: "session_user_changed" },
            },
            { status: 409 },
          );
        }
        writes.push(`${user.person.id}:${body.locale}`);
        return HttpResponse.json({ ...user, locale: body.locale });
      }),
    );
    const { queryClient } = renderWithLocaleRecording({ initialLocale: "en" });
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
    const sidebar = nav.closest("aside");
    if (!sidebar) throw new Error("Missing sidebar");
    try {
      onlineManager.setOnline(false);
      await chooseLanguage(sidebar, RUSSIAN);
      await waitFor(() => expect(document.documentElement.lang).toBe("ru"));
      await waitFor(() =>
        expect(queryClient.getMutationCache().getAll()[0]?.state.isPaused).toBe(true),
      );
      // Another tab signs in as a different user; this tab has not fetched that profile yet.
      user = newUser;

      onlineManager.setOnline(true);
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(writes).toEqual([]);
      expect(refused).toEqual([`${oldUser.person.id}:ru`]);
      expect(
        screen.queryAllByRole("button", { name: translate("ru", "shell.localeSaveRetry") }),
      ).toEqual([]);
    } finally {
      onlineManager.setOnline(true);
    }
  });
});
