import * as path from "node:path";
import { ImportDeclaration, Node, SourceFile, Statement, SyntaxKind } from "ts-morph";
import {
  aliasMatches,
  displayPath,
  RepoModel,
  resolveSpecifier,
  isTestFile,
  SFC_SUFFIX,
} from "./repo.js";

/** Kuratierte Liste framework-gekoppelter Bibliotheken (Protokoll 02, Sub-Kategorie-Flag). */
const FRAMEWORK_COUPLED: (string | RegExp)[] = [
  "react-router",
  "react-router-dom",
  "react-redux",
  "redux",
  "@reduxjs/toolkit",
  "zustand",
  "jotai",
  "recoil",
  "mobx-react",
  "mobx-react-lite",
  "@tanstack/react-query",
  "react-query",
  "swr",
  "react-hook-form",
  "formik",
  /^@mui\//,
  /^@material-ui\//,
  "antd",
  /^@chakra-ui\//,
  /^@radix-ui\//,
  /^@headlessui\/react/,
  "styled-components",
  /^@emotion\//,
  "react-i18next",
  "react-dnd",
  "framer-motion",
  "vue-router",
  "pinia",
  "vuex",
  "@tanstack/vue-query",
  "@vueuse/core",
  "vue-i18n",
  "vuetify",
  "element-plus",
  "ant-design-vue",
  "naive-ui",
  "quasar",
  "primevue",
  /^@headlessui\/vue/,
  /^@element-plus\//,
];

export function isFrameworkCoupled(pkg: string): boolean {
  return FRAMEWORK_COUPLED.some((m) => (typeof m === "string" ? m === pkg : m.test(pkg)));
}

export function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** Nicht auflösbaren Specifier einsortieren. Explizit lokale Specs (relativ / benannter Alias)
 *  sind echte Auflösungsfehler, bare Specs ohne Treffer sind Third-Party.
 *  Rückgabe: true, wenn der Specifier explizit lokal war. */
function classifyUnresolvedSpecifier(
  repo: RepoModel,
  spec: string,
  thirdParty: Set<string>,
  unresolved: Set<string>,
): boolean {
  const explicitlyLocal =
    spec.startsWith(".") ||
    repo.aliases.some((alias) => alias.prefix !== "" && aliasMatches(alias, spec));
  if (explicitlyLocal) {
    unresolved.add(spec);
    return true;
  }
  const pkg = packageName(spec);
  if (!["react", "react-dom", "vue"].includes(pkg)) thirdParty.add(pkg);
  return false;
}

export interface Closure {
  /** alle Dateien des Bündels inkl. Entry-Datei (SourceFiles, SFCs als virtuelle Dateien) */
  files: SourceFile[];
  depth: number;
  thirdParty: Set<string>;
  unresolved: Set<string>;
}

/**
 * Transitive First-Party-Closure auf Dateiebene (Protokoll 02 B / 03).
 * Implementierungsentscheidung [eigen]: Auflösung pro Datei, nicht pro Symbol-Slice.
 *
 * Seeds = Entry-Datei UND/ODER Testdateien (Protokoll 03 K1/D: das Bündel muss im Ziel lauffähig
 * sein, also reisen die von den Tests importierten First-Party-Module mit). Testdateien selbst
 * gehören NICHT in die Closure (sie werden separat als `tests/` materialisiert) und werden aus
 * dem Ergebnis ausgeschlossen — ihre Importe werden aber verfolgt.
 *
 * Barrel-Hops sind namensgenau: wird eine Datei nur über bestimmte importierte Namen erreicht und
 * leitet sie diese Namen bloß weiter, werden nur deren Ziele verfolgt — ein Barrel-Import bindet
 * nur die importierten Namen, die übrigen Re-Exporte sind nicht Teil der Abhängigkeit.
 *
 * Dynamische Importe (`import('./x')`) folgen demselben Prinzip: verfolgt werden nur die in
 * exportierten Deklarationen, deren Name tatsächlich angefragt wurde (z. B. ein Lazy-Export
 * `export const X = defineAsyncComponent(() => import('./x'))`, den ein Test über das Barrel
 * importiert). Ohne diese Kante landete das Modul nur als leerer Shim im Scaffold.
 */
export function resolveClosure(repo: RepoModel, seeds: SourceFile[]): Closure {
  const testSeedPaths = new Set(
    seeds
      .filter((sourceFile) => isTestFile(sourceFile))
      .map((sourceFile) => sourceFile.getFilePath()),
  );
  const thirdParty = new Set<string>();
  const unresolved = new Set<string>();
  const state = new Map<string, { all: boolean; names: Set<string> }>();
  const levels = new Map<string, number>();
  const requested = new Map<string, Set<string>>();
  const dynamicFollowed = new Map<string, Set<string>>();
  const queue: Array<{
    sf: SourceFile;
    names: Set<string> | null;
    level: number;
    dynamicOnly?: boolean;
  }> = [];
  let depth = 0;

  const isVirtualSfc = (sourceFile: SourceFile): boolean => {
    const file = sourceFile.getFilePath();
    return repo.virtualToVue.has(file) || file.endsWith(SFC_SUFFIX);
  };

  const enqueue = (target: SourceFile, names: Set<string> | null, level: number): void => {
    const file = target.getFilePath();
    let entry = state.get(file);
    if (!entry) {
      entry = { all: false, names: new Set() };
      state.set(file, entry);
      levels.set(file, level);
      depth = Math.max(depth, level);
    }
    const effectiveLevel = levels.get(file)!;
    if (names !== null) {
      const known = requested.get(file) ?? new Set<string>();
      for (const name of names) known.add(name);
      requested.set(file, known);
    }
    if (entry.all) {
      if (names !== null)
        queue.push({ sf: target, names, level: effectiveLevel, dynamicOnly: true });
      return;
    }
    if (names === null || isVirtualSfc(target)) {
      entry.all = true;
      queue.push({ sf: target, names: null, level: effectiveLevel });
      return;
    }
    const fresh = [...names].filter((name) => !entry!.names.has(name));
    if (fresh.length === 0) return;
    for (const name of fresh) entry.names.add(name);
    queue.push({ sf: target, names: new Set(fresh), level: effectiveLevel });
  };

  const resolve = (sf: SourceFile, spec: string): SourceFile | undefined => {
    const target = resolveSpecifier(repo, sf.getFilePath(), spec);
    if (!target) classifyUnresolvedSpecifier(repo, spec, thirdParty, unresolved);
    return target;
  };

  /** Importierte Namen einer Import-Deklaration; `null` = ganze Datei (Namespace, Seiteneffekt). */
  const importedNames = (declaration: ImportDeclaration): Set<string> | null => {
    if (!declaration.getImportClause()) return null;
    if (declaration.getNamespaceImport()) return null;
    const names = new Set<string>();
    if (declaration.getDefaultImport()) names.add("default");
    for (const named of declaration.getNamedImports()) names.add(named.getName());
    return names.size === 0 ? null : names;
  };

  /** Namen, die eine Top-Level-Anweisung exportiert (`default` für Default-Exporte). */
  const exportedStatementNames = (statement: Statement): string[] => {
    if (Node.isExportAssignment(statement)) return statement.isExportEquals() ? [] : ["default"];
    if (!Node.isModifierable(statement) || !statement.hasModifier(SyntaxKind.ExportKeyword))
      return [];
    const isDefault = statement.hasModifier(SyntaxKind.DefaultKeyword);
    if (Node.isVariableStatement(statement))
      return statement.getDeclarations().map((declaration) => declaration.getName());
    if (Node.isFunctionDeclaration(statement) || Node.isClassDeclaration(statement)) {
      const name = statement.getName();
      return isDefault ? ["default", ...(name ? [name] : [])] : name ? [name] : [];
    }
    return [];
  };

  /** Dynamische Importe in den exportierten Deklarationen der angefragten Namen verfolgen. */
  const followDynamicImports = (sf: SourceFile, level: number): void => {
    const file = sf.getFilePath();
    const names = requested.get(file);
    if (!names || names.size === 0) return;
    const done = dynamicFollowed.get(file) ?? new Set<string>();
    dynamicFollowed.set(file, done);
    const fresh = [...names].filter((name) => !done.has(name));
    if (fresh.length === 0) return;
    for (const name of fresh) done.add(name);
    const wanted = new Set(fresh);
    for (const statement of sf.getStatements()) {
      if (!exportedStatementNames(statement).some((name) => wanted.has(name))) continue;
      for (const call of statement.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        if (call.getExpression().getKind() !== SyntaxKind.ImportKeyword) continue;
        const [argument] = call.getArguments();
        if (!argument || !Node.isStringLiteral(argument)) continue;
        const target = resolve(sf, argument.getLiteralValue());
        if (target) enqueue(target, null, level + 1);
      }
    }
  };

  const processAll = (sf: SourceFile, level: number): void => {
    for (const declaration of sf.getImportDeclarations()) {
      const target = resolve(sf, declaration.getModuleSpecifierValue());
      if (!target) continue;
      enqueue(target, importedNames(declaration), level + 1);
    }
    for (const declaration of sf.getExportDeclarations()) {
      const spec = declaration.getModuleSpecifierValue();
      if (!spec) continue;
      const target = resolve(sf, spec);
      if (!target) continue;
      const named = declaration.getNamedExports();
      if (named.length === 0) {
        enqueue(target, null, level + 1);
        continue;
      }
      enqueue(target, new Set(named.map((element) => element.getName())), level + 1);
    }
    followDynamicImports(sf, level);
  };

  /** Ziel eines lokal gebundenen Namens, der per Import in `sf` hereinkam. */
  const forwardLocalBinding = (sf: SourceFile, local: string, level: number): boolean => {
    for (const declaration of sf.getImportDeclarations()) {
      const namespaceImport = declaration.getNamespaceImport();
      const defaultImport = declaration.getDefaultImport();
      const named = declaration
        .getNamedImports()
        .find((element) => (element.getAliasNode()?.getText() ?? element.getName()) === local);
      const matchesNamespace = namespaceImport?.getText() === local;
      const matchesDefault = defaultImport?.getText() === local;
      if (!named && !matchesNamespace && !matchesDefault) continue;
      const target = resolve(sf, declaration.getModuleSpecifierValue());
      if (!target) return true;
      if (matchesNamespace) enqueue(target, null, level + 1);
      else if (matchesDefault) enqueue(target, new Set(["default"]), level + 1);
      else enqueue(target, new Set([named!.getName()]), level + 1);
      return true;
    }
    return false;
  };

  const forwardName = (sf: SourceFile, name: string, level: number): boolean => {
    let found = false;
    for (const declaration of sf.getExportDeclarations()) {
      const spec = declaration.getModuleSpecifierValue();
      const named = declaration.getNamedExports();
      if (spec && named.length > 0) {
        const match = named.find(
          (element) => (element.getAliasNode()?.getText() ?? element.getName()) === name,
        );
        if (!match) continue;
        const target = resolve(sf, spec);
        found = true;
        if (target) enqueue(target, new Set([match.getName()]), level + 1);
        continue;
      }
      if (spec && named.length === 0) {
        if (declaration.getNamespaceExport()) continue;
        const target = resolve(sf, spec);
        if (!target) continue;
        if (!target.getExportedDeclarations().has(name)) continue;
        enqueue(target, new Set([name]), level + 1);
        found = true;
        continue;
      }
      if (!spec) {
        const match = named.find(
          (element) => (element.getAliasNode()?.getText() ?? element.getName()) === name,
        );
        if (match && forwardLocalBinding(sf, match.getName(), level)) found = true;
      }
    }
    if (found) return true;
    if (name === "default") {
      for (const assignment of sf.getExportAssignments()) {
        if (assignment.isExportEquals()) continue;
        const expression = assignment.getExpression();
        if (!Node.isIdentifier(expression)) continue;
        if (forwardLocalBinding(sf, expression.getText(), level)) return true;
      }
    }
    return false;
  };

  const processNames = (sf: SourceFile, names: Set<string>, level: number): void => {
    const exported = sf.getExportedDeclarations();
    for (const name of names) {
      const declarations = exported.get(name) ?? [];
      const localDeclaration = declarations.some(
        (declaration) => declaration.getSourceFile() === sf,
      );
      if (localDeclaration || !forwardName(sf, name, level)) {
        // Konservativ: lokal deklarierte oder nicht auflösbare Namen ziehen die Datei komplett.
        enqueue(sf, null, level);
        return;
      }
    }
  };

  for (const seed of seeds) enqueue(seed, null, 0);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.dynamicOnly) followDynamicImports(current.sf, current.level);
    else if (current.names === null) processAll(current.sf, current.level);
    else processNames(current.sf, current.names, current.level);
  }

  const files = [...state.keys()]
    .map((p) => repo.project.getSourceFile(p)!)
    .filter(Boolean)
    // Nur die eigentlichen Test-Seeds werden separat unter tests/ kopiert. Importierte Fixtures
    // und Helper dürfen selbst unter __tests__/ oder auf *.test.* liegen und müssen Teil der
    // Test-Closure bleiben; ein pauschales isTestFile-Filter machte solche Bündel unvollständig.
    .filter((sf) => !testSeedPaths.has(sf.getFilePath()));
  return { files, depth, thirdParty, unresolved };
}

/** Test-Verzeichnis-Heuristik für den Closure-Split (Produktionsmodul vs. Test-Helfer). */
const TEST_DIR = /(^|\/)(tests?|__tests__|e2e|cypress|specs?)(\/|$)/i;

export interface SymbolBundleClosure {
  /** Produktionsmodule (→ closure/, migriert), Entry-Closure zuerst. */
  prodFiles: SourceFile[];
  /** Test-erreichte Module in Test-Verzeichnissen (→ tests/, portiert). */
  helperFiles: SourceFile[];
  depth: number;
  thirdParty: Set<string>;
  unresolved: Set<string>;
}

/**
 * Bündel-Closure eines Discovery-Symbols = Entry-Closure ∪ Test-Import-Closure (Protokoll 03
 * K1/D: das Bündel muss im Ziel lauffähig sein). Test-erreichte First-Party-Module außerhalb von
 * Test-Verzeichnissen sind Produktionsmodule, innerhalb Test-Helfer.
 */
export function symbolBundleClosure(
  repo: RepoModel,
  entry: SourceFile,
  tests: SourceFile[],
): SymbolBundleClosure {
  const entryClosure = resolveClosure(repo, [entry]);
  const testClosure = resolveClosure(repo, tests);
  const prodFiles: SourceFile[] = [...entryClosure.files];
  const closurePaths = new Set(prodFiles.map((f) => f.getFilePath() as string));
  const helperFiles: SourceFile[] = [];
  for (const f of testClosure.files) {
    const p = f.getFilePath() as string;
    if (closurePaths.has(p)) continue;
    if (TEST_DIR.test(displayPath(repo, f))) helperFiles.push(f);
    else {
      prodFiles.push(f);
      closurePaths.add(p);
    }
  }
  return {
    prodFiles,
    helperFiles,
    depth: entryClosure.depth,
    thirdParty: new Set([...entryClosure.thirdParty, ...testClosure.thirdParty]),
    unresolved: new Set([...entryClosure.unresolved, ...testClosure.unresolved]),
  };
}

function isFirstPartySource(repo: RepoModel, sourceFile: SourceFile): boolean {
  const relative = path.relative(repo.root, sourceFile.getFilePath());
  if (relative === "" || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  // node_modules liegt unterhalb von repo.root und passiert den Relativpfad-Check; Declaration-
  // Files (auch First-Party-Buildoutput wie packages/*/dist/*.d.ts) sind Typartefakte und kein
  // migrierbarer Quellcode — beides darf der Symbolgraph nicht in die Closure ziehen.
  if (relative.split(/[/\\]/).includes("node_modules")) return false;
  return !sourceFile.isDeclarationFile();
}

function symbolDeclarations(sourceFile: SourceFile, symbolName: string): Node[] {
  const declarations = sourceFile.getExportedDeclarations().get(symbolName) ?? [];
  return [...new Set(declarations)];
}

function importSpecifier(declaration: Node): string | undefined {
  const importDeclaration = declaration.getFirstAncestorByKind(SyntaxKind.ImportDeclaration);
  if (importDeclaration) return importDeclaration.getModuleSpecifierValue();
  const exportDeclaration = declaration.getFirstAncestorByKind(SyntaxKind.ExportDeclaration);
  return exportDeclaration?.getModuleSpecifierValue();
}

function resolveDeclarationClosure(
  repo: RepoModel,
  entryFile: SourceFile,
  roots: Node[],
): Closure | null {
  const seenDeclarations = new Set<string>();
  const fileDepth = new Map<string, number>([[entryFile.getFilePath(), 0]]);
  const thirdParty = new Set<string>();
  const unresolved = new Set<string>();
  const queue: Array<{ declaration: Node; depth: number }> = roots.map((declaration) => ({
    declaration,
    depth: 0,
  }));
  let unsafeLocalResolution = false;

  const enqueue = (declaration: Node, depth: number): void => {
    const sourceFile = declaration.getSourceFile();
    if (!isFirstPartySource(repo, sourceFile) || isTestFile(sourceFile)) return;
    const key = `${sourceFile.getFilePath()}\0${declaration.getStart()}\0${declaration.getEnd()}`;
    if (seenDeclarations.has(key)) return;
    queue.push({ declaration, depth });
    const previous = fileDepth.get(sourceFile.getFilePath());
    if (previous === undefined || depth < previous) {
      fileDepth.set(sourceFile.getFilePath(), depth);
    }
  };

  while (queue.length > 0) {
    const current = queue.shift()!;
    const sourceFile = current.declaration.getSourceFile();
    const declarationKey = `${sourceFile.getFilePath()}\0${current.declaration.getStart()}\0${current.declaration.getEnd()}`;
    if (seenDeclarations.has(declarationKey)) continue;
    seenDeclarations.add(declarationKey);

    const identifiers = [
      ...(Node.isIdentifier(current.declaration) ? [current.declaration] : []),
      ...current.declaration.getDescendantsOfKind(SyntaxKind.Identifier),
    ];
    for (const identifier of identifiers) {
      let symbol = identifier.getSymbol();
      if (!symbol) continue;

      const originalDeclarations = symbol.getDeclarations();
      const moduleSpecifiers = originalDeclarations
        .map(importSpecifier)
        .filter((specifier): specifier is string => specifier !== undefined);
      const aliased = symbol.getAliasedSymbol();
      if (aliased) symbol = aliased;
      const declarations = symbol.getDeclarations();

      for (const specifier of moduleSpecifiers) {
        const target = resolveSpecifier(repo, sourceFile.getFilePath(), specifier);
        if (!target && classifyUnresolvedSpecifier(repo, specifier, thirdParty, unresolved)) {
          unsafeLocalResolution = true;
        }
      }

      for (const declaration of declarations) {
        enqueue(declaration, current.depth + 1);
      }
    }
  }

  if (unsafeLocalResolution) return null;
  const files = [...fileDepth.keys()]
    .map((file) => repo.project.getSourceFile(file))
    .filter((file): file is SourceFile => file !== undefined)
    .filter((file) => !isTestFile(file));
  return {
    files,
    depth: Math.max(0, ...fileDepth.values()),
    thirdParty,
    unresolved,
  };
}

/**
 * Semantische First-Party-Closure eines einzelnen exportierten Symbols.
 *
 * Anders als resolveClosure folgt diese Variante nicht pauschal allen Imports einer Datei,
 * sondern nur Deklarationen, die der TypeScript-Symbolgraph vom Entry aus tatsaechlich
 * referenziert. Die Dateien selbst bleiben unveraendert und werden nicht synthetisch gesliced;
 * die Eingrenzung betrifft ausschliesslich den Kontext-/Metrikumfang des Versions-Harnesses.
 * Kann das Symbol oder ein lokaler Verweis nicht eindeutig aufgeloest werden, faellt die
 * Funktion fail-safe auf die bestehende dateibasierte Closure zurueck.
 */
export function resolveSymbolClosure(
  repo: RepoModel,
  entryFile: SourceFile,
  symbolName: string,
): Closure {
  const roots = symbolDeclarations(entryFile, symbolName);
  if (roots.length === 0) return resolveClosure(repo, [entryFile]);
  return resolveDeclarationClosure(repo, entryFile, roots) ?? resolveClosure(repo, [entryFile]);
}

/**
 * Semantische Abhaengigkeits-Closure einer vollstaendigen Entry-Datei, insbesondere einer Vue-SFC.
 * Der Dateiinhalt bleibt die Einheit; nur ausgehende Abhaengigkeiten werden referenzgenau verfolgt.
 */
export function resolveSourceFileClosure(repo: RepoModel, entryFile: SourceFile): Closure {
  return (
    resolveDeclarationClosure(repo, entryFile, [entryFile]) ?? resolveClosure(repo, [entryFile])
  );
}
