import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CONTAINER_IMAGE,
  ConfigError,
  createClock,
  createOffsetFileClock,
  DB_APP_ROLE,
  DEFAULT_METRICS_PORT,
  ENV_PREFIX,
  formatConfigForPrint,
  getConfigSecretValues,
  getEffectiveSystemCeiling,
  isSecretKeyName,
  loadConfig,
  METRICS_PREFIX,
  PRODUCT_NAME,
  resolveNotifyChannel,
} from "../src/index";

const BASE_YAML = `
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
      system: keycloak
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
      clientId: dopusk-service
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      tokenEnv: GITLAB_ADMIN_TOKEN
`;

const tempDirs: string[] = [];

const GITHUB_PROVIDER_YAML = `
    - id: github
      name: GitHub
      type: github
      clientId: github-sign-in-client
      clientSecretEnv: DOPUSK_GITHUB_OAUTH_SECRET`;

const withGithubProvider = (yaml: string, extra = ""): string =>
  yaml.replace(
    "  identitySystem: keycloak",
    `${GITHUB_PROVIDER_YAML}${extra}\n  identitySystem: keycloak`,
  );

const GITHUB_SYSTEM_YAML = `
  - code: github
    name: GitHub
    type: github
    connection:
      org: example
    secrets:
      privateKeyEnv: DOPUSK_GITHUB_KEY
`;

function firstOidcProvider(config: ReturnType<typeof loadConfig>) {
  const provider = config.auth.providers[0];
  if (provider?.type !== "oidc") throw new Error("Expected the first provider to be OIDC");
  return provider;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dopusk-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("packages/config", () => {
  it("rejects system codes that are dot path segments after trimming", () => {
    for (const code of [".", "..", " . ", " .. "]) {
      const yaml = BASE_YAML.replace("code: gitlab", `code: ${JSON.stringify(code)}`);
      expect(() => loadConfig({}, { yaml })).toThrow('System code must not be "." or ".."');
    }
    for (const code of ["a.b", "..."]) {
      const yaml = BASE_YAML.replace("code: gitlab", `code: ${JSON.stringify(code)}`);
      expect(loadConfig({}, { yaml }).systems[1]?.code).toBe(code);
    }
  });

  it("defaults telemetry on and honors an explicit opt-out", () => {
    expect(loadConfig({}, { yaml: BASE_YAML }).telemetry?.enabled).toBe(true);
    expect(loadConfig({ DOPUSK_TELEMETRY: "off" }, { yaml: BASE_YAML }).telemetry?.enabled).toBe(
      false,
    );
    expect(
      loadConfig(
        { DOPUSK_TELEMETRY: "on" },
        { yaml: `${BASE_YAML}\ntelemetry: { enabled: false }` },
      ).telemetry?.enabled,
    ).toBe(false);
  });

  it("derives product, metrics, env, DB role, and image names from name.ts", () => {
    expect(PRODUCT_NAME).toBe("dopusk");
    expect(ENV_PREFIX).toBe("DOPUSK_");
    expect(METRICS_PREFIX).toBe("dopusk_");
    expect(DB_APP_ROLE).toBe("dopusk_app");
    expect(CONTAINER_IMAGE).toBe("ghcr.io/nottoad/dopusk");
  });

  it("validates config.example.yaml and deploy/compose/config.stand.yaml", () => {
    const examplePath = resolve(import.meta.dir, "../../../config.example.yaml");
    const cfg = loadConfig({ DOPUSK_CONFIG: examplePath });

    expect(cfg.app.baseUrl).toBe("https://dopusk.example.com");
    expect(cfg.systems.map((s) => s.code)).toEqual(["keycloak", "gitlab"]);
    expect(cfg.systems[0]?.reconcileCeiling).toBe("observe");

    const standPath = resolve(import.meta.dir, "../../../deploy/compose/config.stand.yaml");
    const standCfg = loadConfig({ DOPUSK_CONFIG: standPath });
    expect(standCfg.env).toBe("stand");
    expect(standCfg.systems.map((s) => s.code)).toEqual(["keycloak", "kubernetes"]);
  });

  it("applies defaults and rejects invalid values with field paths", () => {
    const valid = loadConfig({}, { yaml: BASE_YAML });
    expect(valid.env).toBe("production");
    expect(valid.auth.sessionLifetime).toBe(12 * 60 * 60 * 1000);
    expect(valid.auth.providers[0]?.id).toBe("keycloak");
    expect(firstOidcProvider(valid).hostedDomain).toBeUndefined();
    expect(valid.auth.providers[0]?.scopes).toEqual(["openid", "profile", "email"]);
    expect(valid.systems[1]?.reconcileCeiling).toBe("observe");
    expect(valid.observability.metricsPort).toBe(DEFAULT_METRICS_PORT);
    expect(valid.observability.otlpEndpoint).toBeUndefined();

    const withObs = loadConfig(
      {
        DOPUSK_OTLP_ENDPOINT: "http://collector.monitoring.svc:4318",
        DOPUSK_METRICS_PORT: "9500",
      },
      { yaml: BASE_YAML },
    );
    expect(withObs.observability.otlpEndpoint).toBe("http://collector.monitoring.svc:4318");
    expect(withObs.observability.metricsPort).toBe(9500);

    expect(() => loadConfig({ DOPUSK_OTLP_ENDPOINT: "not-a-url" }, { yaml: BASE_YAML })).toThrow(
      /observability\.otlpEndpoint/,
    );

    expect(() => loadConfig({ DOPUSK_METRICS_PORT: "70000" }, { yaml: BASE_YAML })).toThrow(
      /observability\.metricsPort/,
    );

    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace("reconcileCeiling: enforce", "reconcileCeiling: invalid"),
        },
      ),
    ).toThrow(/systems\.0\.reconcileCeiling/);
  });

  it("computes effective system ceiling and rejects invalid global override", () => {
    expect(getEffectiveSystemCeiling("enforce", "observe")).toBe("observe");
    expect(getEffectiveSystemCeiling("off", "observe")).toBe("off");
    expect(getEffectiveSystemCeiling("enforce", "off")).toBe("off");
    expect(getEffectiveSystemCeiling("enforce", undefined)).toBe("enforce");

    expect(() => loadConfig({ DOPUSK_RECONCILE_CEILING: "enforce" }, { yaml: BASE_YAML })).toThrow(
      /reconcileCeiling/,
    );

    expect(() => loadConfig({ DOPUSK_RECONCILE_CEILING: "unknown" }, { yaml: BASE_YAML })).toThrow(
      /reconcileCeiling/,
    );

    const withOverride = loadConfig({ DOPUSK_RECONCILE_CEILING: "observe" }, { yaml: BASE_YAML });
    expect(withOverride.reconcileCeiling).toBe("observe");
  });

  it("enforces per-process secret profiles and warns api on connector secrets", () => {
    const apiWarnings: string[] = [];
    const apiEnv = {
      DOPUSK_DATABASE_URL: "postgres://user:db-secret-value@localhost/dopusk",
      DOPUSK_AUTH_SECRET: "session-secret-value",
      DOPUSK_OIDC_CLIENT_SECRET: "oidc-secret-value",
    };

    const apiCfg = loadConfig(apiEnv, {
      yaml: BASE_YAML,
      profile: "api",
      warn: (msg) => apiWarnings.push(msg),
    });
    expect(apiCfg.secrets.dbUrl).toBe(apiEnv.DOPUSK_DATABASE_URL);
    expect(apiCfg.secrets.connectors).toEqual({});
    expect(apiWarnings).toEqual([]);

    const connectorSecretValue = "glpat-super-secret-connector-token"; // gitleaks:allow
    const apiWithConnectorEnv = {
      ...apiEnv,
      GITLAB_ADMIN_TOKEN: connectorSecretValue,
    };
    const apiWarnCfg = loadConfig(apiWithConnectorEnv, {
      yaml: BASE_YAML,
      profile: "api",
      warn: (msg) => apiWarnings.push(msg),
    });
    expect(apiWarnCfg.secrets.connectors).toEqual({});
    expect(apiWarnings.length).toBe(1);
    expect(apiWarnings[0]).toContain("GITLAB_ADMIN_TOKEN");
    expect(apiWarnings[0]).not.toContain(connectorSecretValue);

    expect(() =>
      loadConfig(
        {
          DOPUSK_DATABASE_URL: "postgres://user:db-secret-value@localhost/dopusk",
        },
        { yaml: BASE_YAML, profile: "worker" },
      ),
    ).toThrow(/systems\.0\.secrets\.clientSecretEnv/);

    const workerCfg = loadConfig(
      {
        DOPUSK_DATABASE_URL: "postgres://user:db-secret-value@localhost/dopusk",
        DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret-value",
        GITLAB_ADMIN_TOKEN: connectorSecretValue,
      },
      { yaml: BASE_YAML, profile: "worker" },
    );
    expect(workerCfg.secrets.connectors.gitlab?.tokenEnv).toBe(connectorSecretValue);
    expect(workerCfg.secrets.sessionSecret).toBeUndefined();
  });

  it("resolves the Sentry auth token for the worker only", () => {
    const yaml = `${BASE_YAML}
  - code: sentry
    name: Sentry
    type: sentry
    connection:
      baseUrl: https://sentry.example.com
      organizationSlug: example-org
    secrets:
      tokenEnv: DOPUSK_SENTRY_TOKEN`;
    const env = {
      DOPUSK_DATABASE_URL: "postgres://user:db-secret-value@localhost/dopusk",
      DOPUSK_AUTH_SECRET: "session-secret-value",
      DOPUSK_OIDC_CLIENT_SECRET: "oidc-secret-value",
      DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret-value",
      GITLAB_ADMIN_TOKEN: "gl-secret-value",
      DOPUSK_SENTRY_TOKEN: "sentry-token-value",
    };

    expect(loadConfig(env, { yaml, profile: "worker" }).secrets.connectors.sentry).toEqual({
      tokenEnv: "sentry-token-value",
    });
    expect(loadConfig(env, { yaml, profile: "api" }).secrets.connectors).toEqual({});
  });

  it("rejects secret-like keys in systems[].connection regardless of casing and allows neutral keys", () => {
    const forbiddenKeys = [
      "clientSecret",
      "client_secret",
      "client-secret",
      "CLIENT_SECRET",
      "adminToken",
      "admin_token",
      "admin-token",
      "accessToken",
      "access_token",
      "access-token",
      "dbPassword",
      "db_password",
      "db-password",
      "passwd",
      "apiKey",
      "api_key",
      "api-key",
      "privateKey",
      "private_key",
      "private-key",
      "webhook",
      "webhookUrl",
      "webhook_url",
      "webhook-url",
    ];

    for (const key of forbiddenKeys) {
      expect(isSecretKeyName(key)).toBe(true);
      const rawValue = `raw-secret-for-${key}`;
      const yamlWithForbiddenKey = BASE_YAML.replace(
        "      clientId: dopusk-service",
        `      clientId: dopusk-service\n      ${key}: ${rawValue}`,
      );

      let caught: unknown;
      try {
        loadConfig({}, { yaml: yamlWithForbiddenKey });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ConfigError);
      const message = (caught as Error).message;
      expect(message).toContain(`systems.0.connection.${key}`);
      expect(message).not.toContain(rawValue);
    }

    const nestedYaml = BASE_YAML.replace(
      "      clientId: dopusk-service",
      "      clientId: dopusk-service\n      nested:\n        access_token: nested-raw-secret-123",
    );
    expect(() => loadConfig({}, { yaml: nestedYaml })).toThrow(
      /systems\.0\.connection\.nested\.access_token/,
    );

    const neutralKeys = [
      "baseUrl",
      "clientId",
      "realm",
      "publicKey",
      "keycloakUrl",
      "tokenEnv",
      "secretExpiresAt",
    ];
    for (const key of neutralKeys) {
      expect(isSecretKeyName(key)).toBe(false);
    }

    const neutralYaml = BASE_YAML.replace(
      "      clientId: dopusk-service",
      "      clientId: dopusk-service\n      publicKey: pk-123\n      keycloakUrl: https://idp.example.com/auth",
    );
    const loaded = loadConfig({}, { yaml: neutralYaml });
    expect(loaded.systems[0]?.connection.publicKey).toBe("pk-123");
  });

  it.each([
    "tlsCryptKey",
    "TLS_CRYPT_KEY",
    "headerProtectionKey",
    "presharedKey",
    "agentClientKey",
    "openvpnCaKey",
  ])("rejects a raw VPN secret under connection: %s", (key) => {
    const yaml = `${BASE_YAML}
  - code: vpn
    name: VPN
    type: vpn
    connection:
      endpoints:
        gateway:
          ${key}: fixture-value
`;
    expect(() => loadConfig({}, { yaml })).toThrow(
      `systems.2.connection.endpoints.gateway.${key}: Raw secrets are forbidden`,
    );
  });

  it("accepts client ids as forbiddenRoles.clients keys and keeps the raw secret check", () => {
    const withConnection = (lines: string[]) =>
      BASE_YAML.replace(
        "      clientId: dopusk-service",
        `      clientId: dopusk-service\n${lines.join("\n")}`,
      );

    const loaded = loadConfig(
      {},
      {
        yaml: withConnection([
          "      forbiddenRoles:",
          "        realm:",
          "          - auditor",
          "        clients:",
          "          token-service:",
          "            - admin",
          "          secret-vault:",
          "            - manage-keys",
          "          password-manager:",
          "            - admin",
        ]),
      },
    );
    expect(loaded.systems[0]?.connection.forbiddenRoles).toEqual({
      realm: ["auditor"],
      clients: {
        "token-service": ["admin"],
        "secret-vault": ["manage-keys"],
        "password-manager": ["admin"],
      },
    });

    const stillRejected: Array<[string[], RegExp]> = [
      [
        ["      forbiddenRoles:", "        clientSecret: nested-raw-secret-123"],
        /systems\.0\.connection\.forbiddenRoles\.clientSecret/,
      ],
      [
        [
          "      forbiddenRoles:",
          "        clients:",
          "          token-service:",
          "            password: nested-raw-secret-123",
        ],
        /systems\.0\.connection\.forbiddenRoles\.clients\.token-service\.password/,
      ],
      [
        [
          "      forbiddenRoles:",
          "        clients:",
          "          - password: nested-raw-secret-123",
        ],
        /systems\.0\.connection\.forbiddenRoles\.clients\.0\.password/,
      ],
      [
        [
          "      import:",
          "        forbiddenRoles:",
          "          clients:",
          "            token-service:",
          "              - admin",
        ],
        /systems\.0\.connection\.import\.forbiddenRoles\.clients\.token-service/,
      ],
      [
        ['      "forbiddenRoles.clients":', "        password: nested-raw-secret-123"],
        /systems\.0\.connection\.forbiddenRoles\.clients\.password/,
      ],
      [
        ["      forbiddenRoles.clients:", "        token: nested-raw-secret-123"],
        /systems\.0\.connection\.forbiddenRoles\.clients\.token/,
      ],
      [
        [
          '      "":',
          "        forbiddenRoles:",
          "          clients:",
          "            password: nested-raw-secret-123",
        ],
        /systems\.0\.connection\.\.forbiddenRoles\.clients\.password/,
      ],
    ];
    for (const [lines, path] of stillRejected) {
      expect(() => loadConfig({}, { yaml: withConnection(lines) })).toThrow(path);
    }
  });

  it("never exposes secret values in error messages or config:print output", () => {
    const dbSecret = "super-secret-db-pass-999";
    const authSecret = "super-secret-auth-key-888";
    const oidcSecret = "super-secret-oidc-666";
    const kcSecret = "super-secret-kc-555";
    const tokenSecret = "super-secret-gitlab-token-777";

    // 1. YAML parse error whose offending line contains a secret from env
    let yamlErr: unknown;
    try {
      loadConfig(
        {
          DOPUSK_DATABASE_URL: dbSecret,
          GITLAB_ADMIN_TOKEN: tokenSecret,
        },
        { yaml: `app:\n  baseUrl: [unclosed-${tokenSecret}` },
      );
    } catch (error) {
      yamlErr = error;
    }
    expect(yamlErr).toBeInstanceOf(ConfigError);
    expect((yamlErr as Error).message).toContain("invalid YAML");
    expect((yamlErr as Error).message).not.toContain(tokenSecret);
    expect((yamlErr as ConfigError).issues[0]?.message).not.toContain(tokenSecret);

    // 2. Missing DOPUSK_CONFIG file path containing a secret from env
    let fileErr: unknown;
    try {
      loadConfig({
        DOPUSK_AUTH_SECRET: authSecret,
        DOPUSK_CONFIG: `/nonexistent/dopusk-${authSecret}.yaml`,
      });
    } catch (error) {
      fileErr = error;
    }
    expect(fileErr).toBeInstanceOf(ConfigError);
    expect((fileErr as Error).message).toContain("cannot read config file");
    expect((fileErr as Error).message).not.toContain(authSecret);
    expect((fileErr as ConfigError).issues[0]?.message).not.toContain(authSecret);

    // 3. config:print (profile: "none") shows env var names + set/unset and redacts all env secrets
    const yamlWithLeakedNotes = BASE_YAML.replace(
      "      clientId: dopusk-service",
      `      clientId: dopusk-service\n      note: ${kcSecret}\n      realmNote: ${authSecret}\n      extraNote: ${tokenSecret}`,
    );

    const noneCfg = loadConfig(
      {
        DOPUSK_DATABASE_URL: dbSecret,
        DOPUSK_AUTH_SECRET: authSecret,
        DOPUSK_KEYCLOAK_CLIENT_SECRET: kcSecret,
        GITLAB_ADMIN_TOKEN: tokenSecret,
      },
      { yaml: yamlWithLeakedNotes, profile: "none" },
    );
    expect(noneCfg.secrets).toEqual({ connectors: {} });

    const nonePrinted = formatConfigForPrint(noneCfg);
    expect(getConfigSecretValues(noneCfg)).toEqual(
      expect.arrayContaining([dbSecret, authSecret, kcSecret, tokenSecret]),
    );
    expect(nonePrinted).toContain('DOPUSK_DATABASE_URL: "***"');
    expect(nonePrinted).toContain('DOPUSK_AUTH_SECRET: "***"');
    expect(nonePrinted).toContain('DOPUSK_KEYCLOAK_CLIENT_SECRET: "***"');
    expect(nonePrinted).toContain('GITLAB_ADMIN_TOKEN: "***"');
    expect(nonePrinted).toContain("DOPUSK_OIDC_CLIENT_SECRET: (unset)");
    expect(nonePrinted).not.toContain(dbSecret);
    expect(nonePrinted).not.toContain(authSecret);
    expect(nonePrinted).not.toContain(kcSecret);
    expect(nonePrinted).not.toContain(tokenSecret);

    // 4. api and worker profiles also redact secrets outside their own profile scope in config:print
    const apiCfg = loadConfig(
      {
        DOPUSK_DATABASE_URL: dbSecret,
        DOPUSK_AUTH_SECRET: authSecret,
        DOPUSK_OIDC_CLIENT_SECRET: oidcSecret,
        GITLAB_ADMIN_TOKEN: tokenSecret,
      },
      { yaml: yamlWithLeakedNotes, profile: "api", warn: () => {} },
    );
    const apiPrinted = formatConfigForPrint(apiCfg);
    expect(apiPrinted).not.toContain(tokenSecret);
    expect(apiPrinted).not.toContain(authSecret);

    const workerCfg = loadConfig(
      {
        DOPUSK_DATABASE_URL: dbSecret,
        DOPUSK_AUTH_SECRET: authSecret,
        DOPUSK_OIDC_CLIENT_SECRET: oidcSecret,
        DOPUSK_KEYCLOAK_CLIENT_SECRET: kcSecret,
        GITLAB_ADMIN_TOKEN: tokenSecret,
      },
      { yaml: yamlWithLeakedNotes, profile: "worker" },
    );
    const workerPrinted = formatConfigForPrint(workerCfg);
    expect(workerPrinted).toContain('DOPUSK_DATABASE_URL: "***"');
    expect(workerPrinted).toContain('GITLAB_ADMIN_TOKEN: "***"');
    expect(workerPrinted).not.toContain(dbSecret);
    expect(workerPrinted).not.toContain(authSecret);
    expect(workerPrinted).not.toContain(oidcSecret);
    expect(workerPrinted).not.toContain(kcSecret);
    expect(workerPrinted).not.toContain(tokenSecret);
  });

  it("forbids DOPUSK_CLOCK_FILE in production and reflects clock file shifts for stand", () => {
    const dir = makeTempDir();
    const clockPath = join(dir, "clock-offset");
    writeFileSync(clockPath, "+2h", "utf8");

    expect(() =>
      loadConfig(
        {
          DOPUSK_ENV: "production",
          DOPUSK_CLOCK_FILE: clockPath,
        },
        { yaml: BASE_YAML },
      ),
    ).toThrow(/clockFile/);

    const standCfg = loadConfig(
      {
        DOPUSK_ENV: "stand",
        DOPUSK_CLOCK_FILE: clockPath,
      },
      { yaml: BASE_YAML },
    );
    const standClock = createClock(standCfg);
    const realNow = Date.now();
    const diffMs = standClock.now().getTime() - realNow;
    expect(diffMs).toBeGreaterThan(2 * 3_600_000 - 5000);
    expect(diffMs).toBeLessThan(2 * 3_600_000 + 5000);

    let fakeRealNow = 1_700_000_000_000;
    const apiClock = createOffsetFileClock(clockPath, {
      cacheTtlMs: 1000,
      baseNow: () => fakeRealNow,
    });
    const workerClock = createOffsetFileClock(clockPath, {
      cacheTtlMs: 1000,
      baseNow: () => fakeRealNow,
    });

    expect(apiClock.now().getTime()).toBe(1_700_000_000_000 + 2 * 3_600_000);
    expect(workerClock.now().getTime()).toBe(1_700_000_000_000 + 2 * 3_600_000);

    writeFileSync(clockPath, "+30d", "utf8");
    // Within 1 s cache window, cached value stays
    fakeRealNow += 500;
    expect(apiClock.now().getTime()).toBe(1_700_000_000_500 + 2 * 3_600_000);

    // After 1 s cache TTL expires, both api and worker clocks see the shift without restart
    fakeRealNow += 500;
    const thirtyDaysMs = 30 * 86_400_000;
    expect(apiClock.now().getTime()).toBe(fakeRealNow + thirtyDaysMs);
    expect(workerClock.now().getTime()).toBe(fakeRealNow + thirtyDaysMs);

    // Removing the clock file resets offset back to 0
    unlinkSync(clockPath);
    fakeRealNow += 1000;
    expect(apiClock.now().getTime()).toBe(fakeRealNow);
    expect(workerClock.now().getTime()).toBe(fakeRealNow);
  });

  it("validates notify channels, routes, worker-only webhook secrets, redaction, and api warning", () => {
    const defaultCfg = loadConfig({}, { yaml: BASE_YAML });
    expect(defaultCfg.notify).toEqual({ channels: [], routes: {} });
    expect(resolveNotifyChannel(defaultCfg.notify, "grant.active")).toBeUndefined();

    const notifyYaml = `${BASE_YAML}
notify:
  channels:
    - name: access-ops
      adapter: pachka
      webhookUrlEnv: OPS_PACHKA_ENDPOINT
    - name: audit-hook
      adapter: webhook
      webhookUrlEnv: AUDIT_WEBHOOK_URL
    - name: stand-log
      adapter: log
    - name: silent
      adapter: none
  routes:
    "*": access-ops
    grant.failed: audit-hook
`;

    const parsed = loadConfig({}, { yaml: notifyYaml });
    expect(resolveNotifyChannel(parsed.notify, "grant.failed")?.name).toBe("audit-hook");
    expect(resolveNotifyChannel(parsed.notify, "request.awaiting_approval")?.name).toBe(
      "access-ops",
    );

    expect(() =>
      loadConfig(
        {},
        {
          yaml: `${BASE_YAML}
notify:
  channels:
    - name: ops
      adapter: pachka
`,
        },
      ),
    ).toThrow(/notify\.channels\.0\.webhookUrlEnv/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: `${BASE_YAML}
notify:
  channels:
    - name: ops
      adapter: log
    - name: ops
      adapter: none
`,
        },
      ),
    ).toThrow(/notify\.channels\.1\.name/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: `${BASE_YAML}
notify:
  channels:
    - name: ops
      adapter: log
  routes:
    grant.active: missing-channel
`,
        },
      ),
    ).toThrow(/notify\.routes\.grant\.active/);

    const rawWebhookUrl = "https://hooks.example.com/raw-secret-path-123";
    let rawUrlErr: unknown;
    try {
      loadConfig(
        {},
        {
          yaml: `${BASE_YAML}
notify:
  channels:
    - name: ops
      adapter: pachka
      webhookUrlEnv: OPS_PACHKA_ENDPOINT
      webhookUrl: ${rawWebhookUrl}
`,
        },
      );
    } catch (error) {
      rawUrlErr = error;
    }
    expect(rawUrlErr).toBeInstanceOf(ConfigError);
    expect((rawUrlErr as Error).message).not.toContain(rawWebhookUrl);

    const pachkaSecretUrl = "https://hooks.example.com/services/secret-pachka-url";
    const auditSecretUrl = "https://hooks.example.com/services/secret-audit-url";

    // API profile never loads notify webhook URLs and warns if env vars are present
    const apiWarnings: string[] = [];
    const apiCfg = loadConfig(
      {
        DOPUSK_DATABASE_URL: "postgres://user:db-pass@localhost/dopusk",
        DOPUSK_AUTH_SECRET: "session-secret-value",
        DOPUSK_OIDC_CLIENT_SECRET: "oidc-secret-value",
        OPS_PACHKA_ENDPOINT: pachkaSecretUrl,
      },
      { yaml: notifyYaml, profile: "api", warn: (msg) => apiWarnings.push(msg) },
    );
    expect(apiCfg.secrets.notifyWebhooks).toBeUndefined();
    expect(apiWarnings.length).toBe(1);
    expect(apiWarnings[0]).toContain("OPS_PACHKA_ENDPOINT");
    expect(apiWarnings[0]).not.toContain(pachkaSecretUrl);

    // Worker profile requires and validates webhook URLs
    expect(() =>
      loadConfig(
        {
          DOPUSK_DATABASE_URL: "postgres://user:db-pass@localhost/dopusk",
          DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret-value",
          GITLAB_ADMIN_TOKEN: "gl-token-value",
          OPS_PACHKA_ENDPOINT: "not-a-url",
          AUDIT_WEBHOOK_URL: auditSecretUrl,
        },
        { yaml: notifyYaml, profile: "worker" },
      ),
    ).toThrow(/notify\.channels\.0\.webhookUrlEnv/);

    const workerCfg = loadConfig(
      {
        DOPUSK_DATABASE_URL: "postgres://user:db-pass@localhost/dopusk",
        DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret-value",
        GITLAB_ADMIN_TOKEN: "gl-token-value",
        OPS_PACHKA_ENDPOINT: pachkaSecretUrl,
        AUDIT_WEBHOOK_URL: auditSecretUrl,
      },
      { yaml: notifyYaml, profile: "worker" },
    );
    expect(workerCfg.secrets.notifyWebhooks).toEqual({
      "access-ops": pachkaSecretUrl,
      "audit-hook": auditSecretUrl,
    });
    expect(getConfigSecretValues(workerCfg)).toEqual(
      expect.arrayContaining([pachkaSecretUrl, auditSecretUrl]),
    );
    const printed = formatConfigForPrint(workerCfg);
    expect(printed).toContain('OPS_PACHKA_ENDPOINT: "***"');
    expect(printed).not.toContain(pachkaSecretUrl);
    expect(printed).not.toContain(auditSecretUrl);
  });
});

describe("notify.email configuration", () => {
  const emailYaml = (email: string) => `${BASE_YAML}
notify:
  email:
${email}
`;
  const workerEnv = {
    DOPUSK_DATABASE_URL: "postgres://unused.example.com/db",
    DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret",
    GITLAB_ADMIN_TOKEN: "gl-token",
  };
  const enabledEmail = `    enabled: true
    from: "dopusk <noreply@example.com>"
    smtp:
      host: smtp.example.com
      user: mailer`;
  const envUserEmail = enabledEmail.replace("user: mailer", "userEnv: RELAY_ACCOUNT");

  it("is off by default and applies SMTP defaults when enabled", () => {
    expect(loadConfig({}, { yaml: BASE_YAML }).notify.email).toBeUndefined();

    const parsed = loadConfig(
      {},
      {
        yaml: emailYaml(
          `    enabled: true\n    from: noreply@example.com\n    smtp:\n      host: smtp.example.com`,
        ),
      },
    );
    expect(parsed.notify.email).toEqual({
      enabled: true,
      from: "noreply@example.com",
      smtp: {
        host: "smtp.example.com",
        port: 587,
        security: "starttls",
        passwordEnv: "DOPUSK_SMTP_PASSWORD",
      },
    });
    expect(loadConfig({}, { yaml: emailYaml("    enabled: false") }).notify.email?.enabled).toBe(
      false,
    );
  });

  it("rejects incomplete or invalid email settings and the reserved channel name", () => {
    expect(() => loadConfig({}, { yaml: emailYaml("    enabled: true") })).toThrow(
      /notify\.email\.from/,
    );
    expect(() =>
      loadConfig({}, { yaml: emailYaml("    enabled: true\n    from: noreply@example.com") }),
    ).toThrow(/notify\.email\.smtp/);
    expect(() => loadConfig({}, { yaml: emailYaml("    from: not-an-address") })).toThrow(
      /notify\.email\.from/,
    );
    expect(() =>
      loadConfig({}, { yaml: emailYaml(`${enabledEmail}\n      security: plain`) }),
    ).toThrow(/notify\.email\.smtp\.security/);
    expect(() =>
      loadConfig(
        {},
        {
          yaml: `${BASE_YAML}
notify:
  channels:
    - name: email
      adapter: none
`,
        },
      ),
    ).toThrow(/notify\.channels\.0\.name/);
  });

  it("resolves the SMTP password for the worker only, warns in api and redacts it", () => {
    const password = "smtp-secret-5d1e8a";
    const yaml = emailYaml(enabledEmail);

    expect(() => loadConfig(workerEnv, { yaml, profile: "worker" })).toThrow(
      /notify\.email\.smtp\.passwordEnv/,
    );

    const worker = loadConfig(
      { ...workerEnv, DOPUSK_SMTP_PASSWORD: password },
      { yaml, profile: "worker" },
    );
    expect(worker.notify.email?.smtp?.user).toBe("mailer");
    expect(worker.secrets.smtpPassword).toBe(password);
    expect(getConfigSecretValues(worker)).toContain(password);
    expect(formatConfigForPrint(worker)).not.toContain(password);

    const warnings: string[] = [];
    const api = loadConfig(
      {
        ...workerEnv,
        DOPUSK_AUTH_SECRET: "session",
        DOPUSK_OIDC_CLIENT_SECRET: "oidc",
        DOPUSK_SMTP_PASSWORD: password,
      },
      { yaml, profile: "api", warn: (message) => warnings.push(message) },
    );
    expect(api.secrets.smtpPassword).toBeUndefined();
    expect(warnings.some((warning) => warning.includes("DOPUSK_SMTP_PASSWORD"))).toBe(true);
    expect(warnings.join("\n")).not.toContain(password);

    const withoutUser = loadConfig(workerEnv, {
      yaml: emailYaml(enabledEmail.replace("\n      user: mailer", "")),
      profile: "worker",
    });
    expect(withoutUser.secrets.smtpPassword).toBeUndefined();
  });

  it("resolves and redacts an environment-sourced login for the worker only", () => {
    const user = "relay\taccount-id-35c29c";
    const env = {
      ...workerEnv,
      RELAY_ACCOUNT: user,
      DOPUSK_SMTP_PASSWORD: "relay-password",
    };
    const yaml = emailYaml(envUserEmail);
    const worker = loadConfig(env, { yaml, profile: "worker" });
    expect(worker.notify.email?.smtp?.user).toBe(user);
    expect(worker.secrets.smtpPassword).toBe(env.DOPUSK_SMTP_PASSWORD);
    expect(worker.secretPresence.RELAY_ACCOUNT).toBe(true);
    expect(getConfigSecretValues(worker)).toContain(user);
    const printed = formatConfigForPrint(worker);
    expect(printed).toContain("userEnv: RELAY_ACCOUNT");
    expect(printed).not.toContain("account-id-35c29c");

    const warnings: string[] = [];
    const api = loadConfig(
      { ...env, DOPUSK_AUTH_SECRET: "session", DOPUSK_OIDC_CLIENT_SECRET: "oidc" },
      { yaml, profile: "api", warn: (message) => warnings.push(message) },
    );
    expect(api.notify.email?.smtp?.user).toBeUndefined();
    expect(warnings.join("\n")).toContain("SMTP user env var RELAY_ACCOUNT");
    expect(warnings.join("\n")).not.toContain(user);
    expect(loadConfig({}, { yaml }).notify.email?.smtp?.user).toBeUndefined();
    expect(
      loadConfig(workerEnv, {
        yaml: emailYaml(envUserEmail.replace("enabled: true", "enabled: false")),
        profile: "worker",
      }).notify.email?.smtp?.user,
    ).toBeUndefined();
  });

  it("requires the referenced SMTP user and password for the worker", () => {
    const yaml = emailYaml(envUserEmail);
    expect(() =>
      loadConfig(
        { ...workerEnv, RELAY_ACCOUNT: " ", DOPUSK_SMTP_PASSWORD: "relay-password" },
        { yaml, profile: "worker" },
      ),
    ).toThrow(/notify\.email\.smtp\.userEnv: .*RELAY_ACCOUNT/);
    expect(() =>
      loadConfig({ ...workerEnv, RELAY_ACCOUNT: "mailer" }, { yaml, profile: "worker" }),
    ).toThrow(/notify\.email\.smtp\.passwordEnv/);
  });

  it("rejects two SMTP user sources with a configuration issue code", () => {
    let caught: unknown;
    try {
      loadConfig({}, { yaml: emailYaml(`${enabledEmail}\n      userEnv: RELAY_ACCOUNT`) });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).issues).toContainEqual(
      expect.objectContaining({
        path: "notify.email.smtp.userEnv",
        code: "smtp_user_source_conflict",
      }),
    );
  });
});

describe("strict config keys and schedule intervals", () => {
  it("rejects unknown keys on config root, systems[], and notify sections with field paths", () => {
    expect(() =>
      loadConfig(
        {},
        {
          yaml: `${BASE_YAML}\nreconcile:\n  protectedAccounts:\n    - bot\n`,
        },
      ),
    ).toThrow(/reconcile/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: `${BASE_YAML}\nreconcileCeilng: observe\n`,
        },
      ),
    ).toThrow(/reconcileCeilng/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace("    reconcileCeiling: enforce", "    reconcileCeilng: enforce"),
        },
      ),
    ).toThrow(/systems\.0.*reconcileCeilng/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: `${BASE_YAML}\nnotify:\n  route:\n    "*": log\n`,
        },
      ),
    ).toThrow(/notify.*route/);
  });

  it("accepts only exact cron schedule intervals for lifecycle.expiryEvery and snapshot.interval", () => {
    for (const valid of ["1s", "30s", "1m", "5m", "15m", "30m", "1h", "6h", "12h", "1d"]) {
      const cfg = loadConfig(
        {
          DOPUSK_LIFECYCLE_EXPIRY_EVERY: valid,
          DOPUSK_SNAPSHOT_INTERVAL: valid,
        },
        { yaml: BASE_YAML },
      );
      expect(cfg.lifecycle.expiryEvery).toBeGreaterThan(0);
      expect(cfg.snapshot.interval).toBeGreaterThan(0);
    }

    for (const invalid of ["500ms", "1500ms", "45s", "90s", "45m", "90m", "5h", "2d", "7d"]) {
      expect(() =>
        loadConfig({ DOPUSK_LIFECYCLE_EXPIRY_EVERY: invalid }, { yaml: BASE_YAML }),
      ).toThrow(/lifecycle\.expiryEvery/);

      expect(() => loadConfig({ DOPUSK_SNAPSHOT_INTERVAL: invalid }, { yaml: BASE_YAML })).toThrow(
        /snapshot\.interval/,
      );
    }
  });

  it("rejects outbox.retryWindow and ignores DOPUSK_OUTBOX_RETRY_WINDOW", () => {
    expect(() =>
      loadConfig(
        {},
        {
          yaml: `${BASE_YAML}\noutbox:\n  retryWindow: 1h\n`,
        },
      ),
    ).toThrow(/outbox.*retryWindow/);

    const cfg = loadConfig({ DOPUSK_OUTBOX_RETRY_WINDOW: "6h" }, { yaml: BASE_YAML });
    expect(cfg.outbox).toEqual({
      retryLimit: 10,
      retryDelay: 30 * 1000,
      retryDelayMax: 10 * 60 * 1000,
    });
    expect("retryWindow" in cfg.outbox).toBe(false);
  });

  it("rejects unknown keys in app and auth sections with field paths", () => {
    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "  baseUrl: https://dopusk.example.com",
            "  baseUrl: https://dopusk.example.com\n  language: ru",
          ),
        },
      ),
    ).toThrow(/app.*language/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "  identitySystem: keycloak",
            "  identitySystem: keycloak\n  registration: open",
          ),
        },
      ),
    ).toThrow(/auth.*registration/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "  identitySystem: keycloak",
            "  identitySystem: keycloak\n  allowedDomains:\n    - example.com",
          ),
        },
      ),
    ).toThrow(/auth.*allowedDomains/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "  identitySystem: keycloak",
            "  identitySystem: keycloak\n  sessionLifetme: 1h",
          ),
        },
      ),
    ).toThrow(/auth.*sessionLifetme/);
  });

  it("defaults provider emailTrust to claim and validates claim, always, and never", () => {
    const defaultsCfg = loadConfig({}, { yaml: BASE_YAML });
    expect(
      Object.getOwnPropertyDescriptor(defaultsCfg.auth.providers[0], "emailTrust")?.value,
    ).toBe("claim");

    for (const mode of ["claim", "always", "never"] as const) {
      const cfg = loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "      system: keycloak",
            `      system: keycloak\n      emailTrust: ${mode}`,
          ),
        },
      );
      expect(Object.getOwnPropertyDescriptor(cfg.auth.providers[0], "emailTrust")?.value).toBe(
        mode,
      );
    }

    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "      system: keycloak",
            "      system: keycloak\n      emailTrust: sometimes",
          ),
        },
      ),
    ).toThrow(/auth\.providers\.0\.emailTrust/);
  });

  it("defaults systems[].offboardingUnmanagedAccess to remove and rejects invalid values", () => {
    const defaultsCfg = loadConfig({}, { yaml: BASE_YAML });
    expect(
      Object.getOwnPropertyDescriptor(defaultsCfg.systems[0], "offboardingUnmanagedAccess")?.value,
    ).toBe("remove");
    expect(
      Object.getOwnPropertyDescriptor(defaultsCfg.systems[1], "offboardingUnmanagedAccess")?.value,
    ).toBe("remove");

    for (const mode of ["remove", "keep"] as const) {
      const cfg = loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "    reconcileCeiling: enforce",
            `    reconcileCeiling: enforce\n    offboardingUnmanagedAccess: ${mode}`,
          ),
        },
      );
      expect(
        Object.getOwnPropertyDescriptor(cfg.systems[0], "offboardingUnmanagedAccess")?.value,
      ).toBe(mode);
    }

    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "    reconcileCeiling: enforce",
            "    reconcileCeiling: enforce\n    offboardingUnmanagedAccess: delete",
          ),
        },
      ),
    ).toThrow(/systems\.0\.offboardingUnmanagedAccess/);
  });

  it("defaults systems[].reconcileRestoreDeletedAccounts to true and rejects invalid values", () => {
    const defaultsCfg = loadConfig({}, { yaml: BASE_YAML });
    expect(
      Object.getOwnPropertyDescriptor(defaultsCfg.systems[0], "reconcileRestoreDeletedAccounts")
        ?.value,
    ).toBe(true);
    expect(
      Object.getOwnPropertyDescriptor(defaultsCfg.systems[1], "reconcileRestoreDeletedAccounts")
        ?.value,
    ).toBe(true);

    for (const value of [true, false] as const) {
      const cfg = loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "    reconcileCeiling: enforce",
            `    reconcileCeiling: enforce\n    reconcileRestoreDeletedAccounts: ${value}`,
          ),
        },
      );
      expect(
        Object.getOwnPropertyDescriptor(cfg.systems[0], "reconcileRestoreDeletedAccounts")?.value,
      ).toBe(value);
    }

    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "    reconcileCeiling: enforce",
            "    reconcileCeiling: enforce\n    reconcileRestoreDeletedAccounts: yes",
          ),
        },
      ),
    ).toThrow(/systems\.0\.reconcileRestoreDeletedAccounts/);
  });

  it("validates optional provider require.claim and require.anyOf", () => {
    const withoutRequire = loadConfig({}, { yaml: BASE_YAML });
    expect(withoutRequire.auth.providers[0]?.require).toBeUndefined();

    const withRequire = loadConfig(
      {},
      {
        yaml: BASE_YAML.replace(
          "      system: keycloak",
          [
            "      system: keycloak",
            "      require:",
            "        claim: groups_direct",
            "        anyOf:",
            "          - platform/dopusk",
            "          - platform/ops",
          ].join("\n"),
        ),
      },
    );
    expect(firstOidcProvider(withRequire).require).toEqual({
      claim: "groups_direct",
      anyOf: ["platform/dopusk", "platform/ops"],
    });

    const invalidCases: Array<[string, RegExp]> = [
      ["      require: {}", /auth\.providers\.0\.require\.(claim|anyOf)/],
      ["      require:\n        claim: groups", /auth\.providers\.0\.require\.anyOf/],
      [
        "      require:\n        anyOf:\n          - platform/dopusk",
        /auth\.providers\.0\.require\.claim/,
      ],
      [
        "      require:\n        claim: '   '\n        anyOf:\n          - platform/dopusk",
        /auth\.providers\.0\.require\.claim/,
      ],
      [
        "      require:\n        claim: groups\n        anyOf: []",
        /auth\.providers\.0\.require\.anyOf/,
      ],
      [
        "      require:\n        claim: groups\n        anyOf: platform/dopusk",
        /auth\.providers\.0\.require\.anyOf/,
      ],
      [
        "      require:\n        claim: groups\n        anyOf:\n          - ''",
        /auth\.providers\.0\.require\.anyOf\.0/,
      ],
      [
        "      require:\n        claim: groups\n        anyOf:\n          - '   '",
        /auth\.providers\.0\.require\.anyOf\.0/,
      ],
      [
        "      require:\n        claim: groups\n        anyOf:\n          - 123",
        /auth\.providers\.0\.require\.anyOf\.0/,
      ],
      [
        "      require:\n        claim: groups\n        anyOf:\n          - platform/dopusk\n        extra: true",
        /auth\.providers\.0\.require.*extra/,
      ],
    ];

    for (const [snippet, expectedPath] of invalidCases) {
      expect(() =>
        loadConfig(
          {},
          {
            yaml: BASE_YAML.replace("      system: keycloak", `      system: keycloak\n${snippet}`),
          },
        ),
      ).toThrow(expectedPath);
    }
  });

  it("loads a GitHub sign-in provider with its defaults and emailTrust fixed to never", () => {
    const cfg = loadConfig({}, { yaml: withGithubProvider(BASE_YAML) });
    expect(cfg.auth.providers[1]).toEqual({
      id: "github",
      name: "GitHub",
      type: "github",
      clientId: "github-sign-in-client",
      clientSecretEnv: "DOPUSK_GITHUB_OAUTH_SECRET",
      baseUrl: "https://api.github.com",
      emailTrust: "never",
      scopes: ["read:org", "user:email"],
    });

    const explicit = loadConfig(
      {},
      {
        yaml: withGithubProvider(
          BASE_YAML,
          "\n      emailTrust: never\n      baseUrl: https://ghe.example.test/api/v3\n      scopes: [read:org]",
        ),
      },
    );
    expect(explicit.auth.providers[1]).toMatchObject({
      baseUrl: "https://ghe.example.test/api/v3",
      emailTrust: "never",
      scopes: ["read:org"],
    });

    // The sign-in module joins request paths onto the address, so it arrives without slashes.
    const slashed = loadConfig(
      {},
      {
        yaml: withGithubProvider(BASE_YAML, "\n      baseUrl: https://ghe.example.test/api/v3///"),
      },
    );
    expect(slashed.auth.providers[1]).toMatchObject({
      baseUrl: "https://ghe.example.test/api/v3",
    });

    expect(() =>
      loadConfig({}, { yaml: withGithubProvider(BASE_YAML, "\n      scopes: []") }),
    ).toThrow(/auth\.providers\.1\.scopes/);
  });

  it("rejects any GitHub emailTrust other than never", () => {
    for (const value of ["claim", "always", "verified"]) {
      expect(() =>
        loadConfig({}, { yaml: withGithubProvider(BASE_YAML, `\n      emailTrust: ${value}`) }),
      ).toThrow(/auth\.providers\.1\.emailTrust/);
    }
  });

  it("keeps OIDC-only and GitHub-only provider keys apart", () => {
    expect(() =>
      loadConfig({}, { yaml: withGithubProvider(BASE_YAML, "\n      issuer: https://github.com") }),
    ).toThrow(/auth\.providers\.1.*issuer/);
    expect(() =>
      loadConfig(
        {},
        { yaml: withGithubProvider(BASE_YAML, "\n      require: { claim: groups, anyOf: [ops] }") },
      ),
    ).toThrow(/auth\.providers\.1.*claim/);
    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "      system: keycloak",
            "      system: keycloak\n      baseUrl: https://api.github.com",
          ),
        },
      ),
    ).toThrow(/auth\.providers\.0.*baseUrl/);
    expect(() =>
      loadConfig(
        {},
        {
          yaml: BASE_YAML.replace(
            "      system: keycloak",
            "      system: keycloak\n      require: { org: example }",
          ),
        },
      ),
    ).toThrow(/auth\.providers\.0.*org/);
  });

  it("validates GitHub require.org and require.teams", () => {
    const load = (require: string) =>
      loadConfig({}, { yaml: withGithubProvider(BASE_YAML, `\n      require: ${require}`) }).auth
        .providers[1];

    expect(load("{ org: Example-Org }")).toMatchObject({ require: { org: "example-org" } });
    expect(load("{ teams: [Acme/Platform] }")).toMatchObject({
      require: { teams: [{ org: "acme", slug: "platform" }] },
    });
    expect(load("{ org: example, teams: [Platform, other-ops/DevOps_Tools] }")).toMatchObject({
      require: {
        org: "example",
        teams: [{ slug: "platform" }, { org: "other-ops", slug: "devops_tools" }],
      },
    });

    const invalidCases: Array<[string, RegExp]> = [
      ["{}", /auth\.providers\.1\.require\.org/],
      ["{ teams: [] }", /auth\.providers\.1\.require\.(org|teams)/],
      ["{ teams: [Platform] }", /auth\.providers\.1\.require\.teams\.0/],
      ["{ teams: [platform, DevOps] }", /auth\.providers\.1\.require\.teams\.0/],
      ["{ org: example, teams: [] }", /auth\.providers\.1\.require\.teams/],
      ["{ org: example, teams: [acme/platform/tools] }", /auth\.providers\.1\.require\.teams\.0/],
      ["{ org: example, teams: ['acme/'] }", /auth\.providers\.1\.require\.teams\.0/],
      ["{ org: example, teams: [123] }", /auth\.providers\.1\.require\.teams\.0/],
      ["{ org: 'Example Org' }", /auth\.providers\.1\.require\.org/],
      ["{ org: -example- }", /auth\.providers\.1\.require\.org/],
      ["{ org: example, claim: groups }", /auth\.providers\.1\.require.*claim/],
    ];
    for (const [require, expectedPath] of invalidCases) {
      expect(() => load(require)).toThrow(expectedPath);
    }
  });

  it("binds a GitHub provider to a configured system and resolves its client secret for the api only", () => {
    expect(() =>
      loadConfig({}, { yaml: withGithubProvider(BASE_YAML, "\n      system: github") }),
    ).toThrow(/auth\.providers\.1\.system/);
    expect(
      loadConfig(
        {},
        { yaml: withGithubProvider(`${BASE_YAML}${GITHUB_SYSTEM_YAML}`, "\n      system: github") },
      ).auth.providers[1],
    ).toMatchObject({ system: "github" });

    const yaml = withGithubProvider(BASE_YAML);
    const apiEnv = {
      DOPUSK_DATABASE_URL: "postgres://user:db-secret-value@localhost/dopusk",
      DOPUSK_AUTH_SECRET: "session-secret-value",
      DOPUSK_OIDC_CLIENT_SECRET: "oidc-secret-value",
    };
    expect(() => loadConfig(apiEnv, { yaml, profile: "api" })).toThrow(
      /auth\.providers\.1\.clientSecretEnv/,
    );
    const apiCfg = loadConfig(
      { ...apiEnv, DOPUSK_GITHUB_OAUTH_SECRET: "github-oauth-secret-value" },
      { yaml, profile: "api" },
    );
    expect(apiCfg.secrets.oidcClientSecrets).toEqual({
      keycloak: "oidc-secret-value",
      github: "github-oauth-secret-value",
    });

    const workerCfg = loadConfig(
      {
        DOPUSK_DATABASE_URL: "postgres://user:db-secret-value@localhost/dopusk",
        DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret-value",
        GITLAB_ADMIN_TOKEN: "glpat-connector-token",
        DOPUSK_GITHUB_OAUTH_SECRET: "github-oauth-secret-value",
      },
      { yaml, profile: "worker", warn: () => {} },
    );
    expect(workerCfg.secrets.oidcClientSecrets).toBeUndefined();
    expect(workerCfg.secrets.sessionSecret).toBeUndefined();
  });

  it("loads and redacts PostgreSQL AWS RDS IAM secrets without breaking plain PostgreSQL configs", () => {
    const awsAccessKeyId = "AKIAIOSFODNN7EXAMPLE";
    const awsSecretAccessKey = "aws-rds-secret-access-key-value";
    const awsSessionToken = "aws-rds-session-token-value";
    const pgUrl = "postgresql://dopusk_conn@example.com:5432/app";

    const yamlWithRdsIam = `${BASE_YAML}
  - code: pg-prod
    name: Production PG
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      accountRoles: [rds_iam]
      auth:
        provider: aws_rds_iam
        region: us-east-1
    secrets:
      urlEnv: PG_PROD_URL
      awsAccessKeyIdEnv: PG_PROD_AWS_KEY_ID
      awsSecretAccessKeyEnv: PG_PROD_AWS_SECRET_KEY
      awsSessionTokenEnv: PG_PROD_AWS_SESSION_TOKEN`;

    const loaded = loadConfig(
      {
        DOPUSK_DATABASE_URL: "postgres://user:db-pass@localhost/dopusk",
        DOPUSK_AUTH_SECRET: "auth-secret-32-chars-minimum-value",
        DOPUSK_OIDC_CLIENT_SECRET: "oidc-secret",
        DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret",
        GITLAB_ADMIN_TOKEN: "gl-secret",
        PG_PROD_URL: pgUrl,
        PG_PROD_AWS_KEY_ID: awsAccessKeyId,
        PG_PROD_AWS_SECRET_KEY: awsSecretAccessKey,
        PG_PROD_AWS_SESSION_TOKEN: awsSessionToken,
      },
      { profile: "worker", yaml: yamlWithRdsIam },
    );

    expect(loaded.secrets.connectors["pg-prod"]).toEqual({
      urlEnv: pgUrl,
      awsAccessKeyIdEnv: awsAccessKeyId,
      awsSecretAccessKeyEnv: awsSecretAccessKey,
      awsSessionTokenEnv: awsSessionToken,
    });
    const secretValues = getConfigSecretValues(loaded);
    expect(secretValues).toContain(awsSecretAccessKey);
    expect(secretValues).toContain(awsSessionToken);
    expect(secretValues).toContain(pgUrl);

    const printed = formatConfigForPrint(loaded);
    expect(printed).not.toContain(awsSecretAccessKey);
    expect(printed).not.toContain(awsSessionToken);
    expect(printed).not.toContain(pgUrl);

    const withoutSessionToken = loadConfig(
      {
        DOPUSK_DATABASE_URL: "postgres://user:db-pass@localhost/dopusk",
        DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret",
        GITLAB_ADMIN_TOKEN: "gl-secret",
        PG_PROD_URL: pgUrl,
        PG_PROD_AWS_KEY_ID: awsAccessKeyId,
        PG_PROD_AWS_SECRET_KEY: awsSecretAccessKey,
      },
      {
        profile: "worker",
        yaml: yamlWithRdsIam.replace("\n      awsSessionTokenEnv: PG_PROD_AWS_SESSION_TOKEN", ""),
      },
    );
    expect(withoutSessionToken.secrets.connectors["pg-prod"]).toEqual({
      urlEnv: pgUrl,
      awsAccessKeyIdEnv: awsAccessKeyId,
      awsSecretAccessKeyEnv: awsSecretAccessKey,
    });

    expect(() =>
      loadConfig(
        {
          DOPUSK_DATABASE_URL: "postgres://user:db-pass@localhost/dopusk",
          DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret",
          GITLAB_ADMIN_TOKEN: "gl-secret",
          PG_PROD_URL: pgUrl,
          PG_PROD_AWS_KEY_ID: awsAccessKeyId,
        },
        { profile: "worker", yaml: yamlWithRdsIam },
      ),
    ).toThrow(/PG_PROD_AWS_SECRET_KEY/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: yamlWithRdsIam.replace(
            "        region: us-east-1",
            "        region: us-east-1\n        awsSecretAccessKey: raw-secret",
          ),
        },
      ),
    ).toThrow(/systems\.2\.connection\.auth\.awsSecretAccessKey/);
  });

  it("loads and redacts PostgreSQL Yandex MDB secrets and rejects inline secrets", () => {
    const saKeyJson = JSON.stringify({
      id: "aje11111111111111111",
      service_account_id: "aje22222222222222222",
      private_key: "yandex-mdb-private-key-secret-value",
    });
    const pgUrl = "postgresql://dopusk_conn:pg-secret@example.com:6432/app";

    const yamlWithYandexMdb = `${BASE_YAML}
  - code: pg-mdb
    name: Yandex MDB PG
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
    secrets:
      urlEnv: PG_MDB_URL
      yandexSaKeyJsonEnv: PG_MDB_SA_KEY_JSON`;

    const loaded = loadConfig(
      {
        DOPUSK_DATABASE_URL: "postgres://user:db-pass@localhost/dopusk",
        DOPUSK_AUTH_SECRET: "auth-secret-32-chars-minimum-value",
        DOPUSK_OIDC_CLIENT_SECRET: "oidc-secret",
        DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret",
        GITLAB_ADMIN_TOKEN: "gl-secret",
        PG_MDB_URL: pgUrl,
        PG_MDB_SA_KEY_JSON: saKeyJson,
      },
      { profile: "worker", yaml: yamlWithYandexMdb },
    );

    expect(loaded.secrets.connectors["pg-mdb"]).toEqual({
      urlEnv: pgUrl,
      yandexSaKeyJsonEnv: saKeyJson,
    });
    const secretValues = getConfigSecretValues(loaded);
    expect(secretValues).toContain(saKeyJson);
    expect(secretValues).toContain(pgUrl);

    const printed = formatConfigForPrint(loaded);
    expect(printed).not.toContain(saKeyJson);
    expect(printed).not.toContain("yandex-mdb-private-key-secret-value");
    expect(printed).not.toContain(pgUrl);

    expect(() =>
      loadConfig(
        {
          DOPUSK_DATABASE_URL: "postgres://user:db-pass@localhost/dopusk",
          DOPUSK_KEYCLOAK_CLIENT_SECRET: "kc-secret",
          GITLAB_ADMIN_TOKEN: "gl-secret",
          PG_MDB_URL: pgUrl,
        },
        { profile: "worker", yaml: yamlWithYandexMdb },
      ),
    ).toThrow(/PG_MDB_SA_KEY_JSON/);

    expect(() =>
      loadConfig(
        {},
        {
          yaml: yamlWithYandexMdb.replace(
            "        clusterId: c9q1234567890abcdef0",
            "        clusterId: c9q1234567890abcdef0\n        privateKey: raw-secret",
          ),
        },
      ),
    ).toThrow(/systems\.2\.connection\.auth\.privateKey/);
  });

  it("requires federationNameId on the sign-in system when a yandex_mdb system sets federationId", () => {
    const pgMdb = `
  - code: pg-mdb
    name: Yandex MDB PG
    type: postgres
    connection:
      roles: [app_ro]
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
        federationId: dpgfedcba09876543210
    secrets:
      urlEnv: PG_MDB_URL
      yandexSaKeyJsonEnv: PG_MDB_SA_KEY_JSON`;
    const keycloakWithFederationNameId = BASE_YAML.replace(
      "      clientId: dopusk-service",
      "      clientId: dopusk-service\n      personAttributes:\n        federationNameId: yandexFederationNameId",
    );

    let caught: unknown;
    try {
      loadConfig({}, { yaml: `${BASE_YAML}${pgMdb}` });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).issues).toEqual([
      {
        path: "systems.2.connection.auth.federationId",
        message:
          'A yandex_mdb system with federationId requires connection.personAttributes.federationNameId on the sign-in system "keycloak" (auth.identitySystem)',
      },
    ]);

    const loaded = loadConfig({}, { yaml: `${keycloakWithFederationNameId}${pgMdb}` });
    expect(loaded.systems[0]?.connection).toMatchObject({
      personAttributes: { federationNameId: "yandexFederationNameId" },
    });
    expect(loaded.systems[2]?.connection).toMatchObject({
      auth: { federationId: "dpgfedcba09876543210" },
    });
  });
});
