import { describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "@dopusk/config";
import { createCli, validateConfiguredConnections } from "../src/index";

const REPO_ROOT = join(import.meta.dir, "../../..");
const CLI_MAIN = join(REPO_ROOT, "apps/cli/src/main.ts");
const CONFIG_PATH = join(REPO_ROOT, "config.example.yaml");

function runConfigPrint(
  yamlText: string,
  extraEnv: Record<string, string> = {},
): { exitCode: number | null; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "dopusk-cli-conn-"));
  const configPath = join(dir, "config.yaml");
  writeFileSync(configPath, yamlText, "utf8");
  try {
    const proc = Bun.spawnSync(
      [
        "/usr/bin/env",
        "DOPUSK_ENV=test",
        `DOPUSK_CONFIG=${configPath}`,
        ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`),
        process.execPath,
        "run",
        CLI_MAIN,
        "config",
        "print",
      ],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("CLI system connection validation", () => {
  it("stops dopusk config print on an unknown key in GitLab connection.scope with the field path", () => {
    const yaml = [
      "app:",
      "  baseUrl: https://dopusk.example.com",
      "auth:",
      "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
      "  identitySystem: gitlab-sys",
      "systems:",
      "  - code: gitlab-sys",
      "    name: GitLab Sys",
      "    type: gitlab",
      "    connection:",
      "      baseUrl: https://git.example.com",
      "      scope:",
      "        group:",
      "          - example/tooling",
      "    secrets:",
      "      tokenEnv: GITLAB_ADMIN_TOKEN",
      "",
    ].join("\n");

    const res = runConfigPrint(yaml);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("systems.0.connection.scope");
    expect(res.stderr).toContain("group");
  });

  it("stops dopusk config print on an unknown key in Keycloak connection with the field path", () => {
    const yaml = [
      "app:",
      "  baseUrl: https://dopusk.example.com",
      "auth:",
      "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
      "  identitySystem: keycloak",
      "systems:",
      "  - code: keycloak",
      "    name: Keycloak",
      "    type: keycloak",
      "    connection:",
      "      baseUrl: https://idp.example.com",
      "      realm: main",
      "      clientId: dopusk-service",
      "      protectedAcounts:",
      "        - bot",
      "    secrets:",
      "      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET",
      "",
    ].join("\n");

    const res = runConfigPrint(yaml);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("systems.0.connection");
    expect(res.stderr).toContain("protectedAcounts");
  });

  it("redacts secret values if a connection validation error includes one", () => {
    const gitlabSecret = "glpat-val-999";
    const gitlabYaml = [
      "app:",
      "  baseUrl: https://dopusk.example.com",
      "auth:",
      "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
      "  identitySystem: gitlab-sys",
      "systems:",
      "  - code: gitlab-sys",
      "    name: GitLab Sys",
      "    type: gitlab",
      "    connection:",
      "      baseUrl: https://git.example.com",
      `      ${gitlabSecret}: true`,
      "    secrets:",
      "      tokenEnv: GITLAB_ADMIN_TOKEN",
      "",
    ].join("\n");

    const gitlabRes = runConfigPrint(gitlabYaml, { GITLAB_ADMIN_TOKEN: gitlabSecret });
    expect(gitlabRes.exitCode).toBe(1);
    expect(gitlabRes.stderr).toContain("systems.0.connection");
    expect(gitlabRes.stderr).toContain("***");
    expect(gitlabRes.stderr).not.toContain(gitlabSecret);

    const gitlabConfig = loadConfig(
      { DOPUSK_ENV: "test", GITLAB_ADMIN_TOKEN: gitlabSecret },
      { yaml: gitlabYaml },
    );
    let caught: unknown;
    try {
      validateConfiguredConnections(gitlabConfig);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const configError = caught as ConfigError;
    expect(configError.issues[0]?.message).toContain("***");
    expect(configError.issues[0]?.message).not.toContain(gitlabSecret);
    expect(configError.message).toContain("***");
    expect(configError.message).not.toContain(gitlabSecret);

    const keycloakSecret = "kc-val-999";
    const keycloakYaml = [
      "app:",
      "  baseUrl: https://dopusk.example.com",
      "auth:",
      "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
      "  identitySystem: keycloak",
      "systems:",
      "  - code: keycloak",
      "    name: Keycloak",
      "    type: keycloak",
      "    connection:",
      "      baseUrl: https://idp.example.com",
      "      realm: main",
      "      clientId: dopusk-service",
      "      forbiddenRoles:",
      "        clients:",
      `          ${keycloakSecret}: not-an-array`,
      "    secrets:",
      "      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET",
      "",
    ].join("\n");

    const keycloakRes = runConfigPrint(keycloakYaml, {
      DOPUSK_KEYCLOAK_CLIENT_SECRET: keycloakSecret,
    });
    expect(keycloakRes.exitCode).toBe(1);
    expect(keycloakRes.stderr).toContain("systems.0.connection.forbiddenRoles.clients.***");
    expect(keycloakRes.stderr).not.toContain(keycloakSecret);
  });

  it("prints config.example.yaml successfully with dopusk config print", () => {
    const proc = Bun.spawnSync(
      [
        "/usr/bin/env",
        "DOPUSK_ENV=test",
        `DOPUSK_CONFIG=${CONFIG_PATH}`,
        process.execPath,
        "run",
        CLI_MAIN,
        "config",
        "print",
      ],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toContain("systems:");
  });

  it("refuses createCli migrate before invoking runMigrate when systems[].connection is invalid", async () => {
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_DATABASE_URL: "postgres://dopusk:pass@localhost:5432/dopusk",
      },
      {
        profile: "migrate",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak",
          "systems:",
          "  - code: keycloak",
          "    name: Keycloak",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-service",
          "      protectedAcounts:",
          "        - bot",
          "",
        ].join("\n"),
      },
    );

    const runMigrate = mock(async () => {});
    const cli = createCli({ config, runMigrate });

    let caught: unknown;
    try {
      await cli.run(["migrate"]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).message).toContain("systems.0.connection");
    expect((caught as ConfigError).message).toContain("protectedAcounts");
    expect(runMigrate).not.toHaveBeenCalled();
  });
});
