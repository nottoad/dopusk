import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createSanitizer } from "@dopusk/config";
import { keycloakSetup } from "../src/keycloak-setup/command";
import {
  ADMIN_PASSWORD_ENV,
  ADMIN_USER_ENV,
  BASE_URL_ENV,
  CLIENT_ID_ENV,
  CLIENT_SECRET_ENV,
  sensitiveValues,
} from "../src/keycloak-setup/config";
import { type FetchLike, readOnlyFetch } from "../src/keycloak-setup/keycloak-http";

const PASSWORD = "test-admin-password-value";
const CLIENT_SECRET = "test-setup-client-secret-value";
const BASE_URL = "http://keycloak.example.invalid:8080";
const TOKEN_PATH = "/protocol/openid-connect/token";
const ENV = {
  [BASE_URL_ENV]: BASE_URL,
  [ADMIN_USER_ENV]: "setup-admin",
  [ADMIN_PASSWORD_ENV]: PASSWORD,
};
const CLIENT_ENV = {
  [BASE_URL_ENV]: BASE_URL,
  [CLIENT_ID_ENV]: "setup-client",
  [CLIENT_SECRET_ENV]: CLIENT_SECRET,
};
const YAML = `
realm: dopusk
serviceClientId: dopusk-service
protectedUsernames: [dopusk-admin, break-glass]
forbiddenRealmRoles: []
`;

function recorder(): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      return new Response("{}", { status: 500 });
    },
  };
}

// Every call that reaches inner, as "<METHOD> <path>"; a token request adds its form.
function recording(inner: FetchLike): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      const { pathname } = new URL(url);
      const form = pathname.endsWith(TOKEN_PATH) ? ` ${String(init?.body)}` : "";
      calls.push(`${init?.method ?? "GET"} ${pathname}${form}`);
      return inner(url, init);
    },
  };
}

const MISSING_ID = "00000000-0000-0000-0000-000000000000";
const OLD_USER_SCOPES = ["view", "manage", "manage-group-membership"];

// A realm the recipe was applied to, answering the calls of --protect-only and of its probes.
function recipeRealm(options: {
  usersAllowScopes: readonly string[];
  mayMapRoles: boolean;
}): FetchLike {
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
  const answer = (status: number) => new Response(null, { status });
  const clients = [
    { id: "svc", clientId: "dopusk-service" },
    { id: "rm", clientId: "realm-management" },
    { id: "ap", clientId: "admin-permissions" },
  ];
  const users = [
    { id: "u-admin", username: "dopusk-admin" },
    { id: "u-glass", username: "break-glass" },
  ];
  const groups: { id: string; name: string }[] = [];
  const permissions = [
    {
      id: "p-protected",
      name: "dopusk-users-deny-protected",
      resources: users.map((user) => user.id),
      scopes: ["manage", "reset-password", "map-roles", "impersonate", "delegate"],
    },
    {
      id: "p-allow",
      name: "dopusk-users-allow",
      resources: ["Users"],
      scopes: options.usersAllowScopes,
    },
  ];

  const asService = (method: string, path: string, body: string) => {
    if (method === "POST" && path === "/groups") {
      groups.push({ id: "probe-group", ...(JSON.parse(body) as { name: string }) });
      return answer(201);
    }
    if (method === "POST" && path === "/users") {
      users.push({ id: "probe-user", ...(JSON.parse(body) as { username: string }) });
      return answer(201);
    }
    if (method === "DELETE" && (path === "/users/probe-user" || path === "/groups/probe-group")) {
      return answer(204);
    }
    if (path === "/users/probe-user/groups/probe-group") return answer(204);
    const [, id, rest = ""] = /^\/users\/([^/]+)(.*)$/.exec(path) ?? [];
    if (!id) return answer(403);
    if (method === "GET") return json({});
    if (rest === `/groups/${MISSING_ID}`) return answer(404);
    if (id !== "probe-user") return answer(403);
    if (rest.startsWith("/role-mappings")) {
      return answer(options.mayMapRoles && body === "[]" ? 204 : 403);
    }
    return answer(method === "DELETE" ? 404 : 400);
  };

  const asAdmin = (path: string, query: URLSearchParams) => {
    if (path === "") return json({ registrationAllowed: false });
    if (path === "/clients") {
      const wanted = query.get("clientId");
      return json(clients.filter((client) => !wanted || client.clientId === wanted));
    }
    if (path === "/clients/svc/service-account-user") return json({ id: "u-svc" });
    if (path === "/clients/svc/client-secret") return json({ value: "fixture-client-secret" });
    if (path === "/clients/rm/roles") return json([{ id: "rm-view-realm", name: "view-realm" }]);
    if (path === "/users") {
      return json(users.filter((user) => user.username === query.get("username")));
    }
    if (path === "/groups") {
      return json(groups.filter((group) => group.name === query.get("search")));
    }
    const [, authz] = /^\/clients\/ap\/authz\/resource-server\/(.*)$/.exec(path) ?? [];
    if (authz === "permission") {
      return json(
        permissions
          .filter((permission) => permission.name === query.get("name"))
          .map(({ id, name }) => ({
            id,
            name,
            resourceType: "Users",
            decisionStrategy: "UNANIMOUS",
          })),
      );
    }
    if (authz === "policy") return json([{ id: "pol-deny", name: "dopusk-deny-service-account" }]);
    if (authz === "policy/user/pol-deny") {
      return json({ id: "pol-deny", logic: "NEGATIVE", users: ["u-svc"] });
    }
    const [, permissionId, part] = /^policy\/([^/]+)\/(\w+)$/.exec(authz ?? "") ?? [];
    const permission = permissions.find((entry) => entry.id === permissionId);
    if (permission) {
      const names =
        part === "resources"
          ? permission.resources
          : part === "scopes"
            ? permission.scopes
            : ["dopusk-deny-service-account"];
      return json(names.map((name) => ({ name })));
    }
    return json([]);
  };

  return async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith(TOKEN_PATH)) {
      return json({ access_token: pathname.includes("/realms/master/") ? "admin" : "service" });
    }
    const path = pathname.replace("/admin/realms/dopusk", "");
    return new Headers(init?.headers).get("authorization") === "Bearer service"
      ? asService(init?.method ?? "GET", path, String(init?.body ?? ""))
      : asAdmin(path, searchParams);
  };
}

async function refusal(yaml: string, env: Record<string, string | undefined> = ENV) {
  const double = recorder();
  const outcome = await keycloakSetup([], env, { yaml, fetch: double.fetch });
  return { outcome, calls: double.calls };
}

describe("keycloak:setup refusals", () => {
  test.each(["master", "Master", " MASTER "])(
    "the %p realm is refused before any call",
    async (realm) => {
      const { outcome, calls } = await refusal(
        YAML.replace("dopusk\n", `${JSON.stringify(realm)}\n`),
      );

      expect(outcome.exitCode).toBe(2);
      expect(outcome.lines.join("\n")).toContain("master realm");
      expect(calls).toEqual([]);
    },
  );

  test("an empty list of protected accounts is refused before any call", async () => {
    const { outcome, calls } = await refusal(YAML.replace("[dopusk-admin, break-glass]", "[]"));

    expect(outcome.exitCode).toBe(2);
    expect(outcome.lines.join("\n")).toContain("protectedUsernames");
    expect(calls).toEqual([]);
  });

  test("a misspelled key is refused instead of silently ignored", async () => {
    const { outcome, calls } = await refusal(`${YAML}forbiddenRealmRole: [app-admin]\n`);

    expect(outcome.exitCode).toBe(2);
    expect(outcome.lines.join("\n")).toContain("forbiddenRealmRole");
    expect(calls).toEqual([]);
  });

  test("an unknown flag prints the usage and calls nothing", async () => {
    const double = recorder();

    const outcome = await keycloakSetup(["--force"], ENV, { yaml: YAML, fetch: double.fetch });

    expect(outcome.exitCode).toBe(2);
    expect(outcome.lines.join("\n")).toContain("Usage");
    expect(double.calls).toEqual([]);
  });
});

describe("keycloak:setup sign-in", () => {
  const master = (form: string) => `POST /realms/master${TOKEN_PATH} ${form}`;
  const asPassword = master(
    `grant_type=password&client_id=admin-cli&username=setup-admin&password=${PASSWORD}`,
  );
  const asClient = master(
    `grant_type=client_credentials&client_id=setup-client&client_secret=${CLIENT_SECRET}`,
  );
  const asService = `POST /realms/dopusk${TOKEN_PATH} grant_type=client_credentials&client_id=dopusk-service&client_secret=fixture-client-secret`;

  const refusals: [string, Record<string, string>, string][] = [
    [
      "both ways to sign in",
      {
        [ADMIN_USER_ENV]: "setup-admin",
        [ADMIN_PASSWORD_ENV]: PASSWORD,
        [CLIENT_ID_ENV]: "setup-client",
        [CLIENT_SECRET_ENV]: CLIENT_SECRET,
      },
      "is set together with",
    ],
    [
      "a client with a leftover password",
      {
        [ADMIN_PASSWORD_ENV]: PASSWORD,
        [CLIENT_ID_ENV]: "setup-client",
        [CLIENT_SECRET_ENV]: CLIENT_SECRET,
      },
      "is set together with",
    ],
    [
      "a half of each way",
      { [ADMIN_USER_ENV]: "setup-admin", [CLIENT_SECRET_ENV]: CLIENT_SECRET },
      "is set together with",
    ],
    ["a client id without its secret", { [CLIENT_ID_ENV]: "setup-client" }, CLIENT_SECRET_ENV],
    ["a client secret without its id", { [CLIENT_SECRET_ENV]: CLIENT_SECRET }, CLIENT_ID_ENV],
    ["a password without its user", { [ADMIN_PASSWORD_ENV]: PASSWORD }, ADMIN_USER_ENV],
    ["a user without its password", { [ADMIN_USER_ENV]: "setup-admin" }, ADMIN_PASSWORD_ENV],
    [
      "no way to sign in",
      {},
      `set ${ADMIN_USER_ENV} with ${ADMIN_PASSWORD_ENV}, or ${CLIENT_ID_ENV} with ${CLIENT_SECRET_ENV}`,
    ],
  ];

  test.each(refusals)("%s is refused before any call", async (_, values, mentioned) => {
    const { outcome, calls } = await refusal(YAML, { [BASE_URL_ENV]: BASE_URL, ...values });
    const output = outcome.lines.join("\n");

    expect(outcome.exitCode).toBe(2);
    expect(output).toContain(mentioned);
    expect(output).not.toContain(PASSWORD);
    expect(output).not.toContain(CLIENT_SECRET);
    expect(calls).toEqual([]);
  });

  const ways: [string, Record<string, string>, string][] = [
    ["an administrator", ENV, asPassword],
    ["a client of the master realm", CLIENT_ENV, asClient],
  ];

  test.each(ways)(
    "signs in as %s, protects the accounts and verifies it",
    async (_, env, signIn) => {
      const realm = recording(
        recipeRealm({ usersAllowScopes: OLD_USER_SCOPES, mayMapRoles: false }),
      );

      const outcome = await keycloakSetup(["--protect-only"], env, {
        yaml: YAML,
        fetch: realm.fetch,
      });

      expect(outcome.exitCode).toBe(0);
      expect(outcome.lines.join("\n")).toContain(
        "Verified: the service client can do what dopusk needs",
      );
      expect(realm.calls.filter((call) => call.includes(TOKEN_PATH))).toEqual([signIn, asService]);
    },
  );

  test("a dry run signs the client in and sends nothing but reads", async () => {
    const realm = recording(recipeRealm({ usersAllowScopes: OLD_USER_SCOPES, mayMapRoles: false }));

    const outcome = await keycloakSetup(["--dry-run", "--protect-only"], CLIENT_ENV, {
      yaml: YAML,
      fetch: realm.fetch,
    });

    expect(outcome.exitCode).toBe(0);
    expect(realm.calls.filter((call) => !call.startsWith("GET "))).toEqual([asClient]);
  });
});

describe("keycloak:setup --protect-only", () => {
  test("passes on a realm without Users:map-roles and still requires it where it is granted", async () => {
    const kept = await keycloakSetup(["--protect-only"], ENV, {
      yaml: YAML,
      fetch: recipeRealm({ usersAllowScopes: OLD_USER_SCOPES, mayMapRoles: false }),
    });
    expect(kept.lines.join("\n")).toMatch(/pass +probe account: map roles +403/);
    expect(kept.exitCode).toBe(0);

    const broken = await keycloakSetup(["--protect-only"], ENV, {
      yaml: YAML,
      fetch: recipeRealm({
        usersAllowScopes: [...OLD_USER_SCOPES, "map-roles"],
        mayMapRoles: false,
      }),
    });
    expect(broken.lines.join("\n")).toMatch(
      /FAIL +probe account: map roles +expected 204, got 403/,
    );
    expect(broken.exitCode).toBe(3);
  });
});

describe("keycloak:setup output", () => {
  const secrets: [string, Record<string, string>, string][] = [
    ["password", ENV, PASSWORD],
    ["client secret", CLIENT_ENV, CLIENT_SECRET],
  ];

  test.each(secrets)("a failure carries neither the %s nor the address", async (_, env, secret) => {
    const leaking: FetchLike = async (url) => {
      throw new Error(`connect failed for ${url} with ${secret}`);
    };

    const outcome = await keycloakSetup([], env, { yaml: YAML, fetch: leaking });

    const output = outcome.lines.join("\n");
    expect(outcome.exitCode).toBe(1);
    expect(output).toContain("Failed");
    expect(output).not.toContain(secret);
    expect(output).not.toContain("example.invalid");
    // An unexpected error leaves through the entry point, redacted by these same values.
    expect(createSanitizer(sensitiveValues(env))(secret)).toBe("***");
  });
});

describe("readOnlyFetch", () => {
  test("rejects a write to the Admin API and lets reads and sign-in through", async () => {
    const double = recorder();
    const guarded = readOnlyFetch(double.fetch);
    const admin = "http://kc.example.invalid/admin/realms/dopusk";
    const token = "http://kc.example.invalid/realms/master/protocol/openid-connect/token";

    await guarded(`${admin}/users`);
    await guarded(token, { method: "POST" });
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      await expect(guarded(`${admin}/groups`, { method })).rejects.toThrow("must not write");
    }

    expect(double.calls).toEqual([`GET ${admin}/users`, `POST ${token}`]);
  });
});

describe("dopusk keycloak-setup", () => {
  test("runs the setup without the configuration of dopusk", () => {
    const cliMain = join(import.meta.dir, "../src/main.ts");
    const setupFile = "/nonexistent/keycloak-setup.yaml";

    const proc = Bun.spawnSync(
      [
        "/usr/bin/env",
        "-i",
        `DOPUSK_KC_SETUP_CONFIG=${setupFile}`,
        process.execPath,
        "run",
        cliMain,
        "keycloak-setup",
        "--dry-run",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );

    expect(proc.stdout.toString()).toContain(`Refused: cannot read the configuration ${setupFile}`);
    expect(proc.exitCode).toBe(2);
  });
});
