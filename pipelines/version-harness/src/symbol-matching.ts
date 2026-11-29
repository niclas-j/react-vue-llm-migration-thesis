import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ts } from "ts-morph";

export type MatchMethod =
  | "exact-path"
  | "same-stem"
  | "same-basename"
  | "component-identity"
  | "export-name"
  | "git-rename"
  | "directory-rename"
  | "none";

export interface FileMatch {
  rel: string | null;
  method: MatchMethod;
  ambiguous: boolean;
}

export interface BeforeFileIndex {
  exactPaths: Set<string>;
  heuristicPaths: string[];
  identities: Map<string, Set<string>>;
  componentPaths: Set<string>;
  /** after -> before aus der Git-Umbenennungserkennung zwischen beiden Commits. */
  gitRenames: Map<string, string>;
  /** after -> before: je Verzeichnis genau eine gelöschte und genau eine neue Komponente. */
  directoryRenames: Map<string, string>;
}

export interface AfterFile {
  rel: string;
  isComponent: boolean;
}

const baseNoExt = (rel: string): string => rel.slice(0, rel.length - path.extname(rel).length);
const normalizedIdentity = (value: string): string =>
  value.replace(/[^A-Za-z0-9]/g, "").toLowerCase();

function sourceFile(content: string, filename: string): ts.SourceFile {
  const sourceText = filename.endsWith(".vue")
    ? [...content.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
        .map((match) => match[1])
        .join("\n")
    : content;
  const extension = path.extname(filename).toLowerCase();
  const scriptKind =
    extension === ".tsx"
      ? ts.ScriptKind.TSX
      : extension === ".jsx"
        ? ts.ScriptKind.JSX
        : [".js", ".mjs", ".cjs"].includes(extension)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  return ts.createSourceFile(filename, sourceText, ts.ScriptTarget.Latest, false, scriptKind);
}

export function extractExports(content: string, filename: string): string[] {
  const names = new Set<string>();
  const extension = path.extname(filename).toLowerCase();
  const source = sourceFile(content, filename);
  for (const statement of source.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) names.add(element.name.text);
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      names.add(filename.endsWith(".vue") ? path.basename(filename, extension) : "default");
      continue;
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (!modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      names.add(filename.endsWith(".vue") ? path.basename(filename, extension) : "default");
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
      }
      continue;
    }
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) &&
      statement.name
    ) {
      names.add(statement.name.text);
    }
  }
  return [...names];
}

export function isCodeComponent(content: string, filename: string): boolean {
  if (path.extname(filename).toLowerCase() === ".vue") return true;
  const source = sourceFile(content, filename);
  const isComponentExpression = (expression: ts.Expression): boolean => {
    if (ts.isCallExpression(expression)) {
      const callee = expression.expression.getText(source);
      return /(?:^|\.)(?:extend|defineComponent)$/.test(callee);
    }
    if (!ts.isObjectLiteralExpression(expression)) return false;
    const keys = new Set(
      expression.properties
        .map((property) => property.name?.getText(source).replace(/^['"]|['"]$/g, ""))
        .filter((name): name is string => Boolean(name)),
    );
    return ["template", "render", "props", "data", "setup", "components", "mounted"].some((key) =>
      keys.has(key),
    );
  };
  // `const AvBars = { props, data }; export default AvBars` — die lokale Bindung zählt.
  const localInitializers = new Map<string, ts.Expression>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer)
        localInitializers.set(declaration.name.text, declaration.initializer);
    }
  }
  const isComponentBinding = (name: string): boolean => {
    const initializer = localInitializers.get(name);
    return !!initializer && isComponentExpression(initializer);
  };
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement)) {
      if (isComponentExpression(statement.expression)) return true;
      if (ts.isIdentifier(statement.expression) && isComponentBinding(statement.expression.text))
        return true;
      continue;
    }
    if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause) &&
      statement.exportClause.elements.some(
        (element) =>
          element.name.text === "default" &&
          isComponentBinding((element.propertyName ?? element.name).text),
      )
    )
      return true;
    if (!ts.isVariableStatement(statement)) continue;
    const modifiers = ts.getModifiers(statement);
    if (!modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (
      statement.declarationList.declarations.some(
        (declaration) => declaration.initializer && isComponentExpression(declaration.initializer),
      )
    )
      return true;
  }
  return false;
}

/** `git diff --name-status -z` -> Map after -> before für reine Umbenennungen (R-Status). */
export function parseRenameStatus(output: string): Map<string, string> {
  const renames = new Map<string, string>();
  const tokens = output.split("\0");
  for (let index = 0; index < tokens.length; ) {
    const status = tokens[index];
    if (!status) {
      index++;
      continue;
    }
    if (/^[RC]\d*$/.test(status)) {
      const [before, after] = [tokens[index + 1], tokens[index + 2]];
      if (status.startsWith("R") && before && after) renames.set(after, before);
      index += 3;
    } else {
      index += 2;
    }
  }
  return renames;
}

/**
 * Umbenennungen zwischen den Commits der beiden Worktrees (`git diff -M`, Git-Standardschwelle
 * 50 % Ähnlichkeit). Git paart jede Quelle höchstens einmal, die Zuordnung ist also 1:1. Beide
 * Worktrees teilen das Objektverzeichnis; fehlt Git oder ein Commit, bleibt die Map leer.
 */
export function gitRenamePairs(
  afterDir: string,
  beforeDir: string,
  packageRoot = ".",
): Map<string, string> {
  const git = (cwd: string, args: string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  try {
    const before = git(beforeDir, ["rev-parse", "HEAD"]).trim();
    const after = git(afterDir, ["rev-parse", "HEAD"]).trim();
    const scope = packageRoot === "." ? [] : ["--", packageRoot];
    return parseRenameStatus(
      git(afterDir, [
        "diff",
        "-M",
        "--diff-filter=R",
        "--name-status",
        "-z",
        before,
        after,
        ...scope,
      ]),
    );
  } catch {
    return new Map();
  }
}

/**
 * Konservativer Umbenennungsfallback ohne Inhaltsähnlichkeit (`index.vue` -> `component.js`):
 * Paare nur, wenn ein Verzeichnis genau eine gelöschte und genau eine neue Komponente enthält.
 */
export function directoryRenamePairs(
  addedAfter: AfterFile[],
  deletedBefore: AfterFile[],
): Map<string, string> {
  const group = (files: AfterFile[]): Map<string, string[]> => {
    const byDirectory = new Map<string, string[]>();
    for (const file of files) {
      if (!file.isComponent || isTestPath(file.rel)) continue;
      const directory = path.dirname(file.rel);
      byDirectory.set(directory, [...(byDirectory.get(directory) ?? []), file.rel]);
    }
    return byDirectory;
  };
  const added = group(addedAfter);
  const deleted = group(deletedBefore);
  const renames = new Map<string, string>();
  for (const [directory, afterRels] of added) {
    const beforeRels = deleted.get(directory) ?? [];
    if (afterRels.length === 1 && beforeRels.length === 1) renames.set(afterRels[0], beforeRels[0]);
  }
  return renames;
}

export function createBeforeFileIndex(
  beforeDir: string,
  exactPaths: string[],
  heuristicPaths: string[],
  renames: { gitRenames?: Map<string, string>; afterFiles?: AfterFile[] } = {},
): BeforeFileIndex {
  const identities = new Map<string, Set<string>>();
  const componentPaths = new Set<string>();
  for (const rel of heuristicPaths) {
    let content = "";
    try {
      content = fs.readFileSync(path.join(beforeDir, rel), "utf8");
    } catch {
      /* Die Datei bleibt ohne Identitaet im Pfadindex. */
    }
    identities.set(rel, new Set(extractExports(content, rel)));
    if (isCodeComponent(content, rel)) componentPaths.add(rel);
  }
  const exact = new Set(exactPaths);
  const heuristic = new Set(heuristicPaths);
  const gitRenames = new Map(
    [...(renames.gitRenames ?? [])].filter(([, beforeRel]) => heuristic.has(beforeRel)),
  );
  let directoryRenames = new Map<string, string>();
  if (renames.afterFiles) {
    const afterPaths = new Set(renames.afterFiles.map((file) => file.rel));
    directoryRenames = directoryRenamePairs(
      renames.afterFiles.filter((file) => !exact.has(file.rel)),
      heuristicPaths
        .filter((rel) => !afterPaths.has(rel))
        .map((rel) => ({
          rel,
          isComponent: fileClass(rel) === "vue" || componentPaths.has(rel),
        })),
    );
  }
  return {
    exactPaths: exact,
    heuristicPaths,
    identities,
    componentPaths,
    gitRenames,
    directoryRenames,
  };
}

function fileClass(rel: string): "json" | "vue" | "code" {
  const extension = path.extname(rel).toLowerCase();
  if (extension === ".json") return "json";
  if (extension === ".vue") return "vue";
  return "code";
}

function isTestPath(rel: string): boolean {
  return (
    /\.(?:test|spec)\.[mc]?[jt]sx?$/i.test(rel) ||
    /\/(?:__tests__|tests?|specs?)\//i.test(`/${rel}`)
  );
}

function commonParentSuffix(afterRel: string, beforeRel: string): number {
  const after = path.dirname(afterRel).split(path.sep);
  const before = path.dirname(beforeRel).split(path.sep);
  let count = 0;
  while (
    count < after.length &&
    count < before.length &&
    after[after.length - count - 1] === before[before.length - count - 1]
  ) {
    count++;
  }
  return count;
}

export function findBefore(
  afterRel: string,
  exportNames: string[],
  index: BeforeFileIndex,
  afterIsComponent = fileClass(afterRel) === "vue",
): FileMatch {
  if (index.exactPaths.has(afterRel)) {
    return { rel: afterRel, method: "exact-path", ambiguous: false };
  }

  const compatible = index.heuristicPaths.filter(
    (rel) => fileClass(rel) === fileClass(afterRel) && isTestPath(rel) === isTestPath(afterRel),
  );
  let ambiguousMethod: MatchMethod | null = null;

  const stem = baseNoExt(afterRel);
  const sameStems = compatible.filter((rel) => baseNoExt(rel) === stem);
  if (sameStems.length === 1) {
    return { rel: sameStems[0], method: "same-stem", ambiguous: false };
  }
  if (sameStems.length > 1) ambiguousMethod = "same-stem";

  const renamed = index.gitRenames.get(afterRel);
  if (renamed) return { rel: renamed, method: "git-rename", ambiguous: false };

  const base = path.basename(stem);
  const sameBase = compatible.filter((rel) => path.basename(baseNoExt(rel)) === base);
  if (sameBase.length === 1) {
    return { rel: sameBase[0], method: "same-basename", ambiguous: false };
  }
  if (sameBase.length > 1) {
    ambiguousMethod = "same-basename";
    const ranked = sameBase
      .map((rel) => ({ rel, suffix: commonParentSuffix(afterRel, rel) }))
      .sort((a, b) => b.suffix - a.suffix || a.rel.localeCompare(b.rel));
    if (ranked[0].suffix >= 2 && ranked[0].suffix > ranked[1].suffix) {
      return { rel: ranked[0].rel, method: "same-basename", ambiguous: false };
    }
  }

  const expected = new Set(exportNames.filter((name) => name !== "default"));
  const exportMatches = compatible.filter((rel) =>
    [...(index.identities.get(rel) ?? [])].some((name) => expected.has(name)),
  );
  if (exportMatches.length === 1) {
    return { rel: exportMatches[0], method: "export-name", ambiguous: false };
  }
  if (exportMatches.length > 1) ambiguousMethod = "export-name";

  if (afterIsComponent && (fileClass(afterRel) === "vue" || fileClass(afterRel) === "code")) {
    // Identität normalisiert (Groß-/Kleinschreibung, `-`/`_`): `svg-map.vue` ~ `SvgMap.vue`,
    // `AvBars.js` ~ `AVBars.vue` — innerhalb derselben Dateiklasse wie über .vue/Code hinweg.
    const expectedComponentIdentity = normalizedIdentity(path.basename(baseNoExt(afterRel)));
    const componentMatches = index.heuristicPaths.filter((rel) => {
      if (fileClass(rel) === "json" || isTestPath(rel) !== isTestPath(afterRel)) return false;
      return (
        (fileClass(rel) === "vue" || index.componentPaths.has(rel)) &&
        normalizedIdentity(path.basename(baseNoExt(rel))) === expectedComponentIdentity
      );
    });
    if (componentMatches.length === 1) {
      return { rel: componentMatches[0], method: "component-identity", ambiguous: false };
    }
    if (componentMatches.length > 1) ambiguousMethod = "component-identity";

    const directoryRenamed = index.directoryRenames.get(afterRel);
    if (directoryRenamed) {
      return { rel: directoryRenamed, method: "directory-rename", ambiguous: false };
    }
  }

  return ambiguousMethod
    ? { rel: null, method: ambiguousMethod, ambiguous: true }
    : { rel: null, method: "none", ambiguous: false };
}
