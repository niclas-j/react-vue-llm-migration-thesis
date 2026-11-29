/**
 * Ziel-Projekt unter target_scaffold/ aufbauen: Vite/TS-Config mit wiederhergestellten Quell-Aliasen,
 * agnostische Closure-Dateien verbatim, gekoppelte als signatur-gleiche Neutral-Stubs (Q4.2,
 * quellseitig abgeleitet), sowie das gefilterte Schreiben modell-generierter Dateien (Allowlist).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { builtinModules } from "node:module";
// Alias auf typescript@5: die im Harness installierte typescript@7 (native Portierung) bietet
// `createSourceFile` nicht mehr an, und nur eine Laufzeit-Dependency überlebt `npm ci --omit=dev`
// im Container.
import ts from "ts-parser";
import { escapeRegExp, Logger } from "./io.js";
import { BundleContext } from "./bundle.js";
import {
  testSetupTransfer,
  transferEnvironment,
  transferSetupFiles,
  transferTestUrl,
} from "./test-setup-transfer.js";
import {
  ENV_SETUP_REL,
  JEST_DOM_SETUP_REL,
  MODULE_FIRST_MAIN_FIELDS,
  detectWorkspaceRepairs,
  packageEntryAliasEntries,
  scaffoldDependencies,
  workspaceCodeFiles,
  writeEnvSetup,
} from "./workspace-repairs.js";
import { writeFilesTransactionally } from "../../experiment-core/src/model-output.js";

/** Auf einen relativen Zielpfad INNERHALB des Scaffolds auflösen; null, wenn er ausbräche
 *  (z.B. ein vom Modell geliefertes `../…`). */
export function resolveInScaffold(scaffold: string, rel: string): string | null {
  const root = path.resolve(scaffold);
  const dest = path.resolve(root, rel);
  return dest === root || dest.startsWith(root + path.sep) ? dest : null;
}

export function writeFileRel(scaffold: string, rel: string, content: string): void {
  const dest = resolveInScaffold(scaffold, rel);
  if (!dest) throw new Error(`Pfad verlässt das Scaffold: ${rel}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.chmodSync(dest, 0o644);
  } catch {
    /* existiert ggf. noch nicht */
  }
  fs.writeFileSync(dest, content);
}

const STYLE_EXT = /\.(css|scss|sass|less|styl)$/i;

/** Nur erwartete Zielpfade schreiben (Allowlist): schützt Projekt-Configs UND eingefrorene Tests
 *  vor überzähligen, vom LLM mitgelieferten Dateien. Style-Dateien sind vom Contract ausgenommen,
 *  ABER nur wenn `allowStyles` gesetzt ist (Migration/Budget B: SFC-<style>-Blöcke werden legitim
 *  als eigene CSS-Module mitgeliefert und verbatim geschrieben, kein Import-Rewrite). Beim Portieren
 *  (Budget A, vor dem Versiegeln) bleibt die Allowlist strikt, damit keine ungeprüfte Datei ins
 *  eingefrorene Ground Truth gelangt. Modell-Pfade außerhalb des Scaffolds werden verworfen. */
export function writeModelFiles(
  ctx: BundleContext,
  logger: Logger,
  files: Map<string, string>,
  allow: Set<string>,
  allowStyles = false,
  previouslyGenerated: readonly string[] = [],
): string[] {
  const accepted = new Map<string, string>();
  for (const [rel, content] of files) {
    if (!allow.has(rel)) {
      if (allowStyles && STYLE_EXT.test(rel)) {
        if (resolveInScaffold(ctx.scaffold, rel)) {
          logger.log(`  (übernehme modell-generierte Style-Datei: ${rel})`);
          accepted.set(rel, content);
        } else {
          logger.log(`  (ignoriere Style-Datei mit Pfad außerhalb des Scaffolds: ${rel})`);
        }
      } else {
        logger.log(`  (ignoriere unerwartete modell-generierte Datei: ${rel})`);
      }
      continue;
    }
    accepted.set(rel, ctx.rewriteImports(content, rel));
  }
  writeFilesTransactionally(ctx.scaffold, accepted);
  for (const stale of previouslyGenerated) {
    if (!STYLE_EXT.test(stale) || accepted.has(stale)) continue;
    const target = resolveInScaffold(ctx.scaffold, stale);
    if (!target) throw new Error(`Vorherige Modell-Datei verlässt das Scaffold: ${stale}`);
    fs.rmSync(target, { force: true });
    logger.log(`  (entferne nicht erneut gelieferte Style-Datei: ${stale})`);
  }
  return [...accepted.keys()].sort();
}

interface RuntimeRepair {
  runtimeStubs: string[];
  packageStubs: string[];
  defines: Record<string, string>;
  replacements: Array<{ file: string; search: string; replace: string }>;
  aliases: Array<{ prefix: string; target: string }>;
}

const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

/** `packageStubs`: Pakete, die portierte Tests oder feste Dateien ansprechen, für die es aber keine
 *  Versionsquelle gibt (meist per `vi.mock` ersetzt). Sie werden wie `runtimeStubs` als Proxy-Modul
 *  aufgelöst (Paket und Unterpfade) und bekommen zusätzlich eine Kurzform-Typdeklaration, sonst
 *  meldet der Typecheck der Lösung TS2307. */
function runtimeRepair(ctx: BundleContext): RuntimeRepair {
  const raw = (ctx.meta as { scaffoldRepair?: Record<string, unknown> } | undefined)
    ?.scaffoldRepair;
  const stubs = raw?.runtimeStubs ?? [];
  const defines = raw?.defines ?? {};
  const replacements = raw?.replacements ?? [];
  const aliases = raw?.aliases ?? [];
  const packageStubs = raw?.packageStubs ?? [];
  if (!Array.isArray(stubs) || !stubs.every((entry) => typeof entry === "string")) {
    throw new Error("meta.scaffoldRepair.runtimeStubs muss eine Liste von Modulangaben sein");
  }
  if (
    !Array.isArray(packageStubs) ||
    !packageStubs.every((entry) => typeof entry === "string" && PACKAGE_NAME.test(entry))
  ) {
    throw new Error("meta.scaffoldRepair.packageStubs muss eine Liste von Paketnamen sein");
  }
  if (
    typeof defines !== "object" ||
    Array.isArray(defines) ||
    !Object.values(defines as object).every((value) => typeof value === "string")
  ) {
    throw new Error("meta.scaffoldRepair.defines muss Name -> Ausdruck abbilden");
  }
  if (
    !Array.isArray(replacements) ||
    !replacements.every(
      (entry) =>
        entry &&
        typeof entry.file === "string" &&
        typeof entry.search === "string" &&
        typeof entry.replace === "string",
    )
  ) {
    throw new Error("meta.scaffoldRepair.replacements muss {file, search, replace} enthalten");
  }
  if (
    !Array.isArray(aliases) ||
    !aliases.every(
      (entry) =>
        entry &&
        typeof entry.prefix === "string" &&
        entry.prefix.length > 0 &&
        typeof entry.target === "string" &&
        !entry.target.split("/").includes(".."),
    )
  ) {
    throw new Error("meta.scaffoldRepair.aliases muss {prefix, target} im Scaffold enthalten");
  }
  const packageRuntimeStubs = (packageStubs as string[]).flatMap((name) => [name, `${name}/*`]);
  return {
    runtimeStubs: [...new Set([...stubs, ...packageRuntimeStubs])].sort(),
    packageStubs: [...packageStubs].sort(),
    defines: defines as Record<string, string>,
    replacements: replacements as RuntimeRepair["replacements"],
    aliases: aliases as RuntimeRepair["aliases"],
  };
}

export function stubbedBindings(ctx: BundleContext, specifier: string): string[] {
  const names = new Set<string>();
  const quoted = escapeRegExp(specifier);
  const named = new RegExp(
    `import\\s+(?:type\\s+)?(?:[\\w$]+\\s*,\\s*)?\\{([^}]*)\\}\\s*from\\s*['"]${quoted}['"]`,
    "g",
  );
  const namespace = new RegExp(
    `import\\s+\\*\\s+as\\s+([\\w$]+)\\s+from\\s*['"]${quoted}['"]`,
    "g",
  );
  const reExport = new RegExp(`export\\s*\\{([^}]*)\\}\\s*from\\s*['"]${quoted}['"]`, "g");
  for (const file of ctx.closureBundle) {
    for (const pattern of [named, reExport]) {
      for (const match of file.content.matchAll(pattern)) {
        for (const part of match[1].split(",")) {
          const name = part
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)[0]
            .trim();
          if (name) names.add(name);
        }
      }
    }
    for (const match of file.content.matchAll(namespace)) {
      const usage = new RegExp(`\\b${escapeRegExp(match[1])}\\.([A-Za-z_$][\\w$]*)`, "g");
      for (const use of file.content.matchAll(usage)) names.add(use[1]);
    }
  }
  names.delete("default");
  return [...names].filter((name) => /^[A-Za-z_$][\w$]*$/.test(name)).sort();
}

function matchesRuntimeStub(stubs: readonly string[], id: string): boolean {
  return stubs.some((s) =>
    s.startsWith("*")
      ? id.endsWith(s.slice(1))
      : s.endsWith("*")
        ? id.startsWith(s.slice(0, -1))
        : id === s,
  );
}

function importedSpecifiers(ctx: BundleContext): Set<string> {
  const specifiers = new Set<string>();
  const pattern = /(?:from\s*|import\s*\(?\s*)['"]([^'"]+)['"]/g;
  for (const file of ctx.closureBundle)
    for (const match of file.content.matchAll(pattern)) specifiers.add(match[1]);
  return specifiers;
}

function runtimeStubPlugin(ctx: BundleContext, stubs: readonly string[]): string {
  const imported = [...importedSpecifiers(ctx)];
  const exportsByStub = Object.fromEntries(
    stubs
      .map((stub) => {
        const matching = new Set([
          stub,
          ...imported.filter((spec) => matchesRuntimeStub([stub], spec)),
        ]);
        const names = new Set([...matching].flatMap((spec) => stubbedBindings(ctx, spec)));
        return [stub, [...names].sort()] as const;
      })
      .filter(([, names]) => names.length),
  );
  return (
    `const runtimeStubs = ${JSON.stringify(stubs)};\n` +
    `const runtimeStubExports = ${JSON.stringify(exportsByStub)};\n` +
    `const matchesStub = (s, id) => s.startsWith('*') ? id.endsWith(s.slice(1)) : s.endsWith('*') ? id.startsWith(s.slice(0, -1)) : id === s;\n` +
    `const matchesRuntimeStub = (id) => runtimeStubs.some((s) => matchesStub(s, id));\n` +
    `const stubRuntime = {\n` +
    `  name: 'stub-runtime',\n` +
    `  enforce: 'pre',\n` +
    `  resolveId(id) { return matchesRuntimeStub(id) ? '\\0runtime-stub:' + encodeURIComponent(id) + '.stub.js' : null; },\n` +
    `  load(id) {\n` +
    `    if (!id.startsWith('\\0runtime-stub:')) return null;\n` +
    `    const spec = decodeURIComponent(id.slice('\\0runtime-stub:'.length, -'.stub.js'.length));\n` +
    `    const names = [...new Set(runtimeStubs.filter((s) => matchesStub(s, spec)).flatMap((s) => runtimeStubExports[s] ?? []))];\n` +
    `    return "const handler = { get(t, k) { if (k === Symbol.toPrimitive || k === 'toString' || k === 'valueOf') return () => ''; if (k === Symbol.iterator) return function* () {}; if (k === 'then' || k === '__esModule') return undefined; return stub; }, apply() { return stub; }, construct() { return stub; } };\\n" +\n` +
    `      "const stub = new Proxy(function () {}, handler);\\nexport default stub;\\n" +\n` +
    `      names.map((n) => 'export const ' + n + ' = stub;\\n').join('');\n` +
    `  },\n` +
    `};\n`
  );
}

export function applySourceReplacements(ctx: BundleContext): string[] {
  const { replacements } = runtimeRepair(ctx);
  const editable = new Set(ctx.coupledFiles.map((f) => ctx.srcToTarget(f.rel)));
  const applied: string[] = [];
  for (const { file, search, replace } of replacements) {
    if (editable.has(file))
      throw new Error(`replacements: Datei ist vom Modell editierbar: ${file}`);
    const onDisk = resolveInScaffold(ctx.scaffold, file);
    if (!onDisk || !fs.existsSync(onDisk)) throw new Error(`replacements: Datei fehlt: ${file}`);
    const content = fs.readFileSync(onDisk, "utf8");
    const count = content.split(search).length - 1;
    if (count !== 1) throw new Error(`replacements: Suchtext in ${file} ${count}-mal statt einmal`);
    fs.writeFileSync(
      onDisk,
      content.replace(search, () => replace),
    );
    applied.push(file);
  }
  return applied;
}

const VITEST_DEFAULT_INCLUDE = "**/*.{test,spec}.?(c|m)[jt]s?(x)";
const VITEST_DEFAULT_TEST_NAME = /\.(test|spec)\.[cm]?[jt]sx?$/;

export { JEST_DOM_SETUP_REL };

const escapeGlob = (rel: string): string => rel.replace(/[*?[\]{}()!+@\\]/g, "\\$&");

/** Spec-Zielpfade, die der Vitest-Default-Include nicht erfasst (`*.jest.ts`, `*-test.ts`,
 *  `__tests__/x.ts`). Ohne sie sammelt Vitest 0 Tests, obwohl der Testvertrag sie enthält. Leer
 *  für alle Bündel mit Default-Namen, damit deren Konfiguration byte-identisch bleibt. */
export function extraTestIncludes(
  ctx: Pick<BundleContext, "specBundle" | "targetTestRel">,
): string[] {
  return [
    ...new Set(
      (ctx.specBundle ?? [])
        .map((f) => ctx.targetTestRel(f.rel).replaceAll("\\", "/"))
        .filter((rel) => !VITEST_DEFAULT_TEST_NAME.test(rel))
        .map(escapeGlob),
    ),
  ].sort();
}

/** Vite-`find`-Muster eines Alias-Präfixes. Ein nacktes `@` bindet nur an `@` bzw. `@/…`, sonst
 *  bögen Alt-Seals mit `{prefix: "@"}` jeden Scoped-Import (`@testing-library/…`) auf das Ziel um. */
export function aliasFindPattern(prefix: string): string {
  const pattern = "^" + escapeRegExp(prefix);
  return pattern === "^@" ? "^@(?=/|$)" : pattern;
}

interface SourceTypeEnvironment {
  types: string[] | null;
  ambient: { reference: string; package: string }[];
  relaxedStrictFlags: string[];
}

const STRICT_FLAG = /^(?:noImplicit(?:Any|This)|strict[A-Z][A-Za-z]+|useUnknownInCatchVariables)$/;

/** Typumgebung des Quellprojekts aus meta.json (extractor/src/source-type-environment.ts). Fehlt
 *  das Feld (Bündel vor Protokoll 19 A4), bleibt die Scaffold-Konfiguration byte-identisch. */
function sourceTypeEnvironment(ctx: BundleContext): SourceTypeEnvironment | null {
  const raw = (ctx.meta as { sourceTypeEnvironment?: unknown } | undefined)?.sourceTypeEnvironment;
  if (!raw || typeof raw !== "object") return null;
  const env = raw as Record<string, unknown>;
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  return {
    types: Array.isArray(env.types) ? strings(env.types) : null,
    ambient: (Array.isArray(env.ambient) ? env.ambient : []).filter(
      (entry): entry is { reference: string; package: string } =>
        typeof entry?.reference === "string" &&
        typeof entry?.package === "string" &&
        /^[\w@./-]+$/.test(entry.reference),
    ),
    relaxedStrictFlags: strings(env.relaxedStrictFlags).filter((flag) => STRICT_FLAG.test(flag)),
  };
}

function bareIndexAliases(ctx: BundleContext): { name: string; target: string }[] {
  const raw = (ctx.meta as { bareIndexAliases?: unknown } | undefined)?.bareIndexAliases;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is { name: string; target: string } =>
      typeof entry?.name === "string" &&
      typeof entry?.target === "string" &&
      /^[\w$.-]+$/.test(entry.name) &&
      /^[\w$./-]+$/.test(entry.target),
  );
}

/** Zwei Zieldateien gleichen Stamms mit verschiedenen Skriptendungen (`divider.ts` neben
 *  `divider.tsx`): der Import der verdeckten Datei braucht die explizite Endung. */
export function hasShadowedModuleExtension(ctx: Pick<BundleContext, "allTargetRels">): boolean {
  const stems = new Set<string>();
  for (const rel of ctx.allTargetRels ?? []) {
    const match = /^(.*)\.(?:[mc]?[jt]sx?)$/.exec(rel);
    if (!match || /\.d$/.test(match[1])) continue;
    if (stems.has(match[1])) return true;
    stems.add(match[1]);
  }
  return false;
}

export function writeProjectConfig(ctx: BundleContext): void {
  const { scaffold, targetFw } = ctx;
  const repair = runtimeRepair(ctx);
  const aliases = [...ctx.aliases, ...repair.aliases];
  const plugin =
    targetFw === "vue"
      ? { imp: "import vue from '@vitejs/plugin-vue';", call: "vue()" }
      : { imp: "import react from '@vitejs/plugin-react';", call: "react()" };
  // tsconfig (baseUrl ".") löst 'src/...'-Importe im Typecheck auf; Vite braucht das Pendant,
  // sonst passiert der Typecheck, aber Vitest scheitert an der Collection (Resolve-Fehler).
  const typeEnvironment = sourceTypeEnvironment(ctx);
  const indexAliases = bareIndexAliases(ctx);
  const repairs = detectWorkspaceRepairs({
    files: workspaceCodeFiles(scaffold),
    deps: scaffoldDependencies(scaffold),
    environment: transferEnvironment(ctx),
    aliasPrefixes: aliases.map((a) => a.prefix),
  });
  const aliasEntries = [
    ...packageEntryAliasEntries(repairs.packageEntryAliases),
    ...indexAliases.map(
      (a) =>
        `      { find: new RegExp(${JSON.stringify(`^${escapeRegExp(a.name)}$`)}), replacement: fileURLToPath(new URL('./${a.target}', import.meta.url)) },`,
    ),
    ...aliases.map(
      (a) =>
        `      { find: new RegExp(${JSON.stringify(aliasFindPattern(a.prefix))}), replacement: fileURLToPath(new URL('./${a.target}/', import.meta.url)) },`,
    ),
    `      { find: /^src\\//, replacement: fileURLToPath(new URL('./src/', import.meta.url)) },`,
  ].join("\n");
  const exts =
    targetFw === "vue"
      ? "['.mjs','.js','.mts','.ts','.jsx','.tsx','.json','.vue']"
      : "['.mjs','.js','.mts','.ts','.jsx','.tsx','.json']";
  // Asset-Stub-Plugin: Binär-Assets (SVG/PNG/… aus Icon-/Bild-Importen der Komponenten) liegen NICHT
  // im Bündel (kein First-Party-Code). Ohne Behandlung scheitert Vite an der Auflösung → Collection-
  // Fehler, und eine asset-importierende Komponente wäre unabhängig von der Migrationsqualität nicht
  // migrierbar. Das Plugin löst jeden Asset-Import auf ein leeres Modul auf; das Pendant für tsc ist
  // die Ambient-Deklaration in writeAmbientDts (`declare module "*.svg"` …).
  const stubAssets =
    `const stubAssets = {\n` +
    `  name: 'stub-assets',\n` +
    `  resolveId(id) { return /\\.(svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot)(\\?.*)?$/.test(id) ? '\\0asset:' + id : null; },\n` +
    `  load(id) { return id.startsWith('\\0asset:') ? 'export default \"\";' : null; },\n` +
    `};\n`;
  // Mock-Reset-Semantik des Quellrepos (aus meta.json): ohne sie scheitern portierte Tests, die
  // auf einem modulweit geteilten Mock zählen. Fehlt das Feld (Alt-Bündel), bleibt die Ausgabe
  // byte-identisch zur bisherigen.
  const testOptions = [`environment: '${transferEnvironment(ctx)}'`, "globals: true"];
  const testSetup = (ctx.meta as { testSetup?: Record<string, unknown> } | undefined)?.testSetup;
  for (const flag of ["clearMocks", "mockReset", "restoreMocks"] as const)
    if (testSetup?.[flag] === true) testOptions.push(`${flag}: true`);
  // Dokument-URL wie im Original (Jest: `http://localhost/` statt Vitest `http://localhost:3000/`):
  // portierte Erwartungen an `img.src`, `location.href` o. ä. tragen die URL der Quellumgebung.
  const testUrl = transferTestUrl(ctx);
  if (testUrl)
    testOptions.push(`environmentOptions: { jsdom: { url: ${JSON.stringify(testUrl)} } }`);
  // CSS-Module-Klassennamen im Test NICHT hashen (classNameStrategy 'non-scoped' statt Vitest-Default
  // 'stable'): der Modul-Import liefert den literalen Klassennamen. Andernfalls rendert eine KORREKT
  // migrierte Komponente `_name_hash` und jede `toHaveClass("name")`/`classList`-Assertion schlägt fehl,
  // obwohl das Verhalten stimmt — Vue-<style scoped> behält literale Klassennamen (Scoping via data-v),
  // die React-CSS-Module-Übersetzung würde sie umbenennen. Das wäre ein gerichtetes Falsch-FAIL, das
  // die vue->react-PASS-Rate und Q7 systematisch verzerrt. Betrifft nur die Test-Klassenauflösung.
  // Vitest-Default-exclude schließt u. a. `**/cypress/**` aus; Quelltests unter
  // `cypress/e2e/specs/*.spec.ts` sind aber legitime Zielpfade des Testvertrags und liefen sonst
  // als "No test files found" ins Leere.
  const extraIncludes = extraTestIncludes(ctx);
  if (extraIncludes.length)
    testOptions.push(`include: ${JSON.stringify([VITEST_DEFAULT_INCLUDE, ...extraIncludes])}`);
  // Reihenfolge: Harness-Setup (jest-Shim, Globals) vor jest-dom vor dem übernommenen Setup des
  // Originals, dessen Pakete (jest-fetch-mock, …) das Jest-Global schon beim Import brauchen.
  const transferSetup = transferSetupFiles(ctx);
  const setupFiles = [
    ...transferSetup.before,
    ...(writeEnvSetup(scaffold, repairs.envShims) ? [ENV_SETUP_REL] : []),
    ...(fs.existsSync(path.join(scaffold, JEST_DOM_SETUP_REL)) ? [JEST_DOM_SETUP_REL] : []),
    ...transferSetup.after,
  ];
  if (setupFiles.length)
    testOptions.push(`setupFiles: ${JSON.stringify(setupFiles.map((rel) => `./${rel}`))}`);
  const exclude = `['**/node_modules/**', '**/dist/**', '**/.{idea,git,cache,output,temp}/**']`;
  testOptions.push(`exclude: ${exclude}`);
  testOptions.push("css: { modules: { classNameStrategy: 'non-scoped' } }");
  const stubRuntimeCode = repair.runtimeStubs.length
    ? runtimeStubPlugin(ctx, repair.runtimeStubs)
    : "";
  const defineBlock = Object.keys(repair.defines).length
    ? `  define: ${JSON.stringify(repair.defines)},\n`
    : "";
  // Mockt ein Test ein im Scaffold fehlendes Paket (z. B. `react` im Vue-Ziel), das installierte
  // Pakete intern laden, erreicht der Mock deren CJS-Einstieg nie (Vitest externalisiert ihn);
  // der ESM-Einstieg wird transformiert und sieht den Mock.
  const mainFields = repairs.preferModuleEntry
    ? `    mainFields: ${JSON.stringify(MODULE_FIRST_MAIN_FIELDS)},\n`
    : "";
  const vite =
    `import { defineConfig } from 'vite';\n${plugin.imp}\nimport { fileURLToPath, URL } from 'node:url';\n\n` +
    stubAssets +
    stubRuntimeCode +
    `\nexport default defineConfig({\n  plugins: [${plugin.call}, stubAssets${repair.runtimeStubs.length ? ", stubRuntime" : ""}],\n${defineBlock}  resolve: {\n${mainFields}    alias: [\n${aliasEntries}\n    ],\n    extensions: ${exts},\n  },\n  test: { ${testOptions.join(", ")} },\n});\n`;
  fs.writeFileSync(path.join(scaffold, "vite.config.ts"), vite);

  const paths: Record<string, string[]> = {};
  for (const a of aliases) {
    const key = a.prefix.endsWith("/") ? a.prefix + "*" : a.prefix + "/*";
    paths[key] = [`./${a.target}/*`];
  }
  for (const a of indexAliases) paths[a.name] = [`./${a.target}`];
  const tsconfig = {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      ...Object.fromEntries(
        (typeEnvironment?.relaxedStrictFlags ?? []).map((flag) => [flag, false]),
      ),
      jsx: targetFw === "react" ? "react-jsx" : undefined,
      lib: ["ES2022", "DOM", "DOM.Iterable"],
      types: targetFw === "vue" ? [] : undefined,
      skipLibCheck: true,
      noEmit: true,
      ...(hasShadowedModuleExtension(ctx) ? { allowImportingTsExtensions: true } : {}),
      baseUrl: ".",
      paths: Object.keys(paths).length ? paths : undefined,
    },
    include: ["src", "tests"],
  };
  fs.writeFileSync(path.join(scaffold, "tsconfig.json"), JSON.stringify(tsconfig, null, 2));
}

function exportedNames(content: string): {
  names: Set<string>;
  typeNames: Set<string>;
  hasDefault: boolean;
} {
  const names = new Set<string>();
  const typeNames = new Set<string>();
  for (const m of content.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/g))
    names.add(m[1]);
  // `export const enum Foo` darf nicht vom const-Matcher als Exportname `enum` gelesen werden.
  // Der Neutral-Stub braucht den tatsächlichen Enum-Namen; sein `any`-Wert trägt anschließend
  // sowohl Value- als auch Property-Zugriffe der Tests, ohne die Quellsemantik zu implementieren.
  for (const m of content.matchAll(/export\s+(?:const\s+)?enum\s+([A-Za-z0-9_$]+)/g)) {
    names.add(m[1]);
    typeNames.add(m[1]);
  }
  for (const m of content.matchAll(/export\s+const\s+(?!enum\b)([A-Za-z0-9_$]+)/g)) names.add(m[1]);
  for (const m of content.matchAll(/export\s+(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/g)) {
    names.add(m[1]);
    typeNames.add(m[1]);
  }
  for (const m of content.matchAll(
    /export\s+(?:declare\s+)?(?:interface|type)\s+([A-Za-z0-9_$]+)/g,
  ))
    typeNames.add(m[1]);
  for (const m of content.matchAll(/export\s+type\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/i)
        .pop()
        ?.trim();
      if (name && name !== "default" && /^[A-Za-z0-9_$]+$/.test(name)) typeNames.add(name);
    }
  }
  for (const m of content.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/i)
        .pop()
        ?.trim();
      if (name && name !== "default" && /^[A-Za-z0-9_$]+$/.test(name)) names.add(name);
    }
  }
  const hasDefault =
    /export\s+default\b/.test(content) || /export\s*\{[^}]*\bdefault\b[^}]*\}/.test(content);
  return { names, typeNames, hasDefault };
}

/** Signatur-gleicher Neutral-Stub (Q4.2): gleiche Export-Namen, leere Implementierung. */
export function neutralStub(ctx: BundleContext, rel: string, content: string): string {
  const { names, typeNames, hasDefault } = exportedNames(content);
  const typeExports = [...typeNames].map((name) => `export type ${name} = any;`).join("\n");
  const named = [...names]
    .filter((n) => n !== "default")
    .map((n) => `export const ${n}: any = (..._a: any[]) => undefined;`)
    .join("\n");
  if (ctx.isComponentFile(rel)) {
    if (ctx.targetFw === "vue") {
      // Typ-permissiv wie der React-Stub (Record<string, any>): ein <script setup> ohne defineProps
      // deklariert keine Props, und vue-tsc lehnt dann jedes setProps/props-Objekt der portierten
      // Tests ab (TS2353) — ohne Cast unbehebbar. Benannte Exporte und Typen (z. B. `DrawerType`)
      // bleiben wie im React-Stub erhalten. Attribut-Fallthrough auf das <div> bleibt erhalten.
      return (
        `<script lang="ts">\nimport { defineComponent } from 'vue'\n` +
        (typeExports ? `${typeExports}\n` : "") +
        (named ? `${named}\n` : "") +
        `export default defineComponent({}) as any\n</script>\n\n<template>\n  <div></div>\n</template>\n`
      );
    }
    // Imperative-Handle-Proxy: ref.current.<methode>() gegen den Stub liefert eine No-op statt
    // TypeError, damit solche Tests als Assertion-Fail (C2-konform) enden, nicht als exec-Fehler.
    return (
      `import * as React from 'react';\n` +
      `const Unit = React.forwardRef<any, Record<string, any>>((_props, ref) => {\n` +
      `  React.useImperativeHandle(ref, () => new Proxy({}, { get: () => () => undefined }));\n` +
      `  return null;\n` +
      `});\n` +
      `export default Unit;\n${named}\n${typeExports}\n`
    );
  }
  const lines = [...names].map((n) => `export const ${n}: any = (..._a: any[]) => undefined;`);
  lines.push(...[...typeNames].map((name) => `export type ${name} = any;`));
  if (hasDefault) lines.push(`export default ((..._a: any[]) => undefined) as any;`);
  if (lines.length === 0) lines.push("export {};");
  return lines.join("\n") + "\n";
}

/** Ambiente Scaffold-Deklarationen (src/styles.d.ts). Vom Harness geschrieben (nicht nur von
 *  materialize), damit die Portierung self-contained ist und die Deklarationen nie veralten:
 *   - Style-Contract: Modelle übersetzen SFC-<style>-Blöcke in CSS-Module (*.module.css/scss/…).
 *   - import.meta.env: Vite-Standard-API, im Quellcode legitim genutzt.
 *   - `/// <reference types="vitest/globals" />`: das Scaffold aktiviert zur Laufzeit `globals: true`
 *     (vite.config test); ohne diese Referenz kennt tsc `describe/it/expect` NICHT und ein Test, der
 *     die Globals statt eines Imports nutzt, scheitert am Typecheck — obwohl er zur Laufzeit liefe.
 *     Als Triple-Slash-Reference (statt tsconfig `types:[…]`), damit die automatische @types-Auflösung
 *     (z. B. @types/google.maps) erhalten bleibt.
 *   - Ambient-Typpakete des Quellrepos (meta.ambientTypePackages, z. B. `@dcloudio/types` für den
 *     globalen `UniApp`-Namespace): ohne Referenz scheitert der Typecheck an TS2503. */
const GLOBAL_TYPE_PACKAGES: { name: string; types: string; pattern: RegExp }[] = [
  { name: "@types/react", types: "react", pattern: /(?<![\w$.])(?:React|JSX)\.[A-Za-z_$]/ },
  {
    name: "@types/node",
    types: "node",
    pattern: /(?<![\w$.])(?:process|Buffer|__dirname|__filename|NodeJS)\b/,
  },
];

function usedGlobalTypePackages(ctx: BundleContext): string[] {
  if (ctx.targetFw !== "vue") return [];
  const manifest = path.join(ctx.scaffold, "package.json");
  if (!fs.existsSync(manifest)) return [];
  const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const installed = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
  const sources = ctx.agnosticFiles.map((file) =>
    file.content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1"),
  );
  return GLOBAL_TYPE_PACKAGES.filter(
    (entry) => installed.has(entry.name) && sources.some((source) => entry.pattern.test(source)),
  ).map((entry) => entry.types);
}

export function writeAmbientDts(ctx: BundleContext): void {
  const decl = (ext: string) =>
    `declare module "*.module.${ext}" {\n  const classes: Record<string, string>;\n  export default classes;\n}\ndeclare module "*.${ext}" {}\n`;
  // Asset-Module (Icon-/Bild-Importe): Pendant zum Vite-Asset-Stub (writeProjectConfig), damit
  // `import icon from '….svg'` auch im Typecheck auflöst; sonst TS2307 auf einem legitimen Asset-Import.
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
  const urlDecl = `declare module "*?url" {\n  const src: string;\n  export default src;\n}\n`;
  const declaredAmbient = Array.isArray(ctx.meta?.ambientTypePackages)
    ? (ctx.meta.ambientTypePackages as unknown[]).filter((p): p is string => typeof p === "string")
    : [];
  const installed = scaffoldDependencies(ctx.scaffold);
  const sourceAmbient = (sourceTypeEnvironment(ctx)?.ambient ?? [])
    .filter((entry) => entry.package in installed)
    .map((entry) => entry.reference);
  const ambient = [
    ...new Set([...declaredAmbient, ...usedGlobalTypePackages(ctx), ...sourceAmbient]),
  ];
  const packageStubs = runtimeRepair(ctx).packageStubs;
  const packageStubDecl = packageStubs.length
    ? "\n" + packageStubs.map((p) => `declare module "${p}";\ndeclare module "${p}/*";\n`).join("")
    : "";
  // Kurzdeklarationen der Quell-.d.ts (z. B. `declare module "katex/dist/contrib/mhchem.mjs";`).
  const ambientModules = (testSetupTransfer(ctx)?.ambientModules ?? [])
    .map((entry) => entry.spec)
    .filter((spec) => !packageStubs.includes(spec));
  const ambientModuleDecl = ambientModules.length
    ? "\n" + ambientModules.map((spec) => `declare module ${JSON.stringify(spec)};\n`).join("")
    : "";
  const content =
    ambient.map((p) => `/// <reference types="${p}" />\n`).join("") +
    `/// <reference types="vitest/globals" />\n` +
    ["css", "scss", "sass", "less"].map(decl).join("") +
    assetDecl +
    urlDecl +
    `\ninterface ImportMeta {\n  readonly env: Record<string, any>;\n}\n` +
    packageStubDecl +
    ambientModuleDecl;
  writeFileRel(ctx.scaffold, "src/styles.d.ts", content);
}

/** Re-Export-Statements mit Quellangabe: `export * from`, `export * as ns from`, `export {…} from`,
 *  `export type {…} from`. */
const RE_EXPORT_FROM =
  /^[ \t]*export\s+(?:\*(?:\s+as\s+[A-Za-z0-9_$]+)?|type\s*\{[^}]*\}|\{[^}]*\})\s*from\s*(['"])([^'"]+)\1[^\n]*\n?/gm;
/** Wie RE_EXPORT_FROM, zusätzlich `export type * from` und `export type * as ns from`. Nur die
 *  Materialisierung (writeAgnostic) nutzt die erweiterte Form; repairAgnosticTree läuft auch über
 *  bereits versiegelte Bündel und behält dort das bisherige Verhalten. */
const RE_EXPORT_FROM_WITH_TYPE_STAR =
  /^[ \t]*export\s+(?:(?:type\s+)?\*(?:\s+as\s+[A-Za-z0-9_$]+)?|type\s*\{[^}]*\}|\{[^}]*\})\s*from\s*(['"])([^'"]+)\1[^\n]*\n?/gm;
/** Seiteneffekt-Import ohne Bindings: `import './theme.css';` */
const SIDE_EFFECT_IMPORT = /^[ \t]*import\s*(['"])([^'"]+)\1[^\n]*\n?/gm;
/** Nicht-Module: Styles werden gestubbt, Assets deckt das Vite-Asset-Plugin ab. */
const NON_MODULE_EXT =
  /\.(css|scss|sass|less|styl|json|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot)$/i;

interface Span {
  start: number;
  end: number;
}

function scriptKindFor(rel: string): ts.ScriptKind {
  switch (path.extname(rel)) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs":
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function hasExportModifier(node: ts.Node): boolean {
  return (ts.getCombinedModifierFlags(node as ts.Declaration) & ts.ModifierFlags.Export) !== 0;
}

/** Ganze Anweisung samt Einrückung und Zeilenumbruch; der übrige Dateiinhalt bleibt byte-genau. */
function statementSpan(sf: ts.SourceFile, node: ts.Node): Span {
  const text = sf.text;
  let start = node.getStart(sf);
  let lineStart = start;
  while (lineStart > 0 && (text[lineStart - 1] === " " || text[lineStart - 1] === "\t"))
    lineStart--;
  if (lineStart === 0 || text[lineStart - 1] === "\n") start = lineStart;
  let end = node.getEnd();
  while (end < text.length && (text[end] === " " || text[end] === "\t")) end++;
  if (text[end] === "\r") end++;
  if (text[end] === "\n") end++;
  return { start, end };
}

/** Specifier samt Trennkomma: bis zum nächsten Specifier, sonst ab dem vorigen. */
function exportSpecifierSpan(
  sf: ts.SourceFile,
  elements: readonly ts.ExportSpecifier[],
  index: number,
): Span {
  const element = elements[index];
  if (index < elements.length - 1) {
    return { start: element.getStart(sf), end: elements[index + 1].getStart(sf) };
  }
  if (index > 0) return { start: elements[index - 1].getEnd(), end: element.getEnd() };
  return { start: element.getStart(sf), end: element.getEnd() };
}

/** Wert-Referenzen je Name. Deklarationsstellen, Property-Namen und Typpositionen zählen nicht;
 *  in einer Exportliste zählt der lokale Name (`propertyName` bei `export { a as b }`). */
function valueReferences(sf: ts.SourceFile): Map<string, ts.Identifier[]> {
  const refs = new Map<string, ts.Identifier[]>();
  const add = (id: ts.Identifier) => {
    const list = refs.get(id.text);
    if (list) list.push(id);
    else refs.set(id.text, [id]);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      const p = node.parent;
      const isDeclarationName =
        (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) &&
        p.name === node;
      const isMemberName =
        (ts.isPropertyAccessExpression(p) && p.name === node) ||
        (ts.isQualifiedName(p) && p.right === node) ||
        (ts.isPropertyAssignment(p) && p.name === node) ||
        (ts.isPropertySignature(p) && p.name === node) ||
        (ts.isMethodDeclaration(p) && p.name === node) ||
        (ts.isPropertyDeclaration(p) && p.name === node);
      const isBindingName =
        ((ts.isVariableDeclaration(p) ||
          ts.isParameter(p) ||
          ts.isBindingElement(p) ||
          ts.isFunctionDeclaration(p) ||
          ts.isClassDeclaration(p) ||
          ts.isInterfaceDeclaration(p) ||
          ts.isTypeAliasDeclaration(p) ||
          ts.isEnumDeclaration(p)) &&
          p.name === node) ||
        ts.isTypeParameterDeclaration(p);
      const isExportName = ts.isExportSpecifier(p) && (p.propertyName ?? p.name) !== node;
      if (!isDeclarationName && !isMemberName && !isBindingName && !isExportName) add(node);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return refs;
}

/**
 * Stelle, an der eine Referenz mitsamt dem Import wegfallen darf: Specifier einer lokalen
 * Exportliste, `export default <Identifier>`, oder der Initialisierer eines exportierten
 * `const|let|var`, dessen eigene Namen ihrerseits nur an solchen Stellen stehen. Jede andere
 * Referenz (Funktionsrumpf, Aufruf, Objektliteral, JSX) macht den Import unverzichtbar.
 */
function prunableSpan(
  sf: ts.SourceFile,
  refs: Map<string, ts.Identifier[]>,
  id: ts.Identifier,
  visited: Set<string>,
  extra: Span[],
): Span | null {
  const parent = id.parent;
  if (ts.isExportSpecifier(parent)) {
    const clause = parent.parent;
    const decl = clause.parent;
    if (
      ts.isNamedExports(clause) &&
      ts.isExportDeclaration(decl) &&
      decl.moduleSpecifier === undefined &&
      decl.parent === sf
    ) {
      const elements = clause.elements;
      return exportSpecifierSpan(sf, elements, elements.indexOf(parent));
    }
    return null;
  }
  if (
    ts.isExportAssignment(parent) &&
    parent.isExportEquals !== true &&
    parent.expression === id &&
    parent.parent === sf
  ) {
    return statementSpan(sf, parent);
  }
  const statement = enclosingExportedVariableStatement(sf, id);
  if (!statement) return null;
  for (const declaration of statement.declarationList.declarations) {
    if (!ts.isIdentifier(declaration.name)) return null;
    const name = declaration.name.text;
    if (visited.has(name)) continue;
    visited.add(name);
    for (const ref of refs.get(name) ?? []) {
      if (containsPosition(statement, ref.getStart(sf))) continue;
      const span = prunableSpan(sf, refs, ref, visited, extra);
      if (!span) return null;
      extra.push(span);
    }
  }
  return statementSpan(sf, statement);
}

function containsPosition(node: ts.Node, pos: number): boolean {
  return pos >= node.getStart() && pos < node.getEnd();
}

function enclosingExportedVariableStatement(
  sf: ts.SourceFile,
  id: ts.Identifier,
): ts.VariableStatement | null {
  for (let node: ts.Node | undefined = id.parent; node; node = node.parent) {
    if (ts.isSourceFile(node)) return null;
    if (ts.isVariableStatement(node)) {
      return node.parent === sf && hasExportModifier(node) ? node : null;
    }
  }
  return null;
}

/** Exportliste, aus der alle Specifier fallen, ganz entfernen statt `export { }` zu hinterlassen. */
function collapseEmptyExportLists(sf: ts.SourceFile, spans: Span[]): Span[] {
  const result = [...spans];
  for (const statement of sf.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier) continue;
    const clause = statement.exportClause;
    if (!clause || !ts.isNamedExports(clause) || clause.elements.length === 0) continue;
    const remaining = clause.elements.filter(
      (element) =>
        !result.some((span) => element.getStart(sf) >= span.start && element.getEnd() <= span.end),
    );
    if (remaining.length > 0) continue;
    const listSpan = statementSpan(sf, statement);
    for (let i = result.length - 1; i >= 0; i--) {
      if (result[i].start >= listSpan.start && result[i].end <= listSpan.end) result.splice(i, 1);
    }
    result.push(listSpan);
  }
  return result;
}

/**
 * Fällt der letzte Specifier einer Liste mit Abschlusskomma zusammen mit seinem Vorgänger, bleibt
 * neben dem Komma des letzten verbliebenen Namens auch das Abschlusskomma stehen (`a,\n  ,\n}`).
 * Dann fällt das Abschlusskomma mit.
 */
function withTrailingCommaSpans(sf: ts.SourceFile, spans: Span[]): Span[] {
  const covered = (node: ts.Node): boolean =>
    spans.some((span) => node.getStart(sf) >= span.start && node.getEnd() <= span.end);
  const result = [...spans];
  for (const statement of sf.statements) {
    const elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier> | undefined =
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements
        : ts.isImportDeclaration(statement) &&
            statement.importClause?.namedBindings &&
            ts.isNamedImports(statement.importClause.namedBindings)
          ? statement.importClause.namedBindings.elements
          : undefined;
    if (!elements || elements.length < 2 || !elements.hasTrailingComma) continue;
    const last = elements[elements.length - 1];
    if (!covered(last) || !covered(elements[elements.length - 2])) continue;
    if (elements.every(covered)) continue;
    const comma = sf.text.indexOf(",", last.getEnd());
    if (comma === -1 || sf.text.slice(last.getEnd(), comma).trim() !== "") continue;
    result.push({ start: last.getEnd(), end: comma + 1 });
  }
  return result;
}

/** Überlappende Spannen werden vereinigt: fallen zwei benachbarte Specifier (der letzte samt dem
 *  Komma davor, der vorletzte samt dem Komma danach), teilen sich beide das Trennkomma. Eine der
 *  beiden Spannen zu verwerfen, ließe den zweiten Namen als hängende Export-Bindung stehen. */
function applyMergedSpans(text: string, spans: Span[]): string {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  let out = text;
  for (let i = merged.length - 1; i >= 0; i--)
    out = out.slice(0, merged[i].start) + out.slice(merged[i].end);
  return out;
}

/** Altverhalten für versiegelte Bündel (repairAgnosticTree): von überlappenden Spannen gilt nur die
 *  hintere. Der Löser-Arbeitsbereich eingefrorener Datensätze bleibt damit bytegleich. */
function applySpans(text: string, spans: Span[]): string {
  const sorted = [...spans].sort((a, b) => b.start - a.start);
  let out = text;
  let lastStart = text.length + 1;
  for (const span of sorted) {
    if (span.end > lastStart) continue;
    out = out.slice(0, span.start) + out.slice(span.end);
    lastStart = span.start;
  }
  return out;
}

interface PruneResult {
  content: string;
  pruned: string[];
  missing: string[];
}

/** Ein Durchgang: entfernt die beschneidbaren Importe (samt ihrer Export-Stellen) einer Datei. */
function prunePass(
  content: string,
  rel: string,
  missing: (spec: string) => boolean,
  materialisierung: boolean,
): { content: string; pruned: string[]; missing: string[] } {
  const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, scriptKindFor(rel));
  const refs = valueReferences(sf);
  const spans: Span[] = [];
  const pruned: string[] = [];
  const unresolved: string[] = [];
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const spec = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.isTypeOnly) continue;
    if (!clause) {
      // Seiteneffekt-Import ohne Ziel: Styles werden gestubbt, alles andere bräche erst in Vite.
      if (STYLE_EXT.test(spec) || NON_MODULE_EXT.test(spec) || !missing(spec)) continue;
      spans.push(statementSpan(sf, statement));
      pruned.push(spec);
      continue;
    }
    if (NON_MODULE_EXT.test(spec) || !missing(spec)) continue;
    const names: string[] = [];
    if (clause.name) names.push(clause.name.text);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) names.push(clause.namedBindings.name.text);
      else {
        for (const element of clause.namedBindings.elements) {
          if (!element.isTypeOnly) names.push(element.name.text);
        }
      }
    }
    const referenceSpans: Span[] = [];
    let prunable = true;
    for (const name of names) {
      for (const ref of refs.get(name) ?? []) {
        if (containsPosition(statement, ref.getStart(sf))) continue;
        const span = prunableSpan(sf, refs, ref, new Set(), referenceSpans);
        if (!span) {
          prunable = false;
          break;
        }
        referenceSpans.push(span);
      }
      if (!prunable) break;
    }
    if (!prunable) {
      unresolved.push(spec);
      continue;
    }
    spans.push(statementSpan(sf, statement), ...referenceSpans);
    pruned.push(spec);
  }
  if (spans.length === 0) return { content, pruned, missing: unresolved };
  const collapsed = collapseEmptyExportLists(sf, spans);
  return {
    content: materialisierung
      ? applyMergedSpans(content, withTrailingCommaSpans(sf, collapsed))
      : applySpans(content, collapsed),
    pruned,
    missing: unresolved,
  };
}

/** Bis zum Fixpunkt: durch eine Beschneidung kann ein weiterer Import referenzlos werden. */
function pruneMissingImports(
  content: string,
  rel: string,
  missing: (spec: string) => boolean,
  materialisierung: boolean,
): PruneResult {
  const pruned: string[] = [];
  let current = content;
  let unresolved: string[] = [];
  for (let round = 0; round < 10; round++) {
    const pass = prunePass(current, rel, missing, materialisierung);
    unresolved = pass.missing;
    if (pass.pruned.length === 0) break;
    pruned.push(...pass.pruned);
    current = pass.content;
  }
  return { content: current, pruned, missing: unresolved };
}

export interface AgnosticWriteResult {
  /** Entfernte Re-Export-Zeilen (`<zieldatei> -> <spec>`). */
  prunedReExports: string[];
  /** Als leere Datei angelegte Style-Ziele. */
  stubbedStyles: string[];
  /** Entfernte Wert-/Seiteneffekt-Importe ohne Ziel (`<zieldatei> -> <spec>`). */
  prunedImports: string[];
  /** Wert-Importe auf fehlende Closure-Dateien (`<zieldatei> -> <spec>`) — Closure-Defekt. */
  missingImports: string[];
  /** Entfernte Bindungen auf Namen, die ein beschnittenes Barrel nicht mehr führt
   *  (`<zieldatei> -> <spec>#<name>`). */
  prunedBindings: string[];
}

/**
 * Agnostische Closure-Dateien verbatim ins Scaffold schreiben. Die Closure ist seit
 * DISCOVERY_VERSION 0.5.0 namensgenau: ein mitgeliefertes Barrel kann Namen re-exportieren, deren
 * Zieldatei nicht in der Closure liegt. Vite bräche daran die Collection ab ("Failed to resolve
 * import"), obwohl kein einziger Test den Namen braucht. Deshalb:
 *  (a) Re-Exporte ohne Ziel entfernen, (b) fehlende Style-Importe als leere Datei stubben,
 *  (c) Wert-Importe ohne Ziel entfernen, solange alle ihre Bindungen nur in Exportlisten,
 *      `export default <Name>` oder exportierten Konstanten hängen, die selbst nur dort hängen,
 *  (d) alle übrigen Wert-Importe ohne Ziel melden — echter Closure-Defekt, Sache des Aufrufers.
 */
const SCAFFOLD_OWNED_FILES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "vite.config.ts",
]);

export function writeAgnostic(ctx: BundleContext, logger?: Logger): AgnosticWriteResult {
  const result: AgnosticWriteResult = {
    prunedReExports: [],
    stubbedStyles: [],
    prunedImports: [],
    missingImports: [],
    prunedBindings: [],
  };
  const written = new Map<string, { original: string; content: string }>();
  for (const f of ctx.agnosticFiles) {
    const t = ctx.srcToTarget(f.rel);
    // Eine mitgelieferte Repo-Wurzeldatei (z. B. package.json mit `preinstall: only-allow pnpm`)
    // überschriebe die Scaffold-Konfiguration; Imports darauf lösen gegen die Scaffold-Datei auf.
    if (SCAFFOLD_OWNED_FILES.has(t.replaceAll("\\", "/"))) {
      logger?.log(
        `  Closure-Datei ${t} nicht übernommen (Scaffold-Konfiguration bleibt maßgeblich).`,
      );
      continue;
    }
    const original = ctx.rewriteImports(f.content, t);
    const content = pruneAgnosticContent(ctx, t, original, result, logger, true);
    writeFileRel(ctx.scaffold, t, content);
    written.set(t.replaceAll("\\", "/"), { original, content });
  }
  for (const [t, content] of pruneDanglingBarrelBindings(ctx, written, result, logger))
    writeFileRel(ctx.scaffold, t, content);
  return result;
}

function missingFirstParty(ctx: BundleContext, fromTarget: string): (spec: string) => boolean {
  return (spec: string): boolean =>
    ctx.resolveSourceBase(spec, fromTarget) !== null &&
    ctx.resolveTargetRel(spec, fromTarget) === null;
}

function packageNameOf(spec: string): string | null {
  if (!/^(@[\w.-]+\/)?[A-Za-z0-9][\w.-]*(\/|$)/.test(spec)) return null;
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * Re-Export aus einem Paket, das weder thirdparty.json noch die Scaffold-package.json kennt
 * (typisch: Workspace-Geschwisterpaket mit `workspace:*`, das der Extraktor nicht pinnt). Das
 * Paket ist im Ziel nie installiert, der Re-Export bräche Typecheck (TS2307) und Collection.
 * Nur für Re-Exporte: ein Import mit eigener Nutzung bleibt stehen und ist Sache des Gates.
 */
function unprovisionedPackage(ctx: BundleContext, fromTarget: string): (spec: string) => boolean {
  if (ctx.thirdParty === null) return () => false;
  const known = new Set([
    ...ctx.thirdParty.map((dep) => dep.name),
    ...Object.keys(scaffoldDependencies(ctx.scaffold)),
  ]);
  return (spec: string): boolean => {
    if (spec.startsWith("node:") || spec.startsWith("src/") || NON_MODULE_EXT.test(spec))
      return false;
    if (ctx.resolveSourceBase(spec, fromTarget) !== null) return false;
    const name = packageNameOf(spec);
    if (name === null || builtinModules.includes(name)) return false;
    return !known.has(name) && !known.has(`@types/${name.replace(/^@/, "").replace("/", "__")}`);
  };
}

const TS_MODULE_EXT = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

/** Exportnamen eines agnostischen Moduls; null, sobald die Menge nicht sicher bestimmbar ist
 *  (`export *` auf ein Ziel außerhalb der agnostischen Dateien, CommonJS, `export =`). */
function providedExports(
  ctx: BundleContext,
  files: ReadonlyMap<string, { content: string }>,
  target: string,
  seen: Set<string>,
): Set<string> | null {
  const file = files.get(target);
  if (!file || !TS_MODULE_EXT.test(target) || target.endsWith(".d.ts")) return null;
  if (seen.has(target)) return null;
  seen.add(target);
  if (/\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(file.content)) return null;
  const sf = ts.createSourceFile(
    target,
    file.content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(target),
  );
  const names = new Set<string>();
  for (const statement of sf.statements) {
    if (ts.isExportAssignment(statement)) {
      if (statement.isExportEquals) return null;
      names.add("default");
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) names.add(element.name.text);
      } else if (clause) {
        names.add(clause.name.text);
      } else {
        const spec = statement.moduleSpecifier;
        if (!spec || !ts.isStringLiteral(spec)) return null;
        const inner = ctx.resolveTargetRel(spec.text, target);
        const nested = inner === null ? null : providedExports(ctx, files, inner, seen);
        if (nested === null) return null;
        for (const name of nested) if (name !== "default") names.add(name);
      }
      continue;
    }
    if (ts.isImportEqualsDeclaration(statement) && hasExportModifier(statement)) return null;
    if (!ts.canHaveModifiers(statement) || !hasExportModifier(statement)) continue;
    const isDefault =
      (ts.getCombinedModifierFlags(statement as ts.Declaration) & ts.ModifierFlags.Default) !== 0;
    if (isDefault) {
      names.add("default");
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      const collect = (name: ts.BindingName): void => {
        if (ts.isIdentifier(name)) names.add(name.text);
        else for (const el of name.elements) if (!ts.isOmittedExpression(el)) collect(el.name);
      };
      for (const declaration of statement.declarationList.declarations) collect(declaration.name);
    } else if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement) ||
      ts.isModuleDeclaration(statement)
    ) {
      if (statement.name && ts.isIdentifier(statement.name)) names.add(statement.name.text);
      else return null;
    }
  }
  return names;
}

function listElementSpan(sf: ts.SourceFile, elements: readonly ts.Node[], index: number): Span {
  const element = elements[index];
  if (index < elements.length - 1)
    return { start: element.getStart(sf), end: elements[index + 1].getStart(sf) };
  if (index > 0) return { start: elements[index - 1].getEnd(), end: element.getEnd() };
  return { start: element.getStart(sf), end: element.getEnd() };
}

/** Ein Durchgang über eine Datei: benannte Import-/Re-Export-Bindungen entfernen, deren Name das
 *  Zielmodul sicher nicht (mehr) exportiert. Ein Import fällt nur, wenn jede Referenz an einer
 *  beschneidbaren Stelle steht (prunableSpan); sonst bleibt er für das Typecheck-Gate stehen. */
function pruneDanglingPass(
  content: string,
  rel: string,
  lacks: (spec: string, name: string) => boolean,
): { content: string; pruned: string[] } {
  const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, scriptKindFor(rel));
  const refs = valueReferences(sf);
  const spans: Span[] = [];
  const pruned: string[] = [];
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const specNode = statement.moduleSpecifier;
    if (!specNode || !ts.isStringLiteral(specNode)) continue;
    const spec = specNode.text;
    const elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[] | undefined =
      ts.isImportDeclaration(statement)
        ? statement.importClause?.namedBindings &&
          ts.isNamedImports(statement.importClause.namedBindings)
          ? statement.importClause.namedBindings.elements
          : undefined
        : statement.exportClause && ts.isNamedExports(statement.exportClause)
          ? statement.exportClause.elements
          : undefined;
    if (!elements?.length) continue;
    const removed: number[] = [];
    const referenceSpans: Span[] = [];
    elements.forEach((element, index) => {
      const imported = (element.propertyName ?? element.name).text;
      if (imported === "default" || !lacks(spec, imported)) return;
      const own: Span[] = [];
      if (ts.isImportSpecifier(element)) {
        for (const ref of refs.get(element.name.text) ?? []) {
          if (containsPosition(statement, ref.getStart(sf))) continue;
          const span = prunableSpan(sf, refs, ref, new Set(), own);
          if (!span) return;
          own.push(span);
        }
      }
      removed.push(index);
      referenceSpans.push(...own);
      pruned.push(`${spec}#${imported}`);
    });
    if (removed.length === 0) continue;
    const keepsOther = ts.isImportDeclaration(statement) && statement.importClause?.name;
    if (removed.length === elements.length && !keepsOther) spans.push(statementSpan(sf, statement));
    else for (const index of removed) spans.push(listElementSpan(sf, elements, index));
    spans.push(...referenceSpans);
  }
  if (spans.length === 0) return { content, pruned };
  return {
    content: applyMergedSpans(
      content,
      withTrailingCommaSpans(sf, collapseEmptyExportLists(sf, spans)),
    ),
    pruned,
  };
}

/**
 * Barrel-Konsistenz: Barrel- und Import-Prune kürzen ein Barrel um Namen ohne Closure-Ziel. Eine
 * andere agnostische Datei, die genau diese Namen aus dem Barrel bezieht (meist ein übergeordnetes
 * Barrel), behielte sonst eine Bindung ohne Export (TS2305/TS2724). Geprüft werden nur Ziele, die
 * die Beschneidung tatsächlich verändert hat; bis zum Fixpunkt, weil ein gekürztes Barrel
 * seinerseits Namen verliert.
 */
function pruneDanglingBarrelBindings(
  ctx: BundleContext,
  written: Map<string, { original: string; content: string }>,
  result: AgnosticWriteResult,
  logger?: Logger,
): Map<string, string> {
  const changed = new Map<string, string>();
  for (let round = 0; round < 10; round++) {
    const cut = new Set(
      [...written].filter(([, file]) => file.content !== file.original).map(([t]) => t),
    );
    if (cut.size === 0) break;
    let progressed = false;
    for (const [t, file] of written) {
      if (!TS_MODULE_EXT.test(t)) continue;
      const lacks = (spec: string, name: string): boolean => {
        const target = ctx.resolveTargetRel(spec, t)?.replaceAll("\\", "/") ?? null;
        if (target === null || target === t || !cut.has(target)) return false;
        const provided = providedExports(ctx, written, target, new Set());
        return provided !== null && !provided.has(name);
      };
      const pass = pruneDanglingPass(file.content, t, lacks);
      if (pass.pruned.length === 0 || pass.content === file.content) continue;
      file.content = pass.content;
      changed.set(t, pass.content);
      progressed = true;
      for (const entry of pass.pruned) {
        result.prunedBindings.push(`${t} -> ${entry}`);
        logger?.log(`  Barrel-Konsistenz: ${t} -> ${entry}`);
      }
    }
    if (!progressed) break;
  }
  return changed;
}

function pruneAgnosticContent(
  ctx: BundleContext,
  t: string,
  input: string,
  result: AgnosticWriteResult,
  logger?: Logger,
  materialisierung = false,
): string {
  const missing = missingFirstParty(ctx, t);
  const unprovisioned = materialisierung ? unprovisionedPackage(ctx, t) : () => false;
  const reExport = materialisierung ? RE_EXPORT_FROM_WITH_TYPE_STAR : RE_EXPORT_FROM;
  let content = input.replace(reExport, (full, _q, spec: string) => {
    if (!missing(spec) && !unprovisioned(spec)) return full;
    result.prunedReExports.push(`${t} -> ${spec}`);
    logger?.log(`  Barrel-Prune: ${t} -> ${spec}`);
    return "";
  });

  for (const match of content.matchAll(SIDE_EFFECT_IMPORT)) {
    const spec = match[2];
    if (!STYLE_EXT.test(spec) || !missing(spec)) continue;
    const stubRel = path.posix.normalize(path.posix.join(path.posix.dirname(t), spec));
    if (result.stubbedStyles.includes(stubRel)) continue;
    writeFileRel(ctx.scaffold, stubRel, "");
    result.stubbedStyles.push(stubRel);
    logger?.log(`  Style-Stub: ${t} -> ${spec}`);
  }

  const prune = pruneMissingImports(content, t, missing, materialisierung);
  content = prune.content;
  for (const spec of prune.pruned) {
    result.prunedImports.push(`${t} -> ${spec}`);
    logger?.log(`  Import-Prune: ${t} -> ${spec}`);
  }
  for (const spec of prune.missing) result.missingImports.push(`${t} -> ${spec}`);
  return content;
}

interface ShimBindings {
  defaultImport: boolean;
  values: Set<string>;
  types: Set<string>;
}

function collectMissingBindings(
  ctx: BundleContext,
  t: string,
  content: string,
  shims: Map<string, ShimBindings>,
): void {
  const missing = missingFirstParty(ctx, t);
  const sf = ts.createSourceFile(t, content, ts.ScriptTarget.Latest, true, scriptKindFor(t));
  const entryFor = (spec: string): ShimBindings | null => {
    if (STYLE_EXT.test(spec) || NON_MODULE_EXT.test(spec) || !missing(spec)) return null;
    const base = ctx.resolveSourceBase(spec, t)!.replace(/\.([mc]?[jt]sx?)$/, "");
    const entry = shims.get(base) ?? { defaultImport: false, values: new Set(), types: new Set() };
    shims.set(base, entry);
    return entry;
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const entry = entryFor(node.arguments[0].text);
      if (entry) {
        entry.defaultImport = true;
        const access = node.parent;
        const call = access?.parent;
        const callback =
          access &&
          ts.isPropertyAccessExpression(access) &&
          access.name.text === "then" &&
          call &&
          ts.isCallExpression(call)
            ? call.arguments[0]
            : undefined;
        const parameter =
          callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
            ? callback.parameters[0]
            : undefined;
        if (parameter && ts.isObjectBindingPattern(parameter.name)) {
          for (const element of parameter.name.elements) {
            const key = element.propertyName ?? element.name;
            if (ts.isIdentifier(key) && key.text !== "default") entry.values.add(key.text);
          }
        }
        // `.then((m) => m.VLayerCog)`: gelesene Namen des Modulobjekts (sonst TS2339 auf dem Shim).
        if (parameter && ts.isIdentifier(parameter.name) && callback) {
          const moduleName = parameter.name.text;
          const reads = (inner: ts.Node): void => {
            if (
              ts.isPropertyAccessExpression(inner) &&
              ts.isIdentifier(inner.expression) &&
              inner.expression.text === moduleName &&
              inner.name.text !== "default"
            )
              entry.values.add(inner.name.text);
            ts.forEachChild(inner, reads);
          };
          reads((callback as ts.ArrowFunction | ts.FunctionExpression).body);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (!specifier || !ts.isStringLiteral(specifier)) continue;
    const entry = entryFor(specifier.text);
    if (!entry) continue;
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (!clause) continue;
      if (clause.name) entry.defaultImport = true;
      const bindings = clause.namedBindings;
      if (!bindings || ts.isNamespaceImport(bindings)) continue;
      for (const element of bindings.elements) {
        const name = (element.propertyName ?? element.name).text;
        if (name === "default") entry.defaultImport = true;
        else if (clause.isTypeOnly || element.isTypeOnly) entry.types.add(name);
        else entry.values.add(name);
      }
      continue;
    }
    const clause = statement.exportClause;
    if (!clause || !ts.isNamedExports(clause)) continue;
    for (const element of clause.elements) {
      const name = (element.propertyName ?? element.name).text;
      if (name === "default") entry.defaultImport = true;
      else if (statement.isTypeOnly || element.isTypeOnly) entry.types.add(name);
      else entry.values.add(name);
    }
  }
}

/** Komponentenname (PascalCase mit Kleinbuchstaben, keine KONSTANTE). */
const COMPONENT_NAME = /^[A-Z](?=[A-Za-z0-9]*[a-z])[A-Za-z0-9]*$/;

/** Shim-Wert: im React-Ziel ist eine fehlende Komponente eine leere Funktionskomponente.
 *  `React.lazy` und `createElement` verlangen eine Funktion, `undefined` wirft beim Rendern;
 *  Vue rendert eine fehlende asynchrone Komponente dagegen leer. Der Funktionstyp (statt `any`)
 *  hält `ComponentProps<typeof X>` bei `any` statt `unknown`. */
function shimConst(name: string, targetFw: string): string {
  return targetFw === "react" && COMPONENT_NAME.test(name)
    ? `export const ${name} = (_props: any): null => null;`
    : `export const ${name}: any = undefined;`;
}

function shimModule(bindings: ShimBindings, targetFw: string): string {
  const lines: string[] = [];
  for (const name of [...bindings.values].sort()) {
    lines.push(shimConst(name, targetFw), `export type ${name} = any;`);
  }
  for (const name of [...bindings.types].sort()) {
    if (!bindings.values.has(name)) lines.push(`export type ${name} = any;`);
  }
  if (bindings.defaultImport) lines.push("const shim: any = undefined;", "export default shim;");
  if (lines.length === 0) lines.push("export {};");
  return lines.join("\n") + "\n";
}

export interface AgnosticRepairResult extends AgnosticWriteResult {
  shimmedModules: string[];
  shimmedReExports: string[];
}

const COMPONENT_RE_EXPORT = /^[ \t]*export\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+\.vue)\2[^\n]*$/gm;

/** Je Zielmodul die Namen, die die Closure über das Modulobjekt eines dynamischen Imports liest
 *  (`import('./x').then((m) => m.X)`). */
function dynamicImportReads(ctx: BundleContext): Map<string, Set<string>> {
  const reads = new Map<string, Set<string>>();
  for (const f of ctx.closureBundle) {
    if (!f.content.includes("import(")) continue;
    const t = ctx.srcToTarget(f.rel);
    const content = ctx.rewriteImports(f.content, t);
    const sf = ts.createSourceFile(t, content, ts.ScriptTarget.Latest, true, scriptKindFor(t));
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        ts.isStringLiteral(node.arguments[0] ?? node)
      ) {
        const target = ctx.resolveTargetRel((node.arguments[0] as ts.StringLiteral).text, t);
        const access = node.parent;
        const call = access?.parent;
        const callback =
          target &&
          access &&
          ts.isPropertyAccessExpression(access) &&
          access.name.text === "then" &&
          call &&
          ts.isCallExpression(call)
            ? call.arguments[0]
            : undefined;
        if (
          callback &&
          (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
          callback.parameters[0] &&
          ts.isIdentifier(callback.parameters[0].name)
        ) {
          const moduleName = callback.parameters[0].name.text;
          const names = reads.get(target!) ?? new Set<string>();
          reads.set(target!, names);
          const collect = (inner: ts.Node): void => {
            if (
              ts.isPropertyAccessExpression(inner) &&
              ts.isIdentifier(inner.expression) &&
              inner.expression.text === moduleName
            )
              names.add(inner.name.text);
            ts.forEachChild(inner, collect);
          };
          collect(callback.body);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return reads;
}

/**
 * Im React-Ziel: Re-Exporte nicht migrierter Vue-Komponenten (Quelltext der Closure, `export { default as X } from
 * './X.vue'`), die der Prune aus einem festen Barrel gestrichen hat. Das Barrel verliert damit den
 * Namen, den die Quelle über das Modulobjekt liest (`import('./x').then((m) => m.X)`); der Name
 * kommt als leere Komponente zurück, wie ein Modul-Shim. Nur Namen, die das Barrel nicht mehr
 * exportiert und die die Closure über einen dynamischen Import dieses Barrels liest; ein statisch
 * importierter Name bleibt gestrichen (TS2305 statt einer stillen Leerkomponente).
 */
function prunedComponentReExports(
  ctx: BundleContext,
  t: string,
  original: string,
  content: string,
  dynamicReads: Map<string, Set<string>>,
): string[] {
  if (ctx.targetFw !== "react") return [];
  const read = dynamicReads.get(t);
  if (!read?.size) return [];
  const missing = missingFirstParty(ctx, t);
  const exported = barrelExportNames(t, content);
  const names: string[] = [];
  for (const match of original.matchAll(COMPONENT_RE_EXPORT)) {
    if (!missing(match[3])) continue;
    for (const element of match[1].split(",")) {
      const alias = /^\s*default\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(element);
      if (alias && read.has(alias[1]) && !exported.has(alias[1])) names.push(alias[1]);
    }
  }
  return [...new Set(names)];
}

function barrelExportNames(t: string, content: string): Set<string> {
  const sf = ts.createSourceFile(t, content, ts.ScriptTarget.Latest, true, scriptKindFor(t));
  const names = new Set<string>();
  const exportedModifier = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
  for (const statement of sf.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause) {
      if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) names.add(element.name.text);
      else names.add(statement.exportClause.name.text);
    } else if (ts.isVariableStatement(statement) && exportedModifier(statement)) {
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) &&
      statement.name &&
      exportedModifier(statement)
    )
      names.add(statement.name.text);
  }
  return names;
}

export function repairAgnosticTree(ctx: BundleContext, logger?: Logger): AgnosticRepairResult {
  const result: AgnosticRepairResult = {
    prunedReExports: [],
    stubbedStyles: [],
    prunedImports: [],
    missingImports: [],
    prunedBindings: [],
    shimmedModules: [],
    shimmedReExports: [],
  };
  const shims = new Map<string, ShimBindings>();
  const dynamicReads = dynamicImportReads(ctx);
  for (const f of ctx.closureBundle) {
    const t = ctx.srcToTarget(f.rel);
    const agnostic = ctx.agnosticFiles.includes(f);
    const onDisk = resolveInScaffold(ctx.scaffold, t);
    let content =
      agnostic && onDisk && fs.existsSync(onDisk)
        ? fs.readFileSync(onDisk, "utf8")
        : ctx.rewriteImports(f.content, t);
    if (agnostic) {
      const before = content;
      content = pruneAgnosticContent(ctx, t, content, result, logger);
      const restored = prunedComponentReExports(ctx, t, f.content, content, dynamicReads);
      if (restored.length) {
        content =
          content.replace(/\n*$/, "\n") +
          restored.map((name) => `${shimConst(name, ctx.targetFw)}\n`).join("");
        for (const name of restored) result.shimmedReExports.push(`${t} -> ${name}`);
        logger?.log(`  Komponenten-Shim: ${t} -> ${restored.join(", ")}`);
      }
      if (content !== before || !onDisk || !fs.existsSync(onDisk)) {
        writeFileRel(ctx.scaffold, t, content);
      }
    }
    collectMissingBindings(ctx, t, content, shims);
  }
  for (const [base, bindings] of [...shims].sort(([a], [b]) => a.localeCompare(b))) {
    const rel = `${base}.ts`;
    const onDisk = resolveInScaffold(ctx.scaffold, rel);
    if (!onDisk || fs.existsSync(onDisk)) continue;
    writeFileRel(ctx.scaffold, rel, shimModule(bindings, ctx.targetFw));
    result.shimmedModules.push(rel);
    logger?.log(`  Modul-Shim: ${rel}`);
  }
  return result;
}

export function applyNoCheckFiles(ctx: BundleContext): string[] {
  const listed = (ctx.meta as { scaffoldRepair?: { noCheckFiles?: unknown } } | undefined)
    ?.scaffoldRepair?.noCheckFiles;
  if (listed === undefined) return [];
  if (!Array.isArray(listed) || !listed.every((entry) => typeof entry === "string")) {
    throw new Error("meta.scaffoldRepair.noCheckFiles muss eine Liste von Pfaden sein");
  }
  const editable = new Set(ctx.coupledFiles.map((f) => ctx.srcToTarget(f.rel)));
  const applied: string[] = [];
  for (const rel of [...listed].sort()) {
    if (!/\.[cm]?tsx?$/.test(rel)) throw new Error(`noCheckFiles: keine TypeScript-Datei: ${rel}`);
    if (editable.has(rel)) throw new Error(`noCheckFiles: Datei ist vom Modell editierbar: ${rel}`);
    const onDisk = resolveInScaffold(ctx.scaffold, rel);
    if (!onDisk || !fs.existsSync(onDisk)) throw new Error(`noCheckFiles: Datei fehlt: ${rel}`);
    const content = fs.readFileSync(onDisk, "utf8");
    if (content.startsWith("// @ts-nocheck\n")) continue;
    fs.writeFileSync(onDisk, `// @ts-nocheck\n${content}`);
    applied.push(rel);
  }
  return applied;
}

export function writeStubTree(ctx: BundleContext): void {
  for (const f of ctx.coupledFiles)
    writeFileRel(ctx.scaffold, ctx.srcToTarget(f.rel), neutralStub(ctx, f.rel, f.content));
}

export function cleanScaffold(scaffold: string): void {
  fs.rmSync(path.join(scaffold, "tests/scaffold.test.ts"), { force: true });
  fs.rmSync(path.join(scaffold, "src/main.ts"), { force: true });
}
