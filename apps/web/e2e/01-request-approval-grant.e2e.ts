import { expect, test } from "@playwright/test";
import {
  approveRequestInQueue,
  createKeycloakUser,
  getKeycloakGroupMemberUsernames,
  signInInBrowser,
  submitAccessRequest,
} from "./helpers";

test("Scenario 1: employee submits a request, owner approves, member appears in Keycloak group", async ({
  browser,
}) => {
  const employee = await createKeycloakUser("s1");
  const initialMembers = await getKeycloakGroupMemberUsernames("/qa-team");
  expect(initialMembers).not.toContain(employee.username);

  const employeeContext = await browser.newContext();
  const ownerContext = await browser.newContext();

  try {
    const employeePage = await employeeContext.newPage();
    await signInInBrowser(employeePage, employee.username);

    const requestId = await submitAccessRequest(
      employeePage,
      "QA Team",
      `Need QA Team access for release smoke verification (${employee.username})`,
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

    await employeePage.goto("/access");
    const myAccessRow = employeePage
      .locator("tbody tr")
      .filter({ has: employeePage.getByText("Keycloak · qa-team", { exact: true }) });
    await expect(myAccessRow).toBeVisible();
    await expect(myAccessRow.getByText("Active", { exact: true })).toBeVisible();
  } finally {
    await employeeContext.close();
    await ownerContext.close();
  }
});
