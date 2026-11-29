/**
 * Typumgebung des Quellprojekts für das Ziel-Scaffold (Protokoll 19, A4).
 *
 * Verbatim übernommene Closure-Dateien sind gegen die tsconfig des Quellprojekts geschrieben: gegen
 * dessen ambiente Typpakete (globale Namespaces wie `GeoJSON` oder `NodeJS`) und gegen dessen
 * Strenge. Das Scaffold prüft sie sonst gegen eine pauschale Konfiguration und meldet Fehler, die
 * kein Löser beheben darf. Maßstab ist ausschließlich das Quellprojekt, keine Pauschalliste.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";

export interface AmbientTypePackage {
  /** Eintrag für `/// <reference types="…" />`. */
  reference: string;
  package: string;
  /** Im Quellprojekt installierte Version. */
  version: string;
}

export interface SourceTypeEnvironment {
  /** Effektives `compilerOptions.types` samt `extends`; null = nicht gesetzt (Auto-Inklusion). */
  types: string[] | null;
  /** Typpakete mit globalen Deklarationen, die das Quellprojekt sah und die die Closure nutzt. */
  ambient: AmbientTypePackage[];
  /** Flags der Strict-Familie, die das Quellprojekt effektiv abschaltet. */
  relaxedStrictFlags: string[];
}

// Ohne `alwaysStrict`: für ES-Module wirkungslos.
const STRICT_FLAGS = [
  "noImplicitAny",
  "strictNullChecks",
  "strictFunctionTypes",
  "strictBindCallApply",
  "strictPropertyInitialization",
  "noImplicitThis",
  "useUnknownInCatchVariables",
  "strictBuiltinIteratorReturn",
] as const;

// Globals der Testläufer stellt das Scaffold über vitest/globals; ein zweites Paket mit denselben
// Namen (`describe`, `expect`) kollidierte damit.
const TEST_RUNNER_TYPES =
  /^(jest|mocha|jasmine|chai|sinon|qunit|vitest|testing-library__.+|chai-.+|sinon-.+|jest-.+)$/;
const NAMES_FRAMEWORK = /(^|[^a-z])(vue|react)([^a-z]|$)|(^|\W)vueuse(\W|$)/i;
const NO_INPUTS_FOUND = 18003;
const MAX_DECLARATION_FILES = 400;

function ancestorsUpTo(start: string, stop: string): string[] {
  const out: string[] = [];
  let dir = path.resolve(start);
  const end = path.resolve(stop);
  for (;;) {
    out.push(dir);
    if (dir === end) break;
    const parent = path.dirname(dir);
    if (parent === dir || path.relative(end, parent).startsWith("..")) break;
    dir = parent;
  }
  return out;
}

function readJson(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** `node` -> `@types/node`, `@scope/pkg` -> `@types/scope__pkg`; Unterpfade (`vitest/globals`)
 *  und Nicht-@types-Pakete sind hier nicht gemeint. */
function typesPackageName(entry: string): string | null {
  if (entry.startsWith("@types/")) return entry.split("/").length === 2 ? entry : null;
  if (entry.startsWith("@")) {
    const parts = entry.split("/");
    return parts.length === 2 ? `@types/${parts[0].slice(1)}__${parts[1]}` : null;
  }
  return entry.includes("/") ? null : `@types/${entry}`;
}

function findInstalled(
  packageRoot: string,
  repoRoot: string,
  name: string,
): { dir: string; version: string } | null {
  for (const dir of ancestorsUpTo(packageRoot, repoRoot)) {
    const candidate = path.join(dir, "node_modules", name);
    const version = readJson(path.join(candidate, "package.json"))?.version;
    if (typeof version === "string") return { dir: candidate, version };
  }
  return null;
}

function visibleTypePackages(packageRoot: string, repoRoot: string): string[] {
  const names = new Set<string>();
  for (const dir of ancestorsUpTo(packageRoot, repoRoot)) {
    let entries: string[];
    try {
      entries = fs.readdirSync(path.join(dir, "node_modules", "@types"));
    } catch {
      continue;
    }
    for (const entry of entries) if (!entry.startsWith(".")) names.add(entry);
  }
  return [...names].sort();
}

function declaredName(statement: ts.Statement): string[] {
  if (ts.isVariableStatement(statement))
    return statement.declarationList.declarations
      .map((declaration) => declaration.name)
      .filter(ts.isIdentifier)
      .map((name) => name.text);
  if (
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement)
  )
    return statement.name ? [statement.name.text] : [];
  if (ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name))
    return [statement.name.text];
  return [];
}

function isModuleFile(sf: ts.SourceFile): boolean {
  return sf.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement) ||
      (ts.canHaveModifiers(statement) &&
        (ts.getModifiers(statement) ?? []).some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        )),
  );
}

/** Globale Namen, die ein Typpaket deklariert: `export as namespace X`, Top-Level-Deklarationen
 *  von Skriptdateien und `declare global { … }` (auch innerhalb `declare module "…"`). */
export function globalNamesOfTypePackage(packageDir: string): Set<string> {
  const names = new Set<string>();
  const manifest = readJson(path.join(packageDir, "package.json")) ?? {};
  const entry = [manifest.types, manifest.typings, "index.d.ts"].find(
    (candidate) => typeof candidate === "string" && candidate,
  ) as string;
  const queue = [path.resolve(packageDir, entry)];
  const seen = new Set<string>();
  const collectGlobal = (statements: readonly ts.Statement[]): void => {
    for (const statement of statements) {
      if (
        ts.isModuleDeclaration(statement) &&
        (statement.flags & ts.NodeFlags.GlobalAugmentation) !== 0
      ) {
        if (statement.body && ts.isModuleBlock(statement.body))
          for (const inner of statement.body.statements)
            for (const name of declaredName(inner)) names.add(name);
      } else if (
        ts.isModuleDeclaration(statement) &&
        ts.isStringLiteral(statement.name) &&
        statement.body &&
        ts.isModuleBlock(statement.body)
      ) {
        collectGlobal(statement.body.statements);
      }
    }
  };
  while (queue.length && seen.size < MAX_DECLARATION_FILES) {
    let file = queue.shift()!;
    if (!fs.existsSync(file) && fs.existsSync(`${file}.d.ts`)) file = `${file}.d.ts`;
    if (seen.has(file)) continue;
    seen.add(file);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
    for (const reference of sf.referencedFiles)
      queue.push(path.resolve(path.dirname(file), reference.fileName));
    for (const statement of sf.statements)
      if (ts.isNamespaceExportDeclaration(statement)) names.add(statement.name.text);
    if (!isModuleFile(sf))
      for (const statement of sf.statements)
        for (const name of declaredName(statement)) names.add(name);
    collectGlobal(sf.statements);
  }
  return names;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
}

let libGlobals: Set<string> | null = null;

/** Globale Namen der TypeScript-Standardbibliothek (ES + DOM). Ein Typpaket, das nur solche Namen
 *  erweitert (`console`, `URL`, `setTimeout` in @types/node), gilt nicht schon deshalb als genutzt. */
function libGlobalNames(): Set<string> {
  if (libGlobals) return libGlobals;
  const names = new Set<string>();
  const dir = path.dirname(ts.getDefaultLibFilePath({}));
  for (const file of fs.readdirSync(dir)) {
    if (!/^lib\..*\.d\.ts$/.test(file)) continue;
    const sf = ts.createSourceFile(
      file,
      fs.readFileSync(path.join(dir, file), "utf8"),
      ts.ScriptTarget.Latest,
      false,
    );
    for (const statement of sf.statements)
      for (const name of declaredName(statement)) names.add(name);
  }
  libGlobals = names;
  return names;
}

function usesAny(names: ReadonlySet<string>, texts: readonly string[]): boolean {
  const lib = libGlobalNames();
  const usable = [...names].filter((name) => /^[A-Za-z_$][\w$]*$/.test(name) && !lib.has(name));
  if (usable.length === 0) return false;
  const pattern = new RegExp(
    `(?<![\\w$.])(?:${usable.map((name) => name.replace(/\$/g, "\\$")).join("|")})(?![\\w$])`,
  );
  return texts.some((text) => pattern.test(text));
}

/** Seit TypeScript 6 gilt `strict` ohne Angabe als gesetzt. */
function strictByDefault(packageRoot: string, repoRoot: string): boolean {
  const installed = findInstalled(packageRoot, repoRoot, "typescript");
  return installed !== null && Number.parseInt(installed.version, 10) >= 6;
}

/**
 * Null, wenn das Quellprojekt keine `tsconfig.json` an der Paketwurzel hat oder sie sich nicht
 * vollständig auflösen lässt (`extends` auf ein nicht installiertes Paket): dann bleibt das
 * Scaffold bei seiner bisherigen Konfiguration, statt eine halbe Quelle abzubilden.
 */
function parseConfig(file: string): ts.ParsedCommandLine | null {
  if (!fs.existsSync(file)) return null;
  let unrecoverable = false;
  const parsed = ts.getParsedCommandLineOfConfigFile(
    file,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {
        unrecoverable = true;
      },
    },
  );
  if (!parsed || unrecoverable) return null;
  if (parsed.errors.some((error) => error.code !== NO_INPUTS_FOUND)) return null;
  return parsed;
}

/** Eine Lösungs-tsconfig (`files: []` + `references`) trägt die Optionen nicht selbst: maßgeblich
 *  ist das referenzierte Projekt, das Closure-Dateien einschließt. Findet sich keines, null. */
function parseProjectConfig(
  file: string,
  closureFiles: readonly string[],
  depth: number,
): ts.ParsedCommandLine | null {
  const parsed = parseConfig(file);
  if (!parsed) return null;
  const references = parsed.projectReferences ?? [];
  if (references.length === 0 || parsed.fileNames.length > 0) return parsed;
  if (depth >= 2) return null;
  const wanted = new Set(closureFiles.map((closureFile) => path.resolve(closureFile)));
  for (const reference of references) {
    const target =
      fs.existsSync(reference.path) && fs.statSync(reference.path).isDirectory()
        ? path.join(reference.path, "tsconfig.json")
        : reference.path;
    const inner = parseProjectConfig(target, closureFiles, depth + 1);
    if (inner?.fileNames.some((name) => wanted.has(path.resolve(name)))) return inner;
  }
  return null;
}

export function sourceTypeEnvironment(
  repoRoot: string,
  packageRoot: string,
  closureTexts: readonly string[],
  closureFiles: readonly string[] = [],
): SourceTypeEnvironment | null {
  const parsed = parseProjectConfig(path.join(packageRoot, "tsconfig.json"), closureFiles, 0);
  if (!parsed) return null;
  const options = parsed.options;
  const types = Array.isArray(options.types) ? [...options.types] : null;

  const candidates =
    types === null
      ? visibleTypePackages(packageRoot, repoRoot).map((name) => ({
          reference: name,
          package: `@types/${name}`,
        }))
      : types.flatMap((entry) => {
          const name = typesPackageName(entry);
          return name ? [{ reference: name.slice("@types/".length), package: name }] : [];
        });
  const texts = closureTexts.map(stripComments);
  const ambient: AmbientTypePackage[] = [];
  for (const candidate of candidates) {
    if (TEST_RUNNER_TYPES.test(candidate.reference)) continue;
    if (NAMES_FRAMEWORK.test(candidate.reference)) continue;
    if (ambient.some((entry) => entry.package === candidate.package)) continue;
    const installed = findInstalled(packageRoot, repoRoot, candidate.package);
    if (!installed) continue;
    if (!usesAny(globalNamesOfTypePackage(installed.dir), texts)) continue;
    ambient.push({ ...candidate, version: installed.version });
  }

  const strictDefault = options.strict ?? strictByDefault(packageRoot, repoRoot);
  const relaxedStrictFlags = STRICT_FLAGS.filter(
    (flag) => ((options as Record<string, unknown>)[flag] ?? strictDefault) === false,
  );
  return { types, ambient, relaxedStrictFlags: [...relaxedStrictFlags] };
}

/**
 * Bare Importe eines baseUrl-Segments selbst (`import { RootState } from 'types'` bei
 * `baseUrl: "./src"`): der Präfix-Alias `types/` deckt nur Unterpfade. Gemeldet wird ein Segment
 * nur, wenn das Bündel es so importiert und sein Index mitliefert.
 */
export function bareIndexAliases(
  segmentAliases: readonly { prefix: string; target: string }[],
  files: readonly string[],
  texts: readonly string[],
): { name: string; target: string }[] {
  const present = new Set(files.map((file) => file.split(path.sep).join("/")));
  const out: { name: string; target: string }[] = [];
  for (const alias of segmentAliases) {
    if (!alias.prefix.endsWith("/")) continue;
    const name = alias.prefix.slice(0, -1);
    if (!/^[A-Za-z_$][\w$.-]*$/.test(name)) continue;
    const hasIndex = ["ts", "tsx", "js", "jsx", "mts", "mjs"].some((ext) =>
      present.has(`${alias.target}/index.${ext}`),
    );
    if (!hasIndex) continue;
    const escaped = name.replace(/[.$]/g, "\\$&");
    const pattern = new RegExp(
      `(?:from\\s*|import\\s*\\(\\s*|import\\s+|require\\s*\\(\\s*)(['"])${escaped}\\1`,
    );
    if (texts.some((text) => pattern.test(text))) out.push({ name, target: alias.target });
  }
  return out;
}
