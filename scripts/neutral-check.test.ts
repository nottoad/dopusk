import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkText, loadForbiddenWords } from "./neutral-check";

const SCRIPT_PATH = resolve(import.meta.dir, "neutral-check.ts");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "neutral-check-"));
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

// Assembled at run time: a literal here would be a finding of the check itself.
const FOREIGN = "ACME";
const foreignEnv = (kind: string) => [FOREIGN, kind, "ID"].join("_");
const foreignLabel = [FOREIGN.toLowerCase(), "dispatch"].join(".");
const ownEnv = (kind: string) => ["DOPUSK", kind, "ID"].join("_");
const ownLabel = ["dopusk", "dispatch"].join(".");

describe("neutral check: prefixes of dispatch variables and labels", () => {
  it("flags a variable with a prefix other than the project's", () => {
    const name = foreignEnv("DISPATCH");
    expect(checkText("x.ts", `const id = process.env.${name};`)).toEqual([
      `x.ts:1: foreign prefix in environment variable (${name})`,
    ]);
  });

  it("flags a task variable and a label of another prefix", () => {
    expect(checkText("x.ts", `process.env.${foreignEnv("TASK")}`)).toHaveLength(1);
    expect(checkText("x.ts", `labels["${foreignLabel}"] = id;`)).toEqual([
      `x.ts:1: foreign prefix in label (${foreignLabel})`,
    ]);
  });

  it("accepts the project's own names", () => {
    const text = `process.env.${ownEnv("DISPATCH")}; process.env.${ownEnv("TASK")}; labels["${ownLabel}"]`;
    expect(checkText("x.ts", text)).toEqual([]);
  });
});

describe("neutral check: optional DOPUSK_NEUTRAL_WORDS_FILE", () => {
  it("returns an empty word set when the path is unset or blank", () => {
    expect(loadForbiddenWords(undefined).size).toBe(0);
    expect(loadForbiddenWords("   ").size).toBe(0);
  });

  it("matches words from the file case-insensitively without printing the word", () => {
    const dir = makeTempDir();
    const wordsFile = join(dir, "words.txt");
    writeFileSync(wordsFile, "\n  ContosoWord  \n\n");

    const words = loadForbiddenWords(wordsFile);
    const findings = checkText("x.ts", "const tenant = 'contosoword';", words);
    expect(findings).toEqual(["x.ts:1: forbidden word"]);
    expect(findings[0]).not.toContain("contosoword");
  });

  it("fails the CLI check when DOPUSK_NEUTRAL_WORDS_FILE matches and passes when unset", () => {
    const dir = makeTempDir();
    const repoDir = join(dir, "repo");
    const wordsFile = join(dir, "words.txt");
    writeFileSync(wordsFile, "ContosoWord\n");

    const init = Bun.spawnSync(["git", "init", repoDir], { stdout: "pipe", stderr: "pipe" });
    expect(init.exitCode).toBe(0);
    writeFileSync(join(repoDir, "sample.txt"), "hello contosoword\n");
    const add = Bun.spawnSync(["git", "add", "sample.txt"], {
      cwd: repoDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(add.exitCode).toBe(0);

    const { DOPUSK_NEUTRAL_WORDS_FILE: _ignored, ...baseEnv } = process.env;

    const withFile = Bun.spawnSync(["bun", "run", SCRIPT_PATH], {
      cwd: repoDir,
      env: { ...baseEnv, DOPUSK_NEUTRAL_WORDS_FILE: wordsFile },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(withFile.exitCode).toBe(1);
    const stderr = withFile.stderr.toString("utf8");
    expect(stderr.trim()).toBe("sample.txt:1: forbidden word");
    expect(stderr.toLowerCase()).not.toContain("contosoword");

    const withoutFile = Bun.spawnSync(["bun", "run", SCRIPT_PATH], {
      cwd: repoDir,
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(withoutFile.exitCode).toBe(0);
    expect(withoutFile.stderr.toString("utf8")).toBe("");
  });
});

describe("neutral check: CJK text handling", () => {
  it("allows neutral Simplified Chinese documentation and site copy without false positives", () => {
    const words = new Set(["contosoword", "示例组织"]);
    const sample = [
      "按时授予权限，按时回收权限。",
      "使用 `dopusk audit verify` 校验哈希链，测试邮箱 alice@example.com，本地地址 127.0.0.1。",
      "在 observe（仅观察）与 enforce（强制执行）模式下运行权限对账。",
    ].join("\n");
    expect(checkText("README.zh.md", sample, words)).toEqual([]);
  });

  it("allows neutral Japanese documentation and site copy without false positives", () => {
    const words = new Set(["contosoword", "示例組織"]);
    const sample = [
      "アクセスは、時間通りに付与し、時間通りに取り上げる。",
      "`dopusk audit verify`でハッシュチェーンを検証します（alice@example.com、127.0.0.1）。",
      "`observe`（観察）モードと`enforce`（強制適用）モードでリコンサイルします。",
    ].join("\n");
    expect(checkText("README.ja.md", sample, words)).toEqual([]);
  });

  it("catches Latin and CJK forbidden words embedded in Japanese text without spaces", () => {
    const words = new Set(["contosoword", "示例組織", "acme科技"]);
    expect(checkText("docs/ja/test.md", "ContosoWordプラットフォームを接続", words)).toEqual([
      "docs/ja/test.md:1: forbidden word",
    ]);
    expect(checkText("docs/ja/test.md", "示例組織の内部チーム向け", words)).toEqual([
      "docs/ja/test.md:1: forbidden word",
    ]);
    expect(checkText("docs/ja/test.md", "ACME科技が管理する環境", words)).toEqual([
      "docs/ja/test.md:1: forbidden word",
    ]);
  });

  it("catches Latin and CJK forbidden words embedded in Chinese text without spaces", () => {
    const words = new Set(["contosoword", "示例组织", "acme科技"]);
    expect(checkText("docs/zh/test.md", "接入ContosoWord平台后自动同步", words)).toEqual([
      "docs/zh/test.md:1: forbidden word",
    ]);
    expect(checkText("docs/zh/test.md", "本指南面向示例组织内部团队", words)).toEqual([
      "docs/zh/test.md:1: forbidden word",
    ]);
    expect(checkText("docs/zh/test.md", "由ACME科技维护的环境", words)).toEqual([
      "docs/zh/test.md:1: forbidden word",
    ]);
  });

  it("catches non-neutral emails, internal domains, and foreign dispatch prefixes inside CJK text", () => {
    const email = ["ops", ["contoso", "invalid"].join(".")].join("@");
    const internalHost = ["auth", "corp", "internal"].join(".");
    const text = [
      `请联系${email}获取支持`,
      `访问${internalHost}查看详情`,
      `设置${foreignEnv("DISPATCH")}变量`,
    ].join("\n");
    expect(checkText("docs/zh/test.md", text)).toEqual([
      `docs/zh/test.md:1: forbidden email address (${email})`,
      `docs/zh/test.md:2: forbidden internal domain (${internalHost})`,
      `docs/zh/test.md:3: foreign prefix in environment variable (${foreignEnv("DISPATCH")})`,
    ]);
  });
});

describe("neutral check: email exemptions", () => {
  it("allows emails in funding.json while rejecting the same address elsewhere and keeping other checks in funding.json", () => {
    const projectEmail = ["hello", ["nottoad", "com"].join(".")].join("@");
    const internalHost = ["auth", "corp", "internal"].join(".");
    const forbiddenIp = ["10", "0", "0", "1"].join(".");
    const words = new Set(["contosoword"]);

    expect(
      checkText(
        "funding.json",
        `{"email": "${projectEmail}", "description": "Contact ${projectEmail}"}`,
      ),
    ).toEqual([]);

    expect(checkText("README.md", `Contact ${projectEmail}`)).toEqual([
      `README.md:1: forbidden email address (${projectEmail})`,
    ]);
    expect(checkText("docs/funding.json", `{"email": "${projectEmail}"}`)).toEqual([
      `docs/funding.json:1: forbidden email address (${projectEmail})`,
    ]);

    expect(
      checkText(
        "funding.json",
        [
          `{"email": "${projectEmail}",`,
          ` "note": "contosoword",`,
          ` "ip": "${forbiddenIp}",`,
          ` "host": "${internalHost}"}`,
        ].join("\n"),
        words,
      ),
    ).toEqual([
      "funding.json:2: forbidden word",
      `funding.json:3: forbidden IPv4 address (${forbiddenIp})`,
      `funding.json:4: forbidden internal domain (${internalHost})`,
    ]);
  });
});
