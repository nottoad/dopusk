import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const KC_BASE_URL = "http://127.0.0.1:8080";
const STAND_REALM = "dopusk-test";
const KC_ADMIN_USER = "admin";
const KC_ADMIN_PASS = "test-bootstrap-admin-password";

export const STAND_USER_PASSWORD = "test-user-password";

interface KeycloakGroupRep {
  id: string;
  name: string;
  path: string;
}

interface KeycloakUserRep {
  id: string;
  username: string;
  enabled: boolean;
}

export interface E2eUser {
  username: string;
  email: string;
  fullName: string;
}

async function getKeycloakMasterToken(): Promise<string> {
  const res = await fetch(`${KC_BASE_URL}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "password",
      client_id: "admin-cli",
      username: KC_ADMIN_USER,
      password: KC_ADMIN_PASS,
    }),
  });
  if (!res.ok) {
    throw new Error(`Keycloak master token request failed: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error("Keycloak master token response missing access_token");
  }
  return data.access_token;
}

function encodeGroupPath(groupPath: string): string {
  return groupPath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export async function getKeycloakGroupMemberUsernames(groupPath: string): Promise<string[]> {
  const token = await getKeycloakMasterToken();
  const encodedPath = encodeGroupPath(groupPath);
  const groupRes = await fetch(
    `${KC_BASE_URL}/admin/realms/${STAND_REALM}/group-by-path/${encodedPath}`,
    {
      headers: { authorization: `Bearer ${token}` },
    },
  );
  if (!groupRes.ok) {
    throw new Error(`Keycloak group lookup failed for ${groupPath}: HTTP ${groupRes.status}`);
  }
  const group = (await groupRes.json()) as KeycloakGroupRep;

  const membersRes = await fetch(
    `${KC_BASE_URL}/admin/realms/${STAND_REALM}/groups/${encodeURIComponent(group.id)}/members?first=0&max=100`,
    {
      headers: { authorization: `Bearer ${token}` },
    },
  );
  if (!membersRes.ok) {
    throw new Error(`Keycloak members lookup failed for ${groupPath}: HTTP ${membersRes.status}`);
  }
  const members = (await membersRes.json()) as KeycloakUserRep[];
  return members.map((member) => member.username);
}

export async function createKeycloakUser(prefix: string): Promise<E2eUser> {
  const token = await getKeycloakMasterToken();
  const suffix = `${Date.now().toString(36)}${crypto.randomUUID().replaceAll("-", "")}`;
  const username = `e2e${prefix}${suffix}`;
  const firstName = "E2E";
  const lastName = `${prefix.toUpperCase()} ${suffix}`;
  const email = `${username}@example.com`;

  const res = await fetch(`${KC_BASE_URL}/admin/realms/${STAND_REALM}/users`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      username,
      email,
      emailVerified: true,
      enabled: true,
      firstName,
      lastName,
      credentials: [
        {
          type: "password",
          value: STAND_USER_PASSWORD,
          temporary: false,
        },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`Keycloak user creation failed for ${username}: HTTP ${res.status}`);
  }

  return {
    username,
    email,
    fullName: `${firstName} ${lastName}`,
  };
}

export async function getKeycloakUser(username: string): Promise<KeycloakUserRep> {
  const token = await getKeycloakMasterToken();
  const res = await fetch(
    `${KC_BASE_URL}/admin/realms/${STAND_REALM}/users?username=${encodeURIComponent(username)}&exact=true`,
    {
      headers: { authorization: `Bearer ${token}` },
    },
  );
  if (!res.ok) {
    throw new Error(`Keycloak user lookup failed for ${username}: HTTP ${res.status}`);
  }
  const users = (await res.json()) as KeycloakUserRep[];
  const user = users.find((entry) => entry.username === username);
  if (!user) {
    throw new Error(`Keycloak user ${username} not found`);
  }
  return user;
}

export async function startSsoSignIn(page: Page): Promise<void> {
  await page.goto("/login");
  const ssoButton = page.getByRole("button", { name: "Sign in with SSO" });
  await expect(ssoButton).toBeVisible();

  for (let attempt = 0; attempt <= 3; attempt += 1) {
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().includes("/api/auth/sign-in/social") && res.request().method() === "POST",
      ),
      attempt === 0 ? ssoButton.click() : page.getByRole("button", { name: "Retry" }).click(),
    ]);

    if (response.status() !== 429) {
      expect(response.ok()).toBe(true);
      await page.waitForSelector("#kc-form-login");
      return;
    }

    const retryAfterSec = Number(response.headers()["x-retry-after"] ?? "10");
    const retryDeadline = Date.now() + Math.max(1, retryAfterSec) * 1000;
    await expect
      .poll(() => Date.now() >= retryDeadline, {
        timeout: Math.max(15_000, (retryAfterSec + 5) * 1000),
        intervals: [500],
      })
      .toBe(true);
  }

  throw new Error("Exceeded rate-limit retries starting SSO sign-in");
}

export async function signInInBrowser(
  page: Page,
  username: string,
  password: string = STAND_USER_PASSWORD,
): Promise<void> {
  await startSsoSignIn(page);
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.locator("#kc-login").click();

  // Existing stand accounts (such as alice or dopusk-admin) may carry another locale from earlier runs.
  await expect(page.getByRole("complementary").getByRole("link").first()).toBeVisible({
    timeout: 20_000,
  });

  const meRes = await page.request.get("/api/me");
  expect(meRes.ok()).toBe(true);
  const me = (await meRes.json()) as { locale?: string };
  if (me.locale !== "en") {
    const patchRes = await page.request.patch("/api/me", { data: { locale: "en" } });
    expect(patchRes.ok()).toBe(true);
    await page.reload();
  }

  await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible({
    timeout: 20_000,
  });
}

export async function submitAccessRequest(
  page: Page,
  itemName: string,
  justification: string,
): Promise<string> {
  await page.getByRole("link", { name: "Catalog", exact: true }).click();
  await expect(page).toHaveURL(/\/catalog/);

  const row = page
    .locator("tbody tr")
    .filter({ has: page.getByRole("link", { name: itemName, exact: true }) });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: /^Add to request: / }).click();

  await page.getByRole("button", { name: "Continue to request" }).click();
  await page.getByRole("button", { name: "Next: duration and justification" }).click();
  await expect(page).toHaveURL(/\/requests\/new/);

  await page.locator("#request-justification").fill(justification);
  await page.getByRole("button", { name: "Review request" }).click();
  await expect(page).toHaveURL(/\/requests\/new\/review/);

  await page.getByRole("button", { name: "Send request" }).click();
  await expect(page).toHaveURL(/\/requests\/\d+/);
  await expect(page.getByText("Pending", { exact: true })).toBeVisible();

  const match = page.url().match(/\/requests\/(\d+)/);
  if (!match?.[1]) {
    throw new Error(`Could not extract request ID from URL: ${page.url()}`);
  }
  return match[1];
}

export async function approveRequestInQueue(
  page: Page,
  requestId: string,
  systemAndCode: string,
  expectedToast: RegExp,
): Promise<void> {
  await page.getByRole("link", { name: /Approvals/ }).click();
  await expect(page).toHaveURL(/\/approvals/);

  const approvalRow = page
    .locator("tr.grp-row", { has: page.locator(`a[href="/requests/${requestId}"]`) })
    .locator("xpath=following-sibling::tr[1]")
    .filter({ has: page.getByText(systemAndCode, { exact: true }) });
  await expect(approvalRow).toBeVisible();
  await approvalRow.getByRole("button", { name: "Approve" }).click();

  await expect(page.getByText(expectedToast)).toBeVisible();
}

export function shiftStandClock(offset: string): void {
  execFileSync("bun", ["run", "stand:clock", offset], {
    cwd: REPO_ROOT,
    stdio: "pipe",
  });
}
