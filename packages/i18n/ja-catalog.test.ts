import { describe, expect, it } from "bun:test";
import { en } from "./src/catalog/en";
import { ja } from "./src/catalog/ja";

type Key = keyof typeof en;

// The only keys whose value stays identical to EN: symbols, patterns, brands,
// technical identifiers, sample data, the names of the languages in the selector
// and the "Now" block name (docs/ja/GLOSSARY.md).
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
  "common.countPlus",
  "coverage.level",
  "drift.managedByDopuskShort",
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
  "metrics.unit.ms",
  "myAccess.connection.tls",
  "myAccess.now.title",
  "offboarding.nowTitle",
  "onboarding.emailPlaceholder",
  "onboarding.fullNamePlaceholder",
  "onboarding.loginPlaceholder",
  "panelSystems.field.appId",
  "panelSystems.type.github",
  "panelSystems.type.gitlab",
  "panelSystems.type.google-workspace",
  "panelSystems.type.headscale",
  "panelSystems.type.tailscale",
  "requests.nowTitle",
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
  "systemDetail.connection.connectorGitlab",
  "systemDetail.connection.connectorGoogleWorkspace",
  "systemDetail.connection.connectorKeycloak",
  "systemDetail.connection.connectorKubernetes",
  "systemDetail.connection.pem.fingerprint",
  "vpn.devices.protocol.amneziawg",
  "vpn.devices.protocol.openvpn",
  "vpn.devices.protocol.wireguard",
  "vpn.devices.psk",
]);

function placeholders(value: string): string[] {
  return (value.match(/\{[A-Za-z0-9_]+\}/g) ?? []).sort();
}

describe("ja catalog", () => {
  const keys = Object.keys(en) as Key[];

  it("has the same keys as en", () => {
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
  });

  it("has no empty values", () => {
    const empty = keys.filter((key) => ja[key].trim().length === 0);
    expect(empty).toEqual([]);
  });

  it("keeps the placeholders of every en value", () => {
    const mismatched = keys.filter(
      (key) => placeholders(ja[key]).join(",") !== placeholders(en[key]).join(","),
    );
    expect(mismatched).toEqual([]);
  });

  it("equals en only for the keys kept as EN", () => {
    const sameAsEn = keys.filter((key) => ja[key] === en[key]);
    expect(sameAsEn.sort()).toEqual([...KEPT_AS_EN].sort());
  });
});
