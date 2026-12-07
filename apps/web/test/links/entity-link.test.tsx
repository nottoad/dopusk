import {
  createAdminUser,
  createDriftItem,
  createEffectiveSettings,
  createMeResponse,
  createPersonCard,
  createPersonHistoryEntry,
  createPersonSummary,
  createRequestListItem,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type EntityLinkViewer,
  PersonLink,
  RequestLink,
  ResourceLink,
  SystemLink,
} from "../../src/features/links";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";
import { effectiveSettingsQueryOptions } from "../../src/services";

const user = createMeResponse({ role: "user", owns: [] });
const owner = createMeResponse({ role: "user", owns: [10] });
const admin = createMeResponse({ role: "admin" });
const person = createSecondPersonSummary();
const resource = { id: 10, name: "Dashboard editor" };
const system = { code: "grafana", name: "Grafana" };
const publicSettings = { accessVisibility: "all", requestVisibility: "all" } as const;
const privateSettings = { accessVisibility: "admins", requestVisibility: "participants" } as const;

afterEach(cleanup);

function renderLinks(children: ReactNode, pathname = "/") {
  const root = createRootRoute({ component: () => children });
  const match = createRoute({ getParentRoute: () => root, path: "$" });
  const router = createRouter({
    routeTree: root.addChildren([match]),
    history: createMemoryHistory({ initialEntries: [pathname] }),
  });
  render(<RouterProvider router={router} />);
}

async function expectPlainLabel(label: string) {
  const entry = (await screen.findByText(label)).closest(".entity-link");
  expect(entry?.tagName).toBe("SPAN");
  expect(entry?.hasAttribute("href")).toBe(false);
  expect(entry?.hasAttribute("tabindex")).toBe(false);
}

describe("Entity links", () => {
  it("uses one named anchor for the person and their decorative avatar", async () => {
    renderLinks(
      <PersonLink
        person={person}
        viewer={{ me: user, settings: publicSettings }}
        avatarSize={24}
        showLogin
      />,
    );
    const link = await screen.findByRole("link", { name: person.fullName });
    expect(link.getAttribute("href")).toBe(`/people/${person.id}`);
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(link.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    const description = link.getAttribute("aria-describedby");
    expect(description && document.getElementById(description)?.textContent).toBe(person.login);
  });

  it.each([
    { settings: privateSettings },
    { settings: { ...publicSettings, requestVisibility: "participants" } },
    { settings: { ...publicSettings, accessVisibility: "owners_admins" } },
    {},
  ] satisfies Pick<EntityLinkViewer, "settings">[])(
    "keeps another person's name plain without both public settings (%j)",
    async (viewer) => {
      renderLinks(<PersonLink person={person} viewer={{ me: owner, ...viewer }} avatarSize={24} />);
      await expectPlainLabel(person.fullName);
      expect(screen.queryByRole("link")).toBeNull();
    },
  );

  it.each([admin, user])("allows an admin or the person themselves in private", async (me) => {
    const target = me.role === "admin" ? person : me.person;
    renderLinks(<PersonLink person={target} viewer={{ me, settings: privateSettings }} />);
    const link = await screen.findByRole("link", { name: target.fullName });
    expect(link.getAttribute("href")).toBe(`/people/${target.id}`);
  });

  it.each([
    { pathname: `/people/${person.id}/`, personId: person.id, resourceId: undefined },
    { pathname: "/catalog/10", resourceId: resource.id, personId: undefined },
  ])("keeps the current entity and unknown IDs plain ($pathname)", async (testCase) => {
    const viewer = { me: admin };
    renderLinks(
      <>
        <PersonLink person={{ ...person, id: testCase.personId }} viewer={viewer} rowLink />
        <ResourceLink resource={{ ...resource, id: testCase.resourceId }} viewer={viewer} />
      </>,
      testCase.pathname,
    );
    await expectPlainLabel(person.fullName);
    await expectPlainLabel(resource.name);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it.each([user, owner])(
    "keeps system and admin catalog destinations plain for a non-admin",
    async (me) => {
      renderLinks(
        <>
          <SystemLink system={system} viewer={{ me }} />
          <ResourceLink resource={resource} viewer={{ me }} admin />
        </>,
      );
      await expectPlainLabel(system.name);
      await expectPlainLabel(resource.name);
    },
  );

  it("links to system and admin catalog destinations for an admin", async () => {
    renderLinks(
      <>
        <SystemLink system={system} viewer={{ me: admin }} />
        <ResourceLink resource={resource} viewer={{ me: admin }} admin />
      </>,
    );
    expect((await screen.findByRole("link", { name: system.name })).getAttribute("href")).toBe(
      "/systems/grafana",
    );
    expect(screen.getByRole("link", { name: resource.name }).getAttribute("href")).toBe(
      "/admin/catalog/10",
    );
  });

  it("keeps a private request plain for a non-participant", async () => {
    renderLinks(
      <RequestLink id={214} label="#0214" viewer={{ me: user, settings: privateSettings }} />,
    );
    await expectPlainLabel("#0214");
  });

  it.each([
    { me: user, settings: publicSettings, isParticipant: false },
    { me: user, settings: privateSettings, isParticipant: true },
    { me: admin, settings: privateSettings, isParticipant: false },
  ])("links to a request when the viewer may read it", async ({ isParticipant, ...viewer }) => {
    renderLinks(
      <RequestLink id={214} label="#0214" viewer={viewer} isParticipant={isParticipant} />,
    );
    expect((await screen.findByRole("link", { name: "#0214" })).getAttribute("href")).toBe(
      "/requests/214",
    );
  });
});

describe("Entity links in tables and history", () => {
  beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
  afterEach(() => {
    mockServer.resetHandlers();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
  afterAll(() => mockServer.close());

  async function renderRoute(
    pathname: string,
    me = admin,
    settings: EntityLinkViewer["settings"] = publicSettings,
  ) {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json({ ...me, locale: "en" })),
      http.get("*/api/settings/effective", () =>
        HttpResponse.json(createEffectiveSettings(settings)),
      ),
    );
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [pathname] }),
      context: { productName: "dopusk" },
    });
    const queryClient = createQueryClient({ retry: false });
    await queryClient.fetchQuery(effectiveSettingsQueryOptions());
    render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ThemeProvider>
            <ToastProvider closeLabel="Close">
              <RouterProvider router={router} />
            </ToastProvider>
          </ThemeProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    return router;
  }

  it.each(["all", "admins"] as const)(
    "keeps the request row action separate from the person at access visibility %s",
    async (accessVisibility) => {
      const request = createRequestListItem({ author: user.person, beneficiary: person });
      mockServer.use(http.get("*/api/requests", () => HttpResponse.json({ items: [request] })));
      const router = await renderRoute("/requests?tab=sent", user, {
        accessVisibility,
        requestVisibility: "all",
      });

      const name = await screen.findByText(person.fullName);
      const row = name.closest("tr");
      const requestLink = row?.querySelector("a.row-link");
      expect(requestLink?.getAttribute("href")).toBe(`/requests/${request.id}`);

      const personLink = name.closest("a");
      if (accessVisibility === "admins") {
        expect(personLink).toBeNull();
        return;
      }

      expect(personLink?.getAttribute("href")).toBe(`/people/${person.id}`);
      expect(personLink?.classList.contains("row-link")).toBe(false);
      expect(personLink?.parentElement?.closest("a")).toBeNull();
      const avatar = personLink?.querySelector("svg");
      if (!avatar) throw new Error("Missing avatar inside the person link");
      fireEvent.click(avatar);
      await waitFor(() => expect(router.state.location.pathname).toBe(`/people/${person.id}`));
    },
  );

  it("links history participants without linking the actor to the current card", async () => {
    const card = createPersonCard();
    const selfActor = createPersonSummary({ id: card.person.id, fullName: "Jordan Lee" });
    const otherActor = createPersonSummary({ id: 42, fullName: "Sam Lee" });
    mockServer.use(
      http.get(`*/api/people/${card.person.id}`, () =>
        HttpResponse.json({
          ...card,
          history: [
            createPersonHistoryEntry({ actor: selfActor, approvedBy: [person] }),
            createPersonHistoryEntry({ id: 702, actor: otherActor, approvedBy: [] }),
          ],
        }),
      ),
    );
    await renderRoute(`/people/${card.person.id}?tab=history`, admin, privateSettings);

    expect((await screen.findByText(selfActor.fullName)).closest("a")).toBeNull();
    expect(screen.getByText(otherActor.fullName).closest("a")?.getAttribute("href")).toBe(
      `/people/${otherActor.id}`,
    );
    expect(screen.getByText(person.fullName).closest("a")?.getAttribute("href")).toBe(
      `/people/${person.id}`,
    );
  });

  it("links the person in drift only when the account is linked", async () => {
    const linked = createDriftItem({ person });
    const unlinked = {
      ...createDriftItem({
        id: 402,
        account: { id: 302, externalId: "external-302", login: "standalone" },
      }),
      person: null,
    };
    mockServer.use(http.get("*/api/drift", () => HttpResponse.json({ items: [linked, unlinked] })));
    await renderRoute("/drift", admin, privateSettings);

    const accountLabel = await screen.findByText("standalone");
    const accountCell = accountLabel.closest("td");
    if (!accountCell) throw new Error("Missing drift account cell");
    expect(within(accountCell).getByText("Unlinked account")).toBeTruthy();
    expect(within(accountCell).queryByRole("link")).toBeNull();
    expect(screen.getByText(person.fullName).closest("a")?.getAttribute("href")).toBe(
      `/people/${person.id}`,
    );
  });

  it("links the person in Users & Roles only when the user is linked", async () => {
    const linked = createAdminUser({ person });
    const unlinked = { ...createAdminUser({ id: "user-2", role: "user" }), person: null };
    mockServer.use(
      http.get("*/api/admin/users", () => HttpResponse.json({ items: [linked, unlinked] })),
    );
    await renderRoute("/admin/users", admin, privateSettings);

    expect((await screen.findByText("Not linked")).closest("a")).toBeNull();
    expect(screen.getByText(person.fullName).closest("a")?.getAttribute("href")).toBe(
      `/people/${person.id}`,
    );
  });
});
