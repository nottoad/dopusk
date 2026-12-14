import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { en } from "../src/catalog/en";
import { enCore } from "../src/catalog/en.core";
import { enRest } from "../src/catalog/en.rest";
import { jaCore } from "../src/catalog/ja.core";
import { jaRest } from "../src/catalog/ja.rest";
import { ru } from "../src/catalog/ru";
import { ruCore } from "../src/catalog/ru.core";
import { ruRest } from "../src/catalog/ru.rest";
import { zhCore } from "../src/catalog/zh.core";
import { zhRest } from "../src/catalog/zh.rest";
import { WRITING_REASON_CODES } from "../src/reasons";
import { getCatalog } from "../src/translate";
import { SUPPORTED_LOCALES } from "../src/types";

const RU_STOP_WORDS = [
  "был произведён",
  "было произведено",
  "осуществл",
  "является",
  "данный",
  "в связи с",
  "в целях",
  "к сожалению",
  "пожалуйста",
  "успешно",
  "упс",
  "ошибка сервера",
];

const EN_STOP_WORDS = [
  "please",
  "sorry",
  "oops",
  "successfully",
  "invalid",
  "an error occurred",
  "has been",
  "in order to",
  "kindly",
];

const RU_SHORT_WORDS_RE =
  /(?<![\p{L}\p{N}_-])(в|во|к|ко|с|со|у|о|об|и|а|на|по|до|за|от|не|ни|из|но) (?=[\p{L}\p{N}«„({])/iu;
const RU_DIGIT_SPACE_LETTER_RE = /(?<![A-Za-z0-9_])\d [\p{L}]/u;
const RU_NO_SPACE_RE = /№ [\d\p{L}{]/u;
const SPACE_BEFORE_EM_DASH_RE = / —/;

const TIERS = {
  en: { core: enCore, rest: enRest },
  ru: { core: ruCore, rest: ruRest },
  zh: { core: zhCore, rest: zhRest },
  ja: { core: jaCore, rest: jaRest },
};

// Only the server renders these; the web catalogs carry every other key.
const SERVER_KEY_RE = /^(?:notify|email)\./;

// What the panel renders before it fetches the rest of a catalog, relative to apps/web/src.
const FIRST_SCREEN_ENTRIES = [
  "main.tsx",
  "routes/__root.tsx",
  "routes/index.tsx",
  "routes/login.tsx",
  "features/shell/AppShell.tsx",
  "features/demo/DemoUnavailable.tsx",
];

const USER_FACING_ATTRS = new Set([
  "title",
  "placeholder",
  "aria-label",
  "alt",
  "label",
  "hint",
  "error",
  "description",
  "emptyTitle",
  "emptyDescription",
  "confirmLabel",
  "cancelLabel",
  "heading",
  "message",
]);

export interface I18nCheckOptions {
  rootDir?: string;
  ruCatalog?: Record<string, string>;
  enCatalog?: Record<string, string>;
  scanDirs?: string[];
}

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{[A-Za-z0-9_]+\}/g) ?? [];
  return [...new Set(matches)].sort();
}

function collectSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "node_modules" || entry === "dist" || entry === "coverage") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (
      (entry.endsWith(".tsx") || entry.endsWith(".ts")) &&
      !entry.endsWith(".test.ts") &&
      !entry.endsWith(".test.tsx") &&
      entry !== "routeTree.gen.ts"
    ) {
      files.push(full);
    }
  }
  return files;
}

function containsLetters(text: string): boolean {
  return /\p{L}/u.test(text);
}

function isSimpleStringLiteral(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return false;
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'" && quote !== "`") return false;
  if (trimmed[trimmed.length - 1] !== quote) return false;
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === quote) return false;
    if (quote === "`" && ch === "$" && trimmed[i + 1] === "{") return false;
  }
  return true;
}

function unescapeStringLiteral(raw: string): string {
  const trimmed = raw.trim();
  const quote = trimmed[0];
  const inner = trimmed.slice(1, -1);
  if (quote === '"') {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return inner;
    }
  }
  if (quote === "'") {
    return inner
      .replace(/\\(['"\\])/g, "$1")
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t");
  }
  if (quote === "`") {
    return inner
      .replace(/\\([`\\])/g, "$1")
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t");
  }
  return inner;
}

function extractUserFacingLiterals(rawExpr: string): string[] {
  const expr = rawExpr.trim().replace(/,$/, "").trim();
  if (isSimpleStringLiteral(expr)) {
    return [unescapeStringLiteral(expr)];
  }

  const segments: Array<{ text: string; prevOp: string | null; nextOp: string | null }> = [];
  let depth = 0;
  let quote: string | null = null;
  let segStart = 0;
  let prevOp: string | null = null;

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i] ?? "";
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && (ch === "?" || ch === ":")) {
      segments.push({ text: expr.slice(segStart, i).trim(), prevOp, nextOp: ch });
      prevOp = ch;
      segStart = i + 1;
    }
  }
  if (prevOp !== null) {
    segments.push({ text: expr.slice(segStart).trim(), prevOp, nextOp: null });
  }

  const values: string[] = [];
  for (const seg of segments) {
    if ((seg.prevOp === "?" || seg.prevOp === ":") && seg.nextOp !== "?") {
      if (isSimpleStringLiteral(seg.text)) {
        values.push(unescapeStringLiteral(seg.text));
      }
    }
  }
  return values;
}

function checkJsxFile(filePath: string, rootDir: string): string[] {
  if (!filePath.endsWith(".tsx")) {
    return [];
  }
  const sourceText = readFileSync(filePath, "utf8");
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  const js = transpiler.transformSync(sourceText);
  const rel = relative(rootDir, filePath).replaceAll("\\", "/");
  const errors: string[] = [];

  // Scan only props objects inside jsxDEV/jsx calls produced by Bun.Transpiler
  const lines = js.split(/\r?\n/);
  const jsxStack: Array<{ baseIndent: number; inChildrenArray: boolean }> = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (/jsx(?:DEV)?_[a-z0-9]+\([^,]+,\s*\{/.test(trimmed)) {
      jsxStack.push({ baseIndent: indent, inChildrenArray: false });
      continue;
    }

    if (jsxStack.length === 0) {
      continue;
    }

    const current = jsxStack[jsxStack.length - 1];
    if (!current) continue;

    if (trimmed.startsWith("}") && indent <= current.baseIndent) {
      jsxStack.pop();
      continue;
    }

    if (trimmed === "children: [") {
      current.inChildrenArray = true;
      continue;
    }

    if (current.inChildrenArray && (trimmed === "]" || trimmed === "],")) {
      current.inChildrenArray = false;
      continue;
    }

    // Only inspect direct properties of the current jsx props object (indent === baseIndent + 2)
    // or direct string items inside children: [ ... ] (indent === baseIndent + 4)
    if (indent === current.baseIndent + 2) {
      const childrenMatch = trimmed.match(/^children:\s*(.+)$/);
      if (childrenMatch?.[1]) {
        for (const rawValue of extractUserFacingLiterals(childrenMatch[1])) {
          const value = rawValue.trim();
          if (value.length > 0 && containsLetters(value)) {
            errors.push(`${rel}: string outside i18n catalog in JSX children: "${value}"`);
          }
        }
        continue;
      }

      const propMatch = trimmed.match(/^(?:"([A-Za-z0-9_-]+)"|([A-Za-z0-9_]+)):\s*(.+)$/);
      if (propMatch?.[3]) {
        const attrName = propMatch[1] ?? propMatch[2] ?? "";
        if (USER_FACING_ATTRS.has(attrName)) {
          for (const rawValue of extractUserFacingLiterals(propMatch[3])) {
            const value = rawValue.trim();
            if (value.length > 0 && containsLetters(value)) {
              errors.push(
                `${rel}: string outside i18n catalog in attribute ${attrName}="${value}"`,
              );
            }
          }
        }
      }
      continue;
    }

    if (current.inChildrenArray && indent === current.baseIndent + 4) {
      for (const rawValue of extractUserFacingLiterals(trimmed)) {
        const value = rawValue.trim();
        if (value.length > 0 && containsLetters(value)) {
          errors.push(`${rel}: string outside i18n catalog in JSX children: "${value}"`);
        }
      }
    }
  }

  return errors;
}

export function checkCatalogAgainstEnglish(
  language: string,
  catalog: Readonly<Record<string, string>>,
  enCatalog: Readonly<Record<string, string>>,
): string[] {
  const errors: string[] = [];
  const tag = language.toUpperCase();
  const enKeys = new Set(Object.keys(enCatalog));

  for (const key of enKeys) {
    if (!(key in catalog)) {
      errors.push(`Missing ${tag} translation for key "${key}"`);
    }
  }
  for (const key of Object.keys(catalog)) {
    if (!enKeys.has(key)) {
      errors.push(`Missing EN translation for key "${key}"`);
    }
  }

  for (const [group, codes] of Object.entries(WRITING_REASON_CODES)) {
    for (const code of codes) {
      const key = `reason.${group}.${code}`;
      if (!(key in catalog)) {
        errors.push(`Missing ${tag} reason code key "${key}"`);
      }
    }
  }

  for (const [key, value] of Object.entries(catalog)) {
    if (value.trim().length === 0) {
      errors.push(`Empty ${tag} value for key "${key}"`);
      continue;
    }
    const enValue = enCatalog[key];
    if (
      enValue !== undefined &&
      extractPlaceholders(value).join(",") !== extractPlaceholders(enValue).join(",")
    ) {
      errors.push(
        `Slot mismatch for key "${key}": ${tag}=[${extractPlaceholders(value).join(",")}] vs EN=[${extractPlaceholders(enValue).join(",")}]`,
      );
    }
  }

  return errors;
}

export function checkCatalogs(
  ruCatalog: Record<string, string>,
  enCatalog: Record<string, string>,
): string[] {
  const errors = checkCatalogAgainstEnglish("ru", ruCatalog, enCatalog);

  for (const [group, codes] of Object.entries(WRITING_REASON_CODES)) {
    for (const code of codes) {
      const key = `reason.${group}.${code}`;
      if (!(key in enCatalog)) {
        errors.push(`Missing EN reason code key "${key}"`);
      }
    }
  }

  for (const [key, value] of Object.entries(ruCatalog)) {
    if (value.trim().length === 0) continue;
    const normalized = value.replaceAll("\u00a0", " ").toLowerCase();
    for (const stop of RU_STOP_WORDS) {
      if (normalized.includes(stop)) {
        errors.push(`RU stop word "${stop}" found in key "${key}"`);
      }
    }
    if (RU_SHORT_WORDS_RE.test(value)) {
      errors.push(`RU missing NBSP after short preposition/conjunction in key "${key}"`);
    }
    if (RU_DIGIT_SPACE_LETTER_RE.test(value)) {
      errors.push(`RU missing NBSP between digit and word in key "${key}"`);
    }
    if (RU_NO_SPACE_RE.test(value)) {
      errors.push(`RU missing NBSP after № in key "${key}"`);
    }
    if (SPACE_BEFORE_EM_DASH_RE.test(value)) {
      errors.push(`RU missing NBSP before em-dash in key "${key}"`);
    }
    if (value.includes("...") || value.includes('"')) {
      errors.push(`RU typography rule violated (... or straight quote) in key "${key}"`);
    }
  }

  for (const [key, value] of Object.entries(enCatalog)) {
    if (value.trim().length === 0) {
      errors.push(`Empty EN value for key "${key}"`);
      continue;
    }
    const normalized = value.replaceAll("\u00a0", " ").toLowerCase();
    for (const stop of EN_STOP_WORDS) {
      const escaped = stop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`\\b${escaped}\\b`, "i");
      if (re.test(normalized)) {
        errors.push(`EN stop word "${stop}" found in key "${key}"`);
      }
    }
    if (value.includes("...") || value.includes('"')) {
      errors.push(`EN typography rule violated (... or straight quote) in key "${key}"`);
    }
  }

  return errors;
}

export function checkTiers(
  language: string,
  full: Readonly<Record<string, string>>,
  core: Readonly<Record<string, string>>,
  rest: Readonly<Record<string, string>>,
): string[] {
  const errors: string[] = [];
  const tag = language.toUpperCase();

  for (const key of Object.keys(full)) {
    if (!SERVER_KEY_RE.test(key) && !(key in core) && !(key in rest)) {
      errors.push(`${tag} key "${key}" is in neither the core nor the rest catalog`);
    }
  }
  for (const [tier, catalog] of [
    ["core", core],
    ["rest", rest],
  ] as const) {
    for (const [key, value] of Object.entries(catalog)) {
      if (SERVER_KEY_RE.test(key) || !(key in full)) {
        errors.push(`${tag} ${tier} catalog has the unexpected key "${key}"`);
      } else if (full[key] !== value) {
        errors.push(`${tag} ${tier} catalog text of "${key}" differs from its section`);
      }
    }
  }
  for (const key of Object.keys(core)) {
    if (key in rest) errors.push(`${tag} key "${key}" is in both the core and the rest catalog`);
  }

  return errors;
}

function resolveModule(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier);
  return [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
}

/**
 * Follows the static imports of the first screens and reports the keys they name that the core
 * catalog lacks. The route tree and other pages' route files are not followed: the router splits
 * their components off, and a first screen takes only their search schemas.
 */
export function checkFirstScreenKeys(
  webSrcDir: string,
  allKeys: ReadonlySet<string>,
  coreKeys: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  const queue: string[] = [];
  const seen = new Set<string>();

  for (const entry of FIRST_SCREEN_ENTRIES) {
    const file = join(webSrcDir, entry);
    if (existsSync(file)) queue.push(file);
    else errors.push(`first screen entry "${entry}" does not exist`);
  }

  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    const rel = relative(webSrcDir, file).replaceAll("\\", "/");

    for (const { kind, path } of transpiler.scanImports(source)) {
      if (kind !== "import-statement" || !path.startsWith(".")) continue;
      const next = resolveModule(file, path);
      if (!next || !/\.tsx?$/.test(next) || next.endsWith("routeTree.gen.ts")) continue;
      if (!relative(webSrcDir, next).startsWith("routes")) queue.push(next);
    }

    const missing = new Set<string>();
    for (const [, key] of source.matchAll(/["'`]([A-Za-z]+(?:\.[A-Za-z0-9_-]+)+)["'`]/g)) {
      if (key && allKeys.has(key) && !coreKeys.has(key)) missing.add(key);
    }
    for (const [, prefix] of source.matchAll(/`((?:[A-Za-z0-9_-]+\.)+)\$\{/g)) {
      for (const key of allKeys) {
        if (prefix && key.startsWith(prefix) && !SERVER_KEY_RE.test(key) && !coreKeys.has(key)) {
          missing.add(key);
        }
      }
    }
    for (const key of missing) {
      errors.push(`${rel}: first screen key "${key}" is not in the core catalog`);
    }
  }

  return errors;
}

export function runI18nCheck(options: I18nCheckOptions = {}): string[] {
  const rootDir = options.rootDir ?? resolve(import.meta.dir, "../../..");
  const ruCatalog = options.ruCatalog ?? ru;
  const enCatalog = options.enCatalog ?? en;
  const scanDirs = options.scanDirs ?? [
    join(rootDir, "apps", "web", "src"),
    join(rootDir, "packages", "ui", "src"),
  ];

  const errors = checkCatalogs(ruCatalog, enCatalog);
  for (const locale of SUPPORTED_LOCALES) {
    if (locale === "en" || locale === "ru") continue;
    errors.push(...checkCatalogAgainstEnglish(locale, getCatalog(locale), enCatalog));
  }
  for (const locale of SUPPORTED_LOCALES) {
    errors.push(...checkTiers(locale, getCatalog(locale), TIERS[locale].core, TIERS[locale].rest));
  }
  const webSrcDir = join(rootDir, "apps", "web", "src");
  if (existsSync(join(webSrcDir, "main.tsx"))) {
    errors.push(
      ...checkFirstScreenKeys(webSrcDir, new Set(Object.keys(en)), new Set(Object.keys(enCore))),
    );
  }
  for (const dir of scanDirs) {
    for (const file of collectSourceFiles(dir)) {
      errors.push(...checkJsxFile(file, rootDir));
    }
  }
  return errors;
}

if (import.meta.main) {
  const errors = runI18nCheck();
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(err);
    }
    process.exit(1);
  }
}
