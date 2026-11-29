import { Project, SourceFile, ts } from "ts-morph";
import { parse as parseSfc } from "@vue/compiler-sfc";
import * as fs from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { encode } from "gpt-tokenizer";
import type { Framework } from "./types.js";
import { retainTrackedSources, trackedFilesIfGit } from "./tracked-files.js";
import {
  isInside,
  readJsonOrNull as readJsonFile,
  resolveInside,
} from "../../experiment-core/src/fs.js";

const EXCLUDE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".output",
  "coverage",
  ".git",
  "public",
  "storybook-static",
]);
const CODE_EXT = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;

export const SFC_SUFFIX = ".__sfc.ts";

export interface RepoModel {
  root: string;
  project: Project;
  framework: Framework;
  /** Original-.vue-Pfad -> virtuelle TS-Quelldatei (Script-Block) */
  vueVirtual: Map<string, SourceFile>;
  /** Pfad der virtuellen Datei -> Original-.vue-Pfad */
  virtualToVue: Map<string, string>;
  /** Original-.vue-Pfad -> kompletter SFC-Inhalt */
  vueContent: Map<string, string>;
  aliases: { prefix: string; target: string }[];
  /** Nur für Testdateien gültige Aliase (Jest-`moduleNameMapper`), sie gehen `aliases` vor. */
  testAliases: { prefix: string; target: string }[];
  /** `aliases`/`testAliases`, absteigend nach Präfixlänge — die Reihenfolge, die
   *  resolveSpecifier braucht. Bewusst separate Felder: `aliases`/`testAliases` bleiben in
   *  Deklarationsreihenfolge, weil sie so in die Discovery-Metadaten gehen. */
  aliasesByPrefixLength: { prefix: string; target: string }[];
  testAliasesByPrefixLength: { prefix: string; target: string }[];
  /** Memo für resolveSpecifier, Key `${fromFile}|${spec}`. Nach dem Laden ist das Projekt
   *  read-only; Mutationen (addRepoFiles, retainTrackedSources, thirdparty-api) leeren ihn. */
  resolveCache: Map<string, SourceFile | undefined>;
}

function walk(dir: string, acc: string[]) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!EXCLUDE_DIRS.has(e.name) && !e.name.startsWith(".")) walk(path.join(dir, e.name), acc);
    } else if (e.isFile()) {
      acc.push(path.join(dir, e.name));
    }
  }
}

function hasNodeModulesSegment(p: string): boolean {
  return p.split(/[\\/]/).includes("node_modules");
}

/** Alle Pfad-Aliase des Repos aus tsconfig/jsconfig. Kandidaten sind ALLE Root-Configs
 *  (tsconfig*.json/jsconfig*.json, z. B. tsconfig.web.json/tsconfig.node.json bei
 *  Electron-Layouts) plus die per `references` verwiesenen Configs (eine Ebene; deckt
 *  solution-style Roots wie DeadWaveWave/opencove und Monorepo-Referenzen ab). Geparst wird
 *  mit der TypeScript-API selbst, damit `extends` vollständig aufgelöst wird — rekursiv und
 *  auch Package-Extends aus node_modules (z. B. @electron-toolkit/tsconfig; nicht installiert
 *  -> Diagnostic wird ignoriert, die lokalen `paths` bleiben erhalten). vite.config/vitest.config
 *  ergänzen nur statisch als Objektliteral lesbare `resolve.alias`-Einträge (readViteAliases);
 *  die tsconfig bleibt die vorrangige Alias-Quelle (der Typecheck des Quellrepos muss sie
 *  kennen), electron.vite.config und vue.config.js bleiben ungelesen. */
/** Existiert das Alias-Ziel auf der Platte? Templates werden bis zum ersten `*` geprüft; ohne
 * `*` gilt dieselbe Endungsauflösung wie beim Auflösen eines Specifiers ("@utils" -> utils/index.ts). */
function aliasTargetExists(base: string, target: string): boolean {
  const star = target.indexOf("*");
  if (star >= 0) return fs.existsSync(path.resolve(base, target.slice(0, star)));
  return resolutionCandidates(path.resolve(base, target)).some((cand) => fs.existsSync(cand));
}

function readAliases(root: string): { prefix: string; target: string }[] {
  const candidates = new Set<string>();
  // Paketverzeichnis zuerst, dann aufwärts bis zum Repo-Root: bei Monorepo-Paketen steht die
  // maßgebliche `paths`-Deklaration oft nur in der Root-tsconfig ("@/*": ["packages/*/src"]).
  for (const dir of ancestorsUntilGit(root)) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      if (/^(tsconfig|jsconfig)[^/\\]*\.json$/.test(name)) candidates.add(path.join(dir, name));
    }
  }
  for (const p of [...candidates]) {
    const cfg = ts.readConfigFile(p, ts.sys.readFile);
    for (const ref of cfg.config?.references ?? []) {
      if (typeof ref?.path !== "string") continue;
      let rp = path.resolve(path.dirname(p), ref.path);
      if (fs.existsSync(rp) && fs.statSync(rp).isDirectory()) rp = path.join(rp, "tsconfig.json");
      if (fs.existsSync(rp)) candidates.add(rp);
    }
  }

  const host: ts.ParseConfigFileHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    // include/files-Auflösung wird nicht gebraucht (nur compilerOptions) — spart den Repo-Walk
    readDirectory: () => [],
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    getCurrentDirectory: () => root,
    onUnRecoverableConfigFileDiagnostic: () => {},
  };

  const aliases: { prefix: string; target: string }[] = [];
  const seen = new Set<string>();
  const add = (prefix: string, target: string) => {
    const key = `${prefix}\0${target}`;
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push({ prefix, target });
  };
  for (const p of candidates) {
    let opts: ts.CompilerOptions | undefined;
    try {
      opts = ts.getParsedCommandLineOfConfigFile(p, {}, host)?.options;
    } catch {
      /* defekte Config -> überspringen */
    }
    if (!opts) continue;
    // `paths` sind relativ zu baseUrl (falls gesetzt), sonst zur deklarierenden Config
    // (pathsBasePath); beide liefert die TS-API bereits absolut.
    const base = opts.baseUrl ?? (opts.pathsBasePath as string | undefined) ?? path.dirname(p);
    for (const [key, targets] of Object.entries(opts.paths ?? {})) {
      if (!targets?.length) continue;
      // Ziele mit `*` in der Mitte ("packages/*/src") bleiben als Template stehen und werden
      // erst in resolveSpecifier eingesetzt; nur ein abschließendes `*` wird gekürzt.
      const target = targets[0].endsWith("*") ? targets[0].slice(0, -1) : targets[0];
      const resolvedTarget = path.resolve(base, target);
      // Typ-Shims ("react": ["node_modules/@types/react-18"]) sind keine First-Party-Aliase:
      // als Alias gälte das Paket als lokal und damit als unauflösbar statt als Third-Party.
      if (hasNodeModulesSegment(resolvedTarget)) continue;
      // Neben-Configs (z. B. tsconfig.docgen.json) deklarieren Pfade auf Verzeichnisse, die im
      // Repo fehlen. Ohne Existenzprüfung gälte ein echtes npm-Paket dieses Namens als lokal
      // und damit als unauflösbar statt als Third-Party.
      if (!aliasTargetExists(base, targets[0])) continue;
      add(key.replace(/\*$/, ""), resolvedTarget);
    }
    // explizites baseUrl erlaubt bare Imports relativ dazu ("components/App")
    if (opts.baseUrl) add("", opts.baseUrl + "/");
  }
  // Vite-/Vitest-Aliase ergänzen nur Präfixe, die keine tsconfig/jsconfig deklariert.
  const declaredPrefixes = new Set(aliases.map((a) => a.prefix));
  for (const alias of readViteAliases(root)) {
    if (declaredPrefixes.has(alias.prefix)) continue;
    declaredPrefixes.add(alias.prefix);
    add(alias.prefix, alias.target);
  }
  // verbreitete Vite-Konvention, falls nicht in tsconfig deklariert
  if (!aliases.some((a) => a.prefix === "@/") && fs.existsSync(path.join(root, "src"))) {
    add("@/", path.join(root, "src") + "/");
  }
  // Nuxt/Jest-Konvention; explizite tsconfig-Pfade behalten durch `seen` Vorrang.
  if (!aliases.some((a) => a.prefix === "~/") && fs.existsSync(path.join(root, "src"))) {
    add("~/", path.join(root, "src") + "/");
  }
  return aliases;
}

/** baseUrl-Verzeichnisse des Repos (tsconfig/jsconfig), relativ zu `root`; nur solche innerhalb. */
export function readBaseUrls(root: string): string[] {
  const rels = readAliases(root)
    .filter((a) => a.prefix === "")
    .map((a) => path.relative(root, a.target).split(path.sep).join("/"))
    .filter((rel) => !rel.startsWith("..") && !path.isAbsolute(rel));
  return [...new Set(rels)];
}

/**
 * Präfix-Aliase für bare Importe über `baseUrl` ("Apps/Order/x" -> "src/Apps"). Die Discovery
 * löst sie über ein leeres Präfix auf, das nicht ins Bündel wandert; Vite/tsc im Scaffold
 * kennten die Importe sonst nicht (TS2307). Abgeleitet aus den ersten Verzeichnissegmenten der
 * Bündeldateien unter baseUrl; Segmente, die ein Paket, Node-Builtin oder vorhandenes Präfix
 * verdecken könnten, bleiben aus.
 */
export function baseUrlSegmentAliases(
  baseUrls: readonly string[],
  files: readonly string[],
  reserved: { prefixes: readonly string[]; packages: readonly string[] },
): { prefix: string; target: string }[] {
  const blocked = new Set([
    ...reserved.packages,
    ...builtinModules,
    "vue",
    "react",
    "react-dom",
    "node_modules",
  ]);
  const taken = new Set(reserved.prefixes);
  const out: { prefix: string; target: string }[] = [];
  for (const baseUrl of baseUrls) {
    const base = baseUrl.replace(/\/+$/, "");
    for (const file of [...files].sort()) {
      const rel = file.split(path.sep).join("/");
      const inner =
        base === "" || base === "."
          ? rel
          : rel.startsWith(base + "/")
            ? rel.slice(base.length + 1)
            : null;
      if (inner === null) continue;
      const parts = inner.split("/");
      if (parts.length < 2) continue;
      const segment = parts[0];
      if (!/^[A-Za-z_$][\w$.-]*$/.test(segment) || blocked.has(segment)) continue;
      const prefix = `${segment}/`;
      if (taken.has(prefix)) continue;
      taken.add(prefix);
      out.push({ prefix, target: base === "" || base === "." ? segment : `${base}/${segment}` });
    }
  }
  return out;
}

const JEST_CONFIG_FILES = [
  "jest.config.js",
  "jest.config.cjs",
  "jest.config.mjs",
  "jest.config.ts",
  "jest.config.json",
];

function jsonModuleNameMapper(config: any): Record<string, string> | undefined {
  const mapper = config?.moduleNameMapper;
  if (!mapper || typeof mapper !== "object" || Array.isArray(mapper)) return undefined;
  const entries: Record<string, string> = {};
  for (const [pattern, value] of Object.entries(mapper)) {
    if (typeof value === "string") entries[pattern] = value;
  }
  return entries;
}

/** `moduleNameMapper` aus einer JS/TS-Config, rein per AST. Nur ein direkt auffindbares
 *  Objektliteral mit String-Literal-Keys und -Values zählt; Spreads, berechnete Keys,
 *  Variablenreferenzen und Funktionsaufrufe bleiben unberücksichtigt. */
function staticModuleNameMapper(file: string): Record<string, string> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const entries: Record<string, string> = {};
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
      node.name.text === "moduleNameMapper" &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      found = true;
      for (const property of node.initializer.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        if (!ts.isStringLiteralLike(property.name)) continue;
        if (!ts.isStringLiteralLike(property.initializer)) continue;
        entries[property.name.text] = property.initializer.text;
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found ? entries : undefined;
}

const VITE_CONFIG_FILES = ["vite", "vitest"].flatMap((base) =>
  ["js", "ts", "mjs", "mts", "cjs", "cts"].map((ext) => `${base}.config.${ext}`),
);

/** Statisch auswertbarer Pfadausdruck einer Vite-Config -> absoluter Pfad oder undefined.
 *  Zulässig: String-Literal (relativ zur Config), `path.resolve|join(__dirname, 'x', …)`
 *  bzw. ohne `__dirname`, `fileURLToPath(new URL('./x', import.meta.url))` und
 *  `` `${__dirname}/x` ``. */
function staticConfigPath(node: ts.Expression, dir: string): string | undefined {
  const isDirname = (expression: ts.Expression): boolean =>
    (ts.isIdentifier(expression) && expression.text === "__dirname") ||
    expression.getText() === "import.meta.dirname" ||
    expression.getText() === "process.cwd()";
  if (ts.isStringLiteralLike(node)) return path.resolve(dir, node.text);
  if (ts.isTemplateExpression(node)) {
    if (node.head.text !== "" || node.templateSpans.length !== 1) return undefined;
    const [span] = node.templateSpans;
    if (!isDirname(span.expression)) return undefined;
    return path.resolve(dir, `.${span.literal.text}`);
  }
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression.getText().split(".").pop();
  if (callee === "fileURLToPath") {
    const url = node.arguments[0];
    if (!url || !ts.isNewExpression(url) || url.expression.getText() !== "URL") return undefined;
    const [relative, base] = url.arguments ?? [];
    if (!relative || !ts.isStringLiteralLike(relative) || base?.getText() !== "import.meta.url")
      return undefined;
    return path.resolve(dir, relative.text);
  }
  if (callee !== "resolve" && callee !== "join") return undefined;
  const parts: string[] = [];
  for (const [index, argument] of node.arguments.entries()) {
    if (index === 0 && isDirname(argument)) continue;
    if (!ts.isStringLiteralLike(argument)) return undefined;
    parts.push(argument.text);
  }
  return path.resolve(dir, ...parts);
}

/** `resolve.alias` (bzw. `test.alias`) aus vite.config/vitest.config, rein per AST wie beim
 *  Jest-Mapper [eigen]. Objekt- und Array-Form (`{ find, replacement }`) mit String-Schlüssel;
 *  RegExp-`find`, Spreads und nicht statisch auswertbare Ziele entfallen. Ein Schlüssel `@`
 *  greift in Vite auf `@/…`, deshalb wird er als Präfix `@/` geführt. */
function readViteAliases(root: string): { prefix: string; target: string }[] {
  const aliases: { prefix: string; target: string }[] = [];
  const seen = new Set<string>();
  for (const name of VITE_CONFIG_FILES) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const dir = path.dirname(file);
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const add = (find: string, replacement: ts.Expression) => {
      const prefix = find.endsWith("/") ? find : `${find}/`;
      if (!find || seen.has(prefix)) return;
      const target = staticConfigPath(replacement, dir);
      if (!target || hasNodeModulesSegment(target) || !aliasTargetExists(dir, target)) return;
      seen.add(prefix);
      aliases.push({ prefix, target: `${target.replace(/\/$/, "")}/` });
    };
    const propertyName = (property: ts.ObjectLiteralElementLike): string | undefined =>
      property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
        ? property.name.text
        : undefined;
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        propertyName(node) === "alias" &&
        ts.isObjectLiteralExpression(node.parent) &&
        ts.isPropertyAssignment(node.parent.parent) &&
        ["resolve", "test"].includes(propertyName(node.parent.parent) ?? "")
      ) {
        const value = node.initializer;
        if (ts.isObjectLiteralExpression(value)) {
          for (const property of value.properties) {
            const find = propertyName(property);
            if (find && ts.isPropertyAssignment(property)) add(find, property.initializer);
          }
        } else if (ts.isArrayLiteralExpression(value)) {
          for (const element of value.elements) {
            if (!ts.isObjectLiteralExpression(element)) continue;
            const entry = new Map(
              element.properties
                .filter(ts.isPropertyAssignment)
                .map((property) => [propertyName(property), property.initializer] as const),
            );
            const find = entry.get("find");
            const replacement = entry.get("replacement");
            if (find && replacement && ts.isStringLiteralLike(find)) add(find.text, replacement);
          }
        }
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return aliases;
}

const REGEX_META = /[\\^$.*+?()[\]{}|]/;

/** Jest-Mapper-Eintrag -> Präfix-Alias, sofern das Muster ein reines Präfix ist. */
function jestAlias(
  pattern: string,
  value: string,
  dir: string,
): { prefix: string; target: string } | undefined {
  const body = pattern.replace(/^\^/, "").replace(/\$$/, "");
  if (!body.endsWith("(.*)")) return undefined;
  const prefix = body.slice(0, -"(.*)".length).replaceAll("\\/", "/");
  if (!prefix.endsWith("/") || REGEX_META.test(prefix)) return undefined;
  if (!value.includes("$1")) return undefined;
  // <rootDir> ist per Jest-Default das Verzeichnis der Config-Datei.
  const target = value.replaceAll("<rootDir>", dir).replaceAll("$1", "");
  return { prefix, target: path.resolve(dir, target) };
}

/** Aliase, die nur unter Jest gelten. Die Jest-Config divergiert regelmäßig von der tsconfig
 *  (rancher/dashboard: `@pkg/*` zeigt in der tsconfig auf shell/pkg, im `moduleNameMapper` auf
 *  pkg) — ohne diese Quelle lösen Testimporte auf die falsche Datei oder gar nicht auf. Bewusst
 *  rein statisch [eigen]: JS/TS-Configs werden nur als AST gelesen, nie ausgeführt (gleiche
 *  Determinismus-Begründung wie beim Nicht-Lesen von vite.config oben). Nicht statisch
 *  auswertbare Einträge und Regex-Mappings ohne einfaches Präfix (Asset-/File-Mocks) entfallen. */
function readTestAliases(root: string): { prefix: string; target: string }[] {
  const sources: { dir: string; mapper: Record<string, string> }[] = [];
  for (const name of JEST_CONFIG_FILES) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    const mapper = name.endsWith(".json")
      ? jsonModuleNameMapper(readJsonFile(file))
      : staticModuleNameMapper(file);
    if (mapper) sources.push({ dir: path.dirname(file), mapper });
  }
  const pkgMapper = jsonModuleNameMapper(readJsonFile(path.join(root, "package.json"))?.jest);
  if (pkgMapper) sources.push({ dir: root, mapper: pkgMapper });

  const aliases: { prefix: string; target: string }[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const [pattern, value] of Object.entries(source.mapper)) {
      const alias = jestAlias(pattern, value, source.dir);
      if (!alias || seen.has(alias.prefix)) continue;
      seen.add(alias.prefix);
      aliases.push(alias);
    }
  }
  return aliases;
}

/** Lokale Variante von ancestorsUntilGit (pm.ts) — bewusst dupliziert, um keinen Importzyklus
 *  zwischen repo.ts und pm.ts zu schaffen. */
function ancestorsUntilGit(start: string): string[] {
  const out: string[] = [];
  let current = path.resolve(start);
  while (true) {
    out.push(current);
    if (fs.existsSync(path.join(current, ".git"))) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return out;
}

/** Framework-Signal einer package.json: erst Laufzeit- und Peer-Abhängigkeiten (Vue-Bibliotheken
 *  führen `vue` regelmäßig nur als peerDependency), dann zusätzlich die devDependencies. */
function frameworkFromPackage(pkg: any): Framework | null {
  const pick = (deps: Record<string, unknown>): Framework | null => {
    const react = Boolean(deps["react"] || deps["react-dom"]);
    const vue = Boolean(deps["vue"]);
    if (react && !vue) return "react";
    if (vue && !react) return "vue";
    return null;
  };
  const runtime = { ...pkg?.dependencies, ...pkg?.peerDependencies };
  return pick(runtime) ?? pick({ ...runtime, ...pkg?.devDependencies });
}

export function detectFramework(root: string): Framework {
  for (const dir of ancestorsUntilGit(root)) {
    const framework = frameworkFromPackage(readJsonFile(path.join(dir, "package.json")));
    if (framework) return framework;
  }
  const files: string[] = [];
  walk(root, files);
  return files.some((f) => f.endsWith(".vue")) ? "vue" : "react";
}

function addSourcePath(
  project: Project,
  vueVirtual: Map<string, SourceFile>,
  virtualToVue: Map<string, string>,
  vueContent: Map<string, string>,
  file: string,
): void {
  if (CODE_EXT.test(file) && !file.endsWith(".d.ts")) {
    if (!project.getSourceFile(file)) project.addSourceFileAtPath(file);
    return;
  }
  if (!file.endsWith(".vue") || vueVirtual.has(file)) return;
  const content = fs.readFileSync(file, "utf8");
  vueContent.set(file, content);
  const { descriptor } = parseSfc(content, { filename: file });
  const script =
    (descriptor.scriptSetup?.content ?? "") + "\n" + (descriptor.script?.content ?? "");
  const virtualPath = file + SFC_SUFFIX;
  const sf = project.createSourceFile(virtualPath, script, { overwrite: true });
  vueVirtual.set(file, sf);
  virtualToVue.set(virtualPath, file);
}

export function addRepoFiles(repo: RepoModel, relativeFiles: readonly string[]): void {
  repo.resolveCache.clear();
  for (const relative of relativeFiles) {
    const file = resolveInside(repo.root, relative, "Quelldatei");
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    addSourcePath(repo.project, repo.vueVirtual, repo.virtualToVue, repo.vueContent, file);
  }
}

export function loadRepo(
  root: string,
  relativeFiles?: readonly string[],
  knownFramework?: Framework,
): RepoModel {
  root = path.resolve(root);
  const framework = knownFramework ?? detectFramework(root);
  const project = new Project({
    compilerOptions: {
      allowJs: true,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
    skipAddingFilesFromTsConfig: true,
  });

  const vueVirtual = new Map<string, SourceFile>();
  const virtualToVue = new Map<string, string>();
  const vueContent = new Map<string, string>();

  const byPrefixLength = <T extends { prefix: string }>(a: readonly T[]): T[] =>
    [...a].sort((x, y) => y.prefix.length - x.prefix.length);
  const aliases = readAliases(root);
  const testAliases = readTestAliases(root);
  const repo: RepoModel = {
    root,
    project,
    framework,
    vueVirtual,
    virtualToVue,
    vueContent,
    aliases,
    testAliases,
    aliasesByPrefixLength: byPrefixLength(aliases),
    testAliasesByPrefixLength: byPrefixLength(testAliases),
    resolveCache: new Map(),
  };
  if (relativeFiles) {
    addRepoFiles(repo, relativeFiles);
  } else {
    const all: string[] = [];
    walk(root, all);
    for (const file of all) {
      addSourcePath(project, vueVirtual, virtualToVue, vueContent, file);
    }
  }
  // In Git-Clones ist der Commit die Datenquelle. Unversionierte Buildartefakte oder lokal
  // erzeugte Dateien dürfen weder Symbolmenge noch Closure verändern. Für lose Test-Fixtures
  // ohne Git-Metadaten bleibt der Dateisystem-Fallback erhalten.
  if (!relativeFiles) {
    const tracked = trackedFilesIfGit(root);
    if (tracked) retainTrackedSources(repo, tracked);
  }
  return repo;
}

/** Suffix-Kandidaten der First-Party-Auflösung; Reihenfolge bestimmt den Treffer. */
export const RESOLVE_EXT = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
  ".vue",
  "/index.vue",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.jsx",
  "/index.mts",
  "/index.cts",
  "/index.mjs",
  "/index.cjs",
];

/** Passt ein Alias-Präfix auf einen Specifier? Ein Präfix ohne `/` bindet nur an einer
 *  Segmentgrenze — sonst fängt ein Alias `@` (Ziel Repo-Root) jedes Scope-Paket wie
 *  `@testing-library/react` ein und meldet es als lokal-unauflösbar. */
export function aliasMatches(alias: { prefix: string }, spec: string): boolean {
  if (alias.prefix === "") return true;
  if (spec === alias.prefix) return true;
  if (alias.prefix.endsWith("/")) return spec.startsWith(alias.prefix);
  return spec.startsWith(alias.prefix + "/");
}

const JS_TO_TS_EXT: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** Dateikandidaten zu einem Auflösungs-Basispfad. Zusätzlich zu `RESOLVE_EXT` die
 *  TS-Gegenstücke einer JS-Endung: unter TypeScripts `moduleResolution` zeigt `./x.js`
 *  regulär auf `x.ts`. Die exakte Datei hat Vorrang. */
export function resolutionCandidates(base: string): string[] {
  const swapped: string[] = [];
  for (const [js, tsExts] of Object.entries(JS_TO_TS_EXT)) {
    if (!base.endsWith(js)) continue;
    const stem = base.slice(0, -js.length);
    for (const ext of tsExts) swapped.push(stem + ext);
  }
  return [base, ...swapped, ...RESOLVE_EXT.slice(1).map((ext) => base + ext)];
}

/** Import-Spezifizierer -> Quelldatei im Projekt (First-Party) oder undefined. */
export function resolveSpecifier(
  repo: RepoModel,
  fromFile: string,
  spec: string,
): SourceFile | undefined {
  const cacheKey = `${fromFile}|${spec}`;
  if (repo.resolveCache.has(cacheKey)) return repo.resolveCache.get(cacheKey);
  const resolved = resolveSpecifierUncached(repo, fromFile, spec);
  repo.resolveCache.set(cacheKey, resolved);
  return resolved;
}

function resolveSpecifierUncached(
  repo: RepoModel,
  fromFile: string,
  spec: string,
): SourceFile | undefined {
  // Vite-Query-/Hash-Suffixe (`?worker`, `?raw`, `?react`) gehören nicht zum Modulpfad.
  const clean = spec.replace(/[?#].*$/, "");
  const bases: string[] = [];
  if (clean.startsWith(".")) {
    bases.push(path.resolve(path.dirname(fromFile), clean));
  } else {
    // längere (spezifischere) Alias-Präfixe zuerst; "" = baseUrl-bare-Imports als Fallback
    const addBases = (aliases: readonly { prefix: string; target: string }[]) => {
      for (const alias of aliases) {
        if (!aliasMatches(alias, clean)) continue;
        const rest = clean.slice(alias.prefix.length);
        if (alias.target.includes("*")) {
          // Template-Ziel ("…/packages/*/src"): erstes Segment des Rests füllt das `*`
          const [first, ...tail] = rest.split("/").filter(Boolean);
          if (!first) continue;
          bases.push(path.join(alias.target.replace("*", first), ...tail));
          continue;
        }
        bases.push(path.join(alias.target, rest));
      }
    };
    // Testdateien laufen unter Jest, dessen moduleNameMapper der tsconfig vorgeht.
    if (repo.testAliases?.length && isTestPath(fromFile)) addBases(repo.testAliasesByPrefixLength);
    addBases(repo.aliasesByPrefixLength);
  }
  for (const base of bases) {
    for (const cand of resolutionCandidates(base)) {
      if (cand.endsWith(".vue")) {
        const v = repo.vueVirtual.get(cand);
        if (v) return v;
      } else {
        const sf = repo.project.getSourceFile(cand);
        if (sf) return sf;
      }
    }
  }
  return loadWorkspaceFile(repo, bases);
}

/**
 * Monorepo-Fall: liegt das Ziel eines Imports außerhalb der Paketwurzel (Workspace-Paket wie
 * `@scope/utils` → `../utils`), ist es nicht im Projektmodell. Es wird dann nachgeladen, sofern es
 * im selben Git-Checkout liegt und nicht in `node_modules`; ohne diesen Schritt fehlten solche
 * Module still in der Closure.
 */
function loadWorkspaceFile(repo: RepoModel, bases: readonly string[]): SourceFile | undefined {
  const ancestors = ancestorsUntilGit(repo.root);
  const top = ancestors.at(-1)!;
  if (!fs.existsSync(path.join(top, ".git"))) return undefined;
  for (const base of bases) {
    for (const cand of resolutionCandidates(base)) {
      if (isInside(repo.root, cand)) continue;
      if (!isInside(top, cand)) continue;
      if (cand.split(path.sep).includes("node_modules")) continue;
      if (!(CODE_EXT.test(cand) && !cand.endsWith(".d.ts")) && !cand.endsWith(".vue")) continue;
      if (!fs.existsSync(cand) || !fs.statSync(cand).isFile()) continue;
      addSourcePath(repo.project, repo.vueVirtual, repo.virtualToVue, repo.vueContent, cand);
      return cand.endsWith(".vue") ? repo.vueVirtual.get(cand) : repo.project.getSourceFile(cand);
    }
  }
  return undefined;
}

/** Anzeigepfad: virtuelle SFC-Dateien auf die echte .vue-Datei zurückmappen, relativ zum Repo-Root. */
export function displayPath(repo: RepoModel, sf: SourceFile): string {
  const p = repo.virtualToVue.get(sf.getFilePath()) ?? sf.getFilePath();
  return path.relative(repo.root, p);
}

/** Inhalt für LOC/Token-Zwecke: bei SFCs die komplette .vue-Datei (template+script+style). */
export function unitContent(repo: RepoModel, sf: SourceFile): string {
  const vuePath = repo.virtualToVue.get(sf.getFilePath());
  if (vuePath) return repo.vueContent.get(vuePath) ?? sf.getFullText();
  return sf.getFullText();
}

function isTestPath(p: string): boolean {
  return (
    /\.(test|spec)\.[mc]?[jt]sx?$/.test(p.replace(SFC_SUFFIX, "")) ||
    /\/(?:__tests__|tests?|specs?)\//i.test(p)
  );
}

export function isTestFile(sf: SourceFile): boolean {
  return isTestPath(sf.getFilePath());
}

export function countTokens(text: string): number {
  return encode(text).length;
}

export function countLoc(text: string): number {
  return text.split("\n").filter((l) => {
    const t = l.trim();
    return t !== "" && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
  }).length;
}
