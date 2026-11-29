/**
 * Dependency-Provisionierung des Ziel-Scaffolds — von BEIDEN Phasen geteilt (Portierung wie
 * Migration). Zwei Aufgaben:
 *
 *  (1) node_modules je Dependency-Satz einmal installieren, sonst symlinken (dep-gekeyter Cache).
 *      WICHTIG: Das Cache-Verzeichnis MUSS wörtlich `node_modules` heißen — tsc löst den Symlink auf
 *      den Realpfad auf und sucht Peer-Dep-Re-Exporte (@testing-library/react -> …/dom) durch
 *      Hochlaufen nach `node_modules`-Ordnern; ein anders benannter Cache macht die Geschwister
 *      unsichtbar (BERICHT §7 G1). Der Cache-Schlüssel ist der TATSÄCHLICHE Dependency-Satz des
 *      Scaffolds, nicht nur das Framework: @types-Propagation und agnostische Third-Party-Deps
 *      machen die Deps artefaktspezifisch — ein rein nach Framework benannter Cache unterschöbe einem
 *      Artefakt einen node_modules-Baum ohne dessen Ambient-Typen (tsc-Fehler würde dann fälschlich
 *      als Modell-Fehler gezählt).
 *
 *  (2) Third-Party-Deps, die VERBATIM im Scaffold gebraucht werden, in die Scaffold-package.json
 *      pinnen. SEIT F6-Fix (2026-07-09) provisioniert der Extraktor (materialize.ts) agnostische
 *      Deps bereits zur Materialize-Zeit in die Scaffold-package.json; diese Funktion bleibt als
 *      Belt-and-Braces für Alt-Bündel (vor dem Fix versiegelt) idempotent bestehen — zwei Quellen:
 *       (a) framework-agnostische Deps, die von den verbatim kopierten Closure-Dateien importiert
 *           werden (z. B. `firebase` aus `src/firebase/index.ts`) -> dependencies. Analog zur
 *           bestehenden @types-Propagation (F1): eine wörtlich übernommene Closure-Datei MUSS
 *           typprüfen/laufen; fehlt ihre npm-Dep, scheitert der Typecheck framework-unabhängig.
 *       (b) Deps, die von den QUELLTESTS importiert werden (z. B. `@googlemaps/jest-mocks`)
 *           -> devDependencies. Der Port-Prompt verlangt, Import-Pfade unverändert zu übernehmen;
 *           fehlt die Test-Dep im Scaffold, läuft Budget A leer, ohne dass das Modell etwas
 *           falsch gemacht hätte (Demolauf 2026-07-07, use-map-3d).
 *      GUARD in beiden Fällen: framework-gekoppelte Deps bleiben außen vor (deren Übersetzung ist
 *      Sache des Modells, nicht des Harness) — geprüft über das thirdparty.json-Flag UND eine
 *      Namens-Heuristik, weil das Flag teils fehlerhaft ist (@vue/test-utils, pinia, vue-router
 *      teils als coupled=false geflaggt).
 *
 *      Deps mit Version "*" (source "unresolved") sind NICHT installierbar: praktisch immer ein
 *      vom Extraktor verpasster Workspace-/tsconfig-Alias des Quellrepos (z. B. `@contexts/*`,
 *      `@app/*` bei opencove, `~icons` bei unplugin). Als Pfad-Alias rekonstruieren kann der
 *      Harness sie nicht — der Extraktor ist dem Import nie gefolgt, die Zieldateien fehlen im
 *      Bündel (Closure unvollständig). Wird eine solche Dep verbatim gebraucht, meldet der Plan
 *      sie als `unresolvable`; der Aufrufer schließt das Bündel analog Q3.4 (Closure-Defekt) sauber
 *      aus, statt in einen npm-install-Fehler (status:error) zu laufen (Demolauf 2026-07-07).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { builtinModules } from "node:module";
import { Logger, sha256 } from "./io.js";
import { readJsonFile } from "../../experiment-core/src/fs.js";
import {
  formatRegistryMirrorSummary,
  hasRegistryMirrorFindings,
  rewriteRegistryMirrors,
} from "../../experiment-core/src/registry-mirrors.js";
import { BundleContext, type Framework } from "./bundle.js";
import {
  FAKE_INDEXEDDB,
  JEST_DOM,
  JEST_DOM_SETUP_REL,
  usesIndexedDb,
  jestDomSetupContent,
  usesUnimportedJestDom,
} from "./workspace-repairs.js";

export { usesUnimportedJestDom };
import { testSetupTransfer } from "./test-setup-transfer.js";

// Schemalose Gelegenheitslesung: die Struktur wird an den Aufrufstellen geprüft.
const readJson = readJsonFile<any>;

export const FRAMEWORK_DEP_CACHE_SCHEMA = "framework-deps-v3";
const FRAMEWORK_NPM_VERSION = "10.9.4";
/**
 * Extrahierte Scaffolds kombinieren absichtlich exakt gepinnte Quell-Dependencies mit dem
 * Ziel-Framework. Optionale Peer-Ranges dieser Fremdpakete können deshalb unvereinbar sein,
 * obwohl der betreffende Peer im Testpfad gar nicht verwendet wird. Die Legacy-Auflösung lässt
 * npm die explizit gepinnten Pakete installieren, ohne daraus einen Behandlungseffekt zu machen.
 * Die geänderte Installationssemantik ist über die Cache-Schemaversion gebunden.
 */
export const FRAMEWORK_NPM_INSTALL_FLAGS = [
  "--no-audit",
  "--no-fund",
  "--legacy-peer-deps",
] as const;
const CACHE_LOCK_MAX_AGE_MS = 30 * 60 * 1000;
const CACHE_LOCK_WAIT_MS = 250;
const CACHE_LOCK_MAX_WAITS = 4_800;

interface FrameworkDependencyCacheMetadata {
  schemaVersion: typeof FRAMEWORK_DEP_CACHE_SCHEMA;
  key: string;
  targetFramework: string;
  createdAt: string;
  packageLockSha256: string | null;
  runtime: {
    node: string;
    nodeAbi: string;
    npm: string;
    platform: string;
    arch: string;
  };
}

/** Node-Builtins sind keine npm-Deps. `node:test` ist zusätzlich nur mit Präfix verfügbar und
 *  fehlt deshalb in builtinModules — als Fremd-Runner-Indiz behandelt es port-run.ts separat. */
const NODE_BUILTINS = new Set<string>([...builtinModules, "test"]);

export function isNodeBuiltin(spec: string): boolean {
  if (spec.startsWith("node:")) return true;
  const root = spec.split("/")[0];
  return NODE_BUILTINS.has(root);
}

/** Bare-Package-Name eines Import-Specifiers: `firebase/app` -> `firebase`, `@scope/p/x` -> `@scope/p`.
 *  Node-Builtins (mit und ohne `node:`-Präfix) sind keine Pakete und ergeben null. */
export function packageOf(spec: string): string | null {
  if (!spec || spec.startsWith(".") || spec.startsWith("/")) return null;
  if (isNodeBuiltin(spec)) return null;
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** Paketmanager-Protokolle in Dependency-Ranges. npm kennt keines davon (EUNSUPPORTEDPROTOCOL);
 *  `catalog:` (pnpm-Katalog) ist dabei ein reiner Notations-Verweis und KEIN Closure-Defekt, die
 *  übrigen zeigen auf ein Workspace-Paket, das dem Bündel tatsächlich fehlt. */
const RANGE_PROTOCOL = /^(catalog|workspace|link|file|portal):/;

/**
 * Löst einen Range mit Paketmanager-Protokoll auf; null = nicht auflösbar (Closure-Defekt).
 * Der Katalog selbst (pnpm-workspace.yaml des Quellrepos) liegt NICHT im Bündel; auflösbar ist ein
 * `catalog:`-Eintrag daher nur über den in thirdparty.json gepinnten Stand, sonst über `"*"`.
 */
export function resolveDepRange(range: string, pinned?: string): string | null {
  const protocol = RANGE_PROTOCOL.exec(range)?.[1];
  if (!protocol) return range;
  if (protocol !== "catalog") return null;
  return pinned && pinned !== "*" && !RANGE_PROTOCOL.test(pinned) ? pinned : "*";
}

/** Alle bare-Package-Namen, die in einem Dateiinhalt importiert/required werden. */
function importedPackages(content: string): Set<string> {
  const out = new Set<string>();
  const re =
    /(?:from\s*|import\s*\(\s*|import\s+|require\s*\(\s*|export\s+\*\s+from\s*|export\s*\{[^}]*\}\s*from\s*)(['"])([^'"]+)\1/g;
  for (const m of content.matchAll(re)) {
    const pkg = packageOf(m[2]);
    if (pkg) out.add(pkg);
  }
  return out;
}

/** thirdparty.json des Bündels (fehlt = keine deps). */
export function loadThirdparty(
  ctx: BundleContext,
): { name: string; version: string; frameworkCoupled: boolean }[] {
  try {
    const tp = readJson(path.join(ctx.bundleDir, "thirdparty.json"));
    return Array.isArray(tp.deps) ? tp.deps : [];
  } catch {
    return [];
  }
}

/** Namens-Heuristik als zweiter Guard neben dem (teils fehlerhaften) frameworkCoupled-Flag:
 *  matcht `vue`/`react` als eigenes Namenssegment (@vue/test-utils, react-dom, vue-router) sowie
 *  @vueuse. Nicht gematcht: dayjs, @googlemaps/jest-mocks, fuse.js. */
const NAMES_FRAMEWORK = /(^|[^a-z])(vue|react)([^a-z]|$)|(^|\W)vueuse(\W|$)/i;
const NAMES_SOURCE_FRAMEWORK: Record<Framework, RegExp> = {
  vue: /(^|[^a-z])vue([^a-z]|$)|(^|\W)vueuse(\W|$)/i,
  react: /(^|[^a-z])react([^a-z]|$)/i,
};

/** Closure-Deps: nur Namen des Quell-Frameworks deuten auf eine gekoppelte Bibliothek, die das
 *  Modell nachbaut. Ein als agnostisch klassifiziertes Paket mit dem Namen des Ziel-Frameworks
 *  (`@react-pdf/layout` in einer Vue-Bibliothek) ist im Ziel lauffähig und wird installiert. */
export function sourceFrameworkNamed(name: string, sourceFw: Framework): boolean {
  return (NAMES_SOURCE_FRAMEWORK[sourceFw] ?? NAMES_FRAMEWORK).test(name);
}

/** Jest-Runner-Ökosystem: der Ziel-Runner ist Vitest; Importe von jest/@jest/* übersetzt das
 *  Modell beim Portieren, sie werden nicht installiert. (Nur Paket-Root, damit z. B.
 *  @googlemaps/jest-mocks oder @testing-library/jest-dom NICHT betroffen sind.) */
const isJestRoot = (name: string): boolean => name === "jest" || name.startsWith("@jest/");

export interface ScaffoldDepPlan {
  /** agnostische Closure-Imports -> dependencies */
  runtime: Record<string, string>;
  /** Quelltest-Imports (Specs + Helfer) -> devDependencies */
  dev: Record<string, string>;
  /** verbatim gebraucht, aber ohne pinbare Version (source "unresolved") — Bündel ausschließen */
  unresolvable: string[];
}

function rangeMajor(range: string): number {
  const match = /(\d+)/.exec(range);
  return match ? Number(match[1]) : 0;
}

/** Explizite Tooling-Peers für das reproduzierbare Legacy-Peer-Installationsprofil. */
export function ensureScaffoldToolingPeers(pkg: any): string[] {
  const dependencies: Record<string, string> = pkg.dependencies ?? {};
  const devDependencies: Record<string, string> = pkg.devDependencies ?? {};
  const added: string[] = [];
  const jestDom = dependencies[JEST_DOM] ?? devDependencies[JEST_DOM];
  const needsDom =
    ["@testing-library/react", "@testing-library/user-event"].some(
      (name) => dependencies[name] || devDependencies[name],
    ) ||
    // Ab jest-dom 7 ist @testing-library/dom Peer der Matcher (vorher eigene Abhängigkeit).
    (jestDom !== undefined && rangeMajor(jestDom) >= 7);
  if (
    needsDom &&
    !dependencies["@testing-library/dom"] &&
    !devDependencies["@testing-library/dom"]
  ) {
    devDependencies["@testing-library/dom"] = "^10.0.0";
    added.push("@testing-library/dom@^10.0.0 (devDependencies; expliziter Tooling-Peer)");
  }
  if (Object.keys(devDependencies).length) pkg.devDependencies = devDependencies;
  return added;
}

/** Minimale bekannte Gegenstücke framework-gekoppelter Router-Abhängigkeiten. Der Testport darf
 * das Ziel-Framework nicht gegen ein nicht installiertes Paket testen müssen. */
export function ensureFrameworkCounterpartDeps(
  pkg: any,
  targetFw: string,
  sourcePackages: Iterable<string>,
): string[] {
  const source = new Set(sourcePackages);
  const dependencies: Record<string, string> = pkg.dependencies ?? {};
  const devDependencies: Record<string, string> = pkg.devDependencies ?? {};
  const added: string[] = [];
  if (
    targetFw === "react" &&
    source.has("vue-router") &&
    !dependencies["react-router-dom"] &&
    !devDependencies["react-router-dom"]
  ) {
    dependencies["react-router-dom"] = "^6.30.2";
    added.push("react-router-dom@^6.30.2 (dependencies; Gegenstück zu vue-router)");
  }
  if (
    targetFw === "vue" &&
    source.has("react-router-dom") &&
    !dependencies["vue-router"] &&
    !devDependencies["vue-router"]
  ) {
    dependencies["vue-router"] = "^4.5.1";
    added.push("vue-router@^4.5.1 (dependencies; Gegenstück zu react-router-dom)");
  }
  if (Object.keys(dependencies).length) pkg.dependencies = dependencies;
  return added;
}

/** Provisionierungsplan der Scaffold-Deps aus thirdparty.json (siehe Kopfkommentar (2)). */
export function scaffoldDepPlan(ctx: BundleContext): ScaffoldDepPlan {
  const importedByAgnostic = new Set<string>();
  for (const f of ctx.agnosticFiles)
    for (const p of importedPackages(f.content)) importedByAgnostic.add(p);
  const importedByTests = new Set<string>();
  for (const f of ctx.testsBundle)
    for (const p of importedPackages(f.content)) importedByTests.add(p);

  const plan: ScaffoldDepPlan = { runtime: {}, dev: {}, unresolvable: [] };
  for (const d of loadThirdparty(ctx)) {
    const inAgnostic = importedByAgnostic.has(d.name);
    const inTests = importedByTests.has(d.name);
    if (!inAgnostic && !inTests) continue;
    if (d.name.startsWith("@types/")) continue;
    if (d.frameworkCoupled || sourceFrameworkNamed(d.name, ctx.sourceFw)) continue;
    if (!inAgnostic && isJestRoot(d.name)) continue;
    const range = d.version === "*" ? null : resolveDepRange(d.version);
    if (range === null) {
      plan.unresolvable.push(`${d.name} (${inAgnostic ? "closure" : "test"})`);
    } else if (inAgnostic) {
      plan.runtime[d.name] = range;
    } else {
      plan.dev[d.name] = range;
    }
  }
  return plan;
}

/**
 * Repariert die vom Extraktor übernommenen Ranges der Scaffold-package.json:
 *  (a) Paketmanager-Protokolle auflösen (`catalog:types` -> gepinnter Stand bzw. `"*"`), sonst
 *      scheitert schon `npm install` mit EUNSUPPORTEDPROTOCOL;
 *  (b) Dubletten entfernen — ein Paket in dependencies UND devDependencies lässt npm die Version
 *      willkürlich wählen; maßgeblich ist der Tooling-Pin des Scaffolds (devDependencies).
 */
export function sanitizeScaffoldPackage(
  pkg: any,
  pinnedByName: Readonly<Record<string, string>> = {},
): { changed: string[]; unresolvable: string[] } {
  const changed: string[] = [];
  const unresolvable: string[] = [];
  for (const field of ["dependencies", "devDependencies"] as const) {
    const entries: Record<string, string> = pkg[field] ?? {};
    for (const [name, range] of Object.entries(entries)) {
      if (typeof range !== "string" || !RANGE_PROTOCOL.test(range)) continue;
      const resolved = resolveDepRange(range, pinnedByName[name]);
      if (resolved === null) {
        unresolvable.push(`${name} (${range})`);
        continue;
      }
      entries[name] = resolved;
      changed.push(`${name}: ${range} -> ${resolved} (${field})`);
    }
  }
  const deps: Record<string, string> = pkg.dependencies ?? {};
  const dev: Record<string, string> = pkg.devDependencies ?? {};
  for (const name of Object.keys(deps)) {
    if (!(name in dev)) continue;
    changed.push(`${name}: Dublette in dependencies entfernt (devDependencies ${dev[name]} gilt)`);
    delete deps[name];
  }
  return { changed, unresolvable };
}

/** Scaffold-Deps gemäß Plan idempotent in die Scaffold-package.json aufnehmen. Bei unauflösbaren
 *  Deps wird NICHTS geschrieben — der Aufrufer schließt das Bündel aus. */
export function ensureScaffoldDeps(
  ctx: BundleContext,
  logger: Logger,
): { added: string[]; unresolvable: string[] } {
  const plan = scaffoldDepPlan(ctx);
  const pkgPath = path.join(ctx.scaffold, "package.json");
  if (!fs.existsSync(pkgPath)) return { added: [], unresolvable: plan.unresolvable };
  const pkg = readJson(pkgPath);
  const thirdparty = loadThirdparty(ctx);
  const sanitized = sanitizeScaffoldPackage(
    pkg,
    Object.fromEntries(thirdparty.map((dep) => [dep.name, dep.version])),
  );
  const unresolvable = [...plan.unresolvable, ...sanitized.unresolvable];
  if (unresolvable.length) return { added: [], unresolvable };
  const deps: Record<string, string> = pkg.dependencies ?? {};
  const dev: Record<string, string> = pkg.devDependencies ?? {};
  const added: string[] = [
    ...ensureScaffoldToolingPeers(pkg),
    ...ensureFrameworkCounterpartDeps(
      pkg,
      ctx.targetFw,
      thirdparty.map((dep) => dep.name),
    ),
  ];
  for (const [name, version] of Object.entries(plan.runtime)) {
    if (deps[name] || dev[name]) continue;
    deps[name] = version;
    added.push(`${name}@${version} (dependencies)`);
  }
  for (const [name, version] of Object.entries(plan.dev)) {
    if (deps[name] || dev[name]) continue;
    dev[name] = version;
    added.push(`${name}@${version} (devDependencies)`);
  }
  if (added.length || sanitized.changed.length) {
    if (Object.keys(deps).length) pkg.dependencies = deps;
    if (Object.keys(dev).length) pkg.devDependencies = dev;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  }
  if (sanitized.changed.length)
    logger.log(`  Scaffold-Deps bereinigt: ${sanitized.changed.join(", ")}`);
  if (added.length)
    logger.log(
      `  Scaffold-Deps ergänzt (agnostische Closure-Imports + Quelltest-Imports): ${added.join(", ")}`,
    );
  return { added, unresolvable: [] };
}

const JEST_DOM_FALLBACK_RANGE = "^6.6.3";

type JestDomContext = Pick<BundleContext, "targetFw" | "testsBundle"> &
  Partial<
    Pick<
      BundleContext,
      "meta" | "scaffold" | "specBundle" | "helperBundle" | "targetTestRel" | "srcToTarget"
    >
  >;

/** Portierte Test- und Helferdateien, soweit schon im Scaffold (während/nach Budget A). */
export function portedTestFiles(ctx: JestDomContext): { rel: string; content: string }[] {
  if (!ctx.scaffold || !ctx.specBundle || !ctx.targetTestRel) return [];
  const targets = [
    ...ctx.specBundle.map((f) => ctx.targetTestRel!(f.rel)),
    ...(ctx.helperBundle ?? []).map((f) => (ctx.srcToTarget ? ctx.srcToTarget(f.rel) : f.rel)),
  ];
  return targets
    .filter((rel) => fs.existsSync(path.join(ctx.scaffold!, rel)))
    .map((rel) => ({ rel, content: fs.readFileSync(path.join(ctx.scaffold!, rel), "utf8") }));
}

/** jest-dom global registrieren? Drei Anlässe:
 *  - das Original registriert jest-dom im Test-Setup (meta.testSetup.transfer.jestDom);
 *  - die PORTIERTEN Tests nutzen jest-dom-Matcher ohne Import (beide Ziele; maßgeblich ist der
 *    Port, nicht die Quelle: ein Vue->React-Port führt Matcher oft erst ein);
 *  - Vue-Ziel: die Quelltests nutzen Matcher ohne Import (Setup-Datei des Quellrepos außerhalb des
 *    Bündels); im Vue-Scaffold fehlt jest-dom sonst ganz. */
export function needsJestDomSetup(ctx: JestDomContext): boolean {
  if (ctx.meta && testSetupTransfer({ meta: ctx.meta })?.jestDom) return true;
  if (usesUnimportedJestDom(portedTestFiles(ctx))) return true;
  return ctx.targetFw === "vue" && usesUnimportedJestDom(ctx.testsBundle);
}

/** jest-dom als devDependency und Setup-Datei (global registrierte Matcher) ins Scaffold schreiben.
 *  Muss vor writeProjectConfig laufen: die Vitest-Konfiguration bindet die Datei nur ein, wenn sie
 *  existiert — so wirkt dieselbe Einbindung auch im Experiment, das die Konfiguration neu schreibt.
 *  Ohne `allowDependencyChange` (während Budget A, node_modules steht schon) wird nur registriert,
 *  wenn jest-dom bereits im Scaffold steht. */
export function ensureJestDomSetup(
  ctx: BundleContext,
  logger: Logger,
  options: { allowDependencyChange?: boolean } = {},
): boolean {
  if (!needsJestDomSetup(ctx)) return false;
  const pkgPath = path.join(ctx.scaffold, "package.json");
  if (!fs.existsSync(pkgPath)) return false;
  const pkg = readJson(pkgPath);
  const deps: Record<string, string> = pkg.dependencies ?? {};
  const dev: Record<string, string> = pkg.devDependencies ?? {};
  if (!deps[JEST_DOM] && !dev[JEST_DOM]) {
    if (options.allowDependencyChange === false) return false;
    const pinned = loadThirdparty(ctx).find((dep) => dep.name === JEST_DOM)?.version;
    dev[JEST_DOM] =
      (pinned && pinned !== "*" ? resolveDepRange(pinned) : null) ?? JEST_DOM_FALLBACK_RANGE;
    pkg.devDependencies = dev;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  }
  if (options.allowDependencyChange !== false) {
    const peers = ensureScaffoldToolingPeers(pkg);
    for (const peer of peers) logger.log(`  ${peer} ergänzt (Peer der jest-dom-Matcher).`);
    if (peers.length) fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  }
  const setup = path.join(ctx.scaffold, JEST_DOM_SETUP_REL);
  const content = jestDomSetupContent(deps[JEST_DOM] ?? dev[JEST_DOM]);
  if (fs.existsSync(setup) && fs.readFileSync(setup, "utf8") === content) return true;
  fs.mkdirSync(path.dirname(setup), { recursive: true });
  fs.writeFileSync(setup, content);
  logger.log(`  jest-dom-Matcher global registriert (${JEST_DOM_SETUP_REL}).`);
  return true;
}

const FAKE_INDEXEDDB_FALLBACK_RANGE = "^6.0.0";

/** fake-indexeddb als devDependency, wenn Closure, Quelltests oder Helfer IndexedDB nutzen (Dexie,
 *  RxDB-Dexie-Storage, idb): jsdom hat kein IndexedDB, und das Test-Setup des Originals liegt oft
 *  außerhalb des Bündels. Eingebunden wird es erst über das Env-Setup von writeProjectConfig, und
 *  nur wenn die portierten Dateien kein eigenes Fake importieren. Ändert den Dependency-Satz, daher
 *  nur vor der Installation (Portierung, reseal). */
export function ensureFakeIndexedDb(ctx: BundleContext, logger: Logger): boolean {
  if (!usesIndexedDb([...ctx.closureBundle, ...ctx.testsBundle])) return false;
  const pkgPath = path.join(ctx.scaffold, "package.json");
  if (!fs.existsSync(pkgPath)) return false;
  const pkg = readJson(pkgPath);
  if (pkg.dependencies?.[FAKE_INDEXEDDB] || pkg.devDependencies?.[FAKE_INDEXEDDB]) return true;
  const pinned = loadThirdparty(ctx).find((dep) => dep.name === FAKE_INDEXEDDB)?.version;
  pkg.devDependencies = {
    ...(pkg.devDependencies ?? {}),
    [FAKE_INDEXEDDB]:
      (pinned && pinned !== "*" ? resolveDepRange(pinned) : null) ?? FAKE_INDEXEDDB_FALLBACK_RANGE,
  };
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  logger.log(`  ${FAKE_INDEXEDDB} ergänzt (IndexedDB-Nutzung unter jsdom).`);
  return true;
}

/** Während Budget A: jest-dom nachträglich registrieren, wenn der Port Matcher ohne Import
 *  einführt. true = neu registriert (der Aufrufer schreibt dann die Vitest-Konfiguration neu). */
export function registerPortedJestDom(ctx: BundleContext, logger: Logger): boolean {
  if (!needsJestDomSetup(ctx)) return false;
  const registered = fs.existsSync(path.join(ctx.scaffold, JEST_DOM_SETUP_REL));
  return ensureJestDomSetup(ctx, logger, { allowDependencyChange: false }) && !registered;
}

/** Cache-Schlüssel über den TATSÄCHLICHEN Dependency-Satz des Scaffolds (siehe Kopfkommentar). */
export function depKey(scaffold: string): string {
  const pkg = readJson(path.join(scaffold, "package.json"));
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const canon = Object.keys(deps)
    .sort()
    .map((k) => `${k}@${deps[k]}`)
    .join(",");
  const lockPath = path.join(scaffold, "package-lock.json");
  const lock = fs.existsSync(lockPath)
    ? sha256(fs.readFileSync(lockPath, "utf8"))
    : "ohne-lockfile";
  return sha256(
    JSON.stringify({
      schemaVersion: FRAMEWORK_DEP_CACHE_SCHEMA,
      dependencies: canon,
      lock,
      runtime: dependencyRuntime(),
    }),
  ).slice(0, 16);
}

function dependencyRuntime(): FrameworkDependencyCacheMetadata["runtime"] {
  return {
    node: process.version,
    nodeAbi: process.versions.modules ?? "unbekannt",
    npm: FRAMEWORK_NPM_VERSION,
    platform: process.platform,
    arch: process.arch,
  };
}

const isRealDir = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isDirectory() && !fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

function cacheDirectory(cacheRoot: string, targetFw: string, key: string): string {
  return path.join(cacheRoot, `${FRAMEWORK_DEP_CACHE_SCHEMA}-${targetFw}-${key}`);
}

function cacheMetadataPath(cacheDir: string): string {
  return path.join(cacheDir, "cache.json");
}

/** Direkte Dependencies der Scaffold-package.json, deren Paketverzeichnis im Cache fehlt. */
export function missingDirectDeps(scaffold: string, modules: string): string[] {
  const pkg = readJson(path.join(scaffold, "package.json"));
  return Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) })
    .filter((name) => !fs.existsSync(path.join(modules, name, "package.json")))
    .sort();
}

function cacheReady(cacheDir: string, targetFw: string, key: string, scaffold?: string): boolean {
  const modules = path.join(cacheDir, "node_modules");
  if (!isRealDir(modules) || !fs.existsSync(cacheMetadataPath(cacheDir))) return false;
  try {
    const metadata = readJson(cacheMetadataPath(cacheDir)) as FrameworkDependencyCacheMetadata;
    return (
      metadata.schemaVersion === FRAMEWORK_DEP_CACHE_SCHEMA &&
      metadata.targetFramework === targetFw &&
      metadata.key === key &&
      // Ein Eintrag, dem ein direkt deklariertes Paket fehlt (abgebrochener/gestörter Install),
      // ließe Tests an "Failed to resolve import" scheitern, obwohl der Schlüssel passt.
      (scaffold === undefined || missingDirectDeps(scaffold, modules).length === 0)
    );
  } catch {
    return false;
  }
}

function linkCachedModules(scaffold: string, cacheDir: string, logger: Logger): void {
  const modules = path.join(cacheDir, "node_modules");
  const nmPath = path.join(scaffold, "node_modules");
  fs.rmSync(nmPath, { recursive: true, force: true });
  fs.symlinkSync(modules, nmPath, "dir");
  logger.log(`  node_modules: persistenter Cache verlinkt (${cacheDir}).`);
}

function waitForCacheLock(
  lockDir: string,
  cacheDir: string,
  targetFw: string,
  key: string,
  scaffold: string,
): boolean {
  for (let wait = 0; wait < CACHE_LOCK_MAX_WAITS; wait++) {
    if (cacheReady(cacheDir, targetFw, key, scaffold)) return false;
    try {
      fs.mkdirSync(lockDir);
      return true;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > CACHE_LOCK_MAX_AGE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CACHE_LOCK_WAIT_MS);
    }
  }
  throw new Error(`Dependency-Cache bleibt gesperrt: ${cacheDir}`);
}

/** Umgebung des Scaffold-Installs. `--no-experimental-webstorage` (vom Aufrufer für Node >= 22
 *  gesetzt) lehnen ältere Node-Versionen ab, die Pakete über eine `node`-Dependency in ihre
 *  Install-Skripte holen (esbuild `node install.js` unter Node 18); der Install bricht dann ab. */
export function frameworkInstallEnv(
  cacheRoot: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    npm_config_cache: path.join(cacheRoot, "npm-downloads"),
    npm_config_update_notifier: "false",
    NPM_CONFIG_USERCONFIG: "/dev/null",
  };
  const nodeOptions = (base.NODE_OPTIONS ?? "")
    .split(/\s+/)
    .filter((option) => option && option !== "--no-experimental-webstorage")
    .join(" ");
  if (nodeOptions) env.NODE_OPTIONS = nodeOptions;
  else delete env.NODE_OPTIONS;
  return env;
}

/** node_modules bereitstellen: persistenter, dependency- und runtime-gekeyter Cache.
 * Cache-Treffer werden verlinkt; pro Schlüssel schützt ein Dateisystem-Lock den einmaligen Install. */
export function setupNodeModules(
  scaffold: string,
  targetFw: string,
  cacheRoot: string,
  logger: Logger,
  options: { allowInstall?: boolean; installCommand?: "install" | "ci" } = {},
): boolean {
  const key = depKey(scaffold);
  const cacheDir = cacheDirectory(cacheRoot, targetFw, key);
  const lockDir = `${cacheDir}.lock`;
  if (cacheReady(cacheDir, targetFw, key, scaffold)) {
    linkCachedModules(scaffold, cacheDir, logger);
    return true;
  }
  if (cacheReady(cacheDir, targetFw, key)) {
    const missing = missingDirectDeps(scaffold, path.join(cacheDir, "node_modules"));
    logger.log(
      `  node_modules: Cache unvollständig (fehlt: ${missing.join(", ")}) -> Neuinstallation.`,
    );
  }
  if (options.allowInstall === false) {
    logger.log(`  node_modules: vorinstallierter Cache fehlt (${cacheDir}).`);
    return false;
  }
  const installCommand = options.installCommand ?? "install";
  fs.mkdirSync(cacheRoot, { recursive: true });
  const ownsLock = waitForCacheLock(lockDir, cacheDir, targetFw, key, scaffold);
  if (!ownsLock) {
    linkCachedModules(scaffold, cacheDir, logger);
    return true;
  }
  try {
    if (cacheReady(cacheDir, targetFw, key, scaffold)) {
      linkCachedModules(scaffold, cacheDir, logger);
      return true;
    }
    logger.log(
      `  node_modules: neuer Dependency-Satz (${targetFw}) -> npm ${installCommand} (einmalig, dauerhaft gecacht) …`,
    );
    // Ein abgebrochener Vorversuch darf keinen unvollständigen Cache-Eintrag hinterlassen.
    fs.rmSync(cacheDir, { recursive: true, force: true });
    // Gleiche Mirror-Reparatur wie Validierung und Experiment-Container; der Cache-Schlüssel ist
    // oben bereits aus der unveränderten Lockfile-Fassung gebildet.
    const repair = rewriteRegistryMirrors(scaffold);
    if (hasRegistryMirrorFindings(repair.summary)) {
      logger.log(`  [umgebung] ${formatRegistryMirrorSummary(repair.summary)}`);
    }
    let inst: ReturnType<typeof spawnSync>;
    try {
      inst = spawnSync(
        "npx",
        ["-y", `npm@${FRAMEWORK_NPM_VERSION}`, installCommand, ...FRAMEWORK_NPM_INSTALL_FLAGS],
        {
          cwd: scaffold,
          encoding: "utf8",
          stdio: ["ignore", "inherit", "inherit"],
          timeout: 1_200_000,
          env: frameworkInstallEnv(cacheRoot),
        },
      );
    } finally {
      repair.restore();
    }
    const nmPath = path.join(scaffold, "node_modules");
    if (inst.status !== 0 || !isRealDir(nmPath)) return false;
    fs.mkdirSync(cacheDir, { recursive: true });
    try {
      fs.renameSync(nmPath, path.join(cacheDir, "node_modules"));
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EXDEV") throw error;
      fs.cpSync(nmPath, path.join(cacheDir, "node_modules"), {
        recursive: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
      });
      fs.rmSync(nmPath, { recursive: true, force: true });
    }
    const lockPath = path.join(scaffold, "package-lock.json");
    const metadata: FrameworkDependencyCacheMetadata = {
      schemaVersion: FRAMEWORK_DEP_CACHE_SCHEMA,
      key,
      targetFramework: targetFw,
      createdAt: new Date().toISOString(),
      packageLockSha256: fs.existsSync(lockPath) ? sha256(fs.readFileSync(lockPath, "utf8")) : null,
      runtime: dependencyRuntime(),
    };
    fs.writeFileSync(cacheMetadataPath(cacheDir), JSON.stringify(metadata, null, 2) + "\n");
    linkCachedModules(scaffold, cacheDir, logger);
    return true;
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}
