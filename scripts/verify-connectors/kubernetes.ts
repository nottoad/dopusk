import { createKubernetesConnector } from "../../packages/connector-kubernetes/src/index";
import type { KubernetesVerifyConfig } from "./config";
import type { Row, Status } from "./report";
import type { RunOutcome, VerifyDeps } from "./suite";

const checks = ["permissions and admission policies", "grant view", "revoke view"] as const;
type Check = (typeof checks)[number];

export function planKubernetes(): Row[] {
  return [
    {
      system: "kubernetes",
      check: checks[0],
      status: "PLAN",
      detail:
        "Review allowed and denied permissions and try both admission policies with dry-run requests.",
    },
    {
      system: "kubernetes",
      check: checks[1],
      status: "PLAN",
      detail: "Create one namespaced view RoleBinding for the fixture user.",
    },
    {
      system: "kubernetes",
      check: checks[2],
      status: "PLAN",
      detail: "Remove the fixture RoleBinding from the test namespace.",
    },
  ];
}

export async function runKubernetes(
  config: KubernetesVerifyConfig,
  subject: string,
  fetch: VerifyDeps["fetch"],
): Promise<RunOutcome> {
  const rows: Row[] = [];
  function record(check: Check, status: Status, detail: string) {
    rows.push({ system: "kubernetes", check, status, detail });
  }
  function outcome(): RunOutcome {
    return {
      rows,
      passed: rows.filter(({ status }) => status === "PASS").length,
      failed: rows.filter(({ status }) => status === "FAIL").length,
      skipped: rows.filter(({ status }) => status === "SKIPPED").length,
    };
  }
  const connector = createKubernetesConnector(
    { connection: config.connection, secrets: { tokenEnv: config.token } },
    { checkNamespaceFence: true, fetch },
  );
  const check = await connector.check();
  if (!check.reachable || check.error || check.warnings.length > 0) {
    record(
      checks[0],
      "FAIL",
      [...check.missingPermissions, ...check.warnings, check.error?.code]
        .filter(Boolean)
        .join(", "),
    );
    record(checks[1], "SKIPPED", "Permissions or admission policy check failed.");
    record(checks[2], "SKIPPED", "The grant was skipped.");
    return outcome();
  }
  record(
    checks[0],
    "PASS",
    "Required permissions, denial probes and both admission policies passed.",
  );

  const ref = { object: `ns:${config.testNamespace}`, level: "view" };
  const account = { externalId: subject };
  try {
    const members = await connector.listMembers(ref.object);
    if (members.some(({ account }) => account.externalId === subject)) {
      throw new Error("The fixture user already has a binding.");
    }
  } catch (error) {
    record(
      checks[1],
      "FAIL",
      error instanceof Error ? error.message : "Could not check the fixture user.",
    );
    record(checks[2], "SKIPPED", "The grant was skipped.");
    return outcome();
  }

  try {
    const grant = await connector.grant(account, ref);
    const members = await connector.listMembers(ref.object);
    if (
      grant.result !== "changed" ||
      !members.some(
        ({ account, attrs }) => account.externalId === subject && attrs.level === "view",
      )
    ) {
      throw new Error("The fixture user did not receive a new view binding.");
    }
    record(checks[1], "PASS", "The fixture user has the view binding.");
  } catch (error) {
    record(
      checks[1],
      "FAIL",
      error instanceof Error ? error.message : "Could not verify the view binding.",
    );
  } finally {
    try {
      const revoke = await connector.revoke(account, ref);
      record(
        checks[2],
        "PASS",
        revoke.result === "changed"
          ? "The fixture binding was removed."
          : "The fixture binding is absent.",
      );
    } catch (error) {
      record(
        checks[2],
        "FAIL",
        error instanceof Error ? error.message : "Could not remove the fixture binding.",
      );
    }
  }
  return outcome();
}
