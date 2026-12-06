import { expect, test } from "@playwright/test";
import {
  approveRequestInQueue,
  createKeycloakUser,
  getKeycloakGroupMemberUsernames,
  getKeycloakUser,
  STAND_USER_PASSWORD,
  signInInBrowser,
  startSsoSignIn,
  submitAccessRequest,
} from "./helpers";

test("Scenario 3: admin runs offboarding, account is disabled, sign-in is blocked, access is revoked", async ({
  browser,
}) => {
  const employee = await createKeycloakUser("s3");

  const employeeContext = await browser.newContext();
  const ownerContext = await browser.newContext();
  const adminContext = await browser.newContext();
  const blockedSignInContext = await browser.newContext();

  try {
    const employeePage = await employeeContext.newPage();
    await signInInBrowser(employeePage, employee.username);

    const requestId = await submitAccessRequest(
      employeePage,
      "QA Team",
      `Provision QA Team access before offboarding (${employee.username})`,
    );

    const ownerPage = await ownerContext.newPage();
    await signInInBrowser(ownerPage, "alice");
    await approveRequestInQueue(ownerPage, requestId, "Keycloak · qa-team", /Approved: QA Team/);

    await expect
      .poll(async () => await getKeycloakGroupMemberUsernames("/qa-team"), {
        timeout: 45_000,
        intervals: [1000],
      })
      .toContain(employee.username);

    const adminPage = await adminContext.newPage();
    await signInInBrowser(adminPage, "dopusk-admin");

    await adminPage.getByRole("link", { name: "People" }).click();
    await expect(adminPage).toHaveURL(/\/people/);

    // The directory's own field filters the list on the server; the unfiltered list is paged, and on a
    // long-lived stand the new person is not on its first page.
    await adminPage
      .getByRole("searchbox", { name: "Search people", exact: true })
      .fill(employee.fullName);
    await adminPage
      .locator("tbody")
      .getByRole("link", { name: employee.fullName, exact: true })
      .click();
    await expect(adminPage).toHaveURL(/\/people\/\d+/);

    await adminPage.getByRole("button", { name: "Offboard person" }).click();
    await adminPage.locator("#offboard-justification").fill("Employee offboarded in E2E check");
    await adminPage.locator("#offboard-confirm-login").fill(employee.username);
    await adminPage.getByRole("button", { name: `Offboard ${employee.fullName}` }).click();

    await expect(
      adminPage.getByText(
        "Sign-in is blocked, all accounts are disabled and all access is revoked.",
      ),
    ).toBeVisible({ timeout: 45_000 });
    await expect(adminPage.getByText("Disabled", { exact: true }).first()).toBeVisible();
    await expect(adminPage.getByText("Revoked", { exact: true }).first()).toBeVisible();

    await expect
      .poll(async () => (await getKeycloakUser(employee.username)).enabled, {
        timeout: 30_000,
        intervals: [1000],
      })
      .toBe(false);

    await expect
      .poll(async () => await getKeycloakGroupMemberUsernames("/qa-team"), {
        timeout: 30_000,
        intervals: [1000],
      })
      .not.toContain(employee.username);

    const meRes = await employeePage.request.get("/api/me");
    expect(meRes.status()).toBe(401);

    await employeePage.goto("/");
    await expect(employeePage).toHaveURL(/\/login/);

    const blockedPage = await blockedSignInContext.newPage();
    await startSsoSignIn(blockedPage);
    await blockedPage.locator("#username").fill(employee.username);
    await blockedPage.locator("#password").fill(STAND_USER_PASSWORD);
    await blockedPage.locator("#kc-login").click();

    await expect(
      blockedPage.locator(".kc-feedback-text, #input-error, [role='alert']").first(),
    ).toBeVisible();
    await expect(blockedPage).not.toHaveURL(/^http:\/\/localhost:3000\/?$/);
    const blockedMeRes = await blockedPage.request.get("/api/me");
    expect(blockedMeRes.status()).toBe(401);
  } finally {
    await employeeContext.close();
    await ownerContext.close();
    await adminContext.close();
    await blockedSignInContext.close();
  }
});
