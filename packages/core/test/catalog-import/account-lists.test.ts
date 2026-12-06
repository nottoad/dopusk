import { describe, expect, it } from "bun:test";
import {
  excludedImportAccounts,
  isExcludedImportAccount,
  parseImportAccountList,
} from "../../src/catalog-import/account-lists";

describe("import account list parsing and exclusion matching", () => {
  it("parses and normalizes connection.import account lists uniformly", () => {
    const connection = {
      import: {
        excludeAccounts: ["  SVC-Bot ", "u-42", "", "   ", 123],
        serviceAccounts: [" CI-User "],
        legacyAccounts: [" Legacy.One "],
        externalAccounts: [" Partner.User "],
      },
    };

    expect([...parseImportAccountList(connection, "excludeAccounts")]).toEqual(["svc-bot", "u-42"]);
    expect([...excludedImportAccounts(connection)]).toEqual(["svc-bot", "u-42"]);
    expect([...parseImportAccountList(connection, "serviceAccounts")]).toEqual(["ci-user"]);
    expect([...parseImportAccountList(connection, "legacyAccounts")]).toEqual(["legacy.one"]);
    expect([...parseImportAccountList(connection, "externalAccounts")]).toEqual(["partner.user"]);
    expect([...excludedImportAccounts(undefined)]).toEqual([]);
    expect([...excludedImportAccounts({ import: "invalid" })]).toEqual([]);
  });

  it("matches excludeAccounts by login or external id only, ignoring case and the snapshot email", () => {
    const connection = {
      import: {
        excludeAccounts: ["  Excl.Login ", "U-EXCL-ID", "excl.mailbox@example.com"],
      },
    };

    expect(isExcludedImportAccount(connection, { external_id: "u-1", login: "excl.login" })).toBe(
      true,
    );
    expect(
      isExcludedImportAccount(connection, { external_id: "u-excl-id", login: "other.user" }),
    ).toBe(true);
    expect(isExcludedImportAccount(connection, { external_id: "U-EXCL-ID", login: null })).toBe(
      true,
    );
    expect(
      isExcludedImportAccount(connection, {
        external_id: "u-2",
        login: "excl.mailbox@example.com",
      }),
    ).toBe(true);
    expect(isExcludedImportAccount(connection, { external_id: "u-3", login: "regular.user" })).toBe(
      false,
    );
    expect(isExcludedImportAccount(undefined, { external_id: "u-excl-id", login: null })).toBe(
      false,
    );
  });
});
