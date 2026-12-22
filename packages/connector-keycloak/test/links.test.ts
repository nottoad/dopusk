import { describe, expect, it } from "bun:test";
import { createKeycloakConnector } from "../src/index";

const serviceClientId = "dopusk-service";

function pageOf<T>(items: readonly T[], params: URLSearchParams): T[] {
  const first = Number(params.get("first") ?? "0");
  const max = Number(params.get("max") ?? String(items.length));
  return first >= items.length ? [] : items.slice(first, first + max);
}

function group(path: string, ...clients: string[]) {
  return {
    id: path,
    name: path.split("/").at(-1),
    path,
    clientRoles: Object.fromEntries(clients.map((client) => [client, ["reader"]])),
  };
}

type GroupFixture = ReturnType<typeof group> & { subGroups?: readonly GroupFixture[] };
type ClientFixture = { clientId: string } & Record<string, unknown>;

async function snapshot(groups: readonly GroupFixture[], clients: readonly ClientFixture[]) {
  const allClients = clients.some(({ clientId }) => clientId === serviceClientId)
    ? clients
    : [...clients, { clientId: serviceClientId }];
  const connector = createKeycloakConnector(
    {
      connection: { baseUrl: "https://id.example.com", realm: "test", clientId: serviceClientId },
      secrets: { clientSecret: "fixture" },
    },
    {
      fetch: async (input) => {
        const { pathname, searchParams } = new URL(String(input));
        if (pathname === "/realms/test/protocol/openid-connect/token") {
          return Response.json({ access_token: "fixture", expires_in: 300 });
        }
        const path = pathname.replace(/^\/admin\/realms\/test/, "");
        switch (path) {
          case "":
            return Response.json({});
          case "/groups":
            return Response.json(pageOf(groups, searchParams));
          case "/clients": {
            const clientId = searchParams.get("clientId");
            const listed = allClients
              .filter((client) => clientId === null || client.clientId === clientId)
              .map((client) => ({ ...client, id: client.clientId }));
            return Response.json(pageOf(listed, searchParams));
          }
          case `/clients/${serviceClientId}/service-account-user`:
            return Response.json({ id: "service-user", username: "service-user" });
          case "/roles":
          case "/users":
            return Response.json([]);
        }
        if (allClients.some(({ clientId }) => path === `/clients/${clientId}/roles`)) {
          return Response.json([]);
        }
        throw new Error(`Unexpected Keycloak endpoint: ${pathname}`);
      },
    },
  );
  const objects = await connector.listObjects();
  return new Map(
    objects
      .filter(({ kind }) => kind === "group")
      .map(({ externalId, attrs }) => [externalId, attrs]),
  );
}

describe("Keycloak snapshot links", () => {
  it("prefers Home URL, resolves it against the root prefix and omits unrelated client fields", async () => {
    const groups = await snapshot(
      [
        group("/absolute", "absolute", "relative", "root", "redirect"),
        group("/relative", "relative"),
        group("/root", "root"),
      ],
      [
        {
          clientId: "absolute",
          baseUrl: "HTTPS://TOOLS.EXAMPLE.COM/suite/dash",
          name: "Dashboard",
          secret: "client-metadata-sentinel",
        },
        { clientId: "relative", rootUrl: "https://tools.example.com/suite", baseUrl: "/dash" },
        { clientId: "root", rootUrl: "https://root.example.com", name: `\${client_root}` },
        { clientId: "redirect", redirectUris: ["https://redirect.example.com/callback"] },
      ],
    );
    expect(groups.get("/absolute")).toMatchObject({
      webUrl: "https://tools.example.com/suite/dash",
      webUrlFrom: { client: "absolute", field: "home" },
      webUrlLabel: "Dashboard",
    });
    expect(groups.get("/relative")).toMatchObject({
      webUrl: "https://tools.example.com/suite/dash",
      webUrlFrom: { client: "relative", field: "home" },
    });
    expect(groups.get("/root")).toMatchObject({
      webUrl: "https://root.example.com/",
      webUrlFrom: { client: "root", field: "root" },
      webUrlLabel: "root",
    });
    expect(JSON.stringify([...groups.values()]).includes("client-metadata-sentinel")).toBe(false);
  });

  it.each([
    ["https://tools.example.com/suite", "/", "https://tools.example.com/suite/"],
    ["https://tools.example.com/suite/", "/", "https://tools.example.com/suite/"],
    ["https://tools.example.com/suite", "/dash", "https://tools.example.com/suite/dash"],
    ["https://tools.example.com/suite/", "/dash", "https://tools.example.com/suite/dash"],
  ])(
    "joins Root URL %s and Home URL %s without duplicate slashes",
    async (rootUrl, baseUrl, expected) => {
      const groups = await snapshot(
        [group("/relative", "relative"), group("/combined", "absolute", "relative")],
        [
          { clientId: "relative", rootUrl, baseUrl },
          { clientId: "absolute", baseUrl: expected },
        ],
      );
      expect(groups.get("/relative")).toMatchObject({
        webUrl: expected,
        webUrlFrom: { client: "relative", field: "home" },
      });
      expect(groups.get("/combined")).toMatchObject({ webUrl: expected });
      expect(groups.get("/combined")).not.toHaveProperty("webUrlMissing");
    },
  );

  it("uses the nearest ancestor with client roles without changing the group's direct roles", async () => {
    const groups = await snapshot(
      [
        {
          ...group("/top", "outer"),
          subGroups: [
            {
              ...group("/top/child", "inner"),
              subGroups: [
                { ...group("/top/child/nested"), subGroups: [group("/top/child/nested/leaf")] },
              ],
            },
          ],
        },
        group("/unmapped"),
      ],
      [
        { clientId: "outer", baseUrl: "https://outer.example.com" },
        { clientId: "inner", baseUrl: "https://inner.example.com" },
      ],
    );
    expect(groups.get("/top/child/nested/leaf")).toMatchObject({
      clientRoles: [],
      webUrl: "https://inner.example.com/",
      webUrlFrom: { client: "inner", field: "home" },
    });
    expect(groups.get("/unmapped")).toMatchObject({ webUrlMissing: "no_client" });
  });

  it("excludes built-in, service, disabled, bearer-only and non-browser clients", async () => {
    const clients = [
      { clientId: "account-console" },
      { clientId: serviceClientId },
      { clientId: "disabled", enabled: false },
      { clientId: "bearer", bearerOnly: true },
      {
        clientId: "headless",
        protocol: "openid-connect",
        standardFlowEnabled: false,
        implicitFlowEnabled: false,
      },
    ];
    const groups = await snapshot(
      [group("/apps", ...clients.map(({ clientId }) => clientId)), group("/saml", "saml")],
      [
        ...clients.map((client) => ({ ...client, baseUrl: "https://tools.example.com" })),
        {
          clientId: "saml",
          protocol: "saml",
          standardFlowEnabled: false,
          baseUrl: "https://saml.example.com",
        },
      ],
    );
    expect(groups.get("/apps")).toMatchObject({ webUrlMissing: "no_url" });
    expect(groups.get("/apps")).not.toHaveProperty("webUrl");
    expect(groups.get("/saml")).toMatchObject({ webUrl: "https://saml.example.com/" });
  });

  it("derives redirect candidates without callbacks, query strings or fragments", async () => {
    const groups = await snapshot(
      [group("/wildcard", "wildcard"), group("/exact", "exact")],
      [
        {
          clientId: "wildcard",
          redirectUris: [
            "http://tools.example.com/grafana/*",
            "https://tools.example.com/grafana/*",
          ],
        },
        {
          clientId: "exact",
          redirectUris: ["https://tools.example.com/callback?state=test#login"],
        },
      ],
    );
    expect(groups.get("/wildcard")).toMatchObject({
      webUrl: "https://tools.example.com/grafana/",
      webUrlFrom: { client: "wildcard", field: "redirect" },
    });
    expect(groups.get("/exact")).toMatchObject({
      webUrl: "https://tools.example.com/",
      webUrlFrom: { client: "exact", field: "redirect" },
    });
  });

  it("rejects unsafe URLs for both Home URLs and redirects", async () => {
    const linkLocalAddress = [169, 254, 1, 1].join(".");
    const invalidUrls = [
      "javascript:alert(1)",
      "data:text/html,test",
      "java\tscript:alert(1)",
      "app://callback",
      " https://tools.example.com",
      "https://tools.example.com/a b",
      "https://tools.example.com\\ignored",
      "https://user:fixture@example.com/",
      `https://tools.example.com/\${value}`,
      "https://%2A.example.com/",
      "https://localhost./callback",
      "https://sub.localhost/callback",
      "http://127.1/callback",
      "http://0.0.0.0/callback",
      `https://${linkLocalAddress}/callback`,
      "https://[::1]/callback",
      "https://[fe9a::1]/callback",
      "https://[::ffff:127.0.0.1]/callback",
      `https://tools.example.com/${"a".repeat(2048)}`,
    ];
    const groups = await snapshot(
      [
        ...invalidUrls.map((_, index) => group(`/unsafe-${index}`, `unsafe-${index}`)),
        group("/unsafe-redirect", "unsafe-redirect"),
        group("/placeholder", "placeholder"),
        group("/relative", "relative"),
        group("/slashless", "slashless"),
        group("/slashless-trailing-root", "slashless-trailing-root"),
      ],
      [
        ...invalidUrls.map((baseUrl, index) => ({ clientId: `unsafe-${index}`, baseUrl })),
        {
          clientId: "unsafe-redirect",
          redirectUris: [
            ...invalidUrls,
            "*",
            "+",
            "-",
            "https://*.example.com/*",
            "https://tools.example.com:*/callback",
            "https://tools.example.com/*/callback",
          ],
        },
        {
          clientId: "placeholder",
          rootUrl: `\${authBaseUrl}`,
          baseUrl: "/dashboard",
          redirectUris: ["https://tools.example.com/callback"],
        },
        { clientId: "relative", baseUrl: "/dashboard" },
        { clientId: "slashless", rootUrl: "https://tools.example.com/suite", baseUrl: "dash" },
        {
          clientId: "slashless-trailing-root",
          rootUrl: "https://tools.example.com/suite/",
          baseUrl: "dash",
        },
      ],
    );
    for (const attrs of groups.values()) {
      expect(attrs.webUrlMissing).toBe("no_url");
      expect(attrs).not.toHaveProperty("webUrl");
      expect(attrs).not.toHaveProperty("webUrlCandidates");
    }
  });

  it("reports ambiguity at the highest populated level without selecting a link", async () => {
    const groups = await snapshot(
      [group("/home", "first", "second", "redirect"), group("/redirect", "redirect")],
      [
        { clientId: "first", baseUrl: "https://first.example.com" },
        { clientId: "second", baseUrl: "https://second.example.com" },
        {
          clientId: "redirect",
          redirectUris: ["https://alpha.example.com/callback", "https://beta.example.com/callback"],
        },
      ],
    );
    expect(groups.get("/home")).toMatchObject({
      webUrlMissing: "ambiguous",
      webUrlCandidates: [
        { url: "https://first.example.com/", client: "first" },
        { url: "https://second.example.com/", client: "second" },
      ],
    });
    expect(groups.get("/redirect")).toMatchObject({
      webUrlMissing: "ambiguous",
      webUrlCandidates: [
        { url: "https://alpha.example.com/", client: "redirect" },
        { url: "https://beta.example.com/", client: "redirect" },
      ],
    });
    for (const attrs of groups.values()) expect(attrs).not.toHaveProperty("webUrl");
  });
});
