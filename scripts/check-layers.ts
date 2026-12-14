import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

interface LayerConfig {
  tiers: string[][];
  apps: string[];
  testOnly: string[];
  schemaOnlyFromConnectors: string[];
}

interface PackageManifest {
  name?: string;
  version?: string;
  private?: boolean;
  license?: string;
  type?: string;
  exports?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface WorkspacePkg {
  name: string;
  dir: string;
  manifest: PackageManifest;
  exportsKeys: Set<string>;
}

interface ParsedSource {
  specifiers: string[];
  strippedCode: string;
}

const DEFAULT_CONFIG_PATH = join(import.meta.dir, "package-layers.json");
const ASTRO_FRONTMATTER_OPEN = /^[^<{}]*?---/;
const NETWORK_MODULES = new Set([
  "node:http",
  "node:http2",
  "node:https",
  "node:net",
  "node:tls",
  "node:dgram",
]);
const NETWORK_CLIENT_PACKAGES = new Set([
  "http",
  "http2",
  "https",
  "net",
  "tls",
  "dgram",
  "axios",
  "node-fetch",
  "undici",
  "got",
  "ky",
  "superagent",
]);

function isNetworkSpecifier(spec: string): boolean {
  if (NETWORK_MODULES.has(spec) || NETWORK_CLIENT_PACKAGES.has(spec)) {
    return true;
  }
  const slash = spec.indexOf("/");
  if (slash !== -1) {
    return NETWORK_CLIENT_PACKAGES.has(spec.slice(0, slash));
  }
  return false;
}
const BIOME_IGNORE_LINE_RE = /\/\/\s*biome-ignore(?:-all|-start|-end)?\b(.*)$/;
const BIOME_IGNORE_VALID_RE = /^\s+[^:\s]+(?:\([^)]*\))?\s*:\s*\S+/;
const CLOCK_GUARDED_PACKAGES = new Set(["@dopusk/core", "@dopusk/api", "@dopusk/worker"]);
const DIRECT_CLOCK_READ_RE =
  /\bDate\s*\.\s*now\s*\(|\bnew\s+Date\s*\(\s*\)|\bnew\s+Date\b(?!\s*\()|(?<![.\w$])Date\s*\(\s*\)/;

function toPosix(p: string): string {
  return p.replaceAll("\\", "/");
}

function loadLayerConfig(rootDir: string): LayerConfig {
  const localConfigPath = join(rootDir, "scripts", "package-layers.json");
  const configPath = existsSync(localConfigPath) ? localConfigPath : DEFAULT_CONFIG_PATH;
  return JSON.parse(readFileSync(configPath, "utf8")) as LayerConfig;
}

function discoverWorkspaces(rootDir: string): WorkspacePkg[] {
  const result: WorkspacePkg[] = [];
  for (const parent of ["apps", "packages"]) {
    const parentDir = join(rootDir, parent);
    if (!existsSync(parentDir)) continue;
    for (const entry of readdirSync(parentDir).sort()) {
      const pkgDir = join(parentDir, entry);
      if (!statSync(pkgDir).isDirectory()) continue;
      const manifestPath = join(pkgDir, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
      if (!manifest.name) {
        throw new Error(`Missing package name in ${toPosix(relative(rootDir, manifestPath))}`);
      }
      const exportsKeys = new Set(manifest.exports ? Object.keys(manifest.exports) : ["."]);
      result.push({ name: manifest.name, dir: pkgDir, manifest, exportsKeys });
    }
  }
  return result;
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "node_modules" || entry === "dist" || entry === "coverage") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (/\.(?:tsx?|astro)$/.test(entry)) {
      files.push(full);
    }
  }
  return files;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function scanRegExp(source: string, start: number): { closingSlash: number | null; end: number } {
  let inClass = false;
  let i = start + 1;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\") {
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      break;
    } else if (ch === "[") {
      inClass = true;
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "/" && !inClass) {
      let end = i + 1;
      while (/[A-Za-z]/.test(source[end] ?? "")) end += 1;
      return { closingSlash: i, end };
    }
  }
  return { closingSlash: null, end: i };
}

function findAstroClosingFence(source: string, start: number): number | undefined {
  const templateStack: number[] = [];
  let slashIsRegex = true;
  let i = start;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    const depth = templateStack.at(-1);
    if (depth === 0) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        templateStack[templateStack.length - 1] = 1;
        slashIsRegex = true;
        i += 2;
        continue;
      }
      if (ch === "`") {
        templateStack.pop();
        slashIsRegex = false;
      }
      i += 1;
      continue;
    }

    if (depth === undefined && ch === "-" && source.startsWith("---", i)) return i;
    if (ch === "/" && next === "/") {
      const newline = source.indexOf("\n", i + 2);
      i = newline === -1 ? source.length : newline;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close === -1 ? source.length : close + 2;
      continue;
    }
    if (ch === "/" && slashIsRegex) {
      const regex = scanRegExp(source, i);
      slashIsRegex = regex.closingSlash === null;
      i = regex.end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i += 1;
      while (i < source.length && source[i] !== ch && source[i] !== "\r" && source[i] !== "\n") {
        i += source[i] === "\\" ? 2 : 1;
      }
      slashIsRegex = source[i] !== ch;
      if (!slashIsRegex) i += 1;
      continue;
    }
    if (ch === "`") templateStack.push(0);
    if (depth !== undefined && ch === "{") templateStack[templateStack.length - 1] = depth + 1;
    if (depth !== undefined && ch === "}") {
      templateStack[templateStack.length - 1] = depth - 1;
      slashIsRegex = false;
    } else if (ch !== " " && ch !== "\t") {
      slashIsRegex = ch !== ")" && ch !== "]" && !isIdentChar(ch);
    }
    i += 1;
  }
  return undefined;
}

function astroFrontmatter(source: string): string | null {
  const opening = ASTRO_FRONTMATTER_OPEN.exec(source)?.[0];
  if (!opening) return "";
  const end = findAstroClosingFence(source, opening.length);
  if (end === undefined) return null;
  // Keep the frontmatter line numbers in diagnostics.
  return opening.replace(/[^\r\n]/g, "") + source.slice(opening.length, end);
}

function parses(transpiler: Bun.Transpiler, source: string): boolean {
  try {
    transpiler.scan(source);
    return true;
  } catch {
    return false;
  }
}

function isRegExpLiteral(
  transpiler: Bun.Transpiler,
  source: string,
  start: number,
  closingSlash: number,
): boolean {
  const prefix = source.slice(0, start + 1);
  const suffix = source.slice(closingSlash);
  // An assertion parses inside a regex but not after a division operator.
  // A line break also parses in JSX text, but cannot occur inside a regex.
  return (
    parses(transpiler, `${prefix}(?=x)${suffix}`) && !parses(transpiler, `${prefix}\n${suffix}`)
  );
}

/**
 * Strips comments and literal contents,
 * while also recording string literals that follow module import/export/require syntax.
 */
function parseSource(source: string, transpiler: Bun.Transpiler): ParsedSource {
  const strippedChars: string[] = [];
  const tokens: Array<{ kind: "word" | "punct" | "str"; value: string }> = [];
  let i = 0;
  const templateStack: number[] = [];

  const scanString = (quote: "'" | '"'): string => {
    let val = "";
    i += 1;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        break;
      }
      if (ch === "\n") {
        strippedChars.push("\n");
      }
      val += ch;
      i += 1;
    }
    return val;
  };

  const scanTemplateText = () => {
    i += 1;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        strippedChars.push("`");
        i += 1;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        strippedChars.push("${");
        templateStack.push(1);
        i += 2;
        return;
      }
      if (ch === "\n") strippedChars.push("\n");
      i += 1;
    }
  };

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") strippedChars.push("\n");
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === "/") {
      const regex = scanRegExp(source, i);
      if (
        regex.closingSlash !== null &&
        isRegExpLiteral(transpiler, source, i, regex.closingSlash)
      ) {
        i = regex.end;
        strippedChars.push(" ");
        tokens.push({ kind: "punct", value: "/" });
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      const val = scanString(ch);
      strippedChars.push(ch, ch);
      tokens.push({ kind: "str", value: val });
      continue;
    }

    if (ch === "`") {
      strippedChars.push("`");
      scanTemplateText();
      continue;
    }

    if (ch === "}" && templateStack.length > 0) {
      const top = (templateStack[templateStack.length - 1] ?? 1) - 1;
      if (top === 0) {
        templateStack.pop();
        strippedChars.push("}");
        scanTemplateText();
        continue;
      }
      templateStack[templateStack.length - 1] = top;
      strippedChars.push("}");
      tokens.push({ kind: "punct", value: "}" });
      i += 1;
      continue;
    }

    if (ch === "{" && templateStack.length > 0) {
      templateStack[templateStack.length - 1] = (templateStack[templateStack.length - 1] ?? 0) + 1;
    }

    if (isIdentChar(ch)) {
      let word = "";
      while (i < source.length && isIdentChar(source[i])) {
        const wch = source[i] ?? "";
        word += wch;
        strippedChars.push(wch);
        i += 1;
      }
      tokens.push({ kind: "word", value: word });
      continue;
    }

    strippedChars.push(ch ?? "");
    if (ch !== undefined && !/\s/.test(ch)) {
      tokens.push({ kind: "punct", value: ch });
    }
    i += 1;
  }

  const specifiers: string[] = [];
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    const next = tokens[t + 1];
    const next2 = tokens[t + 2];
    if (!tok) continue;

    // Static side-effect import: import "spec"
    if (tok.kind === "word" && tok.value === "import" && next?.kind === "str") {
      specifiers.push(next.value);
      continue;
    }

    // Dynamic import("spec") or require("spec")
    if (
      tok.kind === "word" &&
      (tok.value === "import" || tok.value === "require") &&
      next?.kind === "punct" &&
      next.value === "(" &&
      next2?.kind === "str"
    ) {
      specifiers.push(next2.value);
      continue;
    }

    // Static import/export ... from "spec"
    if (tok.kind === "word" && tok.value === "from" && next?.kind === "str") {
      // Ensure it is part of an import/export declaration (preceded by }, *, or identifier)
      const prev = tokens[t - 1];
      if (
        prev &&
        (prev.kind === "word" ||
          (prev.kind === "punct" && (prev.value === "}" || prev.value === "*")))
      ) {
        specifiers.push(next.value);
      }
    }
  }

  return {
    specifiers: [...new Set(specifiers)],
    strippedCode: strippedChars.join(""),
  };
}

function splitDopuskSpecifier(spec: string): { pkg: string; subpath: string } {
  const parts = spec.split("/");
  const pkg = `${parts[0]}/${parts[1]}`;
  const subpath = parts.length > 2 ? `/${parts.slice(2).join("/")}` : "";
  return { pkg, subpath };
}

function isConnectorPkg(pkgName: string): boolean {
  return pkgName.startsWith("@dopusk/connector-") && pkgName !== "@dopusk/connector-kit";
}

function isElysiaSpecifier(spec: string): boolean {
  return spec === "elysia" || spec.startsWith("elysia/");
}

function allowsElysia(pkgName: string): boolean {
  return pkgName === "@dopusk/contract" || pkgName === "@dopusk/api";
}

function findCycles(graph: Map<string, Set<string>>): string[][] {
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenKeys = new Set<string>();

  const dfs = (node: string): void => {
    state.set(node, "visiting");
    stack.push(node);

    const neighbors = [...(graph.get(node) ?? [])].sort();
    for (const next of neighbors) {
      const nextState = state.get(next);
      if (nextState === "visiting") {
        const idx = stack.indexOf(next);
        if (idx !== -1) {
          const cycle = [...stack.slice(idx), next];
          const key = cycle.join("->");
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            cycles.push(cycle);
          }
        }
      } else if (!nextState) {
        dfs(next);
      }
    }

    stack.pop();
    state.set(node, "visited");
  };

  for (const node of [...graph.keys()].sort()) {
    if (!state.has(node)) {
      dfs(node);
    }
  }

  return cycles;
}

function checkManifest(
  ws: WorkspacePkg,
  rootDir: string,
  tierMap: Map<string, number>,
  appsSet: Set<string>,
  testOnlySet: Set<string>,
  schemaOnlySet: Set<string>,
  knownPackages: Set<string>,
  graph: Map<string, Set<string>>,
  errors: string[],
): void {
  const relManifest = `${toPosix(relative(rootDir, ws.dir))}/package.json`;
  const m = ws.manifest;

  if (m.type !== undefined && m.type !== "module") {
    errors.push(`${relManifest}: "type" must be "module"`);
  }
  if (m.private !== undefined && m.private !== true) {
    errors.push(`${relManifest}: "private" must be true`);
  }
  if (m.version !== undefined && m.version !== "0.0.0") {
    errors.push(`${relManifest}: "version" must be "0.0.0"`);
  }
  if (m.license !== undefined && m.license !== "Apache-2.0") {
    errors.push(`${relManifest}: "license" must be "Apache-2.0"`);
  }

  if (m.exports) {
    for (const [key, target] of Object.entries(m.exports)) {
      const allowedKey =
        key === "." ||
        key === "./testing" ||
        (isConnectorPkg(ws.name) && key === "./schema") ||
        (ws.name === "@dopusk/contract" && key === "./app") ||
        (ws.name === "@dopusk/i18n" && key === "./client") ||
        (ws.name === "@dopusk/ui" && (key === "./styles.css" || key === "./art"));
      if (!allowedKey) {
        errors.push(`${relManifest}: disallowed export key "${key}"`);
      } else if (key === "." && target !== "./src/index.ts") {
        errors.push(`${relManifest}: export "." must point to "./src/index.ts"`);
      } else if (key === "./schema" && target !== "./src/schema.ts") {
        errors.push(`${relManifest}: export "./schema" must point to "./src/schema.ts"`);
      } else if (key === "./app" && target !== "./src/app.ts") {
        errors.push(`${relManifest}: export "./app" must point to "./src/app.ts"`);
      } else if (key === "./client" && target !== "./src/client.ts") {
        errors.push(`${relManifest}: export "./client" must point to "./src/client.ts"`);
      } else if (key === "./testing" && target !== "./testing/index.ts") {
        errors.push(`${relManifest}: export "./testing" must point to "./testing/index.ts"`);
      } else if (key === "./styles.css" && target !== "./src/styles/index.css") {
        errors.push(`${relManifest}: export "./styles.css" must point to "./src/styles/index.css"`);
      } else if (key === "./art" && target !== "./src/art/dopusk-art.ts") {
        errors.push(`${relManifest}: export "./art" must point to "./src/art/dopusk-art.ts"`);
      }
    }
  }

  const checkDepGroup = (group: Record<string, string> | undefined, isDev: boolean): void => {
    if (!group) return;
    for (const [dep, version] of Object.entries(group)) {
      if (isElysiaSpecifier(dep) && !allowsElysia(ws.name)) {
        errors.push(`${relManifest}: "elysia" is allowed only in @dopusk/contract and @dopusk/api`);
      }

      if (ws.name === "@dopusk/api" && !isDev && isNetworkSpecifier(dep)) {
        errors.push(`${relManifest}: network client "${dep}" is forbidden in @dopusk/api`);
      }

      if (!dep.startsWith("@dopusk/")) {
        if (version !== "catalog:") {
          errors.push(
            `${relManifest}: external dependency ${dep} must use "catalog:", got "${version}"`,
          );
        }
        continue;
      }

      if (version !== "workspace:*") {
        errors.push(
          `${relManifest}: workspace dependency ${dep} must use "workspace:*", got "${version}"`,
        );
      }

      if (dep === ws.name) {
        errors.push(`${relManifest}: self-dependency ${dep} is forbidden`);
        continue;
      }

      if (!knownPackages.has(dep)) {
        errors.push(`${relManifest}: unknown workspace dependency ${dep}`);
        continue;
      }

      if (testOnlySet.has(dep)) {
        if (!isDev) {
          errors.push(`${relManifest}: ${dep} may only appear in devDependencies`);
        }
        continue;
      }

      if (!isDev) {
        graph.get(ws.name)?.add(dep);
      }

      if (appsSet.has(ws.name)) {
        if (appsSet.has(dep)) {
          errors.push(`${relManifest}: apps may not depend on apps (${ws.name} -> ${dep})`);
        }
        continue;
      }

      if (testOnlySet.has(ws.name)) {
        if (appsSet.has(dep)) {
          errors.push(`${relManifest}: ${ws.name} may not depend on app ${dep}`);
        }
        continue;
      }

      const srcTier = tierMap.get(ws.name);
      const dstTier = tierMap.get(dep);
      if (srcTier !== undefined && appsSet.has(dep)) {
        errors.push(`${relManifest}: package ${ws.name} may not depend on app ${dep}`);
      } else if (srcTier !== undefined && dstTier !== undefined && dstTier > srcTier) {
        const allowConnectorSchema = schemaOnlySet.has(ws.name) && isConnectorPkg(dep);
        if (!allowConnectorSchema) {
          errors.push(
            `${relManifest}: disallowed layer dependency ${ws.name} (tier ${srcTier}) -> ${dep} (tier ${dstTier})`,
          );
        }
      }
    }
  };

  checkDepGroup(m.dependencies, false);
  checkDepGroup(m.peerDependencies, false);
  checkDepGroup(m.devDependencies, true);
}

export function checkLayers(rootDir: string = process.cwd()): string[] {
  const config = loadLayerConfig(rootDir);
  const tierMap = new Map<string, number>();
  config.tiers.forEach((tierPkgs, idx) => {
    for (const pkg of tierPkgs) {
      tierMap.set(pkg, idx);
    }
  });
  const appsSet = new Set(config.apps);
  const testOnlySet = new Set(config.testOnly);
  const schemaOnlySet = new Set(config.schemaOnlyFromConnectors);

  const workspaces = discoverWorkspaces(rootDir);
  const byName = new Map(workspaces.map((ws) => [ws.name, ws]));
  const knownPackages = new Set(byName.keys());
  const errors: string[] = [];
  const graph = new Map<string, Set<string>>();

  for (const ws of workspaces) {
    graph.set(ws.name, new Set());
    const isKnown = tierMap.has(ws.name) || appsSet.has(ws.name) || testOnlySet.has(ws.name);
    if (!isKnown) {
      errors.push(
        `${toPosix(relative(rootDir, ws.dir))}: package ${ws.name} is missing from package-layers.json`,
      );
      continue;
    }
    checkManifest(
      ws,
      rootDir,
      tierMap,
      appsSet,
      testOnlySet,
      schemaOnlySet,
      knownPackages,
      graph,
      errors,
    );
  }

  const transpiler = new Bun.Transpiler({ loader: "tsx" });

  for (const ws of workspaces) {
    for (const file of collectSourceFiles(ws.dir)) {
      const relRoot = toPosix(relative(rootDir, file));
      const relPkg = toPosix(relative(ws.dir, file));
      const inSrc = relPkg === "src" || relPkg.startsWith("src/");
      const isTestFile = /\.(?:test|spec)\.[cm]?tsx?$/.test(relPkg) || relPkg.startsWith("test/");

      if (inSrc && /\.(?:test|spec)\.[cm]?tsx?$/.test(relPkg)) {
        errors.push(`${relRoot}: test files must live outside src/`);
      }

      const fileText = readFileSync(file, "utf8");
      const source = file.endsWith(".astro") ? astroFrontmatter(fileText) : fileText;
      if (source === null) {
        errors.push(`${relRoot}: unterminated Astro frontmatter`);
        continue;
      }
      const { specifiers, strippedCode } = parseSource(source, transpiler);

      // Check biome-ignore comments carry a reason
      const lines = source.split(/\r?\n/);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const line = lines[lineIdx] ?? "";
        const m = line.match(BIOME_IGNORE_LINE_RE);
        if (m && !BIOME_IGNORE_VALID_RE.test(m[1] ?? "")) {
          errors.push(`${relRoot}:${lineIdx + 1}: biome-ignore must include ": <reason>"`);
        }
      }

      // Check process.env / Bun.env boundary
      const envAllowed =
        relRoot.startsWith("packages/config/") || /^apps\/[^/]+\/src\/main\.ts$/.test(relRoot);
      if (!envAllowed && /\b(?:process|Bun)\s*\.\s*env\b/.test(strippedCode)) {
        errors.push(
          `${relRoot}: process.env and Bun.env are allowed only in packages/config and apps/*/src/main.ts`,
        );
      }

      // Check @dopusk/core runtime purity (src/)
      if (ws.name === "@dopusk/core" && inSrc) {
        if (/\bBun\s*(?:\.|\[)/.test(strippedCode)) {
          errors.push(`${relRoot}: Bun.* is forbidden in @dopusk/core`);
        }
        if (/(?:^|[^.\w$])fetch\b|\bglobalThis\s*\.\s*fetch\b/.test(strippedCode)) {
          errors.push(`${relRoot}: fetch is forbidden in @dopusk/core`);
        }
        for (const imp of transpiler.scanImports(source)) {
          if (imp.path.startsWith("node:")) {
            errors.push(
              `${relRoot}: runtime import "${imp.path}" is forbidden in @dopusk/core (type-only allowed)`,
            );
          }
        }
      }

      // Check Clock boundary: forbid Date.now() and zero-argument new Date() in core, api, worker
      if (CLOCK_GUARDED_PACKAGES.has(ws.name) && inSrc && DIRECT_CLOCK_READ_RE.test(strippedCode)) {
        errors.push(
          `${relRoot}: direct system time read (Date.now() or new Date()) is forbidden in ${ws.name}; use Clock`,
        );
      }

      // Check connector schema.ts has no network code
      if (/^packages\/connector-(?!kit$)[^/]+\/src\/schema\.ts$/.test(relRoot)) {
        if (
          /(?:^|[^.\w$])fetch\b|\bglobalThis\s*\.\s*fetch\b|\bWebSocket\b|\bBun\s*\.\s*(?:serve|connect)\b/.test(
            strippedCode,
          )
        ) {
          errors.push(`${relRoot}: network code is forbidden in connector schema`);
        }
      }

      // Check @dopusk/api has no outbound network clients in src/; only the sign-in module
      // reaches the identity provider, and only with fetch.
      if (ws.name === "@dopusk/api" && inSrc) {
        const usesFetch = /(?:^|[^.\w$])fetch\b(?!\s*:)|\bglobalThis\s*\.\s*fetch\b/.test(
          strippedCode,
        );
        const usesOtherClient = /\bWebSocket\b|\bBun\s*\.\s*connect\b/.test(strippedCode);
        if (usesOtherClient || (usesFetch && relPkg !== "src/auth.ts")) {
          errors.push(`${relRoot}: outbound network call is forbidden in @dopusk/api`);
        }
      }

      // Check imports and exports
      for (const spec of specifiers) {
        if (spec.startsWith(".")) {
          const resolved = resolve(dirname(file), spec);
          const relTarget = relative(ws.dir, resolved);
          if (relTarget.startsWith("..") || isAbsolute(relTarget)) {
            errors.push(
              `${relRoot}: relative import "${spec}" crosses package boundary; use @dopusk/*`,
            );
          }
          continue;
        }

        if (isElysiaSpecifier(spec) && !allowsElysia(ws.name)) {
          errors.push(`${relRoot}: "elysia" is allowed only in @dopusk/contract and @dopusk/api`);
          continue;
        }

        if (ws.name === "@dopusk/core" && inSrc) {
          if (spec === "bun" || spec.startsWith("bun:")) {
            errors.push(`${relRoot}: "${spec}" is forbidden in @dopusk/core`);
          }
          if (spec.startsWith("@elysiajs/")) {
            errors.push(`${relRoot}: "${spec}" is forbidden in @dopusk/core`);
          }
        }

        if (/^packages\/connector-(?!kit$)[^/]+\/src\/schema\.ts$/.test(relRoot)) {
          if (NETWORK_MODULES.has(spec)) {
            errors.push(`${relRoot}: network module "${spec}" is forbidden in connector schema`);
          }
        }

        if (ws.name === "@dopusk/api" && inSrc && isNetworkSpecifier(spec)) {
          errors.push(`${relRoot}: network module "${spec}" is forbidden in @dopusk/api`);
        }

        if (!spec.startsWith("@dopusk/")) {
          continue;
        }

        const { pkg, subpath } = splitDopuskSpecifier(spec);
        if (pkg === ws.name) {
          errors.push(`${relRoot}: self-import "${spec}" is forbidden; use a relative import`);
          continue;
        }

        const targetWs = byName.get(pkg);
        if (!targetWs) {
          errors.push(`${relRoot}: unknown workspace import "${spec}"`);
          continue;
        }

        // The app factory and OpenAPI generator pull the whole server stack into a bundle.
        if (spec === "@dopusk/contract/app" && !allowsElysia(ws.name)) {
          errors.push(`${relRoot}: "${spec}" is allowed only in @dopusk/contract and @dopusk/api`);
          continue;
        }

        const exportKey = subpath === "" ? "." : `.${subpath}`;
        if (!targetWs.exportsKeys.has(exportKey)) {
          errors.push(`${relRoot}: deep import "${spec}" past package exports is forbidden`);
        }

        if (testOnlySet.has(pkg)) {
          if (inSrc || !isTestFile) {
            errors.push(`${relRoot}: ${pkg} may only be imported from test files outside src/`);
          }
          continue;
        }

        if (subpath === "/testing") {
          const isWebMockFile = relRoot.startsWith("apps/web/src/mocks/");
          if (!isWebMockFile && (inSrc || !isTestFile)) {
            errors.push(
              `${relRoot}: ${spec} may only be imported from test files (test/ or *.test.ts) outside src/ or apps/web/src/mocks/**`,
            );
          }
          continue;
        }

        graph.get(ws.name)?.add(pkg);

        if (schemaOnlySet.has(ws.name) && isConnectorPkg(pkg)) {
          if (subpath !== "/schema") {
            errors.push(`${relRoot}: ${ws.name} may import only ${pkg}/schema, got "${spec}"`);
          }
          continue;
        }

        if (appsSet.has(ws.name)) {
          if (appsSet.has(pkg)) {
            errors.push(`${relRoot}: apps may not import apps (${ws.name} -> ${spec})`);
          }
          continue;
        }

        if (testOnlySet.has(ws.name)) {
          if (appsSet.has(pkg)) {
            errors.push(`${relRoot}: ${ws.name} may not import app ${spec}`);
          }
          continue;
        }

        const srcTier = tierMap.get(ws.name);
        const dstTier = tierMap.get(pkg);
        if (srcTier !== undefined && appsSet.has(pkg)) {
          errors.push(`${relRoot}: package ${ws.name} may not import app ${spec}`);
        } else if (srcTier !== undefined && dstTier !== undefined && dstTier > srcTier) {
          errors.push(
            `${relRoot}: disallowed layer import ${ws.name} (tier ${srcTier}) -> ${spec} (tier ${dstTier})`,
          );
        }
      }
    }
  }

  for (const cycle of findCycles(graph)) {
    errors.push(`dependency cycle detected: ${cycle.join(" -> ")}`);
  }

  return errors;
}

if (import.meta.main) {
  const errors = checkLayers(process.cwd());
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(err);
    }
    process.exit(1);
  }
}
