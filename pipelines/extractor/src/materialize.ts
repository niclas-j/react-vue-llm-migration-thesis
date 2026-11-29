/**
 * Bündel-Materialisierung — Protokoll 03 (Operationalisierung, artifact_bundle-Schema).
 *
 * Erzeugt aus einem gezogenen Artefakt (SymbolRecord + Quellrepo-Klon) das in Protokoll 03
 * definierte `artifact_bundle/`: Entry + voraufgelöste First-Party-Closure (Quellframework,
 * verbatim), Quelltests (zur späteren LLM-Portierung), thirdparty.json (Quell-Deps mit aus dem
 * Lockfile gepinnten Versionen, framework-gekoppelte geflaggt) und ein lauffähiges
 * target_scaffold/ (Vite + Ziel-Framework + Vitest/Playwright).
 *
 * Bewusst NICHT hier (Protokoll 03 C/D): semantisches Third-Party-Äquivalenz-Mapping und die
 * Test-Übersetzung ins Zielframework — das sind die nachgelagerten LLM-Schritte (Experiment-Kern).
 *
 * Usage:
 *   tsx src/materialize.ts <repoPath> <discovery.json> --id=<symbolId|substr> --out=<bundleDir>
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ts } from "ts-morph";
import type { DiscoveryOutput, SymbolRecord, Framework } from "./types.js";
import {
  addRepoFiles,
  baseUrlSegmentAliases,
  loadRepo,
  readBaseUrls,
  resolutionCandidates,
} from "./repo.js";
import {
  bareIndexAliases,
  sourceTypeEnvironment,
  type AmbientTypePackage,
} from "./source-type-environment.js";
import { extractUsedApi, type UsedApiEntry } from "./thirdparty-api.js";
import { originalTestRecords } from "./test-contract.js";
import {
  extractSymbolFeatures,
  symbolFeaturesSha256,
} from "../../experiment-core/src/symbol-features.js";
import {
  codeSha256,
  TEST_SYNTHESIS_MANIFEST_SCHEMA,
  type TestSynthesisManifest,
} from "../../experiment-core/src/test-synthesis.js";
import { readJsonFile, resolveInside } from "../../experiment-core/src/fs.js";
import { detectTestSetup } from "./test-setup.js";
import { detectTestSetupTransfer, writeTestSetupCopies } from "./test-setup-transfer.js";

const VERSION = "0.1.0";
const discoveryCache = new Map<string, DiscoveryOutput>();
const repoModelCache = new Map<string, ReturnType<typeof loadRepo>>();
const commitCache = new Map<string, string | null>();
const declaredDependenciesCache = new Map<string, Record<string, string>>();
const lockTextCache = new Map<string, string>();
const baseUrlsCache = new Map<string, string[]>();

// Namens-Guard analog harness/shared/deps.ts NAMES_FRAMEWORK (dort primär genutzt; hier dupliziert,
// um ohne Cross-Package-Import framework-gekoppelte Deps sicher aus dem Scaffold zu halten):
// matcht `vue`/`react` als eigenes Namenssegment (@vue/*, react-dom, vue-router) sowie @vueuse.
const NAMES_FRAMEWORK = /(^|[^a-z])(vue|react)([^a-z]|$)|(^|\W)vueuse(\W|$)/i;
// Closure-Deps: nur Namen des Quell-Frameworks gelten als gekoppelt (siehe harness/shared/deps.ts
// sourceFrameworkNamed); agnostische Pakete mit Ziel-Framework-Namen laufen im Ziel.
const NAMES_SOURCE_FRAMEWORK: Record<Framework, RegExp> = {
  vue: /(^|[^a-z])vue([^a-z]|$)|(^|\W)vueuse(\W|$)/i,
  react: /(^|[^a-z])react([^a-z]|$)/i,
};

// @uni-helper/uni-types verlangt `vue` als Peer und referenziert nicht installierte
// @uni-helper/uni-*-types; ohne diese meldet tsc TS2688 auch bei skipLibCheck.
const AMBIENT_TYPES_OHNE_PEER = new Set(["@uni-helper/uni-types"]);

/**
 * Ambient-Typpakete, die das Quellrepo in `tsconfig.compilerOptions.types` listet (z.B.
 * `@dcloudio/types` für den globalen `UniApp`-Namespace). Ohne sie scheitert der Typecheck des
 * Ziel-Scaffolds an globalen Namespaces der verbatim übernommenen Closure (TS2503).
 * `extends` wird bewusst NICHT aufgelöst; Parse-Fehler ergeben eine leere Liste.
 */
export function ambientTypePackages(
  packageRoot: string,
  sourceDeclared: Record<string, string>,
): string[] {
  const file = path.join(packageRoot, "tsconfig.json");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  // tsconfig darf Kommentare und trailing commas enthalten -> kein JSON.parse.
  const parsed = ts.parseConfigFileTextToJson(file, text);
  if (parsed.error) return [];
  const types = (parsed.config as any)?.compilerOptions?.types;
  if (!Array.isArray(types)) return [];
  const out = new Set<string>();
  for (const entry of types) {
    if (typeof entry !== "string") continue;
    // @types/* laufen über den bestehenden Scaffold-Pfad; alles Übrige muss ein im Quellrepo
    // deklariertes Paket sein (schließt `node`, `vitest/jsdom` & Co. aus).
    if (entry.startsWith("@types/")) continue;
    if (!Object.hasOwn(sourceDeclared, entry)) continue;
    if (NAMES_FRAMEWORK.test(entry)) continue;
    if (AMBIENT_TYPES_OHNE_PEER.has(entry)) continue;
    // `types: ["node"]` meint @types/node. Ein deklariertes Paket `node` ist die Node-Binary
    // (npm `node`): installiert verdrängt sie im Scaffold die Laufzeit-Node über node_modules/.bin.
    if (entry === "node") continue;
    out.add(entry);
  }
  return [...out].sort();
}

// [DECISION, vorläufig] Ziel-Framework-/Tooling-Versionen; final im Experiment-Protokoll zu binden.
const SCAFFOLD = {
  shared: {
    vite: "^6.0.0",
    vitest: "^2.1.8",
    typescript: "^5.7.2",
    jsdom: "^25.0.1",
    "@vitest/coverage-v8": "^2.1.8",
    sass: "^1.83.0",
  },
  vue: {
    runtime: { vue: "^3.5.13" },
    dev: {
      "@vitejs/plugin-vue": "^5.2.1",
      "vue-tsc": "^2.1.10",
      "@vue/test-utils": "^2.4.6",
    },
    plugin: { import: "import vue from '@vitejs/plugin-vue'", call: "vue()" },
  },
  react: {
    runtime: { react: "^18.3.1", "react-dom": "^18.3.1" },
    dev: {
      "@vitejs/plugin-react": "^4.3.4",
      "@types/react": "^18.3.18",
      "@types/react-dom": "^18.3.5",
      "@testing-library/dom": "^10.0.0",
      "@testing-library/react": "^16.1.0",
      "@testing-library/jest-dom": "^6.6.3",
      "@testing-library/user-event": "^14.5.2",
    },
    plugin: {
      import: "import react from '@vitejs/plugin-react'",
      call: "react()",
    },
  },
} as const;

interface PinnedDep {
  name: string;
  version: string;
  source: "lockfile" | "package.json-range" | "unresolved";
  frameworkCoupled: boolean;
  /** Genutzte API-Signaturen (nur gekoppelte Deps; agnostische = null). Grundlage des Nachbau-
   *  Auftrags im Migrations-Prompt (F6-Fix). */
  usedApi: UsedApiEntry[] | null;
  /** Rohe Import-Statements, wenn eine Signatur nicht auflösbar war (Fallback, nur gekoppelte Deps). */
  rawImports?: string[];
}

function readTextCached(file: string): string {
  const cached = lockTextCache.get(file);
  if (cached !== undefined) return cached;
  const text = fs.readFileSync(file, "utf8");
  lockTextCache.set(file, text);
  return text;
}

/** Yarn-v1-Lockblöcke linear lesen; vermeidet Regex-Backtracking über das gesamte Lockfile. */
export function yarnLockVersion(text: string, name: string): string | undefined {
  let targetBlock = false;
  for (const line of text.split(/\r?\n/)) {
    if (line && !/^\s/.test(line)) {
      targetBlock = false;
      if (!line.endsWith(":")) continue;
      targetBlock = line
        .slice(0, -1)
        .split(",")
        .some((selector) => {
          const value = selector.trim().replace(/^["']|["']$/g, "");
          return value.startsWith(`${name}@`);
        });
      continue;
    }
    if (!targetBlock) continue;
    // Yarn Berry schreibt `version: 4.1.11` (Doppelpunkt, unquoted), Yarn v1 `version "4.1.11"`.
    const version = /^\s+version:?\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(line);
    if (version) return version[1] ?? version[2] ?? version[3];
  }
  return undefined;
}

/** Exakte pnpm-Paketzeile lesen. Die frühere freie Suche nach `/name@` konnte bei einem
 * unscoped Paket fälschlich den Eintrag `@types/name@…` treffen (z. B. lodash). */
export function pnpmLockVersion(text: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`^\\s{2}['\"]?/?${escaped}@([0-9][^:'\"(_ ]*)`, "m"));
  return match?.[1];
}

function gitCommit(repoRoot: string): string | null {
  const cached = commitCache.get(repoRoot);
  if (cached !== undefined) return cached;
  const r = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
  });
  const commit = r.status === 0 ? r.stdout.trim() : null;
  commitCache.set(repoRoot, commit);
  return commit;
}

/** Exakte Version aus dem Lockfile des Quellrepos (Protokoll 03 E), best-effort über die drei
 *  verbreiteten Formate; Fallback auf die deklarierte Range in package.json. */
export function resolvePinned(
  repoRoot: string,
  name: string,
  declared: Record<string, string>,
): { version: string; source: PinnedDep["source"] } {
  const npmLock = path.join(repoRoot, "package-lock.json");
  if (fs.existsSync(npmLock)) {
    const lock = readJsonFile<any>(npmLock);
    const v =
      lock.packages?.[`node_modules/${name}`]?.version ?? lock.dependencies?.[name]?.version;
    if (v) return { version: v, source: "lockfile" };
  }
  const pnpmLock = path.join(repoRoot, "pnpm-lock.yaml");
  if (fs.existsSync(pnpmLock)) {
    const text = readTextCached(pnpmLock);
    const version = pnpmLockVersion(text, name);
    if (version) return { version, source: "lockfile" };
  }
  const yarnLock = path.join(repoRoot, "yarn.lock");
  if (fs.existsSync(yarnLock)) {
    const version = yarnLockVersion(readTextCached(yarnLock), name);
    if (version) return { version, source: "lockfile" };
  }
  if (declared[name]) return { version: declared[name], source: "package.json-range" };
  return { version: "*", source: "unresolved" };
}

/** Bündelordner für Workspace-Dateien außerhalb der Paketwurzel (repo-relativ darunter). */
export const WORKSPACE_DIR = "__workspace__";

const posix = (p: string): string => p.split(path.sep).join("/");

function escapesRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || path.isAbsolute(rel);
}

/** Bündelpfad einer paket-relativen Datei. Dateien anderer Workspace-Pakete (`../utils/x.ts`)
 *  landeten sonst per `path.join` außerhalb von closure/ bzw. tests/ und fehlten im Scaffold. */
export function bundleRelPath(repoRoot: string, sourceRoot: string, rel: string): string {
  const normalized = path.posix.normalize(posix(rel));
  if (!escapesRoot(normalized)) return normalized;
  const repoRel = posix(path.relative(repoRoot, path.resolve(sourceRoot, rel)));
  if (escapesRoot(repoRel)) throw new Error(`Closure-Datei verlässt das Repository: ${rel}`);
  return repoRel === "" ? WORKSPACE_DIR : `${WORKSPACE_DIR}/${repoRel}`;
}

/** Aliase, deren Ziel die Paketwurzel verlässt, auf die Bündellage umschreiben: Workspace-Ziele
 *  zeigen nach __workspace__/, und liegt die Paketwurzel selbst unter dem Ziel (`@scope/` ->
 *  `packages/`), bindet ein spezifischerer Alias `@scope/<paket>` an die Paketwurzel. */
export function workspaceAliases(
  repoRoot: string,
  sourceRoot: string,
  aliases: readonly { prefix: string; target: string }[],
): { prefix: string; target: string }[] {
  const out: { prefix: string; target: string }[] = [];
  for (const alias of aliases) {
    const normalized = path.posix.normalize(posix(alias.target) || ".");
    if (!escapesRoot(normalized)) {
      out.push(alias);
      continue;
    }
    const targetAbs = path.resolve(sourceRoot, alias.target);
    const packageInside = posix(path.relative(targetAbs, sourceRoot));
    if (alias.prefix.endsWith("/") && packageInside && !escapesRoot(packageInside)) {
      out.push({ prefix: `${alias.prefix}${packageInside}`, target: "" });
    }
    out.push({ prefix: alias.prefix, target: bundleRelPath(repoRoot, sourceRoot, alias.target) });
  }
  return out;
}

function copyInto(repoRoot: string, sourceRoot: string, rel: string, destDir: string) {
  const src = path.join(sourceRoot, rel);
  if (!fs.existsSync(src)) {
    console.error(`[materialize] WARN: Quelldatei fehlt: ${rel}`);
    return;
  }
  const dest = path.join(destDir, bundleRelPath(repoRoot, sourceRoot, rel));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

/** Erkennt lokale Testimporte, deren existierende Quelldatei im eingefrorenen Vertrag fehlt.
 * Solche Alt-Qualifications werden nicht still angereichert, sondern später als Closure-Defekt
 * ausgeschlossen. Eine neu erzeugte Discovery nimmt die Helper über resolveClosure regulär auf. */
export function missingFrozenTestImports(
  sourceRoot: string,
  testFiles: readonly string[],
  includedFiles: readonly string[],
): string[] {
  const included = new Set(includedFiles.map((file) => file.replaceAll("\\", "/")));
  const missing = new Set<string>();
  for (const testFile of testFiles) {
    const absoluteTest = path.join(sourceRoot, testFile);
    const text = fs.readFileSync(absoluteTest, "utf8");
    for (const imported of ts.preProcessFile(text, true, true).importedFiles) {
      const specifier = imported.fileName;
      // Vite-Query-/Hash-Suffixe gehören nicht zum Modulpfad.
      const clean = specifier.replace(/[?#].*$/, "");
      if (!clean.startsWith(".")) continue;
      const base = path.resolve(path.dirname(absoluteTest), clean);
      const resolved = resolutionCandidates(base).find((candidate) => {
        try {
          return fs.statSync(candidate).isFile();
        } catch {
          return false;
        }
      });
      if (!resolved) continue;
      const relative = path.relative(sourceRoot, resolved).replaceAll("\\", "/");
      if (!included.has(relative)) missing.add(`${testFile}: ${specifier}`);
    }
  }
  return [...missing].sort();
}

function viteConfig(targetFw: Framework): string {
  const p = SCAFFOLD[targetFw].plugin;
  return `import { defineConfig } from 'vite';\n${p.import};\n\nexport default defineConfig({\n  plugins: [${p.call}],\n  test: {\n    environment: 'jsdom',\n    globals: true,\n  },\n});\n`;
}

export function scaffoldPackageJson(
  targetFw: Framework,
  stufe: string,
  sourceDeclared: Record<string, string>,
  deps: PinnedDep[],
  ambientTypes: readonly string[],
  warn: (s: string) => void,
  sourceAmbient: readonly AmbientTypePackage[] = [],
): object {
  const isS4 = stufe === "S4";
  const runtime = { ...SCAFFOLD[targetFw].runtime } as Record<string, string>;
  const dev: Record<string, string> = {
    ...SCAFFOLD.shared,
    ...SCAFFOLD[targetFw].dev,
  };
  // Ambient-Typpakete des Quellrepos (z.B. @types/google.maps) gelten framework-agnostisch
  // auch im Ziel-Scaffold; ohne sie scheitert der Typecheck an globalen Namespaces.
  for (const [name, version] of Object.entries(sourceDeclared))
    if (name.startsWith("@types/") && !dev[name]) dev[name] = version;
  // Dito für Ambient-Typpakete ohne @types/-Präfix, die das Quellrepo per tsconfig `types` bindet.
  for (const name of ambientTypes) {
    const version = sourceDeclared[name];
    if (version && !dev[name]) dev[name] = version;
  }
  // Typpakete mit globalen Deklarationen, die das Quellprojekt nur transitiv oder an der
  // Workspace-Wurzel führt (z. B. @types/geojson über @types/d3), in der dort installierten Version.
  for (const entry of sourceAmbient) if (!dev[entry.package]) dev[entry.package] = entry.version;
  // F6-Fix: agnostische Third-Party-Deps IMMER provisionieren (schon zur Materialize-Zeit, damit
  // sie auch in versiegelten Bündeln stecken). Gekoppelte Deps bleiben außen vor (Nachbau durch
  // LLM) — doppelter Guard über frameworkCoupled-Flag UND Namens-Regex, da das Flag teils fehlerhaft.
  for (const d of deps) {
    if (
      d.frameworkCoupled ||
      NAMES_SOURCE_FRAMEWORK[targetFw === "react" ? "vue" : "react"].test(d.name)
    )
      continue;
    if (d.version === "*") {
      warn(
        `  Hinweis: agnostische Dep ${d.name} unresolved (Version *) -> nicht ins Scaffold (Harness-Gate).`,
      );
      continue;
    }
    if (d.name.startsWith("@types/")) {
      if (!dev[d.name]) dev[d.name] = d.version;
    } else if (!runtime[d.name] && !dev[d.name]) {
      // Nicht in dependencies spiegeln, was das Scaffold-Tooling bereits in devDependencies pinnt
      // (z. B. vitest): npm wählte sonst zwischen zwei Ranges desselben Pakets willkürlich.
      runtime[d.name] = d.version;
    }
  }
  if (targetFw === "vue") dev["@vue/test-utils"] = SCAFFOLD.vue.dev["@vue/test-utils"];
  if (isS4) dev["@playwright/test"] = "^1.49.1";
  const scripts: Record<string, string> = {
    build: "vite build",
    typecheck: targetFw === "vue" ? "vue-tsc --noEmit" : "tsc --noEmit",
    test: isS4 ? "playwright test" : "vitest run",
  };
  return {
    name: "artifact-target",
    private: true,
    version: "0.0.0",
    type: "module",
    scripts,
    dependencies: runtime,
    devDependencies: dev,
  };
}

/** Ambiente Scaffold-Deklarationen: Style-Contract (Modelle übersetzen SFC-<style>-Blöcke in
 *  CSS-Module) + import.meta.env (Vite-Standard-API, im Quellcode legitim genutzt). */
function scaffoldDts(): string {
  const decl = (ext: string) =>
    `declare module "*.module.${ext}" {\n  const classes: Record<string, string>;\n  export default classes;\n}\ndeclare module "*.${ext}" {}\n`;
  // `/// <reference types="vitest/globals" />`: das Scaffold aktiviert `globals: true` (vite.config);
  // ohne diese Referenz kennt tsc describe/it/expect nicht und ein Test, der die Globals statt eines
  // Imports nutzt, scheitert am Typecheck, obwohl er zur Laufzeit liefe. Als Triple-Slash-Reference,
  // damit die automatische @types-Auflösung (z. B. @types/google.maps) erhalten bleibt. Der Portier-
  // Harness (shared/scaffold.ts writeAmbientDts) schreibt dieselbe Datei self-contained neu.
  const assetDecl = [
    "svg",
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "avif",
    "ico",
    "woff",
    "woff2",
    "ttf",
    "eot",
  ]
    .map((a) => `declare module "*.${a}" {\n  const src: string;\n  export default src;\n}\n`)
    .join("");
  return (
    `/// <reference types="vitest/globals" />\n` +
    ["css", "scss", "sass", "less"].map(decl).join("") +
    assetDecl +
    `\ninterface ImportMeta {\n  readonly env: Record<string, any>;\n}\n`
  );
}

function indexHtml(): string {
  return `<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>artifact-target</title></head>\n  <body>\n    <div id="app"></div>\n    <script type="module" src="/src/main.ts"></script>\n  </body>\n</html>\n`;
}

function tsconfig(targetFw: Framework): object {
  return {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      jsx: targetFw === "react" ? "react-jsx" : undefined,
      lib: ["ES2022", "DOM", "DOM.Iterable"],
      types: targetFw === "vue" ? [] : undefined,
      skipLibCheck: true,
      noEmit: true,
    },
    include: ["src", "tests"],
  };
}

/** Lauffähiger Platzhalter, damit build/test auf dem leeren Scaffold grün laufen (Validierung).
 *  Wird vom Übersetzungsschritt durch den portierten Code/Test ersetzt. */
function placeholder(targetFw: Framework): { files: Record<string, string> } {
  const fw = targetFw === "vue" ? "Vue" : "React";
  return {
    files: {
      "src/main.ts": `// __SCAFFOLD_PLACEHOLDER__ — wird durch portierten ${fw}-Code ersetzt\nexport {};\n`,
      "tests/scaffold.test.ts":
        "import { describe, it, expect } from 'vitest';\n\n// __SCAFFOLD_PLACEHOLDER__\ndescribe('scaffold', () => {\n  it('läuft', () => { expect(true).toBe(true); });\n});\n",
    },
  };
}

export interface MaterializeBundleOptions {
  repoPath: string;
  discoveryFile: string;
  id: string;
  outDir: string;
  synthesisPath?: string;
}

export function matchMaterializationSymbols(
  symbols: readonly SymbolRecord[],
  id: string,
): SymbolRecord[] {
  const exactMatches = symbols.filter((symbol) => symbol.id === id);
  return exactMatches.length ? exactMatches : symbols.filter((symbol) => symbol.id.includes(id));
}

export function materializeBundle(options: MaterializeBundleOptions): void {
  const repoRoot = path.resolve(options.repoPath);
  const discoveryFile = path.resolve(options.discoveryFile);
  const idArg = options.id;
  const outDir = path.resolve(options.outDir);
  const synthesisPath = options.synthesisPath ? path.resolve(options.synthesisPath) : undefined;
  let discovery = discoveryCache.get(discoveryFile);
  if (!discovery) {
    discovery = readJsonFile<DiscoveryOutput>(discoveryFile);
    discoveryCache.set(discoveryFile, discovery);
  }
  const sourceRoot = path.resolve(repoRoot, discovery.meta.packageRoot ?? ".");
  if (
    path.relative(repoRoot, sourceRoot).startsWith("..") ||
    path.isAbsolute(path.relative(repoRoot, sourceRoot))
  ) {
    throw new Error(`Ungültiger packageRoot im Discovery-Artefakt: ${discovery.meta.packageRoot}`);
  }
  let matches = matchMaterializationSymbols(discovery.symbols, idArg);
  if (matches.length === 0) {
    throw new Error(`[materialize] kein Symbol für --id=${idArg}`);
  }
  // Schutz gegen Discovery-Duplikate (gleiche id doppelt, einmal mit eigenstaendig:false):
  // die eigenständige Beobachtung ist der gültige Record.
  if (matches.length > 1 && new Set(matches.map((m) => m.id)).size === 1) {
    const own = matches.filter((m) => m.gates.eigenstaendig !== false);
    if (own.length === 1) matches = own;
  }
  if (matches.length > 1) {
    throw new Error(
      `[materialize] --id=${idArg} mehrdeutig (${matches.length}):\n  ${matches.map((m) => m.id).join("\n  ")}`,
    );
  }
  const rec: SymbolRecord = matches[0];
  const synthesis: TestSynthesisManifest | null = synthesisPath
    ? readJsonFile<TestSynthesisManifest>(synthesisPath)
    : null;
  if (
    synthesis &&
    (synthesis.schemaVersion !== TEST_SYNTHESIS_MANIFEST_SCHEMA ||
      synthesis.benchmark !== "framework-migration" ||
      synthesis.focalSymbolId !== rec.id ||
      (discovery.meta.repoCommit &&
        (synthesis as TestSynthesisManifest & { repoCommit?: string | null }).repoCommit !==
          discovery.meta.repoCommit))
  ) {
    throw new Error(`Synthese-Manifest passt nicht zum Framework-Symbol ${rec.id}`);
  }

  const sourceFw = discovery.meta.framework;
  const targetFw: Framework = sourceFw === "react" ? "vue" : "react";
  const direction = discovery.meta.direction;
  const sourceFeatureFiles = rec.closureFiles.map((relative) => ({
    path: relative,
    content: fs.readFileSync(path.join(sourceRoot, relative), "utf8"),
  }));
  const testFeatureFiles = [
    ...new Set([...rec.tests.files, ...(rec.tests.supportFiles ?? [])]),
  ].map((relative) => ({
    path: relative,
    content: fs.readFileSync(path.join(sourceRoot, relative), "utf8"),
  }));
  const features = {
    ...extractSymbolFeatures({
      entryContent: fs.readFileSync(path.join(sourceRoot, rec.entryFile), "utf8"),
      sourceFiles: sourceFeatureFiles,
      testFiles: testFeatureFiles,
      closureDepth: rec.closureDepth,
      thirdPartyDependencies: rec.flags.thirdPartyDeps,
      frameworkCoupledDependencies: rec.flags.frameworkCoupledDeps,
      mocksOnClosure: rec.tests.mocksOnClosure,
      markers: rec.markers,
      coverageStatementsPct: rec.tests.coverageEntryPct ?? null,
      coverageBranchesPct: rec.tests.coverageEntryBranchesPct ?? null,
    }),
    // Die Discovery kennt bei S1 den exakten Symbolschnitt; dieser ist präziser als die Datei.
    locEntry: rec.locEntry,
    locBundle: rec.locBundle,
    cyclomaticApprox: rec.cyclomaticApprox,
    numTests: rec.tests.numTests,
    numAssertions: rec.tests.numAssertions,
  };
  const missingTestImports = missingFrozenTestImports(sourceRoot, rec.tests.files, [
    ...rec.closureFiles,
    ...rec.tests.files,
    ...(rec.tests.supportFiles ?? []),
  ]);

  // SHA-Pin: das Bündel muss aus exakt dem Stand gebaut werden, den die Discovery gesehen hat —
  // sonst driften Closure/Tests gegenüber symbols-verified.json.
  const pinned = discovery.meta.repoCommit;
  const actual = gitCommit(repoRoot);
  if (pinned && actual && pinned !== actual) {
    throw new Error(
      `[materialize] ABBRUCH: Repo-Stand ${actual.slice(0, 12)} != Discovery-Pin ${pinned.slice(0, 12)}.\n` +
        `  Behebung: git -C ${repoRoot} checkout ${pinned}`,
    );
  }
  if (!pinned)
    console.error(
      "[materialize] WARNUNG: Discovery ohne repoCommit-Pin (Artefakt vor 2026-07-07) — Bündel-Provenienz nur über Clone-HEAD.",
    );

  let cachedDeclared = declaredDependenciesCache.get(sourceRoot);
  if (!cachedDeclared) {
    const pkg = readJsonFile<any>(path.join(sourceRoot, "package.json"));
    const computed: Record<string, string> = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
    };
    declaredDependenciesCache.set(sourceRoot, computed);
    cachedDeclared = computed;
  }
  const declared = cachedDeclared;
  const ambientTypes = ambientTypePackages(sourceRoot, declared);
  const closureTexts = rec.closureFiles.flatMap((rel) => {
    try {
      return [fs.readFileSync(path.join(sourceRoot, rel), "utf8")];
    } catch {
      return [];
    }
  });
  const typeEnvironment = sourceTypeEnvironment(
    repoRoot,
    sourceRoot,
    closureTexts,
    rec.closureFiles.map((rel) => path.join(sourceRoot, rel)),
  );

  let baseUrls = baseUrlsCache.get(sourceRoot);
  if (!baseUrls) {
    baseUrls = readBaseUrls(sourceRoot);
    baseUrlsCache.set(sourceRoot, baseUrls);
  }
  const discoveryAliases = discovery.meta.aliases ?? [];
  const bundleFiles = [...rec.closureFiles, ...rec.tests.files, ...(rec.tests.supportFiles ?? [])];
  const segmentAliases = baseUrlSegmentAliases(baseUrls, bundleFiles, {
    prefixes: discoveryAliases.map((a) => a.prefix),
    packages: Object.keys(declared),
  });
  const bundleAliases = [
    ...workspaceAliases(repoRoot, sourceRoot, discoveryAliases),
    ...segmentAliases,
  ];
  const indexAliases = bareIndexAliases(segmentAliases, rec.closureFiles, closureTexts);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // closure/ — alle Closure-Dateien (inkl. Entry) verbatim, Repo-Struktur erhalten
  for (const rel of rec.closureFiles)
    copyInto(repoRoot, sourceRoot, rel, path.join(outDir, "closure"));

  // tests/ — Quelltests + Test-Helfer (Portierung = späterer LLM-Schritt)
  for (const rel of rec.tests.files)
    copyInto(repoRoot, sourceRoot, rel, path.join(outDir, "tests"));
  for (const rel of rec.tests.supportFiles ?? [])
    copyInto(repoRoot, sourceRoot, rel, path.join(outDir, "tests"));
  const sourceSynthesisRecords = (synthesis?.records ?? []).filter(
    (record) => record.origin === "synthesized" && record.side === "source",
  );
  for (const record of sourceSynthesisRecords) {
    if (!record.artifact.startsWith("tests/")) {
      throw new Error(`Framework-Synth-Artefakt muss unter tests/ liegen: ${record.artifact}`);
    }
    const source = resolveInside(path.dirname(synthesisPath!), record.artifact, "Synth-Artefakt");
    if (
      !fs.existsSync(source) ||
      codeSha256(fs.readFileSync(source, "utf8")) !== record.testSha256
    ) {
      throw new Error(`Synth-Artefakt fehlt oder Hash weicht ab: ${record.artifact}`);
    }
    const relative = record.artifact.slice("tests/".length);
    const destination = path.join(outDir, "tests", relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
  const originalRecords = originalTestRecords(rec.id, sourceRoot, rec.tests.files);
  fs.writeFileSync(
    path.join(outDir, "test-contract.json"),
    JSON.stringify(
      {
        schemaVersion: "test-contract-v1",
        visibility: synthesis?.config.visibility ?? "visible",
        records: [...originalRecords, ...sourceSynthesisRecords],
        synthesisManifest: synthesisPath
          ? {
              artifact: "test-synthesis-manifest.json",
              sha256: codeSha256(fs.readFileSync(synthesisPath, "utf8")),
            }
          : null,
      },
      null,
      2,
    ) + "\n",
  );
  if (synthesisPath) {
    fs.copyFileSync(synthesisPath, path.join(outDir, "test-synthesis-manifest.json"));
  }

  // entry.json — Zeiger auf die Entry-Einheit
  fs.writeFileSync(
    path.join(outDir, "entry.json"),
    JSON.stringify(
      {
        framework: sourceFw,
        stufe: rec.stufe,
        file: rec.entryFile,
        symbol: rec.symbolName,
        pathInClosure: `closure/${rec.entryFile}`,
      },
      null,
      2,
    ),
  );

  // thirdparty.json — Quell-Deps, Lockfile-gepinnt. Neue Regel (F6-Fix 2026-07-09):
  //  - agnostische Deps (frameworkCoupled=false) werden ins Scaffold provisioniert (usedApi=null);
  //  - gekoppelte Deps werden NICHT installiert/ersetzt: usedApi trägt die genutzten Signaturen,
  //    aus denen das LLM die Funktionalität selbst nachbaut.
  const fwCoupled = new Set(rec.flags.frameworkCoupledDeps);
  // Signatur-Extraktion nur für gekoppelte Deps; try/catch, damit die Extraktion Materialize nie bricht.
  let usedApiByPkg: Record<string, { usedApi: UsedApiEntry[]; rawImports: string[] }> = {};
  const coupledNames = rec.flags.thirdPartyDeps.filter((n) => fwCoupled.has(n));
  if (coupledNames.length) {
    try {
      let repo = repoModelCache.get(sourceRoot);
      if (!repo) {
        repo = loadRepo(sourceRoot, rec.closureFiles, sourceFw);
        repoModelCache.set(sourceRoot, repo);
      } else {
        addRepoFiles(repo, rec.closureFiles);
      }
      usedApiByPkg = extractUsedApi(repo, rec.closureFiles, coupledNames, (s) => console.error(s));
    } catch (e) {
      console.error(`[materialize] WARN: Signatur-Extraktion insgesamt fehlgeschlagen: ${e}`);
    }
  }
  const deps: PinnedDep[] = rec.flags.thirdPartyDeps.map((name) => {
    const { version, source } = resolvePinned(repoRoot, name, declared);
    const coupled = fwCoupled.has(name);
    const dep: PinnedDep = {
      name,
      version,
      source,
      frameworkCoupled: coupled,
      usedApi: null,
    };
    if (coupled) {
      const ext = usedApiByPkg[name];
      dep.usedApi = ext?.usedApi ?? [];
      if (ext?.rawImports.length) dep.rawImports = ext.rawImports;
    }
    return dep;
  });
  fs.writeFileSync(
    path.join(outDir, "thirdparty.json"),
    JSON.stringify(
      {
        sourceFramework: sourceFw,
        targetFramework: targetFw,
        note:
          "Versionen aus dem Quell-Lockfile gepinnt (Protokoll 03 E). Third-Party-Regel (F6-Fix 2026-07-09): " +
          "agnostische Deps (frameworkCoupled=false) werden ins target_scaffold provisioniert (usedApi=null); " +
          "framework-gekoppelte Deps werden im Ziel NICHT installiert/ersetzt — usedApi listet die genutzten " +
          "API-Signaturen, aus denen das LLM die Funktionalität selbst nachbaut (Nachbau-Auftrag im Migrations-Prompt).",
        deps,
      },
      null,
      2,
    ),
  );

  // target_scaffold/ — lauffähiges Ziel-Projekt (nur Ziel-Framework + Tooling)
  const scaffold = path.join(outDir, "target_scaffold");
  fs.mkdirSync(scaffold, { recursive: true });
  fs.writeFileSync(
    path.join(scaffold, "package.json"),
    JSON.stringify(
      scaffoldPackageJson(
        targetFw,
        rec.stufe,
        declared,
        deps,
        ambientTypes,
        (s) => console.error(s),
        typeEnvironment?.ambient,
      ),
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(scaffold, "vite.config.ts"), viteConfig(targetFw));
  fs.writeFileSync(
    path.join(scaffold, "tsconfig.json"),
    JSON.stringify(tsconfig(targetFw), null, 2),
  );
  fs.writeFileSync(path.join(scaffold, "index.html"), indexHtml());
  fs.mkdirSync(path.join(scaffold, "src"), { recursive: true });
  fs.writeFileSync(path.join(scaffold, "src", "styles.d.ts"), scaffoldDts());
  for (const [rel, content] of Object.entries(placeholder(targetFw).files)) {
    const dest = path.join(scaffold, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }

  // test_setup/ — Setup-Dateien, Globals, Umgebung und Test-Assets des Originals (Testinfrastruktur,
  // kein Migrationsgegenstand; der Harness bildet sie im Ziel-Scaffold nach).
  const setupTransfer = detectTestSetupTransfer(repoRoot, sourceRoot, {
    migrationFiles: [...rec.closureFiles, ...rec.tests.files, ...(rec.tests.supportFiles ?? [])],
    testFiles: [...rec.tests.files, ...(rec.tests.supportFiles ?? [])],
    pin: (name) => {
      const pinnedDep = resolvePinned(repoRoot, name, declared);
      return pinnedDep.version === "*" ? null : pinnedDep.version;
    },
  });
  writeTestSetupCopies(outDir, setupTransfer.copies);

  // meta.json — Stufe, Richtung, Kovariaten (I/O-Vertrag Extraktor -> Harness)
  fs.writeFileSync(
    path.join(outDir, "meta.json"),
    JSON.stringify(
      {
        artifactId: rec.id,
        stufe: rec.stufe,
        direction,
        sourceFramework: sourceFw,
        targetFramework: targetFw,
        entry: { file: rec.entryFile, symbol: rec.symbolName },
        aliases: bundleAliases,
        unresolvedImports: [...new Set([...rec.flags.unresolvedImports, ...missingTestImports])],
        kovariaten: {
          markers: rec.markers,
          locEntry: rec.locEntry,
          locBundle: rec.locBundle,
          closureDepth: rec.closureDepth,
          cyclomaticApprox: rec.cyclomaticApprox,
          tokensBundle: rec.tokensBundle,
          tokensBundleTests: rec.tokensBundleTests,
          numTests: rec.tests.numTests,
          numAssertions: rec.tests.numAssertions,
          portierungsdistanz: rec.tests.portierungsdistanz,
          coverageEntryPct: rec.tests.coverageEntryPct ?? null,
          coverageEntryBranchesPct: rec.tests.coverageEntryBranchesPct ?? null,
          mocksOnClosure: rec.tests.mocksOnClosure,
        },
        gates: rec.gates,
        ambientTypePackages: ambientTypes,
        ...(typeEnvironment ? { sourceTypeEnvironment: typeEnvironment } : {}),
        ...(indexAliases.length ? { bareIndexAliases: indexAliases } : {}),
        testSetup: {
          ...detectTestSetup(repoRoot, sourceRoot),
          transfer: setupTransfer.transfer,
        },
        features,
        featureSha256: symbolFeaturesSha256(features),
        provenance: {
          repo: discovery.meta.repo,
          packageRoot: discovery.meta.packageRoot ?? ".",
          repoCommit: gitCommit(repoRoot),
          accessDate: discovery.meta.accessDate,
          extractorVersion: discovery.meta.extractorVersion,
          materializerVersion: VERSION,
          scaffoldVersionsProvisional: true,
        },
      },
      null,
      2,
    ),
  );

  console.error(`[materialize] ${rec.id}`);
  console.error(
    `  -> ${outDir}/  (closure: ${rec.closureFiles.length} Dateien, tests: ${rec.tests.files.length} + ${(rec.tests.supportFiles ?? []).length} Helfer, thirdparty: ${deps.length})`,
  );
  const unresolved = deps.filter((d) => d.source !== "lockfile");
  if (unresolved.length)
    console.error(
      `  Hinweis: ${unresolved.length} Dep(s) nicht aus Lockfile gepinnt: ${unresolved.map((d) => `${d.name}(${d.source})`).join(", ")}`,
    );
}

function main(): void {
  const args = process.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith("--"));
  const repoPath = positional[0];
  const discoveryFile = positional[1];
  const id = args.find((a) => a.startsWith("--id="))?.slice(5);
  const outDir = args.find((a) => a.startsWith("--out="))?.slice(6);
  const synthesisPath = args.find((a) => a.startsWith("--synthesis="))?.slice(12);
  if (!repoPath || !discoveryFile || !id || !outDir) {
    throw new Error(
      "Usage: tsx src/materialize.ts <repoPath> <discovery.json> --id=<symbolId|substr> --out=<bundleDir> [--synthesis=<manifest.json>]",
    );
  }
  materializeBundle({ repoPath, discoveryFile, id, outDir, synthesisPath });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
