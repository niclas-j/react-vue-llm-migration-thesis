/**
 * Transfer des Test-Setups (Bericht c2-setup-ursachen, Fixe F1 und F4 bis F7): Setup-Dateien,
 * Globals, Testumgebung und Test-Assets des Quellrepos werden erkannt, damit der Harness sie im
 * Ziel-Scaffold nachbilden kann. Das Setup ist Testinfrastruktur, kein Migrationsgegenstand: es
 * liegt im Bündel unter `test_setup/` (nicht unter `closure/` oder `tests/`) und geht nie ans LLM.
 *
 * Framework-Regel: Setup-Dateien sind oft an das Quellframework gebunden (z. B.
 * `configure()` aus `@testing-library/react`, Enzyme-Adapter, `@vue/test-utils`-Plugins). Im
 * Zielframework wären sie falsch oder nicht auflösbar. Eine Setup-Datei wird deshalb nur dann
 * wörtlich übernommen, wenn weder sie noch ihre First-Party-Importe ein framework-spezifisches
 * Paket, eine Komponente (.vue/.jsx/.tsx) oder einen Migrationsgegenstand (Closure- oder
 * Testdatei) importieren und alle Pakete pinbar sind. Andernfalls übernimmt der Transfer aus der
 * Datei nur die framework-agnostischen Seiteneffekt-Importe (`import 'whatwg-fetch'`,
 * jest-dom) und protokolliert den Rest unter `skipped`. Globals, Polyfills, Mocks (msw,
 * jest-fetch-mock) und Matcher (jest-dom, jest-axe) sind framework-agnostisch und bleiben so
 * erhalten. Importe inerter Werkzeuge (jest-preview) blockieren nicht; der Harness ersetzt sie
 * durch No-ops. Ebenso framework-neutral sind die Optionen von Testing Library `configure({...})`
 * (etwa `testIdAttribute`): sie werden unabhängig von der Variante (dom/react/vue) als Literale
 * übernommen, auch aus Setup-Dateien, die selbst nicht kopiert werden.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { builtinModules } from "node:module";
import { ts } from "ts-morph";
import { isFrameworkCoupled, packageName } from "./closure.js";
import { resolutionCandidates } from "./repo.js";
import {
  TEST_SETUP_ASSETS_DIR,
  TEST_SETUP_FILES_DIR,
  TEST_SETUP_TRANSFER_SCHEMA,
  isInertTooling,
  type JsonValue,
  type TestSetupTransfer,
} from "./test-setup-schema.js";

export {
  TEST_SETUP_ASSETS_DIR,
  TEST_SETUP_FILES_DIR,
  TEST_SETUP_TRANSFER_SCHEMA,
  type JsonValue,
  type TestSetupTransfer,
};

export interface TestSetupCopy {
  from: string;
  /** Bündel-relativer Zielpfad. */
  to: string;
}

export interface DetectTransferOptions {
  /** Paket-relative Pfade der Closure- und Testdateien (Migrations- bzw. Portierungsgegenstand). */
  migrationFiles: readonly string[];
  /** Paket-relative Pfade der Quelltests samt Helfern (Asset-Suche, Event-Shim). */
  testFiles: readonly string[];
  /** Gepinnte Version eines Pakets aus dem Quell-Lockfile; null = nicht pinbar. */
  pin: (name: string) => string | null;
}

const CONFIG_NAMES = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
  "jest.config.js",
  "jest.config.cjs",
  "jest.config.mjs",
  "jest.config.ts",
  "jest.config.json",
];

const CODE_EXT = /\.(?:[mc]?[jt]sx?|vue)$/;
const COMPONENT_EXT = /\.(?:vue|jsx|tsx)$/;
const NODE_BUILTINS = new Set(builtinModules);
const JEST_DOM = /^@testing-library\/jest-dom(?:\/.*)?$/;
/** Framework-spezifische Pakete zusätzlich zur kuratierten Liste (closure.ts): Namenssegment
 *  react/vue/preact/svelte/angular sowie Test-Werkzeuge, die ein Framework voraussetzen. */
const FRAMEWORK_NAME = /(^|[^a-z])(vue|vueuse|react|preact|svelte|angular)([^a-z]|$)/i;
const FRAMEWORK_TOOLING =
  /^(?:enzyme(?:-.*)?|@wojtekmaj\/enzyme-.*|jest-styled-components|@nuxt\/.*)$/;
/** Testrunner-Pakete stellt das Scaffold selbst (eigene Vitest-Version); sie werden weder
 *  gepinnt noch als Blocker gewertet. */
const RUNNER_PACKAGE = /^(?:vitest|@vitest\/.*)$/;
/** Runner-Plugins mit Laufzeitwirkung im Test (Worker-Polyfill): als Setup-Import übernommen; die
 *  Version richtet der Harness an der Scaffold-Vitest-Version aus. */
const RUNNER_SETUP_EFFECT = new Set(["@vitest/web-worker"]);
/** Jest-Globals, die die Testumgebung selbst stellt; ein Überschreiben zerstörte sie. */
const ENVIRONMENT_GLOBALS = new Set([
  "window",
  "document",
  "navigator",
  "location",
  "self",
  "global",
  "globalThis",
  "process",
]);
const ASSET_EXT =
  "gif|png|jpe?g|webp|avif|bmp|ico|svg|mdx?|txt|csv|tsv|html?|xml|ya?ml|wasm|bin|pdf|woff2?|ttf|otf|mp3|mp4|wav|webm|zip|gz";
const ASSET_LITERAL = new RegExp(
  `['"\`]([^'"\`\\s]*\\.(?:${ASSET_EXT}))(?:\\?(?:raw|url))?['"\`]`,
  "gi",
);
const FS_READ =
  /\b(?:readFileSync|readFile|createReadStream|readJson(?:Sync)?)\b|\?(?:raw|url)['"`]/;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const EVENT_VIEW = /\bview\s*:\s*window\b/;
const TESTING_LIBRARY = /^@testing-library\/(?!jest-dom|user-event)[a-z-]+$/;

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

function inside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isFrameworkSpecificPackage(name: string): boolean {
  return (
    ["react", "react-dom", "vue"].includes(name) ||
    FRAMEWORK_NAME.test(name) ||
    FRAMEWORK_TOOLING.test(name) ||
    isFrameworkCoupled(name)
  );
}

interface ConfigText {
  abs: string;
  rel: string;
  dir: string;
  text: string;
  json: unknown | null;
}

function jsonOf(abs: string, text: string): unknown | null {
  if (!abs.endsWith(".json")) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Konfigurationen in Vorrangreihenfolge: Paketwurzel vor Repowurzel, Jest-`projects` direkt
 *  hinter ihrer Hauptkonfiguration. */
function collectConfigs(
  repoRoot: string,
  sourceRoot: string,
  testFiles: readonly string[] = [],
): ConfigText[] {
  const out: ConfigText[] = [];
  const seen = new Set<string>();
  const add = (abs: string, text: string, json: unknown | null = jsonOf(abs, text)) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    out.push({
      abs,
      rel: toPosix(path.relative(repoRoot, abs)) || path.basename(abs),
      dir: path.dirname(abs),
      text,
      json,
    });
    for (const project of jestProjects(text)) {
      const projectAbs = path.resolve(path.dirname(abs), project);
      if (!inside(repoRoot, projectAbs)) continue;
      const projectText = readText(projectAbs);
      if (projectText !== null) add(projectAbs, projectText);
    }
  };
  for (const root of [...new Set([path.resolve(sourceRoot), path.resolve(repoRoot)])]) {
    const pkgPath = path.join(root, "package.json");
    const pkgText = readText(pkgPath);
    if (pkgText !== null) {
      try {
        const jest = (JSON.parse(pkgText) as { jest?: unknown }).jest;
        if (jest && typeof jest === "object") add(pkgPath, JSON.stringify(jest), jest);
      } catch {
        /* kaputte package.json: keine Jest-Konfiguration */
      }
    }
    for (const name of CONFIG_NAMES) {
      const abs = path.join(root, name);
      const text = readText(abs);
      if (text !== null) add(abs, text);
    }
  }
  // Vitest-`projects` (Verzeichnisse/Globs mit eigener Konfiguration) gelten für die Tests darunter
  // vorrangig vor der Wurzelkonfiguration, die sie per mergeConfig nur erweitern.
  const testAbs = testFiles.map((rel) => path.resolve(sourceRoot, rel));
  const projectConfigs: ConfigText[] = [];
  for (const config of out.slice()) {
    for (const dir of vitestProjectDirs(config.text, config.dir)) {
      if (!inside(repoRoot, dir) || !testAbs.some((file) => inside(dir, file))) continue;
      for (const name of CONFIG_NAMES.filter((n) => n.startsWith("vite"))) {
        const abs = path.join(dir, name);
        const text = seen.has(abs) ? null : readText(abs);
        if (text === null) continue;
        const before = out.length;
        add(abs, text);
        projectConfigs.push(...out.splice(before));
      }
    }
  }
  return [...projectConfigs, ...out];
}

/** Verzeichnisse der Vitest-`projects`-Einträge; unterstützt feste Pfade und ein abschließendes
 *  `/*` (alle direkten Unterverzeichnisse). Konfigurationsdateien als Eintrag deckt jestProjects ab. */
function vitestProjectDirs(text: string, baseDir: string): string[] {
  const match = /\bprojects"?\s*:\s*\[([^\]]*)\]/.exec(text);
  if (!match) return [];
  const dirs: string[] = [];
  for (const literal of match[1].match(/['"`][^'"`]*['"`]/g) ?? []) {
    const entry = literal.slice(1, -1);
    if (/\.(?:[mc]?[jt]s|json)$/.test(entry) || entry.startsWith("!")) continue;
    if (entry.endsWith("/*")) {
      const parent = path.resolve(baseDir, entry.slice(0, -2));
      if (/[*?{[]/.test(entry.slice(0, -2))) continue;
      try {
        for (const child of fs.readdirSync(parent, { withFileTypes: true }))
          if (child.isDirectory()) dirs.push(path.join(parent, child.name));
      } catch {
        /* Verzeichnis fehlt */
      }
    } else if (!/[*?{[]/.test(entry)) {
      dirs.push(path.resolve(baseDir, entry));
    }
  }
  return dirs;
}

function jestProjects(text: string): string[] {
  const match = /\bprojects"?\s*:\s*\[([^\]]*)\]/.exec(text);
  if (!match) return [];
  return (match[1].match(/['"`][^'"`]*['"`]/g) ?? [])
    .map((s) => s.slice(1, -1).replace(/^<rootDir>\/?/, "./"))
    .filter((s) => /\.(?:[mc]?[jt]s|json)$/.test(s));
}

function setupSpecs(text: string): string[] {
  const out: string[] = [];
  const field = /\b(?:setupFiles|setupFilesAfterEnv)"?\s*:\s*(\[[^\]]*\]|['"`][^'"`]*['"`])/g;
  for (let m = field.exec(text); m; m = field.exec(text)) {
    for (const s of m[1].match(/['"`][^'"`]*['"`]/g) ?? []) out.push(s.slice(1, -1));
  }
  return out;
}

function normalizeEnvironment(value: string): TestSetupTransfer["environment"] {
  if (/happy-dom/.test(value)) return "happy-dom";
  if (/jsdom/.test(value)) return "jsdom";
  if (/(^|[-/])node$/.test(value)) return "node";
  return null;
}

/** Umgebung per Kommandozeile im Testskript (überschreibt die Konfiguration): `vitest --dom`
 *  (happy-dom), `vitest --environment X`, `jest --env X` bzw. `--testEnvironment X`. */
const SCRIPT_ENVIRONMENT: {
  runner: "jest" | "vitest";
  re: RegExp;
  value: (m: RegExpExecArray) => string;
}[] = [
  { runner: "vitest", re: /\bvitest\b[^&|;]*?\s--dom\b/, value: () => "happy-dom" },
  {
    runner: "vitest",
    re: /\bvitest\b[^&|;]*?\s--environment[= ]['"]?([\w-]+)/,
    value: (m) => m[1]!,
  },
  {
    runner: "jest",
    re: /\b(?:jest|react-scripts\s+test)\b[^&|;]*?\s--(?:env|testEnvironment)[= ]['"]?([\w-]+)/,
    value: (m) => m[1]!,
  },
];

/** Per Kommandozeile gesetzte Testumgebung eines Skripttexts, optional nur für einen Runner. */
export function scriptEnvironment(script: string, runner?: "jest" | "vitest"): string | null {
  for (const flag of SCRIPT_ENVIRONMENT) {
    if (runner && flag.runner !== runner) continue;
    const match = flag.re.exec(script);
    if (match && normalizeEnvironment(flag.value(match)) !== null) return flag.value(match);
  }
  return null;
}

/** Skripte, aus denen Runner-Flags gelesen werden: `test` und `test:*`. */
export function isTestScriptName(name: string): boolean {
  return /^test(?::|$)/.test(name);
}

function detectEnvironment(
  configs: ConfigText[],
  scripts: readonly { file: string; script: string }[] = [],
): TestSetupTransfer["environmentSource"] {
  for (const { file, script } of scripts) {
    const value = scriptEnvironment(script);
    if (value !== null) return { value, file };
  }
  const re = /\b(?:testEnvironment|environment)"?\s*:\s*['"`]([^'"`]+)['"`]/;
  for (const config of configs) {
    const match = re.exec(config.text);
    if (match && normalizeEnvironment(match[1]) !== null)
      return { value: match[1], file: config.rel };
  }
  return null;
}

/** Jest setzt die jsdom-Dokument-URL standardmäßig auf `http://localhost/`, Vitest auf
 *  `http://localhost:3000/`; portierte Tests mit absoluten URLs hängen daran. */
export const JEST_DEFAULT_TEST_URL = "http://localhost/";
const EXPLICIT_TEST_URL = [
  /\btestURL"?\s*:\s*['"`]([^'"`]+)['"`]/,
  /\btestEnvironmentOptions"?\s*:\s*\{[^{}]*?\burl"?\s*:\s*['"`]([^'"`]+)['"`]/,
  /\benvironmentOptions"?\s*:\s*\{[^{}]*?\bjsdom"?\s*:\s*\{[^{}]*?\burl"?\s*:\s*['"`]([^'"`]+)['"`]/,
];
const JEST_CONFIG = /(?:^|\/)(?:jest\.config\.[cm]?[jt]s|jest\.config\.json|package\.json)$/;
const VITEST_CONFIG = /(?:^|\/)(?:vitest|vite)\.config\.[cm]?[jt]s$/;
const JEST_SCRIPT = /\b(?:jest|react-scripts\s+test|craco\s+test|react-app-rewired\s+test)\b/;

/** Testrunner der Quelltests: Jest bei Jest-Konfiguration (package.json#jest, jest.config.*) oder
 *  Jest-Testskript, Vitest bei Vitest-Konfiguration mit `test`-Block bzw. Vitest-Testskript; das
 *  Testskript entscheidet, wenn beide Konfigurationen vorliegen. */
export function detectTestRunner(
  configs: readonly { rel: string; text: string }[],
  testScripts: readonly string[],
): "jest" | "vitest" | null {
  const jestConfig = configs.some((config) => JEST_CONFIG.test(config.rel));
  const vitestConfig = configs.some(
    (config) =>
      VITEST_CONFIG.test(config.rel) &&
      (/vitest\.config/.test(config.rel) || /\btest\s*:\s*\{/.test(config.text)),
  );
  const scriptVitest = testScripts.some((script) => /\bvitest\b/.test(script));
  const scriptJest = testScripts.some((script) => JEST_SCRIPT.test(script));
  if (scriptVitest && !scriptJest) return "vitest";
  if (scriptJest && !scriptVitest) return "jest";
  if (jestConfig && !vitestConfig) return "jest";
  if (vitestConfig && !jestConfig) return "vitest";
  return null;
}

/** Dokument-URL wie im Original: explizite Konfiguration vor dem Jest-Standard. */
export function detectTestUrl(
  configs: readonly { rel: string; text: string }[],
  runner: "jest" | "vitest" | null,
): TestSetupTransfer["testUrl"] {
  for (const config of configs)
    for (const pattern of EXPLICIT_TEST_URL) {
      const match = pattern.exec(config.text);
      if (match) return { value: match[1], file: config.rel, quelle: "konfiguration" };
    }
  if (runner === "jest")
    return { value: JEST_DEFAULT_TEST_URL, file: "jest", quelle: "jest-standard" };
  return null;
}

function testScripts(
  repoRoot: string,
  roots: readonly string[],
): { file: string; script: string }[] {
  const out: { file: string; script: string }[] = [];
  for (const root of roots) {
    const file = path.join(root, "package.json");
    try {
      const scripts = JSON.parse(readText(file) ?? "{}")?.scripts;
      for (const [name, script] of Object.entries(scripts ?? {}))
        if (isTestScriptName(name) && typeof script === "string")
          out.push({ file: toPosix(path.relative(repoRoot, file)), script });
    } catch {
      /* kaputte package.json: kein Testskript */
    }
  }
  return out;
}

const SHORTHAND_MODULE = /^[ \t]*declare\s+module\s+(['"])([^'"*]+)\1\s*;/gm;
const MODULE_REFERENCE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"]+)\1/g;
const DTS_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next"]);

/** Bare-Specifier, die die Dateien importieren (statisch, dynamisch, require). */
export function referencedBareSpecifiers(codes: readonly string[]): Set<string> {
  const specs = new Set<string>();
  for (const code of codes)
    for (const match of code.matchAll(MODULE_REFERENCE)) {
      const spec = match[2]!;
      if (!spec.startsWith(".") && !spec.startsWith("/")) specs.add(spec);
    }
  return specs;
}

function declarationFiles(root: string, depth = 0, prefix = ""): string[] {
  if (depth > 6) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(root, prefix), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!DTS_SKIP_DIRS.has(entry.name)) out.push(...declarationFiles(root, depth + 1, rel));
    } else if (entry.name.endsWith(".d.ts")) out.push(rel);
  }
  return out;
}

/** Kurzdeklarationen `declare module "x";` aus den .d.ts-Dateien des Quellprojekts, beschränkt auf
 *  Module, die `specs` enthält (Pfade relativ zu `repoRoot`). */
export function detectAmbientModules(
  repoRoot: string,
  sourceRoot: string,
  specs: ReadonlySet<string>,
): { spec: string; file: string }[] {
  const found = new Map<string, string>();
  for (const rel of declarationFiles(sourceRoot).sort()) {
    const abs = path.join(sourceRoot, rel);
    const text = readText(abs) ?? "";
    for (const match of text.matchAll(SHORTHAND_MODULE)) {
      const spec = match[2]!;
      if (specs.has(spec) && !found.has(spec))
        found.set(spec, toPosix(path.relative(repoRoot, abs)));
    }
  }
  return [...found].map(([spec, file]) => ({ spec, file }));
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function literalValue(node: ts.Expression): JsonValue | undefined {
  if (ts.isParenthesizedExpression(node)) return literalValue(node.expression);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
    return literalValue(node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(node.operand)
  )
    return -Number(node.operand.text);
  if (ts.isArrayLiteralExpression(node)) {
    const values = node.elements.map((element) => literalValue(element));
    return values.every((value) => value !== undefined) ? (values as JsonValue[]) : undefined;
  }
  if (ts.isObjectLiteralExpression(node)) {
    const out: Record<string, JsonValue> = {};
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) return undefined;
      const key = propertyName(property.name);
      const value = literalValue(property.initializer);
      if (key === null || value === undefined) return undefined;
      out[key] = value;
    }
    return out;
  }
  return undefined;
}

function propertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))
    return name.text;
  return null;
}

/** Vite-`define`-Wert: String mit JS-Ausdruck; übernommen werden nur Literale. */
function defineValue(node: ts.Expression): JsonValue | undefined {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText() === "JSON.stringify" &&
    node.arguments.length === 1
  )
    return literalValue(node.arguments[0]);
  const value = literalValue(node);
  if (typeof value !== "string") return value;
  const expr = value.trim();
  try {
    return JSON.parse(expr) as JsonValue;
  } catch {
    const single = /^'((?:[^'\\]|\\.)*)'$/.exec(expr);
    return single ? single[1].replace(/\\(.)/g, "$1") : undefined;
  }
}

/** Jest: `globals`; Vite/Vitest: nur `define` (ein `globals`-Feld dort ist Rollup-Ausgabe bzw. der
 *  Vitest-Schalter `test.globals`, kein Globalwert). */
function collectGlobals(config: ConfigText, into: Record<string, JsonValue>): boolean {
  let found = false;
  const field = /^vite(?:st)?\.config\./.test(path.basename(config.abs)) ? "define" : "globals";
  const take = (key: string | null, value: JsonValue | undefined) => {
    if (key === null || !IDENTIFIER.test(key) || ENVIRONMENT_GLOBALS.has(key)) return;
    if (value === undefined || key in into) return;
    into[key] = value;
    found = true;
  };
  if (config.json !== null) {
    const globals = (config.json as { globals?: unknown }).globals;
    if (globals && typeof globals === "object" && !Array.isArray(globals))
      for (const [key, value] of Object.entries(globals as Record<string, JsonValue>))
        take(key, value);
    return found;
  }
  const kind = /\.[mc]?tsx?$/.test(config.abs) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(config.abs, config.text, ts.ScriptTarget.Latest, true, kind);
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isObjectLiteralExpression(node.initializer) &&
      propertyName(node.name) !== null
    ) {
      if (propertyName(node.name) === field) {
        for (const property of node.initializer.properties) {
          if (!ts.isPropertyAssignment(property)) continue;
          const value =
            field === "define"
              ? defineValue(property.initializer)
              : literalValue(property.initializer);
          take(propertyName(property.name), value);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function resolveFile(base: string): string | null {
  if (isFile(base)) return base;
  return resolutionCandidates(base).find(isFile) ?? null;
}

interface SetupAnalysis {
  files: string[];
  packages: Set<string>;
  frameworkImports: string[];
  blockers: string[];
  sideEffectImports: string[];
  jestDom: boolean;
  usesJest: boolean;
  testingLibraryConfig: Record<string, JsonValue>;
}

/** Literal-Optionen aus `configure({...})`-Aufrufen, deren `configure` aus einem Testing-Library-
 *  Paket importiert ist (auch umbenannt). Nicht-literale Werte entfallen. */
function testingLibraryConfigure(abs: string, text: string, into: Record<string, JsonValue>): void {
  if (!/@testing-library\//.test(text) || !/\bconfigure\b/.test(text)) return;
  const kind = /\.[mc]?ts$/.test(abs)
    ? ts.ScriptKind.TS
    : abs.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.JSX;
  const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, kind);
  const locals = new Set<string>();
  for (const statement of sf.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !TESTING_LIBRARY.test(statement.moduleSpecifier.text)
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements)
        if ((element.propertyName ?? element.name).text === "configure")
          locals.add(element.name.text);
  }
  if (locals.size === 0) return;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      locals.has(node.expression.text) &&
      node.arguments.length === 1 &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      for (const property of node.arguments[0].properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const key = propertyName(property.name);
        const value = literalValue(property.initializer);
        if (key !== null && value !== undefined && !(key in into)) into[key] = value;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/** Setup-Datei samt relativer Import-Closure analysieren (siehe Framework-Regel im Kopf). */
function analyzeSetupFile(
  entry: string,
  repoRoot: string,
  sourceRoot: string,
  migration: ReadonlySet<string>,
  declared: (name: string) => boolean,
): SetupAnalysis {
  const result: SetupAnalysis = {
    files: [],
    packages: new Set(),
    frameworkImports: [],
    blockers: [],
    sideEffectImports: [],
    jestDom: false,
    usesJest: false,
    testingLibraryConfig: {},
  };
  const queue = [entry];
  const seen = new Set<string>();
  while (queue.length) {
    const abs = queue.shift()!;
    if (seen.has(abs)) continue;
    seen.add(abs);
    const rel = toPosix(path.relative(repoRoot, abs));
    const pkgRel = toPosix(path.relative(sourceRoot, abs));
    if (migration.has(pkgRel)) {
      result.blockers.push(`importiert Migrationsgegenstand ${pkgRel}`);
      continue;
    }
    result.files.push(rel);
    if (!CODE_EXT.test(abs)) continue;
    if (COMPONENT_EXT.test(abs)) result.frameworkImports.push(rel);
    const text = readText(abs) ?? "";
    if (/(?<![\w$.])jest\s*\./.test(text)) result.usesJest = true;
    testingLibraryConfigure(abs, text, result.testingLibraryConfig);
    const info = ts.preProcessFile(text, true, true);
    for (const imported of info.importedFiles) {
      const spec = imported.fileName.replace(/[?#].*$/, "");
      if (spec.startsWith(".") || spec.startsWith("/")) {
        const target = resolveFile(path.resolve(path.dirname(abs), spec));
        if (target === null || !inside(repoRoot, target)) {
          result.blockers.push(`Import nicht auflösbar: ${spec} (${rel})`);
          continue;
        }
        queue.push(target);
        continue;
      }
      if (spec.startsWith("node:") || NODE_BUILTINS.has(spec.split("/")[0])) continue;
      const name = packageName(spec);
      if (JEST_DOM.test(spec)) {
        result.jestDom = true;
        continue;
      }
      if (isFrameworkSpecificPackage(name)) {
        result.frameworkImports.push(spec);
        continue;
      }
      // Inerte Werkzeuge (jest-preview, …) ersetzt der Harness beim Kopieren durch No-ops.
      if (isInertTooling(name) || RUNNER_PACKAGE.test(name)) continue;
      if (name === "jest" || name.startsWith("@jest/")) {
        result.blockers.push(`Werkzeug ohne Vitest-Pendant: ${spec}`);
        continue;
      }
      if (!declared(name)) {
        result.blockers.push(`Paket nicht pinbar (Alias?): ${spec}`);
        continue;
      }
      result.packages.add(name);
    }
    if (abs === entry) {
      const sideEffect = /^\s*import\s+['"]([^'"]+)['"]/gm;
      for (let m = sideEffect.exec(text); m; m = sideEffect.exec(text)) {
        const spec = m[1];
        if (spec.startsWith(".") || JEST_DOM.test(spec)) continue;
        const name = packageName(spec);
        if (
          isFrameworkSpecificPackage(name) ||
          isInertTooling(name) ||
          RUNNER_PACKAGE.test(name) ||
          !declared(name)
        )
          continue;
        result.sideEffectImports.push(spec);
      }
    }
  }
  return result;
}

function detectAssets(
  sourceRoot: string,
  testFiles: readonly string[],
  migration: ReadonlySet<string>,
): string[] {
  const assets = new Set<string>();
  const texts = testFiles
    .map((rel) => ({ rel, text: readText(path.join(sourceRoot, rel)) }))
    .filter((t): t is { rel: string; text: string } => t.text !== null);
  const reads = texts.filter((t) => FS_READ.test(t.text));
  if (reads.length === 0) return [];
  const literals = new Set<string>();
  for (const t of reads)
    for (const m of t.text.matchAll(ASSET_LITERAL)) literals.add(m[1].replace(/^\/+/, ""));
  const dirs = new Set([...texts.map((t) => path.dirname(t.rel)), "."]);
  for (const literal of literals) {
    for (const dir of dirs) {
      const abs = path.resolve(sourceRoot, dir, literal);
      if (!inside(sourceRoot, abs) || !isFile(abs)) continue;
      const rel = toPosix(path.relative(sourceRoot, abs));
      if (migration.has(rel) || CODE_EXT.test(rel)) continue;
      if (fs.statSync(abs).size > MAX_ASSET_BYTES) continue;
      assets.add(rel);
    }
  }
  return [...assets].sort();
}

function usesCreateReactApp(sourceRoot: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(sourceRoot, "package.json"), "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    return Boolean(deps["react-scripts"] || deps["@craco/craco"]);
  } catch {
    return false;
  }
}

/** Test-Setup des Quellrepos für den Transfer ins Ziel-Scaffold erkennen (F1, F4–F7). */
export function detectTestSetupTransfer(
  repoRoot: string,
  sourceRoot: string,
  options: DetectTransferOptions,
): { transfer: TestSetupTransfer; copies: TestSetupCopy[] } {
  repoRoot = path.resolve(repoRoot);
  sourceRoot = path.resolve(sourceRoot);
  const migration = new Set(options.migrationFiles.map(toPosix));
  // Pinbar ist, was das Quell-Lockfile auflöst (auch transitiv, wie Jest es im Original fand)
  // oder die package.json deklariert.
  const pinned = new Map<string, string | null>();
  const pin = (name: string): string | null => {
    if (!pinned.has(name)) pinned.set(name, options.pin(name));
    return pinned.get(name)!;
  };
  const declared = (name: string) => pin(name) !== null;

  const configs = collectConfigs(repoRoot, sourceRoot, options.testFiles);
  const sources = new Set<string>();
  const transfer: TestSetupTransfer = {
    schemaVersion: TEST_SETUP_TRANSFER_SCHEMA,
    environment: null,
    environmentSource: null,
    globals: {},
    globalsSources: [],
    setupFiles: [],
    files: [],
    sideEffectImports: [],
    jestDom: false,
    jestGlobal: false,
    eventViewShim: false,
    assets: [],
    testingLibraryConfig: {},
    packages: {},
    skipped: [],
    sources: [],
  };

  const scripts = testScripts(repoRoot, [...new Set([sourceRoot, repoRoot])]);
  transfer.environmentSource = detectEnvironment(configs, scripts);
  transfer.environment = transfer.environmentSource
    ? normalizeEnvironment(transfer.environmentSource.value)
    : null;
  if (transfer.environmentSource) sources.add(transfer.environmentSource.file);
  if (transfer.environment !== "happy-dom") {
    const runner = detectTestRunner(
      configs,
      scripts.map((entry) => entry.script),
    );
    transfer.testUrl = detectTestUrl(configs, runner);
    if (transfer.testUrl?.quelle === "konfiguration") sources.add(transfer.testUrl.file);
  }
  const closureCode = options.migrationFiles
    .filter((rel) => !options.testFiles.includes(rel))
    .map((rel) => readText(path.join(sourceRoot, rel)) ?? "");
  const ambientModules = detectAmbientModules(
    repoRoot,
    sourceRoot,
    referencedBareSpecifiers(closureCode),
  );
  if (ambientModules.length) {
    transfer.ambientModules = ambientModules;
    for (const entry of ambientModules) sources.add(entry.file);
  }

  for (const config of configs) {
    if (collectGlobals(config, transfer.globals)) {
      transfer.globalsSources.push(config.rel);
      sources.add(config.rel);
    }
  }

  const entries: { spec: string; abs: string | null }[] = [];
  for (const config of configs) {
    for (const spec of setupSpecs(config.text)) {
      sources.add(config.rel);
      const rel = spec.replace(/^<rootDir>\/?/, "./");
      entries.push({ spec, abs: resolveFile(path.resolve(config.dir, rel)) });
    }
  }
  if (usesCreateReactApp(sourceRoot)) {
    for (const name of ["setupTests.ts", "setupTests.tsx", "setupTests.js", "setupTests.jsx"]) {
      const abs = path.join(sourceRoot, "src", name);
      if (isFile(abs)) entries.push({ spec: `src/${name}`, abs });
    }
  }

  const copied = new Set<string>();
  const sideEffects = new Set<string>();
  const addPackage = (name: string) => {
    const version = pin(name);
    if (version !== null) transfer.packages[name] = version;
  };
  const seenEntries = new Set<string>();
  for (const entry of entries) {
    const key = entry.abs ?? `pkg:${entry.spec}`;
    if (seenEntries.has(key)) continue;
    seenEntries.add(key);
    if (entry.abs === null) {
      const spec = entry.spec;
      if (/^(?:\.|\/|<rootDir>)/.test(spec)) {
        transfer.skipped.push({ entry: spec, reason: "Setup-Datei nicht gefunden" });
        continue;
      }
      if (JEST_DOM.test(spec)) {
        transfer.jestDom = true;
        continue;
      }
      const name = packageName(spec);
      if (isFrameworkSpecificPackage(name)) {
        transfer.skipped.push({ entry: spec, reason: "framework-spezifisches Paket" });
      } else if (RUNNER_SETUP_EFFECT.has(name) && declared(name)) {
        sideEffects.add(spec);
        addPackage(name);
      } else if (isInertTooling(name) || RUNNER_PACKAGE.test(name) || !declared(name)) {
        transfer.skipped.push({ entry: spec, reason: "Paket nicht pinbar oder ohne Testwirkung" });
      } else {
        sideEffects.add(spec);
        addPackage(name);
      }
      continue;
    }
    const entryRel = toPosix(path.relative(repoRoot, entry.abs));
    if (!inside(repoRoot, entry.abs)) {
      transfer.skipped.push({ entry: entry.spec, reason: "Setup-Datei außerhalb des Repos" });
      continue;
    }
    const analysis = analyzeSetupFile(entry.abs, repoRoot, sourceRoot, migration, declared);
    if (analysis.jestDom) transfer.jestDom = true;
    for (const [key, value] of Object.entries(analysis.testingLibraryConfig))
      if (!(key in transfer.testingLibraryConfig)) transfer.testingLibraryConfig[key] = value;
    const problems = [
      ...analysis.frameworkImports.map((spec) => `framework-spezifisch: ${spec}`),
      ...analysis.blockers,
    ];
    if (problems.length === 0) {
      transfer.setupFiles.push(entryRel);
      for (const file of analysis.files) copied.add(file);
      for (const name of analysis.packages) addPackage(name);
      if (analysis.usesJest) transfer.jestGlobal = true;
      continue;
    }
    transfer.skipped.push({ entry: entryRel, reason: problems.join("; ") });
    for (const spec of analysis.sideEffectImports) {
      sideEffects.add(spec);
      addPackage(packageName(spec));
    }
  }
  transfer.sideEffectImports = [...sideEffects];
  transfer.files = [...copied].sort();

  transfer.assets = detectAssets(sourceRoot, options.testFiles, migration);
  const effectiveEnv = transfer.environment ?? "jsdom";
  transfer.eventViewShim =
    effectiveEnv === "jsdom" &&
    options.testFiles.some((rel) => EVENT_VIEW.test(readText(path.join(sourceRoot, rel)) ?? ""));
  transfer.sources = [...sources].sort();

  const copies: TestSetupCopy[] = [
    ...transfer.files.map((rel) => ({
      from: path.join(repoRoot, rel),
      to: `${TEST_SETUP_FILES_DIR}/${rel}`,
    })),
    ...transfer.assets.map((rel) => ({
      from: path.join(sourceRoot, rel),
      to: `${TEST_SETUP_ASSETS_DIR}/${rel}`,
    })),
  ];
  return { transfer, copies };
}

/** Kopien ins Bündel schreiben (Bündelordner test_setup/ wird vorher geleert). */
export function writeTestSetupCopies(bundleDir: string, copies: readonly TestSetupCopy[]): void {
  fs.rmSync(path.join(bundleDir, "test_setup"), { recursive: true, force: true });
  for (const copy of copies) {
    const dest = path.join(bundleDir, copy.to);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(copy.from, dest);
  }
}
