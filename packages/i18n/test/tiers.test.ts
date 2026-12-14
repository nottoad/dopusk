import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkFirstScreenKeys, checkTiers } from "../scripts/check";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function webSources(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "dopusk-i18n-tiers-"));
  tempDirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text, "utf8");
  }
  return dir;
}

describe("two-tier catalogs", () => {
  const full = {
    "nav.home": "Home",
    "audit.title": "Audit",
    "settings.language.en": "English",
    "notify.approval.title": "Approval",
  };

  it("accepts core and rest that split the web keys", () => {
    const core = { "nav.home": "Home", "settings.language.en": "English" };
    expect(checkTiers("en", full, core, { "audit.title": "Audit" })).toEqual([]);
  });

  it("reports a key left out, a key in both, a stale copy and a server key", () => {
    const errors = checkTiers(
      "en",
      full,
      { "nav.home": "Start", "notify.approval.title": "Approval" },
      { "nav.home": "Home" },
    );

    expect(errors).toContain('EN key "audit.title" is in neither the core nor the rest catalog');
    expect(errors).toContain('EN key "nav.home" is in both the core and the rest catalog');
    expect(errors).toContain('EN core catalog text of "nav.home" differs from its section');
    expect(errors).toContain('EN core catalog has the unexpected key "notify.approval.title"');
  });

  it("reports first screen keys the core catalog lacks, following static imports only", () => {
    const src = webSources({
      "main.tsx": 'import "./routes/index";\n',
      "routes/__root.tsx": "export {};\n",
      "routes/login.tsx": "export {};\n",
      "routes/index.tsx": [
        'import { schema } from "./access";',
        'import { Home } from "../features/Home";',
        "export const page = [schema, Home];",
        "",
      ].join("\n"),
      "routes/access.tsx": 'export const schema = "audit.title";\n',
      "features/shell/AppShell.tsx": 'export const open = () => import("../Lazy");\n',
      "features/demo/DemoUnavailable.tsx": "export {};\n",
      "features/Home.tsx": [
        "export const Home = (t: (key: string) => string, code: string) => [",
        '  t("nav.home"),',
        '  t("settings.language.en"),',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder belongs to the file written here.
        "  t(`status.${code}`),",
        "];",
        "",
      ].join("\n"),
      "features/Lazy.tsx": 'export const title = "audit.title";\n',
    });
    const all = new Set(["nav.home", "audit.title", "settings.language.en", "status.active"]);

    expect(checkFirstScreenKeys(src, all, new Set(["nav.home"]))).toEqual([
      'features/Home.tsx: first screen key "settings.language.en" is not in the core catalog',
      'features/Home.tsx: first screen key "status.active" is not in the core catalog',
    ]);
  });
});
