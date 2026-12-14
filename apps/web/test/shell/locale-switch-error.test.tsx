import type { Locale } from "@dopusk/contract";
import { createMeResponse } from "@dopusk/contract/testing";
import { translate } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";

type Catalog = `${Locale}.${"core" | "rest"}`;

const held = new Set<Catalog>();
const catalogPath = (catalog: Catalog) => `../../../../packages/i18n/src/catalog/${catalog}`;

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  for (const catalog of held) vi.doUnmock(catalogPath(catalog));
  held.clear();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

/** The download of `catalog` waits until the returned function says whether it succeeds. */
function holdCatalog(catalog: Catalog): (arrives: boolean) => void {
  let release!: (arrives: boolean) => void;
  const gate = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  held.add(catalog);
  vi.doMock(catalogPath(catalog), async (importOriginal) => {
    if (!(await gate)) throw new Error("offline");
    return importOriginal();
  });
  return release;
}

function mockProfile() {
  const patches: (Locale | undefined)[] = [];
  const me = createMeResponse({ role: "user", owns: [], locale: "en" });
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(me)),
    http.patch("*/api/me", async ({ request }) => {
      const body = (await request.json()) as { locale?: Locale };
      patches.push(body.locale);
      return HttpResponse.json({ ...me, ...body });
    }),
  );
  return { me, patches };
}

/** A fresh module graph, so only the English core catalog is here, as after a first visit. */
async function renderApp(path = "/") {
  vi.resetModules();
  const { loadLocale } = await import("@dopusk/i18n/client");
  const { I18nProvider } = await import("../../src/lib/i18n");
  const { createQueryClient } = await import("../../src/lib/query");
  const { routeTree } = await import("../../src/routeTree.gen");
  await loadLocale("en");

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { router };
}

async function sidebar() {
  const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
  await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
  const aside = nav.closest("aside");
  if (!aside) throw new Error("Missing sidebar");
  return { nav, aside };
}

async function chooseLanguage(aside: HTMLElement, locale: Locale) {
  fireEvent.click(aside.querySelector<HTMLElement>(".side-foot-btn") as HTMLElement);
  fireEvent.click(
    await screen.findByRole("menuitem", { name: translate(locale, `shell.language.${locale}`) }),
  );
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("a language switch whose catalog does not arrive", () => {
  it("keeps the current language, reports it and switches once the download works", async () => {
    const { patches } = mockProfile();
    holdCatalog("ja.core")(false);
    await renderApp();
    const { nav, aside } = await sidebar();

    await chooseLanguage(aside, "ja");

    expect((await screen.findAllByText("Couldn’t load data")).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "Reload" }).length).toBeGreaterThan(0);
    expect(document.documentElement.lang).toBe("en");
    expect(within(nav).getByText("My access")).toBeDefined();
    // "en" comes from the profile; the failed choice is neither stored nor saved.
    expect(window.localStorage.getItem("dopusk.locale")).toBe("en");
    expect(patches).toEqual([]);

    vi.doUnmock(catalogPath("ja.core"));
    await chooseLanguage(aside, "ja");

    await waitFor(() =>
      expect(within(nav).getByText(translate("ja", "nav.myAccess"))).toBeDefined(),
    );
    expect(document.documentElement.lang).toBe("ja");
    expect(window.localStorage.getItem("dopusk.locale")).toBe("ja");
    await waitFor(() => expect(patches).toEqual(["ja"]));
  });

  it("shows the last of two choices, even when the earlier one arrives later", async () => {
    const { patches } = mockProfile();
    const japanese = holdCatalog("ja.core");
    await renderApp();
    const { nav, aside } = await sidebar();

    await chooseLanguage(aside, "ja");
    expect(document.documentElement.lang).toBe("en");
    await chooseLanguage(aside, "zh");
    await waitFor(() => expect(document.documentElement.lang).toBe("zh-Hans"));

    japanese(true);
    await settle();

    expect(document.documentElement.lang).toBe("zh-Hans");
    expect(within(nav).getByText(translate("zh", "nav.myAccess"))).toBeDefined();
    expect(window.localStorage.getItem("dopusk.locale")).toBe("zh");
    expect(patches).toEqual(["zh"]);
  });

  it("keeps a choice still loading when the profile arrives with another language", async () => {
    const { me, patches } = mockProfile();
    let sendProfile!: () => void;
    const profile = new Promise<void>((resolve) => {
      sendProfile = resolve;
    });
    mockServer.use(
      http.get("*/api/me", async () => {
        await profile;
        return HttpResponse.json(me);
      }),
    );
    const japanese = holdCatalog("ja.core");
    await renderApp();
    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    const aside = nav.closest("aside") as HTMLElement;

    await chooseLanguage(aside, "ja");
    sendProfile();
    await waitFor(() => expect(within(nav).getByText("My access")).toBeDefined());
    japanese(true);

    await waitFor(() => expect(document.documentElement.lang).toBe("ja"));
    await waitFor(() => expect(patches).toEqual(["ja"]));
  });
});

describe("texts past the first screens", () => {
  it("shows a page only once its catalog is here", async () => {
    mockProfile();
    const rest = holdCatalog("en.rest");
    await renderApp("/access");
    await sidebar();
    await settle();

    expect(screen.queryByRole("heading", { name: translate("en", "myAccess.title") })).toBeNull();
    expect(document.body.textContent).not.toContain("myAccess.");

    rest(true);

    expect(
      await screen.findByRole("heading", { name: translate("en", "myAccess.title") }),
    ).toBeDefined();
    expect(document.body.textContent).not.toContain("myAccess.");
  });

  it("offers a reload instead of a page whose catalog did not arrive", async () => {
    mockProfile();
    holdCatalog("en.rest")(false);
    await renderApp("/access");
    await sidebar();

    expect(await screen.findByText("Couldn’t load the panel")).toBeDefined();
    expect(screen.getByRole("button", { name: "Reload" })).toBeDefined();
    expect(document.body.textContent).not.toContain("myAccess.");
  });

  it("tries again when another page is opened", async () => {
    mockProfile();
    holdCatalog("en.rest")(false);
    const { router } = await renderApp("/access");
    await sidebar();
    await screen.findByText("Couldn’t load the panel");

    // The network is back, but the catalog arrives after the new page has rendered.
    const rest = holdCatalog("en.rest");
    await router.navigate({ to: "/requests" });
    await settle();
    rest(true);

    expect(
      await screen.findByRole("heading", { name: translate("en", "requests.title") }),
    ).toBeDefined();
    expect(screen.queryByText("Couldn’t load the panel")).toBeNull();
  });

  it("opens a side panel only once its texts are here", async () => {
    mockProfile();
    const rest = holdCatalog("en.rest");
    await renderApp();
    await sidebar();

    fireEvent.click(await screen.findByRole("button", { name: "Account menu" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "My sessions" }));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();

    rest(true);

    expect(await screen.findByRole("dialog", { name: "My sessions" })).toBeDefined();
    expect(document.body.textContent).not.toMatch(/\b(sessions|settings|myAccess)\.[a-z]/);
  });
});
