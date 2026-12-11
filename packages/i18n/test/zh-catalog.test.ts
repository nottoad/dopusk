import { describe, expect, it } from "bun:test";
import { en } from "../src/catalog/en";
import { zh } from "../src/catalog/zh";

type Key = keyof typeof en;

// The only keys whose value stays identical to EN: symbols, placeholders, brands,
// technical identifiers, sample data and the names of the languages in the selector.
const KEPT_AS_EN = new Set<Key>([
  "audit.object.cli",
  "audit.object.numberMark",
  "audit.object.numberPrefix",
  "catalog.tags.more",
  "catalog.tags.option",
  "catalogAdmin.form.codePlaceholder",
  "catalogAdmin.form.externalObjectPlaceholder",
  "catalogAdmin.form.googleGroupPlaceholder",
  "catalogAdmin.form.groupPathPlaceholder",
  "catalogAdmin.form.sectionSsh",
  "common.countPlus",
  "coverage.level",
  "github.connection.appId",
  "github.connection.installationId",
  "github.connector",
  "hierarchy.preview.role",
  "kit.field.readonlyValue",
  "kit.mono.guestLogin",
  "kit.mono.login",
  "kit.mono.requestNumber",
  "kit.mono.sampleApprover",
  "kit.mono.sampleSystem",
  "kit.mono.serviceLogin",
  "kit.tiles.grpGitlab",
  "offboarding.step.remainingItem",
  "offboarding.step.remainingRoleItem",
  "panelSystems.type.gitlab",
  "panelSystems.type.github",
  "panelSystems.type.google-workspace",
  "panelSystems.type.tailscale",
  "panelSystems.type.headscale",
  "onboarding.emailPlaceholder",
  "onboarding.fullNamePlaceholder",
  "onboarding.loginPlaceholder",
  "requests.quotedComment",
  "resourceCard.requests.numberPrefix",
  "serviceIdentities.create.loginPlaceholder",
  "settings.approvals.one",
  "settings.registration.domains.placeholder",
  "settings.telemetry.report.deployment.compose",
  "settings.telemetry.report.deployment.helm",
  "setup.summary.signInFacts",
  "setup.summary.starLink",
  "shell.language.en",
  "shell.language.ja",
  "shell.language.ru",
  "shell.language.zh",
  "shell.projectLink",
  "ssh.principals",
  "systemDetail.connection.connectorGitlab",
  "systemDetail.connection.connectorGoogleWorkspace",
  "systemDetail.connection.connectorKeycloak",
  "systemDetail.connection.connectorKubernetes",
  "systemDetail.connection.pem.fingerprint",
  "vpn.devices.psk",
  "vpn.devices.protocol.amneziawg",
  "vpn.devices.protocol.openvpn",
  "vpn.devices.protocol.wireguard",
]);

function placeholders(value: string): string[] {
  return (value.match(/\{[A-Za-z0-9_]+\}/g) ?? []).sort();
}

describe("zh catalog", () => {
  const keys = Object.keys(en) as Key[];

  it("has the same keys as en", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
  });

  it("has no empty values", () => {
    const empty = keys.filter((key) => zh[key].trim().length === 0);
    expect(empty).toEqual([]);
  });

  it("keeps the placeholders of every en value", () => {
    const mismatched = keys.filter(
      (key) => placeholders(zh[key]).join(",") !== placeholders(en[key]).join(","),
    );
    expect(mismatched).toEqual([]);
  });

  it("equals en only for the keys kept as EN", () => {
    const sameAsEn = keys.filter((key) => zh[key] === en[key]);
    expect(sameAsEn.sort()).toEqual([...KEPT_AS_EN].sort());
  });
});
