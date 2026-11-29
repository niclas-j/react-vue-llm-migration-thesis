/**
 * Umgebungsreparaturen des Test-Workspaces, die der Testvertrag voraussetzt, jsdom aber nicht
 * liefert. Erkannt wird allein am Workspace-Inhalt (Dateien auf der Platte, package.json), damit
 * dieselbe Entscheidung an zwei Stellen fällt: `writeProjectConfig` schreibt sie in die erzeugte
 * Vitest-Konfiguration, `applyWorkspaceRepairs` trägt sie in einen fertig kompilierten Workspace
 * nach (Agenten-Probe auf Bundles, die ein älterer Harness-Stand erzeugt hat). Ohne Anlass bleibt
 * die Konfiguration byte-identisch.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { builtinModules } from "node:module";
import { HARNESS_SETUP_REL } from "./test-setup-transfer.js";

export const JEST_DOM = "@testing-library/jest-dom";
/** Setup-Datei, die jest-dom-Matcher global registriert (nur wenn die Portierung sie anlegt). */
export const JEST_DOM_SETUP_REL = "src/__harness__/jest-dom-setup.ts";
/** Setup-Datei mit Umgebungs-Shims (CSS.escape, AbortSignal-Realm, fake-indexeddb). */
export const ENV_SETUP_REL = "src/__harness__/env-setup.ts";
export const FAKE_INDEXEDDB = "fake-indexeddb";

// Matcher aus @testing-library/jest-dom (types/matchers.d.ts, Versionen 5–7). `toBeEmpty` fehlt
// bewusst: jest-extended kennt denselben Namen für Strings/Arrays.
export const JEST_DOM_MATCHER_NAMES = [
  "toBeInTheDocument",
  "toBeInTheDOM",
  "toHaveTextContent",
  "toBeChecked",
  "toBePartiallyChecked",
  "toBePressed",
  "toBePartiallyPressed",
  "toHaveStyle",
  "toHaveAttribute",
  "toHaveClass",
  "toBeVisible",
  "toBeDisabled",
  "toBeEnabled",
  "toHaveValue",
  "toHaveDisplayValue",
  "toHaveFocus",
  "toBeEmptyDOMElement",
  "toBeRequired",
  "toBeInvalid",
  "toBeValid",
  "toContainElement",
  "toContainHTML",
  "toHaveAccessibleName",
  "toHaveAccessibleDescription",
  "toHaveAccessibleErrorMessage",
  "toHaveFormValues",
  "toHaveErrorMessage",
  "toHaveDescription",
  "toHaveRole",
  "toHaveSelection",
];
const JEST_DOM_MATCHER = new RegExp(`\\.(?:not\\.)?(?:${JEST_DOM_MATCHER_NAMES.join("|")})\\s*\\(`);
const JEST_DOM_IMPORT = /['"]@testing-library\/jest-dom(?:\/[^'"]*)?['"]/;
const EXPECT_EXTEND = /\bexpect\s*\.\s*extend\s*\(/;

/** jest-dom-Matcher ohne eigene Registrierung: kein Import von jest-dom und kein `expect.extend`,
 *  das alle genutzten Matchernamen selbst definiert. */
export function usesUnimportedJestDom(files: readonly { content: string }[]): boolean {
  if (files.some((f) => JEST_DOM_IMPORT.test(f.content))) return false;
  const used = new Set<string>();
  for (const f of files)
    for (const match of f.content.matchAll(new RegExp(JEST_DOM_MATCHER.source, "g")))
      used.add(/(to\w+)\s*\($/.exec(match[0])![1]);
  if (used.size === 0) return false;
  const ownMatchers = files
    .filter((f) => EXPECT_EXTEND.test(f.content))
    .map((f) => f.content.slice(f.content.search(EXPECT_EXTEND)));
  return ![...used].every((name) =>
    ownMatchers.some((text) => new RegExp(`(?<![.\\w])${name}\\s*[:(,}]`).test(text)),
  );
}

/** jest-dom < 6 kennt den Einstieg `/vitest` nicht; `extend-expect` erweitert dort das globale
 *  `expect` (Vitest läuft mit `globals: true`). */
export function jestDomSetupContent(range: string | undefined): string {
  const major = Number(/\d+/.exec(range ?? "")?.[0] ?? NaN);
  return major < 6 ? `import '${JEST_DOM}/extend-expect';\n` : `import '${JEST_DOM}/vitest';\n`;
}

export type EnvShim = "fake-indexeddb" | "css-escape" | "abort-signal-realm";

export interface WorkspaceRepairs {
  envShims: EnvShim[];
  /** ESM-Einstieg (`module`) vor `main` auflösen, damit `vi.mock` auch Importe innerhalb von
   *  Drittpaketen trifft. */
  preferModuleEntry: boolean;
  /** Paketeinstiege, die unter Vitest/jsdom nicht auflösbar oder nicht ladbar sind, auf einen
   *  ladbaren Einstieg desselben Pakets umlenken (exakter Bare-Import). */
  packageEntryAliases: PackageEntryAlias[];
}

export interface PackageEntryAlias {
  name: string;
  target: string;
}

/** `monaco-editor` hat nur `module` (kein `main`/`exports`), Vitests SSR-Auflösung findet keinen
 *  Einstieg; `module` (`editor.main.js`) lädt unter jsdom nicht (`document.queryCommandSupported`).
 *  `editor.api.js` ist dieselbe API ohne Sprachbeiträge und Worker-Anbindung. Maßgeblich ist die
 *  Abhängigkeit im Scaffold, nicht ein Import: die Konfiguration entsteht vor der Modellausgabe. */
export const PACKAGE_ENTRY_ALIASES: readonly PackageEntryAlias[] = [
  { name: "monaco-editor", target: "monaco-editor/esm/vs/editor/editor.api.js" },
];

/** Vite-Alias-Einträge (exakter Treffer) für `resolve.alias`. */
export function packageEntryAliasEntries(aliases: readonly PackageEntryAlias[]): string[] {
  return aliases.map(
    (alias) =>
      `      { find: /^${alias.name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$/, replacement: ${JSON.stringify(alias.target)} },`,
  );
}

export interface WorkspaceFile {
  rel: string;
  content: string;
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue)$/;
const TEST_FILE = /(^|\/)__tests?__\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const SKIPPED_DIRS = new Set(["node_modules", "dist", "coverage"]);
const MAX_FILE_BYTES = 1024 * 1024;

/** Code-Dateien des Workspaces ohne node_modules, Build-Ausgaben und die Harness-eigenen Setups. */
export function workspaceCodeFiles(root: string): WorkspaceFile[] {
  const files: WorkspaceFile[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      const rel = path.relative(root, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (rel !== "src/__harness__") visit(absolute);
        continue;
      }
      if (!entry.isFile() || !CODE_FILE.test(entry.name)) continue;
      if (fs.statSync(absolute).size > MAX_FILE_BYTES) continue;
      files.push({ rel, content: fs.readFileSync(absolute, "utf8") });
    }
  };
  if (fs.existsSync(root)) visit(root);
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

const INDEXEDDB_USE =
  /\bindexedDB\b|\bgetRxStorageDexie\b|(?:from\s*|import\s*\(?\s*)['"](?:dexie|idb|idb-keyval)(?:\/[^'"]*)?['"]/;
const FAKE_INDEXEDDB_IMPORT = /['"]fake-indexeddb(?:\/[^'"]*)?['"]/;
const CSS_ESCAPE = /\bCSS\s*\.\s*escape\b/;
const FETCH_REQUEST_USE =
  /\bnew\s+Request\s*\(|(?:from\s*|import\s*\(?\s*)['"](?:react-router|react-router-dom|@remix-run\/router)['"]/;
const VI_MOCK = /\bvi\s*\.\s*(?:mock|doMock)\s*\(\s*(['"])([^'"]+)\1/g;
const BUILTINS = new Set(builtinModules);

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** Gemockte Drittpakete, die das Scaffold nicht installiert (z. B. `react` in einem Vue-Ziel):
 *  der Mock muss dann Importe innerhalb installierter Pakete erreichen. */
export function mockedMissingPackages(
  testFiles: readonly WorkspaceFile[],
  deps: Record<string, string>,
  aliasPrefixes: readonly string[] = [],
): string[] {
  const missing = new Set<string>();
  for (const file of testFiles)
    for (const match of file.content.matchAll(VI_MOCK)) {
      const spec = match[2];
      if (/^(?:\.|\/|~|#|src\/|node:)/.test(spec)) continue;
      if (aliasPrefixes.some((prefix) => prefix && spec.startsWith(prefix))) continue;
      const name = packageName(spec);
      if (!name || BUILTINS.has(name) || deps[name]) continue;
      missing.add(name);
    }
  return [...missing].sort();
}

export function detectWorkspaceRepairs(input: {
  files: readonly WorkspaceFile[];
  deps: Record<string, string>;
  environment: string;
  aliasPrefixes?: readonly string[];
}): WorkspaceRepairs {
  const { files, deps } = input;
  const envShims: EnvShim[] = [];
  if (input.environment !== "node") {
    if (deps[FAKE_INDEXEDDB] && needsFakeIndexedDb(files)) envShims.push("fake-indexeddb");
    if (files.some((file) => CSS_ESCAPE.test(file.content))) envShims.push("css-escape");
    if (files.some((file) => FETCH_REQUEST_USE.test(file.content)))
      envShims.push("abort-signal-realm");
  }
  const tests = files.filter((file) => TEST_FILE.test(file.rel));
  return {
    envShims,
    preferModuleEntry: mockedMissingPackages(tests, deps, input.aliasPrefixes).length > 0,
    packageEntryAliases: PACKAGE_ENTRY_ALIASES.filter((alias) => deps[alias.name]),
  };
}

export function usesIndexedDb(files: readonly { content: string }[]): boolean {
  return files.some((file) => INDEXEDDB_USE.test(file.content));
}

/** IndexedDB-Nutzung ohne eigenes Fake; jsdom hat kein IndexedDB. */
export function needsFakeIndexedDb(files: readonly WorkspaceFile[]): boolean {
  return usesIndexedDb(files) && !files.some((file) => FAKE_INDEXEDDB_IMPORT.test(file.content));
}

const CSS_ESCAPE_SHIM = `// jsdom kennt CSS.escape nicht; Polyfill nach CSSOM (serialize an identifier).
if (typeof (globalThis as any).CSS?.escape !== 'function') {
  const escape = (value: string): string =>
    String(value).replace(/([\\0-\\x1f\\x7f]|^-?\\d)|^-$|[^\\0-\\x1f\\x7f-\\uFFFF\\w-]/g, (ch, ctrl) =>
      ctrl ? (ch === '\\0' ? '\\uFFFD' : \`\\\\\${ch.charCodeAt(ch.length - 1).toString(16)} \`) : \`\\\\\${ch}\`,
    );
  (globalThis as any).CSS = Object.assign((globalThis as any).CSS ?? {}, { escape });
}
`;

const ABORT_SIGNAL_SHIM = `// Vitest-jsdom ersetzt AbortController, fetch/Request bleiben aus Node (undici) und lehnen das
// fremde AbortSignal ab ("Expected signal to be an instance of AbortSignal"). Fremde Signale werden
// an ein Node-Signal weitergereicht.
if (typeof globalThis.Request === 'function') {
  const NativeRequest = globalThis.Request;
  const NativeSignal = transferableAbortController().signal.constructor;
  globalThis.Request = class Request extends NativeRequest {
    constructor(input: any, init?: any) {
      const signal = init?.signal;
      if (signal && !(signal instanceof NativeSignal)) {
        const controller = transferableAbortController();
        if (signal.aborted) controller.abort(signal.reason);
        else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
        init = { ...init, signal: controller.signal };
      }
      super(input, init);
    }
  } as any;
}
`;

export function envSetupContent(shims: readonly EnvShim[]): string {
  const imports = [
    ...(shims.includes("fake-indexeddb") ? ["import 'fake-indexeddb/auto';"] : []),
    ...(shims.includes("abort-signal-realm")
      ? ["import { transferableAbortController } from 'node:util';"]
      : []),
  ];
  return [
    "// @ts-nocheck",
    ...imports,
    "",
    ...(shims.includes("css-escape") ? [CSS_ESCAPE_SHIM] : []),
    ...(shims.includes("abort-signal-realm") ? [ABORT_SIGNAL_SHIM] : []),
  ]
    .join("\n")
    .replace(/\n+$/, "\n");
}

/** Env-Setup schreiben bzw. eine veraltete Fassung entfernen. true = Datei ist einzubinden. */
export function writeEnvSetup(root: string, shims: readonly EnvShim[]): boolean {
  const file = path.join(root, ENV_SETUP_REL);
  if (!shims.length) {
    fs.rmSync(file, { force: true });
    return false;
  }
  const content = envSetupContent(shims);
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return true;
}

export const MODULE_FIRST_MAIN_FIELDS = ["module", "jsnext:main", "jsnext"];

export function scaffoldDependencies(root: string): Record<string, string> {
  const file = path.join(root, "package.json");
  if (!fs.existsSync(file)) return {};
  const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  return { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
}

/** Alias-Präfixe einer von writeProjectConfig erzeugten vite.config.ts. */
export function configAliasPrefixes(config: string): string[] {
  return [...config.matchAll(/find:\s*new RegExp\(("(?:[^"\\]|\\.)*")\)/g)]
    .map((match) => (JSON.parse(match[1]) as string).replace(/^\^/, ""))
    .map((pattern) => pattern.replace(/\(\?=.*$/, "").replace(/\\(.)/g, "$1"));
}

/** Setup-Dateien in `test: { … }` einer erzeugten vite.config.ts ergänzen: nach dem
 *  Harness-Setup (jest-Shim), sonst vorne; vorhandene Einträge bleiben unverändert. */
export function addSetupFiles(config: string, rels: readonly string[]): string {
  const entries = rels.map((rel) => `./${rel}`);
  const existing = /setupFiles:\s*(\[[^\]]*\])/.exec(config);
  if (!existing) {
    const at = config.indexOf("test: { ");
    if (at < 0) throw new Error("vite.config.ts ohne `test: { `-Block");
    const insert = `setupFiles: ${JSON.stringify(entries)}, `;
    return config.slice(0, at + 8) + insert + config.slice(at + 8);
  }
  const list = JSON.parse(existing[1]) as string[];
  const fresh = entries.filter((entry) => !list.includes(entry));
  if (!fresh.length) return config;
  const after = list.indexOf(`./${HARNESS_SETUP_REL}`) + 1;
  const merged = [...list.slice(0, after), ...fresh, ...list.slice(after)];
  return config.replace(existing[0], `setupFiles: ${JSON.stringify(merged)}`);
}

export function addModuleFirstMainFields(config: string): string {
  if (/\bmainFields\s*:/.test(config)) return config;
  const at = config.indexOf("  resolve: {\n");
  if (at < 0) throw new Error("vite.config.ts ohne `resolve: {`-Block");
  const head = "  resolve: {\n";
  return (
    config.slice(0, at + head.length) +
    `    mainFields: ${JSON.stringify(MODULE_FIRST_MAIN_FIELDS)},\n` +
    config.slice(at + head.length)
  );
}

/**
 * Reparaturen in einen fertig kompilierten Workspace nachtragen (Konfiguration aus
 * writeProjectConfig). `testFiles` sind die Testdateien und mitportierten Test-Helfer relativ
 * zum Workspace; sie entscheiden über die jest-dom-Registrierung wie `needsJestDomSetup`.
 * Idempotent; gibt die ergänzten Reparaturen zurück.
 */
export function applyWorkspaceRepairs(root: string, options: { testFiles: readonly string[] }) {
  const configPath = path.join(root, "vite.config.ts");
  if (!fs.existsSync(configPath)) return [];
  let config = fs.readFileSync(configPath, "utf8");
  const deps = scaffoldDependencies(root);
  const environment = /environment:\s*'([^']+)'/.exec(config)?.[1] ?? "jsdom";
  const repairs = detectWorkspaceRepairs({
    files: workspaceCodeFiles(root),
    deps,
    environment,
    aliasPrefixes: configAliasPrefixes(config),
  });
  const applied: string[] = [];
  const setupFiles: string[] = [];
  if (writeEnvSetup(root, repairs.envShims)) {
    setupFiles.push(ENV_SETUP_REL);
    applied.push(...repairs.envShims);
  }
  const tests = options.testFiles
    .filter((rel) => fs.existsSync(path.join(root, rel)))
    .map((rel) => ({ content: fs.readFileSync(path.join(root, rel), "utf8") }));
  if (deps[JEST_DOM] && !config.includes(JEST_DOM_SETUP_REL) && usesUnimportedJestDom(tests)) {
    const setup = path.join(root, JEST_DOM_SETUP_REL);
    fs.mkdirSync(path.dirname(setup), { recursive: true });
    fs.writeFileSync(setup, jestDomSetupContent(deps[JEST_DOM]));
    setupFiles.push(JEST_DOM_SETUP_REL);
    applied.push("jest-dom");
  }
  if (setupFiles.length) config = addSetupFiles(config, setupFiles);
  if (repairs.preferModuleEntry && !/\bmainFields\s*:/.test(config)) {
    config = addModuleFirstMainFields(config);
    applied.push("module-first");
  }
  const missingAliases = repairs.packageEntryAliases.filter(
    (alias) => !config.includes(JSON.stringify(alias.target)),
  );
  if (missingAliases.length) {
    const head = "    alias: [\n";
    const at = config.indexOf(head);
    if (at < 0) throw new Error("vite.config.ts ohne `alias: [`-Block");
    config =
      config.slice(0, at + head.length) +
      packageEntryAliasEntries(missingAliases).join("\n") +
      "\n" +
      config.slice(at + head.length);
    applied.push(...missingAliases.map((alias) => `entry:${alias.name}`));
  }
  fs.writeFileSync(configPath, config);
  return applied;
}
