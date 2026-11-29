/**
 * Bündel-Kontext: lädt ein artifact_bundle (Protokoll 03) und stellt den abgeleiteten Zustand
 * bereit, den beide Phasen brauchen — Closure-Aufteilung (gekoppelt vs. agnostisch), Quelltest-
 * Kennzahlen, Pfad-Abbildung Quelle->Ziel und Import-Rewrite an den migrierten Modulbaum.
 *
 * Closure-treu (Protokoll 03 E/K1/D, 06 Q3.4): das Bündel ist Staging (closure/ + tests/ getrennt);
 * der Kontext liefert die Bausteine, aus denen die Phasen ein lauffähiges Ziel-Projekt unter
 * target_scaffold/ als Modul-BAUM rekonstruieren — kein Kollaps in eine Einzeldatei.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { FileEntry, readAll } from "./io.js";
import { readJsonFile } from "../../experiment-core/src/fs.js";
import type {
  TestArtifactRecord,
  TestOrigin,
  TestVisibility,
} from "../../experiment-core/src/test-synthesis.js";
import { codeSha256 } from "../../experiment-core/src/test-synthesis.js";
import { E2E_RUNTIME } from "../../extractor/src/test-selection.js";

// Schemalose Gelegenheitslesung: die Struktur wird an den Aufrufstellen geprüft.
const readJson = readJsonFile<any>;

function scaffoldPackages(scaffold: string): Set<string> {
  const manifest = path.join(scaffold, "package.json");
  if (!fs.existsSync(manifest)) return new Set();
  const pkg = readJson(manifest);
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]);
}

function stripComments(content: string): string {
  return content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
}

export type Framework = "vue" | "react";

/** Third-Party-Dep aus thirdparty.json (Extraktor-Schema). usedApi nur bei gekoppelten Deps
 *  (F6-Fix 2026-07-09); tolerant gegen Alt-Bündel ohne usedApi/rawImports. */
export interface ThirdPartyDep {
  name: string;
  version: string;
  source: string;
  frameworkCoupled: boolean;
  usedApi?:
    | {
        importedName: string;
        kind: string;
        signature: string;
        sourceCode?: string;
        usedIn: string[];
      }[]
    | null;
  rawImports?: string[];
}

export interface BundleContext {
  bundleDir: string;
  scaffold: string;
  meta: any;
  entryInfo: any;
  sourceFw: Framework;
  targetFw: Framework;
  stufe: string;
  aliases: { prefix: string; target: string }[];
  entryRel: string;

  closureBundle: FileEntry[];
  testsBundle: FileEntry[];
  specBundle: FileEntry[];
  helperBundle: FileEntry[];
  /** Browser-E2E-Specs (Playwright/Cypress): weder Spec noch Helfer, nur Diagnose (Protokoll 06). */
  e2eBundle: FileEntry[];

  sourceTestCode: string;
  srcNumTests: number;
  srcNumAssert: number;

  coupledFiles: FileEntry[];
  agnosticFiles: FileEntry[];
  allTargetRels: Set<string>;
  /** Third-Party-Deps aus thirdparty.json (null = Alt-Bündel ohne Datei). */
  thirdParty: ThirdPartyDep[] | null;
  /** Additiver Herkunftsvertrag. Alte Bündel ohne Vertrag gelten vollständig als OG. */
  testContract: {
    schemaVersion: "test-contract-v1";
    visibility: TestVisibility;
    records: TestArtifactRecord[];
  } | null;

  isTestRel(rel: string): boolean;
  testOrigin(rel: string): TestOrigin;
  isComponentFile(rel: string): boolean;
  srcToTarget(rel: string): string;
  targetTestRel(rel: string): string;
  rewriteImports(content: string, fromRel: string): string;
  /** Erstpartei-Pfad eines Import-Specifiers (relativ oder über einen Quell-Alias); null bei
   *  Paket-Importen. Ohne Endungs-/Index-Auflösung. */
  resolveSourceBase(spec: string, fromRel: string): string | null;
  /** Zielpfad eines Import-Specifiers innerhalb der Closure (Endungs- und Index-Auflösung);
   *  null, wenn der Specifier kein Erstpartei-Ziel des Bündels trifft. */
  resolveTargetRel(spec: string, fromRel: string): string | null;
}

/** Bündelvertrag auf der Platte: meta.json (Identität) + freeze.json (eingefrorener Testvertrag). */
export function isSealedBundle(dir: string): boolean {
  return fs.existsSync(path.join(dir, "meta.json")) && fs.existsSync(path.join(dir, "freeze.json"));
}

/** Bündelbaum ohne node_modules/Lauf-Artefakte kopieren; Symlinks werden übersprungen. */
export function copyBundleTree(srcDir: string, dstDir: string, skip: ReadonlySet<string>): void {
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (e.name === "node_modules" || skip.has(e.name)) continue;
    const s = path.join(srcDir, e.name);
    const d = path.join(dstDir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      copyBundleTree(s, d, skip);
    } else {
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.writeFileSync(d, fs.readFileSync(s));
      fs.chmodSync(d, 0o644);
    }
  }
}

/** Aktuell auf der Platte liegende Zieldateien als FILE-Blöcke für den Retry-Kontext. */
export function currentFilesBlock(scaffold: string, targets: { target: string }[]): string {
  return targets
    .map(
      (t) =>
        `// === FILE: ${t.target} ===\n\`\`\`\n${fs.readFileSync(path.join(scaffold, t.target), "utf8")}\n\`\`\``,
    )
    .join("\n\n");
}

/** Zielform react→vue (`meta.targetForm`): Closure-Module aus `.tsx`/`.jsx` ohne JSX und ohne
 *  Komponente (Kriterium und Ableitung: portierung/zielform.ts) bekommen ein `.ts`-Ziel statt einer
 *  SFC. Fehlt das Feld (Seals vor v4.7/v3.3), bleibt jede `.tsx`/`.jsx` eine `.vue`. */
export const TARGET_FORM_SCHEMA = "target-form-v1";
export interface TargetForm {
  schemaVersion: typeof TARGET_FORM_SCHEMA;
  rule: "tsx-ohne-jsx-und-komponente-als-ts";
  modules: string[];
}

export function readTargetForm(meta: unknown): TargetForm | null {
  const value = (meta as { targetForm?: unknown } | undefined)?.targetForm;
  if (value === undefined) return null;
  const form = value as Partial<TargetForm>;
  if (
    form.schemaVersion !== TARGET_FORM_SCHEMA ||
    !Array.isArray(form.modules) ||
    !form.modules.every((rel) => typeof rel === "string" && /\.[jt]sx$/.test(rel))
  )
    throw new Error("meta.targetForm ungültig");
  return form as TargetForm;
}

/** Vite-Reihenfolge für Spezifizierer ohne Endung (`.ts` vor `.tsx`). */
export const EXTENSIONLESS_ORDER = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".vue"];

export const IMPORT_SPECIFIER =
  /(from\s*|import\s*\(\s*|import\s+|export\s+\*\s+from\s*|export\s*\{[^}]*\}\s*from\s*)(['"])([^'"]+)\2/g;

/** Reine Pfadheuristik (Name oder Lage). Gilt auch für Zielpfade, die in keinem Vertrag stehen. */
export function isTestPathRel(rel: string): boolean {
  return /\.(test|spec)\.[mc]?[jt]sx?$/.test(rel) || /(^|\/)__tests__\//.test(rel);
}

/** Präfix-Treffer eines Alias; ein nacktes `@` trifft nur `@` bzw. `@/…`, nie `@scope/pkg`. */
export function aliasPrefixMatches(prefix: string, spec: string): boolean {
  if (prefix === "@") return spec === "@" || spec.startsWith("@/");
  return spec.startsWith(prefix);
}

function baseUrlAliases(
  declared: readonly { prefix: string; target: string }[],
  files: readonly FileEntry[],
  thirdParty: readonly ThirdPartyDep[],
): { prefix: string; target: string }[] {
  const srcDirs = new Set(
    files
      .map((file) => file.rel.replaceAll("\\", "/").split("/"))
      .filter((parts) => parts.length > 2 && parts[0] === "src")
      .map((parts) => parts[1]),
  );
  const packages = new Set(thirdParty.map((dep) => dep.name));
  const found = new Set<string>();
  for (const file of files) {
    for (const match of file.content.matchAll(IMPORT_SPECIFIER)) {
      const spec = match[3];
      if (spec.startsWith(".") || spec.startsWith("@") || !spec.includes("/")) continue;
      if (declared.some((alias) => aliasPrefixMatches(alias.prefix, spec))) continue;
      const head = spec.split("/")[0];
      if (srcDirs.has(head) && !packages.has(head)) found.add(head);
    }
  }
  return [...found].sort().map((head) => ({ prefix: `${head}/`, target: `src/${head}` }));
}

/** Browser-E2E-Spec (Protokoll 06, Punkt 6): Laufzeitsignal des Extraktors plus `page.goto(`;
 *  `.cy.*` gilt unabhängig vom Inhalt als Cypress-Datei. */
export function isE2ESpec(rel: string, content: string): boolean {
  return (
    /\.cy\.[mc]?[jt]sx?$/.test(rel) || E2E_RUNTIME.test(content) || /\bpage\.goto\(/.test(content)
  );
}

export function loadBundle(bundleDir: string): BundleContext {
  const meta = readJson(path.join(bundleDir, "meta.json"));
  const entryInfo = readJson(path.join(bundleDir, "entry.json"));
  const sourceFw = meta.sourceFramework as Framework;
  const targetFw = meta.targetFramework as Framework;
  const stufe = meta.stufe as string;
  const declaredAliases: { prefix: string; target: string }[] = meta.aliases ?? [];
  const entryRel: string = entryInfo.file;
  const scaffold = path.join(bundleDir, "target_scaffold");

  const closureBundle = readAll(path.join(bundleDir, "closure"));
  const testsBundle = readAll(path.join(bundleDir, "tests"));

  const tpPath = path.join(bundleDir, "thirdparty.json");
  let thirdParty: ThirdPartyDep[] | null = null;
  if (fs.existsSync(tpPath)) {
    try {
      const tp = readJson(tpPath);
      thirdParty = Array.isArray(tp.deps) ? tp.deps : null;
    } catch {
      thirdParty = null;
    }
  }
  const aliases = [
    ...declaredAliases,
    ...baseUrlAliases(declaredAliases, [...closureBundle, ...testsBundle], thirdParty ?? []),
  ];
  const contractPath = path.join(bundleDir, "test-contract.json");
  let testContract: BundleContext["testContract"] = null;
  if (fs.existsSync(contractPath)) {
    const value = readJson(contractPath);
    if (value?.schemaVersion !== "test-contract-v1" || !Array.isArray(value.records)) {
      throw new Error(`Ungültiger Testherkunftsvertrag: ${contractPath}`);
    }
    for (const record of value.records as TestArtifactRecord[]) {
      const artifact = path.resolve(bundleDir, record.artifact);
      if (artifact !== bundleDir && !artifact.startsWith(bundleDir + path.sep)) {
        throw new Error(`Testvertragsartefakt verlässt das Bündel: ${record.artifact}`);
      }
      if (
        !fs.existsSync(artifact) ||
        codeSha256(fs.readFileSync(artifact, "utf8")) !== record.testSha256
      ) {
        throw new Error(`Testvertragsartefakt fehlt oder Hash weicht ab: ${record.artifact}`);
      }
    }
    testContract = value;
  }

  const sourceArtifacts = new Set(
    (testContract?.records ?? [])
      .filter((record) => record.side === "source")
      .map((record) => record.artifact.replaceAll("\\", "/").replace(/^tests\//, "")),
  );
  // Der Extraktor vergibt Records nur für Spec-Dateien; Helfer unter tests/ (Mocks, Setup, auch
  // solche unter __tests__/) bleiben vertragslos. Liegt ein Vertrag vor, entscheidet er die
  // Klassifikation — sonst gälte ein Mock unter __tests__/ als Spec und bräuchte einen Record.
  const contractHelperRels = new Set(
    testContract
      ? testsBundle
          .map((f) => f.rel.replaceAll("\\", "/"))
          .filter((rel) => !sourceArtifacts.has(rel))
      : [],
  );
  const isTestRel = (rel: string) =>
    isTestPathRel(rel) && !contractHelperRels.has(rel.replaceAll("\\", "/"));
  const e2eBundle = testsBundle.filter((f) => isE2ESpec(f.rel, f.content));
  const specBundle = testsBundle.filter((f) => isTestRel(f.rel) && !e2eBundle.includes(f));
  const helperBundle = testsBundle.filter((f) => !isTestRel(f.rel) && !e2eBundle.includes(f));
  const originByArtifact = new Map(
    (testContract?.records ?? [])
      .filter((record) => record.side === "source")
      .map((record) => [
        record.artifact.replaceAll("\\", "/").replace(/^tests\//, ""),
        record.origin,
      ]),
  );
  const testOrigin = (rel: string): TestOrigin =>
    originByArtifact.get(rel.replaceAll("\\", "/")) ?? "original";

  const visibleSourceArtifacts = new Set(
    (testContract?.records ?? [])
      .filter((record) => record.side === "source" && record.visibilityToMigration === "visible")
      .map((record) => record.artifact.replaceAll("\\", "/").replace(/^tests\//, "")),
  );
  const visibleSpecs = testContract
    ? specBundle.filter((file) => visibleSourceArtifacts.has(file.rel.replaceAll("\\", "/")))
    : specBundle;
  const sourceTestCode = visibleSpecs.map((f) => `// ${f.rel}\n${f.content}`).join("\n\n");
  const allSourceTestCode = specBundle.map((f) => `// ${f.rel}\n${f.content}`).join("\n\n");
  const srcNumTests = (allSourceTestCode.match(/\b(it|test)\s*\(/g) ?? []).length;
  const srcNumAssert = (allSourceTestCode.match(/\bexpect\s*\(/g) ?? []).length;

  const targetForm = targetFw === "vue" && sourceFw === "react" ? readTargetForm(meta) : null;
  const tsModuleRels = new Set(targetForm?.modules ?? []);
  const isComponentFile = (rel: string) =>
    /\.vue$/.test(rel) || (sourceFw === "react" && /\.[jt]sx$/.test(rel) && !tsModuleRels.has(rel));

  /** Ökosystem-Pakete (vue-router, pinia, react-redux, …) koppeln eine Datei genauso an das
   *  Quellframework wie ein Kern-Import — im Ziel-Scaffold sind sie nicht installiert. */
  const coupledDepNames = (thirdParty ?? [])
    .filter((dep) => dep.frameworkCoupled === true && typeof dep.name === "string" && dep.name)
    .map((dep) => dep.name)
    .sort((a, b) => b.length - a.length);
  const reCoupledDep =
    coupledDepNames.length > 0
      ? new RegExp(
          `(?:from\\s*|import\\s*|require\\s*\\(\\s*)(['"])(?:${coupledDepNames
            .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
            .join("|")})(?:/[^'"]*)?\\1`,
        )
      : null;

  const installedPackages = scaffoldPackages(scaffold);
  const reFwName = sourceFw === "vue" ? /(^|[@/-])vue/ : /(^|[@/-])react/;
  const importsUninstalledFwPackage = (content: string): boolean => {
    for (const match of content.matchAll(IMPORT_SPECIFIER)) {
      const spec = match[3];
      if (spec.startsWith(".") || spec.startsWith("/")) continue;
      const parts = spec.split("/");
      const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
      if (spec.startsWith("@") && parts.length < 2) continue;
      if (!reFwName.test(name) || installedPackages.has(name)) continue;
      if (name.startsWith("@testing-library/")) continue;
      if (aliases.some((alias) => aliasPrefixMatches(alias.prefix, spec))) continue;
      return true;
    }
    return false;
  };
  const reFwGlobalNamespace = sourceFw === "react" ? /(?<![\w$.])(?:React|JSX)\.[A-Za-z_$]/ : null;

  const isCoupledFile = (rel: string, content: string): boolean => {
    if (rel === entryRel) return true; // Entry ist immer Teil der Migration
    if (/\.vue$/.test(rel)) return true;
    if (sourceFw === "react" && /\.[jt]sx$/.test(rel)) return true;
    const reFw =
      sourceFw === "vue"
        ? /from\s+['"](?:vue|@vue\/[^'"]+)['"]/
        : /from\s+['"](?:react|react-dom[^'"]*)['"]/;
    if (reFw.test(content)) return true;
    if (importsUninstalledFwPackage(content)) return true;
    if (
      reFwGlobalNamespace !== null &&
      !installedPackages.has("@types/react") &&
      reFwGlobalNamespace.test(stripComments(content))
    )
      return true;
    return reCoupledDep !== null && reCoupledDep.test(content);
  };
  const coupledFiles = closureBundle.filter((f) => isCoupledFile(f.rel, f.content));
  const agnosticFiles = closureBundle.filter((f) => !isCoupledFile(f.rel, f.content));

  // Verzeichnis-Specifier (`../`, `../../types/`, Alias-Exakttreffer wie `@utils`) ergeben sonst
  // einen Pfad mit Schrägstrich am Ende, an dem die Index-Auflösung scheitert.
  const stripTrailingSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);

  const resolveSpecBase = (spec: string, fromRel: string): string | null => {
    if (spec.startsWith(".")) {
      return stripTrailingSlash(
        path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec)),
      );
    }
    for (const a of aliases) {
      if (aliasPrefixMatches(a.prefix, spec)) {
        return stripTrailingSlash(
          path.posix.normalize(a.target + "/" + spec.slice(a.prefix.length)),
        );
      }
    }
    return null;
  };

  /** Module, die irgendwo im Bündel mit expliziter `.ts`-Endung importiert werden: ihre Endung
   *  muss erhalten bleiben, sonst brächen die Importe (der Prompt lässt Importe unverändert). */
  const explicitTsImportRels = new Set<string>();
  if (targetFw === "react") {
    for (const file of [...closureBundle, ...testsBundle, ...helperBundle]) {
      for (const match of file.content.matchAll(IMPORT_SPECIFIER)) {
        const spec = match[3];
        if (!spec.endsWith(".ts")) continue;
        const base = resolveSpecBase(spec, file.rel);
        if (base !== null) explicitTsImportRels.add(base);
      }
    }
  }
  // Test-Helfer rendern im React-Ziel Provider/Wrapper als JSX; eine .ts-Zieldatei erzwänge
  // createElement-Umwege oder Endungs-Umbenennungen ausserhalb der Allowlist.
  const helperTsxRels = new Set(
    targetFw === "react"
      ? helperBundle
          .map((f) => f.rel)
          .filter((rel) => path.extname(rel) === ".ts" && !explicitTsImportRels.has(rel))
      : [],
  );

  // Neutral-Stubs gekoppelter Module werden in TypeScript geschrieben (`as any`-Casts, Typaliase).
  // Eine .js-Zieldatei mit TS-Syntax scheitert an esbuild und tsc; Vite/tsc lösen `./i18n` wie auch
  // `./i18n.js` (moduleResolution Bundler) auf die TS-Datei auf.
  const JS_TO_TS: Record<string, string> = {
    ".js": ".ts",
    ".mjs": ".mts",
    ".cjs": ".cts",
    ".jsx": ".tsx",
  };
  const coupledJsRels = new Set(
    coupledFiles.map((f) => f.rel).filter((rel) => path.extname(rel) in JS_TO_TS),
  );

  const srcToTarget = (rel: string): string => {
    const ext = path.extname(rel);
    if (targetFw === "react") {
      if (ext === ".vue") return rel.slice(0, -4) + ".tsx";
      if (coupledJsRels.has(rel)) return rel.slice(0, -ext.length) + JS_TO_TS[ext];
      return helperTsxRels.has(rel) ? rel.slice(0, -3) + ".tsx" : rel;
    }
    if (ext === ".tsx" || ext === ".jsx")
      return rel.slice(0, -ext.length) + (tsModuleRels.has(rel) ? ".ts" : ".vue");
    return coupledJsRels.has(rel) ? rel.slice(0, -ext.length) + JS_TO_TS[ext] : rel;
  };
  const targetTestRel = (rel: string): string => {
    const base = rel.replace(/\.[mc]?[jt]sx?$/, "");
    return base + (targetFw === "react" ? ".tsx" : ".ts");
  };

  const allTargetRels = new Set<string>([
    ...closureBundle.map((f) => srcToTarget(f.rel)),
    ...specBundle.map((f) => targetTestRel(f.rel)),
    ...helperBundle.map((f) => srcToTarget(f.rel)),
  ]);

  const sourceRels = new Set([...closureBundle, ...helperBundle].map((f) => f.rel));
  const resolveToTargetRel = (spec: string, fromRel: string): string | null => {
    const base = resolveSpecBase(spec, fromRel);
    if (base === null) return null;
    // Explizite Quellendung (`../src/divider.vue`): gemeint ist genau diese Quelldatei, auch wenn
    // ihr Ziel (`divider.tsx`) mit einer gleichnamigen Datei anderer Endung (`divider.ts`) kollidiert.
    if (sourceRels.has(base) && allTargetRels.has(srcToTarget(base))) return srcToTarget(base);
    const noExt = base.replace(/\.([mc]?[jt]sx?|vue)$/, "");
    for (const c of [
      base,
      noExt,
      noExt + ".ts",
      noExt + ".tsx",
      noExt + ".mts",
      noExt + ".cts",
      noExt + ".js",
      noExt + ".jsx",
      noExt + ".vue",
      noExt + "/index.ts",
      noExt + "/index.tsx",
      noExt + "/index.js",
      noExt + "/index.vue",
    ]) {
      if (allTargetRels.has(c)) return c;
    }
    return null;
  };

  /** Zieldatei, die ein Spezifizierer ohne Endung in Vite träfe; Verzeichnisse über index. */
  const extensionlessTarget = (specNoExt: string, fromRel: string): string | null => {
    const base = resolveSpecBase(specNoExt, fromRel);
    if (base === null) return null;
    if (allTargetRels.has(base)) return base;
    for (const ext of EXTENSIONLESS_ORDER) if (allTargetRels.has(base + ext)) return base + ext;
    for (const ext of EXTENSIONLESS_ORDER)
      if (allTargetRels.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
    return null;
  };

  /** Ohne Endung träfe der Import eine gleichnamige Datei mit Vorrang (`divider.ts` statt
   *  `divider.tsx`): dann bleibt die Endung explizit, tsconfig erlaubt sie (writeProjectConfig). */
  const explicitIfShadowed = (specNoExt: string, fromRel: string, resolved: string): string => {
    const hit = extensionlessTarget(specNoExt, fromRel);
    if (hit === null || hit === resolved) return specNoExt;
    const base = resolveSpecBase(specNoExt, fromRel);
    const ext = path.posix.extname(resolved);
    if (base !== null && resolved === base + ext) return specNoExt + ext;
    if (base !== null && resolved === `${base}/index${ext}`)
      return `${specNoExt.replace(/\/+$/, "")}/index${ext}`;
    return specNoExt;
  };

  const rewriteImports = (content: string, fromRel: string): string => {
    return content.replace(IMPORT_SPECIFIER, (full, pre, q, spec) => {
      const resolved = resolveToTargetRel(spec, fromRel);
      if (!resolved) {
        if (targetFw === "react" && spec.endsWith(".vue"))
          return `${pre}${q}${spec.slice(0, -4)}${q}`;
        return full;
      }
      const specNoExt = spec.replace(/\.([mc]?[jt]sx?|vue)$/, "");
      // Verzeichnis-Specifier (`../types/`, `..`) auf eine index.vue: Vite löst Verzeichnisse nicht
      // auf .vue auf, deshalb wird der Index-Pfad explizit.
      const viaIndex = /\/index\.vue$/.test(resolved) && !/(^|\/)index$/.test(specNoExt);
      const newSpec = resolved.endsWith(".vue")
        ? viaIndex
          ? specNoExt.replace(/\/+$/, "") + "/index.vue"
          : specNoExt + ".vue"
        : explicitIfShadowed(specNoExt, fromRel, resolved);
      return newSpec === spec ? full : `${pre}${q}${newSpec}${q}`;
    });
  };

  return {
    bundleDir,
    scaffold,
    meta,
    entryInfo,
    sourceFw,
    targetFw,
    stufe,
    aliases,
    entryRel,
    closureBundle,
    testsBundle,
    specBundle,
    helperBundle,
    e2eBundle,
    sourceTestCode,
    srcNumTests,
    srcNumAssert,
    coupledFiles,
    agnosticFiles,
    allTargetRels,
    thirdParty,
    testContract,
    isTestRel,
    testOrigin,
    isComponentFile,
    srcToTarget,
    targetTestRel,
    rewriteImports,
    resolveSourceBase: resolveSpecBase,
    resolveTargetRel: resolveToTargetRel,
  };
}

export interface PortPair {
  rel: string;
  target: string;
  content: string;
}

/** Zu portierende Zieldateien: Quelltests (-> Test-Extension) + Test-Helfer (Extension-Tausch). */
export function portTargets(ctx: BundleContext): PortPair[] {
  return [
    ...ctx.specBundle.map((f) => ({
      rel: f.rel,
      target: ctx.targetTestRel(f.rel),
      content: f.content,
    })),
    ...ctx.helperBundle.map((f) => ({
      rel: f.rel,
      target: ctx.srcToTarget(f.rel),
      content: f.content,
    })),
  ];
}

/** Zu migrierende Zieldateien: nur die gekoppelten Closure-Dateien. */
export function migrateTargets(ctx: BundleContext): PortPair[] {
  return ctx.coupledFiles.map((f) => ({
    rel: f.rel,
    target: ctx.srcToTarget(f.rel),
    content: f.content,
  }));
}

/** Markdown-Liste der im Ziel-Projekt vorhandenen Implementierungs-Module (für Prompts). */
export function targetModuleList(ctx: BundleContext): string {
  const mods = [...ctx.coupledFiles, ...ctx.agnosticFiles].map((f) => ctx.srcToTarget(f.rel));
  return mods.map((m) => `  - ${m}`).join("\n");
}
