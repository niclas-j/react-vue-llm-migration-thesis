/**
 * Bereitstellung der Pakete, die das Zielgerüst über das Closure-Bündel hinaus braucht: portierte
 * Tests und Helfer (Import und `vi.mock`), feste Dateien des Gerüsts (agnostische Module,
 * übernommenes Test-Setup) sowie CSS-Präprozessoren. Ergänzt `ensureScaffoldDeps`, das nur die
 * Imports der Quell-Closure und Quelltests aus `thirdparty.json` pinnt.
 *
 * Zwei Stufen, beide modellfrei und deterministisch:
 *  (1) Installation mit Version: mit Quell-Checkout (Reseal, Port mit `--quellrepo`) zuerst die
 *      exakt aufgelöste Top-Level-Version aus package-lock.json, yarn.lock oder pnpm-lock.yaml,
 *      dann `thirdparty.json` (vom Extraktor ebenfalls aus dem Lockfile gepinnt), der Range der
 *      Quell-package.json und zuletzt eine feste Tabelle (Präprozessoren, Peer `lodash-es`); die
 *      Quelle steht je Paket in `meta.provenance.bereitstellung`. Ändert package.json und Lock,
 *      gehört daher zur Provisionierung vor der Installation (Port, Reseal), nicht in die
 *      Workspace-Reparatur des Experiments, die das Lock nie ändert.
 *  (2) Stub ohne Version (`scaffoldRepair.packageStubs`): framework-gekoppelte Pakete (deren
 *      Nachbau Aufgabe des Modells ist und die das Ziel nie installiert), Pakete, die nur per
 *      `vi.mock` ersetzt werden (die echte Implementierung läuft nie), sowie Pakete ohne jede
 *      Versionsquelle. Die Tests ersetzen sie meist per `vi.mock`; das Proxy-Modul und die
 *      Kurzform-Typdeklaration machen sie für Lösung und Typecheck auflösbar. Die Experiment-Phase
 *      schreibt beides aus `meta.scaffoldRepair` neu.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { aliasPrefixMatches, type BundleContext } from "./bundle.js";
import {
  loadThirdparty,
  packageOf,
  portedTestFiles,
  resolveDepRange,
  sourceFrameworkNamed,
} from "./deps.js";
import type { Logger } from "./io.js";
import { writeAmbientDts, writeProjectConfig } from "./scaffold.js";
import ts from "ts-parser";
import { parse } from "./testcode-signatures.js";

/** Feste Ranges, wenn weder Bündel noch Quellrepo eine Version liefern. */
export const FALLBACK_RANGES: Readonly<Record<string, string>> = {
  less: "^4.2.0",
  sass: "^1.83.0",
  stylus: "^0.64.0",
  "lodash-es": "^4.17.21",
};

/** Peers, die `--legacy-peer-deps` nicht mitinstalliert, obwohl das Paket sie zur Laufzeit lädt. */
export const RUNTIME_PEERS: Readonly<Record<string, readonly string[]>> = {
  "lodash-unified": ["lodash-es"],
};

const PREPROCESSOR_BY_EXT: Readonly<Record<string, string>> = {
  less: "less",
  scss: "sass",
  sass: "sass",
  styl: "stylus",
  stylus: "stylus",
};

export type ReferenceVia = "import" | "vi.mock" | "praeprozessor" | "peer" | "dynamischer-import";
/** `quelle`: dynamischer Import einer zu migrierenden Quelldatei (nur mit Version installiert). */
export type ReferenceSide = "test" | "fest" | "quelle";

export interface PackageReference {
  name: string;
  file: string;
  via: ReferenceVia;
  side: ReferenceSide;
}

const CODE_FILE = /\.(?:[mc]?[jt]sx?|vue)$/;
const MOCK_CALLS = new Set(["mock", "doMock", "unmock", "importMock", "requireMock"]);
/** Laden das echte Modul: zählen als Import, nicht als Ersatz. */
const ACTUAL_CALLS = new Set(["importActual", "requireActual"]);

/** `vi.mock('p', async (importOriginal) => ({ ...(await importOriginal()), … }))`: die Factory
 *  lädt das echte Paket über ihren Parameter. */
function factoryLoadsOriginal(call: ts.CallExpression): boolean {
  const factory = call.arguments[1];
  if (!factory || !(ts.isArrowFunction(factory) || ts.isFunctionExpression(factory))) return false;
  const param = factory.parameters[0];
  if (!param || !ts.isIdentifier(param.name)) return false;
  const name = param.name.text;
  let calls = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === name
    )
      calls = true;
    ts.forEachChild(node, visit);
  };
  visit(factory.body);
  return calls;
}
const STYLE_LANG = /<style\b[^>]*\blang\s*=\s*['"](less|scss|sass|styl|stylus)['"]/g;
const SCRIPT_BLOCK = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
const NON_PACKAGE = /^(?:virtual:|~icons\/|#|\/@|\0|data:|https?:)/;
/** Vom Harness erzeugte Projektkonfiguration (Tooling aus den Scaffold-devDependencies). */
const HARNESS_CONFIG = /^(?:vite|vitest)\.config\.[mc]?[jt]s$/;
const RESOLVE_EXT = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".vue", ".json", ".d.ts"];

/** Laufzeit-Modulbezüge einer Datei aus dem Syntaxbaum (ohne Kommentare, Strings und
 *  type-only-Importe): Imports/Re-Exports, `import()`, `require()` und `vi.mock`-Ziele; `importActual`,
 *  `requireActual` und eine Factory, die `importOriginal` aufruft, laden das echte Modul. */
export function moduleReferences(
  content: string,
  rel: string,
): { spec: string; mocked: boolean }[] {
  const sources = rel.endsWith(".vue")
    ? [...content.matchAll(SCRIPT_BLOCK)].map((match) => match[1])
    : [content];
  const out: { spec: string; mocked: boolean }[] = [];
  for (const code of sources) {
    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        !node.importClause?.isTypeOnly
      )
        out.push({ spec: node.moduleSpecifier.text, mocked: false });
      else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        !node.isTypeOnly
      )
        out.push({ spec: node.moduleSpecifier.text, mocked: false });
      else if (
        ts.isCallExpression(node) &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        const spec = node.arguments[0].text;
        const callee = node.expression;
        if (callee.kind === ts.SyntaxKind.ImportKeyword) out.push({ spec, mocked: false });
        else if (ts.isIdentifier(callee) && callee.text === "require")
          out.push({ spec, mocked: false });
        else if (
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          (callee.expression.text === "vi" || callee.expression.text === "jest") &&
          (MOCK_CALLS.has(callee.name.text) || ACTUAL_CALLS.has(callee.name.text))
        )
          out.push({
            spec,
            mocked: !ACTUAL_CALLS.has(callee.name.text) && !factoryLoadsOriginal(node),
          });
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(code));
  }
  return out;
}

/** Ziele von `import("…")` mit Literal (ohne Kommentare/Strings, für .vue nur `<script>`). */
export function dynamicImportSpecs(content: string, rel: string): string[] {
  const sources = rel.endsWith(".vue")
    ? [...content.matchAll(SCRIPT_BLOCK)].map((match) => match[1])
    : [content];
  const out: string[] = [];
  for (const code of sources) {
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0])
      )
        out.push(node.arguments[0].text);
      ts.forEachChild(node, visit);
    };
    visit(parse(code));
  }
  return out;
}

/** Bare-Specifier, der über baseUrl auf eine Gerüstdatei zeigt (`from 'hooks'` -> src/hooks). */
function resolvesInScaffold(scaffold: string, spec: string): boolean {
  return ["", "src"].some((base) =>
    RESOLVE_EXT.some((ext) => {
      const target = path.join(scaffold, base, spec);
      return (
        (fs.existsSync(target + ext) && (ext !== "" || fs.statSync(target).isFile())) ||
        (ext !== "" && fs.existsSync(path.join(target, `index${ext}`)))
      );
    }),
  );
}

function walkCode(root: string, rel = ""): string[] {
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkCode(root, child));
    else if (CODE_FILE.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(child);
  }
  return out.sort();
}

function aliasPrefixes(ctx: BundleContext): string[] {
  const repair = (ctx.meta?.scaffoldRepair?.aliases ?? []) as { prefix: string }[];
  return [...ctx.aliases.map((a) => a.prefix), ...repair.map((a) => a.prefix), "@/", "~/", "src/"];
}

/** Paket eines Specifiers, sofern es weder Alias, Pfad, Builtin, Gerüstdatei noch virtuelles
 *  Modul ist. */
function referencedPackage(
  spec: string,
  prefixes: readonly string[],
  scaffold: string,
): string | null {
  if (NON_PACKAGE.test(spec)) return null;
  if (prefixes.some((prefix) => aliasPrefixMatches(prefix, spec))) return null;
  const name = packageOf(spec);
  if (!name || resolvesInScaffold(scaffold, spec)) return null;
  return name;
}

function preprocessorOf(spec: string): string | null {
  const ext = /\.([a-z]+)(?:\?.*)?$/.exec(spec)?.[1];
  return ext ? (PREPROCESSOR_BY_EXT[ext] ?? null) : null;
}

/** Alle Paketbezüge der Gerüstdateien außer den Stubs der gekoppelten Dateien (deren Imports sind
 *  Sache der Lösung). */
export function scaffoldPackageReferences(ctx: BundleContext): PackageReference[] {
  const coupled = new Set(ctx.coupledFiles.map((file) => ctx.srcToTarget(file.rel)));
  const tests = new Set(portedTestFiles(ctx).map((file) => file.rel));
  const prefixes = aliasPrefixes(ctx);
  const seen = new Set<string>();
  const out: PackageReference[] = [];
  const add = (reference: PackageReference) => {
    const key = `${reference.name}\0${reference.file}\0${reference.via}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(reference);
  };
  for (const rel of walkCode(ctx.scaffold)) {
    if (coupled.has(rel) || HARNESS_CONFIG.test(rel)) continue;
    const content = fs.readFileSync(path.join(ctx.scaffold, rel), "utf8");
    const side: ReferenceSide = tests.has(rel) || ctx.isTestRel(rel) ? "test" : "fest";
    const references = moduleReferences(content, rel);
    const mocked = new Set(
      references
        .filter((reference) => reference.mocked)
        .map((reference) => referencedPackage(reference.spec, prefixes, ctx.scaffold)),
    );
    for (const { spec, mocked: viaMock } of references) {
      const preprocessor = viaMock ? null : preprocessorOf(spec);
      if (preprocessor) add({ name: preprocessor, file: rel, via: "praeprozessor", side });
      const name = referencedPackage(spec, prefixes, ctx.scaffold);
      if (!name) continue;
      if (viaMock) add({ name, file: rel, via: "vi.mock", side });
      else if (!mocked.has(name)) add({ name, file: rel, via: "import", side });
    }
    if (rel.endsWith(".vue"))
      for (const match of content.matchAll(STYLE_LANG))
        add({ name: PREPROCESSOR_BY_EXT[match[1]], file: rel, via: "praeprozessor", side });
  }
  // Dynamische Importe der zu migrierenden Quelldateien (`import("katex")` in nicht exportierten
  // Ladefunktionen) fehlen in thirdparty.json, weil die Closure sie nur in exportierten
  // Deklarationen verfolgt; die Quelle hatte die Pakete installiert. Framework-gekoppelte Pakete
  // ersetzt die Lösung selbst.
  for (const file of ctx.coupledFiles)
    for (const spec of dynamicImportSpecs(file.content, file.rel)) {
      const name = referencedPackage(spec, prefixes, ctx.scaffold);
      if (!name || sourceFrameworkNamed(name, ctx.sourceFw)) continue;
      add({ name, file: ctx.srcToTarget(file.rel), via: "dynamischer-import", side: "quelle" });
    }
  const declared = scaffoldDeclared(ctx.scaffold);
  for (const [pkg, peers] of Object.entries(RUNTIME_PEERS)) {
    const user = out.find((reference) => reference.name === pkg);
    if (!user && !declared.has(pkg)) continue;
    for (const peer of peers)
      add({ name: peer, file: user?.file ?? "package.json", via: "peer", side: "fest" });
  }
  return out;
}

function scaffoldDeclared(scaffold: string): Set<string> {
  const pkgPath = path.join(scaffold, "package.json");
  if (!fs.existsSync(pkgPath)) return new Set();
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
}

/** Paket im Gerüst vorhanden: deklariert, im Lock (auch transitiv) oder in node_modules. */
export function scaffoldProvides(scaffold: string): (name: string) => boolean {
  const declared = scaffoldDeclared(scaffold);
  const lockPath = path.join(scaffold, "package-lock.json");
  const locked = new Set<string>();
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    for (const key of Object.keys(lock.packages ?? {})) {
      const name = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(key)?.[1];
      if (name && !key.slice(0, -name.length - "node_modules/".length).includes("node_modules"))
        locked.add(name);
    }
  }
  return (name) =>
    declared.has(name) ||
    locked.has(name) ||
    fs.existsSync(path.join(scaffold, "node_modules", name, "package.json"));
}

function stubbedBy(ctx: BundleContext): (name: string) => boolean {
  const repair = ctx.meta?.scaffoldRepair ?? {};
  const packageStubs = new Set<string>(repair.packageStubs ?? []);
  const runtimeStubs: string[] = repair.runtimeStubs ?? [];
  return (name) =>
    packageStubs.has(name) ||
    runtimeStubs.some(
      (stub) => stub === name || (stub.endsWith("*") && name.startsWith(stub.slice(0, -1))),
    );
}

export type SourceLockfile = "package-lock.json" | "yarn.lock" | "pnpm-lock.yaml";

/** Versionen aus dem Quellrepo am Pin (Checkout bzw. Repo-Cache des Port-Laufs). */
export interface SourceManifest {
  /** Exakt aufgelöste Top-Level-Version aus dem Lockfile (Paketwurzel vor Repo-Wurzel). */
  locked: Record<string, string>;
  /** Lockfile, aus dem die Version stammt. */
  lockedFrom: Record<string, SourceLockfile>;
  /** Range aus package.json (Paketwurzel vor Repo-Wurzel). */
  ranges: Record<string, string>;
}

const unquote = (text: string) => text.trim().replace(/^(['"])(.*)\1$/, "$2");

/** Name eines Lockfile-Deskriptors (`@scope/pkg@^1`, `pkg@npm:^1`) und sein Range-Teil. */
function splitDescriptor(descriptor: string): { name: string; range: string } | null {
  const at = descriptor.indexOf("@", descriptor.startsWith("@") ? 1 : 0);
  if (at <= 0) return null;
  return { name: descriptor.slice(0, at), range: descriptor.slice(at + 1).replace(/^npm:/, "") };
}

/** yarn.lock (v1 und Berry): Version des Eintrags, dessen Deskriptor den Manifest-Range trägt;
 *  ohne Treffer nur, wenn alle Einträge des Pakets dieselbe Version haben. */
export function parseYarnLock(
  content: string,
  ranges: Readonly<Record<string, string>>,
): Record<string, string> {
  const byName = new Map<string, { ranges: string[]; version: string }[]>();
  let current: { names: Map<string, string[]>; version?: string } | null = null;
  const flush = () => {
    if (!current?.version) return;
    for (const [name, list] of current.names)
      byName.set(name, [...(byName.get(name) ?? []), { ranges: list, version: current.version }]);
  };
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line) && line.endsWith(":")) {
      flush();
      const names = new Map<string, string[]>();
      // v1 quotet je Deskriptor, Berry die ganze Liste: `"a@npm:^1, a@npm:^1.2":`.
      for (const raw of line.slice(0, -1).split(",")) {
        const parsed = splitDescriptor(raw.trim().replace(/^["']|["']$/g, ""));
        if (parsed) names.set(parsed.name, [...(names.get(parsed.name) ?? []), parsed.range]);
      }
      current = { names };
      continue;
    }
    const version = /^\s{2}version:?\s+(.+)$/.exec(line);
    if (version && current) current.version = unquote(version[1]);
  }
  flush();
  const out: Record<string, string> = {};
  for (const [name, entries] of byName) {
    const wanted = ranges[name]?.replace(/^npm:/, "");
    const hit = wanted ? entries.find((entry) => entry.ranges.includes(wanted)) : undefined;
    const versions = new Set(entries.map((entry) => entry.version));
    if (hit) out[name] = hit.version;
    else if (versions.size === 1) out[name] = entries[0].version;
  }
  return out;
}

const PNPM_DEP_FIELDS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);

/** pnpm-lock.yaml (v5 bis v9, mit und ohne Workspace): direkte Abhängigkeiten des Importers `importer` (Paketwurzel,
 *  `.` = Repo-Wurzel), Version ohne Peer-Suffix; `link:`/`file:`-Einträge zählen nicht. */
export function parsePnpmLock(content: string, importer: string): Record<string, string> {
  const out: Record<string, string> = {};
  const stack: { indent: number; key: string }[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const match = /^(\s*)((?:'[^']*'|"[^"]*"|[^:\s][^:]*?)):(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const indent = match[1].length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const key = unquote(match[2]);
    const value = match[3] ? unquote(match[3]) : undefined;
    const path_ = [...stack.map((entry) => entry.key), key];
    stack.push({ indent, key });
    if (!value) continue;
    let name: string | undefined;
    // v6+: importers.<imp>.<feld>.<name>.version ; v5 (Workspace): importers.<imp>.<feld>.<name>
    if (path_[0] === "importers" && path_[1] === importer && PNPM_DEP_FIELDS.has(path_[2])) {
      if (path_.length === 5 && path_[4] === "version") name = path_[3];
      else if (path_.length === 4) name = path_[3];
    } else if (importer === "." && PNPM_DEP_FIELDS.has(path_[0])) {
      // ohne Workspace: v5 `dependencies.<name>: <ver>`, v6 `dependencies.<name>.version`
      if (path_.length === 2) name = path_[1];
      else if (path_.length === 3 && path_[2] === "version") name = path_[1];
    }
    if (!name || /^(?:link|file|workspace):/.test(value)) continue;
    const version = value.replace(/\(.*$/, "").replace(/_.*$/, "");
    if (/^\d/.test(version)) out[name] = version;
  }
  return out;
}

export function readSourceManifest(repoRoot: string, packageRoot = "."): SourceManifest {
  const locked: Record<string, string> = {};
  const lockedFrom: Record<string, SourceLockfile> = {};
  const ranges: Record<string, string> = {};
  const roots = [...new Set([path.join(repoRoot, packageRoot), repoRoot])];
  const readText = (file: string) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  };
  const read = (file: string) => {
    try {
      return JSON.parse(readText(file) ?? "null");
    } catch {
      return null;
    }
  };
  for (const root of roots) {
    const pkg = read(path.join(root, "package.json"));
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ])
      for (const [name, range] of Object.entries<string>(pkg?.[field] ?? {}))
        if (typeof range === "string" && !(name in ranges)) ranges[name] = range;
  }
  const packagePrefix = path.posix.normalize(packageRoot).replace(/^\.$/, "");
  const take = (versions: Record<string, string>, from: SourceLockfile) => {
    for (const [name, version] of Object.entries(versions))
      if (!(name in locked)) {
        locked[name] = version;
        lockedFrom[name] = from;
      }
  };
  for (const root of roots) {
    const lock = read(path.join(root, "package-lock.json"));
    const npm: Record<string, string> = {};
    const nested: Record<string, string> = {};
    for (const [key, entry] of Object.entries<any>(lock?.packages ?? {})) {
      const match = /^(?:(.*)\/)?node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(key);
      if (!match || typeof entry?.version !== "string") continue;
      const owner = match[1] ?? "";
      if (owner === packagePrefix && owner !== "") nested[match[2]] = entry.version;
      else if (owner === "") npm[match[2]] = entry.version;
    }
    take({ ...npm, ...nested }, "package-lock.json");
    const yarn = readText(path.join(root, "yarn.lock"));
    if (yarn) take(parseYarnLock(yarn, ranges), "yarn.lock");
    const pnpm = readText(path.join(root, "pnpm-lock.yaml"));
    if (pnpm) {
      const importer =
        path.relative(root, path.join(repoRoot, packageRoot)).replaceAll("\\", "/") || ".";
      take(parsePnpmLock(pnpm, importer), "pnpm-lock.yaml");
    }
  }
  return { locked, lockedFrom, ranges };
}

export type VersionSource = "thirdparty" | "quell-lockfile" | "quell-manifest" | "fallback";

export interface ProvisionedPackage {
  name: string;
  range: string;
  source: VersionSource;
  /** Bei `quell-lockfile`: das ausgewertete Lockfile. */
  lockfile?: SourceLockfile;
  field: "dependencies" | "devDependencies";
  references: string[];
}

export interface ProvisioningPlan {
  install: ProvisionedPackage[];
  /** Pakete ohne Version bzw. framework-gekoppelt -> `scaffoldRepair.packageStubs`. */
  stubs: { name: string; reason: string; references: string[] }[];
}

const referenceLabel = (reference: PackageReference) => `${reference.file} (${reference.via})`;

export function provisioningPlan(
  ctx: BundleContext,
  sourceManifest: SourceManifest | null = null,
): ProvisioningPlan {
  const provides = scaffoldProvides(ctx.scaffold);
  const stubbed = stubbedBy(ctx);
  const thirdparty = new Map(loadThirdparty(ctx).map((dep) => [dep.name, dep]));
  const byName = new Map<string, PackageReference[]>();
  for (const reference of scaffoldPackageReferences(ctx)) {
    if (provides(reference.name) || stubbed(reference.name)) continue;
    byName.set(reference.name, [...(byName.get(reference.name) ?? []), reference]);
  }
  const plan: ProvisioningPlan = { install: [], stubs: [] };
  for (const [name, references] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    const labels = references.map(referenceLabel);
    const dep = thirdparty.get(name);
    if (name.startsWith("@types/")) continue;
    const sourceOnly = references.every((reference) => reference.side === "quelle");
    if (sourceOnly && (dep?.frameworkCoupled || sourceFrameworkNamed(name, ctx.sourceFw))) continue;
    if (dep?.frameworkCoupled || sourceFrameworkNamed(name, ctx.sourceFw)) {
      plan.stubs.push({ name, reason: "framework-gekoppelt", references: labels });
      continue;
    }
    if (references.every((reference) => reference.via === "vi.mock")) {
      plan.stubs.push({ name, reason: "nur per vi.mock ersetzt", references: labels });
      continue;
    }
    const version = versionFor(name, dep?.version, sourceManifest);
    // Ohne Version kein Stub: ein Proxy-Modul verhielte sich anders als ein fehlendes Paket.
    if (!version && sourceOnly) continue;
    if (!version) {
      plan.stubs.push({ name, reason: "ohne Versionsquelle", references: labels });
      continue;
    }
    plan.install.push({
      name,
      ...version,
      field: references.some((reference) => reference.side !== "test")
        ? "dependencies"
        : "devDependencies",
      references: labels,
    });
  }
  return plan;
}

/** Exakt aufgelöste Version aus dem Quell-Lockfile vor `thirdparty.json`, Manifest-Range und
 *  Fallback; Range/Fallback nur, wenn kein Lockfile das Paket führt. */
function versionFor(
  name: string,
  pinned: string | undefined,
  manifest: SourceManifest | null,
): { range: string; source: VersionSource; lockfile?: SourceLockfile } | null {
  const usable = (range: string | undefined) =>
    range && range !== "*" ? resolveDepRange(range) : null;
  const locked = manifest?.locked[name];
  if (locked)
    return { range: locked, source: "quell-lockfile", lockfile: manifest!.lockedFrom[name] };
  const fromThirdparty = usable(pinned);
  if (fromThirdparty && fromThirdparty !== "*")
    return { range: fromThirdparty, source: "thirdparty" };
  const ranged = usable(manifest?.ranges[name]);
  if (ranged && ranged !== "*") return { range: ranged, source: "quell-manifest" };
  if (FALLBACK_RANGES[name]) return { range: FALLBACK_RANGES[name], source: "fallback" };
  return null;
}

export interface ProvisioningRecord {
  installed: ProvisionedPackage[];
  packageStubs: { name: string; reason: string; references: string[] }[];
}

/** Versionsquelle je installiertem Paket in `meta.provenance.bereitstellung` festhalten
 *  (Lockfile mit Dateiname, sonst thirdparty.json, Manifest-Range oder Fallback-Tabelle). */
function recordVersionSources(ctx: BundleContext, installed: ProvisionedPackage[]): void {
  const metaPath = path.join(ctx.bundleDir, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const entries = new Map<string, unknown>(
    (meta.provenance?.bereitstellung ?? []).map((entry: { name: string }) => [entry.name, entry]),
  );
  for (const entry of installed)
    entries.set(entry.name, {
      name: entry.name,
      version: entry.range,
      quelle: entry.source,
      ...(entry.lockfile ? { lockfile: entry.lockfile } : {}),
    });
  const bereitstellung = [...entries.values()].sort((a: any, b: any) =>
    a.name.localeCompare(b.name),
  );
  meta.provenance = { ...meta.provenance, bereitstellung };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  ctx.meta.provenance = { ...ctx.meta.provenance, bereitstellung };
}

/** Plan in package.json (Installation) und `meta.scaffoldRepair.packageStubs` (Stubs) schreiben.
 *  Ändert den Dependency-Satz, daher nur vor `setupNodeModules`. Thirdparty.json bleibt unberührt. */
export function applyProvisioning(
  ctx: BundleContext,
  plan: ProvisioningPlan,
  logger: Logger,
): ProvisioningRecord {
  if (plan.install.length) {
    const pkgPath = path.join(ctx.scaffold, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    for (const entry of plan.install)
      pkg[entry.field] = { ...pkg[entry.field], [entry.name]: entry.range };
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    recordVersionSources(ctx, plan.install);
    logger.log(
      `  Bereitstellung: ${plan.install.map((e) => `${e.name}@${e.range} (${e.source})`).join(", ")}`,
    );
  }
  if (plan.stubs.length) {
    const metaPath = path.join(ctx.bundleDir, "meta.json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const repair = { ...meta.scaffoldRepair };
    repair.packageStubs = [
      ...new Set([...(repair.packageStubs ?? []), ...plan.stubs.map((stub) => stub.name)]),
    ].sort();
    meta.scaffoldRepair = repair;
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
    ctx.meta.scaffoldRepair = repair;
    logger.log(
      `  Paket-Stubs: ${plan.stubs.map((stub) => `${stub.name} (${stub.reason})`).join(", ")}`,
    );
  }
  return { installed: plan.install, packageStubs: plan.stubs };
}

/** Plan berechnen und schreiben; bei neuen Stubs Vitest-Konfiguration und Typdeklarationen neu
 *  erzeugen. Der Aufrufer installiert danach (`setupNodeModules`), wenn `installed` nicht leer ist. */
export function provisionScaffold(
  ctx: BundleContext,
  logger: Logger,
  sourceManifest: SourceManifest | null = null,
): ProvisioningRecord {
  const record = applyProvisioning(ctx, provisioningPlan(ctx, sourceManifest), logger);
  if (record.packageStubs.length) {
    writeProjectConfig(ctx);
    writeAmbientDts(ctx);
  }
  return record;
}

export type BereitstellungsSignatur =
  | "mock-paket-fehlt"
  | "test-paket-fehlt"
  | "fixe-datei-paket-fehlt"
  | "praeprozessor-fehlt";

export interface BereitstellungsMuster {
  signature: BereitstellungsSignatur;
  file: string;
  paket: string;
  hinweis: string;
}

/** Gerüst-Lint: Paketbezüge, die weder installiert noch gestubbt sind. Ablehnungsgrund im Seal. */
export function bereitstellungsMuster(ctx: BundleContext): BereitstellungsMuster[] {
  const provides = scaffoldProvides(ctx.scaffold);
  const stubbed = stubbedBy(ctx);
  return scaffoldPackageReferences(ctx)
    .filter((reference) => reference.side !== "quelle")
    .filter((reference) => !provides(reference.name) && !stubbed(reference.name))
    .map((reference) => {
      const signature: BereitstellungsSignatur =
        reference.via === "praeprozessor"
          ? "praeprozessor-fehlt"
          : reference.via === "vi.mock"
            ? "mock-paket-fehlt"
            : reference.side === "fest"
              ? "fixe-datei-paket-fehlt"
              : "test-paket-fehlt";
      return {
        signature,
        file: reference.file,
        paket: reference.name,
        hinweis: `Paket ${reference.name} (${reference.via}) ist im Gerüst weder installiert noch als Stub bereitgestellt.`,
      };
    });
}
