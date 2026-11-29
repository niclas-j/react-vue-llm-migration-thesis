import { Node, SourceFile, SyntaxKind } from "ts-morph";
import * as path from "node:path";
import { RepoModel, SFC_SUFFIX, isTestFile, resolveSpecifier } from "./repo.js";
import { exportedVueComponentNames } from "./vue-component.js";
import type { Portierungsdistanz, SymbolStage } from "./types.js";

export interface TestLink {
  testSf: SourceFile;
  /** aufgelöste First-Party-Zieldateien -> dabei importierte Namen ("*" = default/namespace) */
  targets: Map<string, Set<string>>;
}

interface RuntimeBinding {
  localName: string;
  importedName: string;
  target: SourceFile;
  namespace: boolean;
}

interface SubjectBinding {
  importedName: string;
  target: SourceFile;
  path: string;
}

const subjectPathCache = new WeakMap<RepoModel, WeakMap<SourceFile, Set<string>>>();

function staticString(node: Node | undefined): string | null {
  if (!node) return null;
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
    return node.getLiteralText();
  }
  return null;
}

/** Typ-Verpackungen um ein Subjektargument abtragen (`mount(X as unknown as Y)`). */
function unwrapExpression(node: Node | undefined): Node | undefined {
  let current = node;
  while (
    current &&
    (Node.isParenthesizedExpression(current) ||
      Node.isAsExpression(current) ||
      Node.isTypeAssertion(current) ||
      Node.isSatisfiesExpression(current) ||
      Node.isNonNullExpression(current))
  ) {
    current = current.getExpression();
  }
  return current;
}

function requireReference(
  node: Node | undefined,
): { specifier: string; member: string | null } | null {
  if (!node) return null;
  if (Node.isPropertyAccessExpression(node)) {
    const nested = requireReference(node.getExpression());
    return nested ? { ...nested, member: node.getName() } : null;
  }
  if (!Node.isCallExpression(node) || node.getExpression().getText() !== "require") return null;
  const specifier = staticString(node.getArguments()[0]);
  return specifier ? { specifier, member: null } : null;
}

/** Statische CommonJS-Bindings; dynamische require-Pfade bleiben konservativ unaufgelöst. */
function commonJsBindings(repo: RepoModel, sf: SourceFile): RuntimeBinding[] {
  const bindings: RuntimeBinding[] = [];
  for (const declaration of sf.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const reference = requireReference(declaration.getInitializer());
    if (!reference) continue;
    const target = resolveSpecifier(repo, sf.getFilePath(), reference.specifier);
    if (!target) continue;
    const name = declaration.getNameNode();
    if (Node.isIdentifier(name)) {
      bindings.push({
        localName: name.getText(),
        importedName: reference.member ?? "default",
        target,
        namespace: reference.member === null,
      });
      continue;
    }
    if (!Node.isObjectBindingPattern(name)) continue;
    for (const element of name.getElements()) {
      const localName = element.getNameNode().getText();
      const importedName = element.getPropertyNameNode()?.getText() ?? localName;
      bindings.push({ localName, importedName, target, namespace: false });
    }
  }
  return bindings;
}

/** Import-Graph Test -> Modul (Protokoll 04, Schritt 1 Discover). */
export function buildTestLinks(repo: RepoModel): TestLink[] {
  const links: TestLink[] = [];
  for (const sf of repo.project.getSourceFiles()) {
    if (!isTestFile(sf)) continue;
    const targets = new Map<string, Set<string>>();
    for (const imp of sf.getImportDeclarations()) {
      if (imp.isTypeOnly()) continue;
      const spec = imp.getModuleSpecifierValue();
      const target = resolveSpecifier(repo, sf.getFilePath(), spec);
      if (!target) continue;
      const names = new Set<string>();
      if (imp.getDefaultImport()) names.add("default");
      if (imp.getNamespaceImport()) names.add("*");
      for (const n of imp.getNamedImports()) if (!n.isTypeOnly()) names.add(n.getName());
      const existing = targets.get(target.getFilePath()) ?? new Set();
      for (const n of names) existing.add(n);
      targets.set(target.getFilePath(), existing);
    }
    for (const binding of commonJsBindings(repo, sf)) {
      const existing = targets.get(binding.target.getFilePath()) ?? new Set<string>();
      existing.add(binding.namespace ? "*" : binding.importedName);
      targets.set(binding.target.getFilePath(), existing);
    }
    if (targets.size > 0) links.push({ testSf: sf, targets });
  }
  return links;
}

/**
 * Direkte Tests eines Entry-Symbols: Testdatei importiert die Entry-Datei selbst
 * (Barrels werden über resolveSpecifier nicht durchgereicht — Import muss bei der
 * Entry-Datei oder einem Barrel landen, das wir hier eine Ebene weiterverfolgen).
 */
export function directTests(
  repo: RepoModel,
  links: TestLink[],
  entrySf: SourceFile,
  symbolName: string,
  stufe?: SymbolStage,
): SourceFile[] {
  const entryPath = entrySf.getFilePath();
  // SFC-Dateinamen (button.vue) vs. Import-Aliase (Button) tolerant vergleichen
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const matchesSymbol = (n: string) => norm(n) === norm(symbolName);
  const declarationKey = (declaration: Node): string =>
    `${declaration.getSourceFile().getFilePath()}\0${declaration.getStart()}\0${declaration.getEnd()}`;
  const exported = entrySf.getExportedDeclarations();
  const expectedDeclarations = exported.get(symbolName) ?? exported.get("default") ?? [];
  const expectedDeclarationKeys = new Set(expectedDeclarations.map(declarationKey));
  const exportedNameTargetsEntry = (barrel: SourceFile, exportedName: string): boolean => {
    if (exportedName === "*") return false;
    return (barrel.getExportedDeclarations().get(exportedName) ?? []).some((declaration) =>
      expectedDeclarationKeys.has(declarationKey(declaration)),
    );
  };
  // Memo über alle Links dieses Symbols. Ein Treffer ist kontextunabhängig (es gibt einen
  // realen Re-Export-Pfad); ein Nicht-Treffer gilt nur dann allgemein, wenn kein Zweig am
  // Zyklenabbruch hängengeblieben ist — sonst wäre er nur die Abkürzung dieses einen
  // Aufrufbaums und dürfte nicht wiederverwendet werden.
  const reexportsCache = new Map<string, boolean>();
  const reexportsFrom = (
    barrel: SourceFile,
    expectedName: string,
    visited: Set<string>,
  ): { hit: boolean; truncated: boolean } => {
    const barrelPath = barrel.getFilePath();
    const cacheKey = `${barrelPath}|${expectedName}`;
    const cached = reexportsCache.get(cacheKey);
    if (cached !== undefined) return { hit: cached, truncated: false };
    if (visited.has(barrelPath)) return { hit: false, truncated: true };
    visited.add(barrelPath);

    const found = (): { hit: boolean; truncated: boolean } => {
      reexportsCache.set(cacheKey, true);
      return { hit: true, truncated: false };
    };
    const declarations = barrel.getExportedDeclarations().get(expectedName);
    if (
      declarations?.some((declaration) => declaration.getSourceFile().getFilePath() === entryPath)
    ) {
      return found();
    }
    let truncated = false;
    for (const declaration of barrel.getExportDeclarations()) {
      const specifier = declaration.getModuleSpecifierValue();
      if (!specifier) continue;
      const target = resolveSpecifier(repo, barrelPath, specifier);
      if (!target) continue;
      const named = declaration.getNamedExports();
      const forwardsExpected =
        declaration.isNamespaceExport() ||
        named.length === 0 ||
        named.some((namedExport) => {
          const exported = namedExport.getAliasNode()?.getText() ?? namedExport.getName();
          return matchesSymbol(exported) || norm(exported) === norm(expectedName);
        });
      if (!forwardsExpected) continue;
      if (target.getFilePath() === entryPath) return found();
      const nested = reexportsFrom(target, expectedName, visited);
      if (nested.hit) return found();
      if (nested.truncated) truncated = true;
    }
    if (!truncated) reexportsCache.set(cacheKey, false);
    return { hit: false, truncated };
  };
  const reexportsEntry = (barrel: SourceFile, expectedName: string): boolean =>
    reexportsFrom(barrel, expectedName, new Set<string>()).hit;
  const result: SourceFile[] = [];
  for (const link of links) {
    let direct = false;
    for (const [targetPath, names] of link.targets) {
      if (targetPath === entryPath) {
        direct =
          stufe === "S3"
            ? names.size > 0
            : names.has("*") ||
              names.has("default") ||
              [...names].some(matchesSymbol) ||
              names.size === 0 ||
              entryPath.endsWith(".__sfc.ts");
      } else {
        // Barrel-Ketten verfolgen: Der Test bleibt direkt, wenn sein importierter Symbolname
        // eindeutig bis zur Entry-Datei weitergereicht wird.
        const barrel = repo.project.getSourceFile(targetPath);
        if (!barrel) continue;
        direct =
          [...names].some((name) => exportedNameTargetsEntry(barrel, name)) ||
          ([...names].some(matchesSymbol) && reexportsEntry(barrel, symbolName));
      }
      if (direct) break;
    }
    if (direct) result.push(link.testSf);
  }
  return result;
}

/** Native HTML-/SVG-Tags und Vue-Builtins: ein gleichnamiger Import ist dort nie gemeint. */
const NATIVE_TAGS = new Set(
  (
    "a abbr address area article aside audio b base bdi bdo blockquote body br button canvas " +
    "caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed " +
    "fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe " +
    "img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol " +
    "optgroup option output p param picture pre progress q rp rt ruby s samp script search " +
    "section select slot small source span strong style sub summary sup table tbody td template " +
    "textarea tfoot th thead time title tr track u ul var video wbr svg path g circle rect line " +
    "polyline polygon text defs use symbol image ellipse mask pattern stop clippath lineargradient " +
    "radialgradient foreignobject component transition transition-group keep-alive teleport " +
    "suspense router-link router-view"
  ).split(" "),
);

const VUE_MODULE = /^vue(?:\/|$)/;

const componentIndexCache = new WeakMap<RepoModel, Map<string, Set<string>>>();

function pascalTag(name: string): string {
  const camel = name.replace(/-([A-Za-z0-9])/g, (_, char: string) => char.toUpperCase());
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

function templateText(node: Node | undefined): string | null {
  const literal = staticString(node);
  if (literal !== null) return literal;
  if (!node || !Node.isTemplateExpression(node)) return null;
  return [
    node.getHead().getLiteralText(),
    ...node.getTemplateSpans().map((span) => span.getLiteral().getLiteralText()),
  ].join(" ");
}

function templateTags(template: string): string[] {
  const tags = new Set<string>();
  for (const match of template.matchAll(/<([A-Za-z][\w-]*)(?=[\s/>])/g)) {
    if (!NATIVE_TAGS.has(match[1])) tags.add(match[1]);
  }
  return [...tags];
}

function isFunctionNode(node: Node): boolean {
  return (
    Node.isArrowFunction(node) ||
    Node.isFunctionDeclaration(node) ||
    Node.isFunctionExpression(node) ||
    Node.isMethodDeclaration(node)
  );
}

/**
 * Initialisierer der lexikalisch nächsten `const`/`let`-Deklaration eines Bezeichners — ohne
 * Typchecker, damit gleichnamige Test-Locals je `it`-Block (`const App = { template }`) nicht
 * kollidieren. Parameter verdecken die Suche (dann bleibt der Wert unbekannt).
 */
function localInitializer(identifier: Node): Node | undefined {
  if (!Node.isIdentifier(identifier)) return undefined;
  const name = identifier.getText();
  for (let scope: Node | undefined = identifier.getParent(); scope; scope = scope.getParent()) {
    if (
      isFunctionNode(scope) &&
      (scope as unknown as { getParameters(): { getName(): string }[] })
        .getParameters()
        .some((parameter) => parameter.getName() === name)
    ) {
      return undefined;
    }
    if (!Node.isBlock(scope) && !Node.isSourceFile(scope)) continue;
    for (const statement of scope.getStatements()) {
      if (!Node.isVariableStatement(statement)) continue;
      for (const declaration of statement.getDeclarations()) {
        if (declaration.getName() === name) return unwrapExpression(declaration.getInitializer());
      }
    }
  }
  return undefined;
}

/** Lokale Namen des Vue-Konstruktors (`import Vue from 'vue'`, `const Vue = require('vue')`). */
function vueConstructorNames(sf: SourceFile): Set<string> {
  const names = new Set(["Vue"]);
  for (const imp of sf.getImportDeclarations()) {
    if (!VUE_MODULE.test(imp.getModuleSpecifierValue())) continue;
    const def = imp.getDefaultImport()?.getText();
    if (def) names.add(def);
    const ns = imp.getNamespaceImport()?.getText();
    if (ns) names.add(ns);
  }
  for (const declaration of sf.getVariableDeclarations()) {
    const reference = requireReference(declaration.getInitializer());
    if (reference && VUE_MODULE.test(reference.specifier)) names.add(declaration.getName());
  }
  return names;
}

/** `Vue.extend(X)` bzw. `extend(X)` -> X. */
function extendedComponent(node: Node | undefined): Node | undefined {
  const call = unwrapExpression(node);
  if (!call || !Node.isCallExpression(call)) return undefined;
  if (!/(?:^|\.)extend$/.test(call.getExpression().getText())) return undefined;
  return unwrapExpression(call.getArguments()[0]);
}

/**
 * Wurzel-Komponenten einer Render-Funktion (`render: h => h(X)`, `render(h) { return h(X) }`,
 * Vue 3 `render: () => h(X)`). Nur der Wurzelaufruf zählt — Kinder (`h(X, {}, [h(Y)])`) sind
 * wie verschachteltes JSX kein Subjekt.
 */
function renderRootNames(options: Node): string[] {
  if (!Node.isObjectLiteralExpression(options)) return [];
  const property = options.getProperty("render");
  let fn: Node | undefined;
  if (property && Node.isMethodDeclaration(property)) fn = property;
  else if (property && Node.isPropertyAssignment(property))
    fn = unwrapExpression(property.getInitializer());
  if (
    !fn ||
    (!Node.isArrowFunction(fn) && !Node.isFunctionExpression(fn) && !Node.isMethodDeclaration(fn))
  )
    return [];
  const hNames = new Set(["h"]);
  const first = fn.getParameters()[0];
  if (first && Node.isIdentifier(first.getNameNode())) hNames.add(first.getName());
  const body = fn.getBody();
  if (!body) return [];
  const roots: Node[] = [];
  if (!Node.isBlock(body)) roots.push(body);
  else {
    for (const statement of body.getDescendantsOfKind(SyntaxKind.ReturnStatement)) {
      const expression = statement.getExpression();
      if (expression && statement.getFirstAncestor(isFunctionNode) === fn) roots.push(expression);
    }
  }
  const names: string[] = [];
  for (const root of roots) {
    const call = unwrapExpression(root);
    if (!call || !Node.isCallExpression(call)) continue;
    const callee = call.getExpression();
    if (!Node.isIdentifier(callee) || !hNames.has(callee.getText())) continue;
    const component = unwrapExpression(call.getArguments()[0]);
    if (component && Node.isIdentifier(component)) names.push(component.getText());
  }
  return names;
}

/** First-Party-Vue-Komponenten des Repos nach PascalCase-Namen (für global registrierte Tags). */
function repoComponentIndex(repo: RepoModel): Map<string, Set<string>> {
  const cached = componentIndexCache.get(repo);
  if (cached) return cached;
  const index = new Map<string, Set<string>>();
  const add = (name: string, file: string) => {
    const key = pascalTag(name);
    const files = index.get(key) ?? new Set<string>();
    files.add(file);
    index.set(key, files);
  };
  for (const [vuePath, sf] of repo.vueVirtual) {
    if (!isTestFile(sf)) add(path.basename(vuePath, ".vue"), sf.getFilePath());
  }
  for (const sf of repo.project.getSourceFiles()) {
    const file = sf.getFilePath();
    if (isTestFile(sf) || file.endsWith(SFC_SUFFIX)) continue;
    const fallback = path.basename(file).replace(/\.[^.]+$/, "");
    for (const name of exportedVueComponentNames(sf.getFullText(), fallback, { fileName: file })) {
      add(name, file);
    }
  }
  componentIndexCache.set(repo, index);
  return index;
}

interface BindingScope {
  bindings: Map<string, SubjectBinding>;
  namespaceTargets: Map<string, SourceFile>;
}

function canonicalPath(target: SourceFile, importedName: string): string {
  if (importedName === "*") return target.getFilePath();
  const paths = new Set(
    (target.getExportedDeclarations().get(importedName) ?? []).map((declaration) =>
      declaration.getSourceFile().getFilePath(),
    ),
  );
  return paths.size === 1 ? [...paths][0] : target.getFilePath();
}

function bindingScope(repo: RepoModel, sf: SourceFile): BindingScope {
  const bindings = new Map<string, SubjectBinding>();
  const namespaceTargets = new Map<string, SourceFile>();
  const addBinding = (
    localName: string,
    target: SourceFile,
    importedName: string,
    namespace = false,
  ) => {
    bindings.set(localName, {
      importedName,
      target,
      path: canonicalPath(target, importedName),
    });
    if (namespace) namespaceTargets.set(localName, target);
  };
  for (const imp of sf.getImportDeclarations()) {
    const target = resolveSpecifier(repo, sf.getFilePath(), imp.getModuleSpecifierValue());
    if (!target) continue;
    const def = imp.getDefaultImport()?.getText();
    if (def) addBinding(def, target, "default");
    const ns = imp.getNamespaceImport()?.getText();
    if (ns) addBinding(ns, target, "*", true);
    for (const n of imp.getNamedImports()) {
      addBinding(n.getAliasNode()?.getText() ?? n.getName(), target, n.getName());
    }
  }
  for (const binding of commonJsBindings(repo, sf)) {
    addBinding(binding.localName, binding.target, binding.importedName, binding.namespace);
  }
  return { bindings, namespaceTargets };
}

function resolveBinding(scope: BindingScope, name: string): SubjectBinding | undefined {
  const direct = scope.bindings.get(name);
  if (direct) return direct;
  if (!name.includes(".")) return undefined;
  const [namespace, importedName] = name.split(".", 2);
  const target = scope.namespaceTargets.get(namespace);
  if (!target || !importedName) return undefined;
  return {
    importedName,
    target,
    path: canonicalPath(target, importedName),
  };
}

/** Plugin-Installation mit First-Party-Argument (`Vue.use(uiv)`, `localVue.use(install)`). */
function usesFirstPartyPlugin(sf: SourceFile, scope: BindingScope): boolean {
  return sf.getDescendantsOfKind(SyntaxKind.CallExpression).some((call) => {
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "use") return false;
    const argument = unwrapExpression(call.getArguments()[0]);
    return !!argument && Node.isIdentifier(argument) && scope.bindings.has(argument.getText());
  });
}

/**
 * Subjekt-Gate (Protokoll 04 A2, Amendment 2026-07-06 / Befund A5): Import allein qualifiziert
 * nicht als direkter Test — die Einheit muss das SUBJEKT der Testdatei sein. Eltern-Komponenten-
 * Tests importieren Kinder (für findComponent) oder Hooks (für vi.spyOn-Mocks), ohne sie zu
 * testen; über den reinen Import-Graph (A1) zählten solche Dateien fälschlich als Vertrag und
 * zogen die Eltern-Closure ins Bündel (Label ≠ migrierter Scope, geteilte eingefrorene Tests).
 *
 * Subjekt = was die Datei mountet/rendert (mount/shallowMount/render auf einen Importnamen).
 * S1: Hook-Ebene — die Datei darf KEINE fremde First-Party-Komponente als Subjekt mounten
 *     (renderHook, withSetup, Direktaufruf und Inline-Host-Komponenten bleiben zulässig).
 * S2: die Datei muss das Entry-Symbol selbst als Subjekt mounten/rendern.
 * S3/S4: unverändert Import-Graph — Modul-/Programm-Verträge testen legitim ihre Teile.
 *
 * Transparente Provider/Wrapper werden bis zum ersten First-Party-Kind durchlaufen. Lokale
 * Render-Helfer gelten nur dann als Renderer, wenn ein exportierter Parameter im Helper
 * nachweisbar in render/mount/shallowMount (bzw. react-test-renderer.create) fließt.
 * Andere indirekte Subjekte (z. B. dynamische HOC-Ketten) bleiben konservativ ausgeschlossen.
 *
 * Nur in Vue-Repos zusätzlich die Vue-2-Mount-Formen: `new Vue({ render: h => h(X) })`,
 * `new (Vue.extend(X))()` bzw. `new Ctor()` mit `Ctor = Vue.extend(X)`, `Vue.compile(tpl)`,
 * Optionsobjekte hinter lokalen Bezeichnern (`mount(App)` mit `App = { template }`), Helfer,
 * die selbst eine feste First-Party-Komponente mounten (`mountFromProps`), Parameterfluss durch
 * testlokale Helfer und Template-Strings: ein Tag zählt, wenn er exakt (PascalCase oder
 * kebab-case) einem importierten First-Party-Binding, einer `Vue.component('tag', X)`-
 * Registrierung der Testdatei oder — bei installiertem First-Party-Plugin — einem eindeutigen
 * Komponentennamen des Repos entspricht.
 */
export function mountSubjectPaths(repo: RepoModel, testSf: SourceFile): Set<string> {
  const repoCache = subjectPathCache.get(repo) ?? new WeakMap<SourceFile, Set<string>>();
  subjectPathCache.set(repo, repoCache);
  const cachedSubjects = repoCache.get(testSf);
  if (cachedSubjects) return cachedSubjects;

  const isVue = repo.framework === "vue";
  const testScope = bindingScope(repo, testSf);
  const { bindings, namespaceTargets } = testScope;

  const names = new Set<string>();
  const directPaths = new Set<string>();
  const templates: string[] = [];
  let pluginInstalled = isVue && usesFirstPartyPlugin(testSf, testScope);
  const callName = (call: Node): string | null => {
    if (!Node.isCallExpression(call)) return null;
    return call.getExpression().getText().split(".").pop() ?? null;
  };
  const tagName = (node: Node): string | null => {
    if (Node.isJsxElement(node)) return node.getOpeningElement().getTagNameNode().getText();
    if (Node.isJsxSelfClosingElement(node)) return node.getTagNameNode().getText();
    return null;
  };
  const bindingForName = (name: string): SubjectBinding | undefined =>
    resolveBinding(testScope, name);
  const isJsxTag = (node: Node): boolean =>
    Node.isJsxElement(node) || Node.isJsxSelfClosingElement(node);
  const directJsxChildren = (boundary: Node): Node[] => {
    const descendants = boundary.getDescendants().filter(isJsxTag);
    return descendants.filter((candidate) => {
      let parent = candidate.getParent();
      while (parent && parent !== boundary) {
        if (isJsxTag(parent)) return false;
        parent = parent.getParent();
      }
      return parent === boundary;
    });
  };
  const jsxRoots = (argument: Node): Node[] => {
    if (isJsxTag(argument)) return [argument];
    return directJsxChildren(argument);
  };
  const localComponents = new Map<string, Node>();
  for (const declaration of testSf.getFunctions()) {
    const name = declaration.getName();
    if (name) localComponents.set(name, declaration);
  }
  for (const declaration of testSf.getVariableDeclarations()) {
    const initializer = declaration.getInitializer();
    if (
      !initializer ||
      (!Node.isArrowFunction(initializer) && !Node.isFunctionExpression(initializer))
    )
      continue;
    localComponents.set(declaration.getName(), initializer);
  }
  const transparentWrapper = (name: string, binding: SubjectBinding | undefined): boolean => {
    // DOM-Tags, Third-Party-Provider und inline im Test deklarierte Hosts sind kein
    // First-Party-Migrationssubjekt; ihre ersten First-Party-Kinder sind es potenziell.
    if (!binding) return true;
    const rel = path.relative(repo.root, binding.path).replaceAll("\\", "/");
    const supportPath = /(^|\/)(?:tests?|__tests__|test-utils?|helpers?|support)(\/|$)/i.test(rel);
    const wrapperName = /(?:Provider|Providers|Wrapper|Harness|Host)$/.test(
      name.split(".").pop() ?? name,
    );
    return supportPath && wrapperName;
  };
  const addJsxSubjects = (argument: Node) => {
    const expandingLocal = new Set<string>();
    const visit = (jsx: Node): boolean => {
      const name = tagName(jsx);
      if (!name) return false;
      const binding = bindingForName(name);
      if (binding && !transparentWrapper(name, binding)) {
        names.add(name);
        return true;
      }
      const localComponent = !binding ? localComponents.get(name) : undefined;
      if (localComponent && !expandingLocal.has(name)) {
        expandingLocal.add(name);
        let foundLocalSubject = false;
        for (const root of jsxRoots(localComponent)) {
          if (visit(root)) foundLocalSubject = true;
        }
        expandingLocal.delete(name);
        if (foundLocalSubject) return true;
      }
      let foundNested = false;
      for (const child of directJsxChildren(jsx)) {
        if (visit(child)) foundNested = true;
      }
      // Ein lokaler Test-Provider ohne First-Party-Kind kann selbst das Testsubjekt sein.
      if (!foundNested && binding) {
        names.add(name);
        return true;
      }
      return foundNested;
    };
    for (const root of jsxRoots(argument)) visit(root);
  };
  const objectMountNames = (argument: Node): string[] => {
    if (!Node.isObjectLiteralExpression(argument)) return [];
    const components = argument.getProperty("components");
    if (!components || !Node.isPropertyAssignment(components)) return [];
    const registry = components.getInitializer();
    if (!registry || !Node.isObjectLiteralExpression(registry)) return [];
    const templateProperty = argument.getProperty("template");
    const template =
      templateProperty && Node.isPropertyAssignment(templateProperty)
        ? templateProperty.getInitializer()?.getText().slice(1, -1)
        : "";
    if (!template) return [];
    const mounted: string[] = [];
    for (const property of registry.getProperties()) {
      if (!Node.isShorthandPropertyAssignment(property) && !Node.isPropertyAssignment(property))
        continue;
      const registeredName = property.getName();
      const localName = Node.isShorthandPropertyAssignment(property)
        ? registeredName
        : unwrapExpression(property.getInitializer())?.getText();
      if (!localName) continue;
      const tag = registeredName.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
      if (new RegExp(`<\\s*(?:${registeredName}|${tag})\\b`, "i").test(template)) {
        mounted.push(localName);
      }
    }
    return mounted;
  };

  const isRendererCall = (call: Node, source: SourceFile): boolean => {
    const callee = callName(call);
    if (!callee) return false;
    if (/^(?:render|mount|shallowMount)(?:[A-Z_$][\w$]*)?$/.test(callee)) return true;
    return (
      callee === "create" &&
      source
        .getImportDeclarations()
        .some((imp) => imp.getModuleSpecifierValue() === "react-test-renderer")
    );
  };
  const functionDescriptor = (declaration: Node): { node: Node; parameters: string[] } | null => {
    let candidate = declaration;
    if (Node.isVariableDeclaration(candidate)) {
      const initializer = candidate.getInitializer();
      if (!initializer) return null;
      candidate = initializer;
    }
    if (
      !Node.isArrowFunction(candidate) &&
      !Node.isFunctionDeclaration(candidate) &&
      !Node.isFunctionExpression(candidate) &&
      !Node.isMethodDeclaration(candidate)
    ) {
      return null;
    }
    return {
      node: candidate,
      parameters: candidate.getParameters().map((parameter) => parameter.getName()),
    };
  };

  /** Argumente, die innerhalb von `scope` gemountet werden (Renderer-Aufrufe, in Vue-Repos
   *  zusätzlich `new Vue(opts)`, `new (Vue.extend(X))()`/`new Ctor()` und `Vue.compile(tpl)`). */
  const mountedArguments = (scope: Node, source: SourceFile): Node[] => {
    const mounted: Node[] = [];
    for (const call of scope.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (isRendererCall(call, source)) {
        const argument = unwrapExpression(call.getArguments()[0]);
        if (argument) mounted.push(argument);
      }
    }
    if (!isVue) return mounted;
    const vueNames = vueConstructorNames(source);
    for (const call of scope.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (
        Node.isPropertyAccessExpression(callee) &&
        callee.getName() === "compile" &&
        vueNames.has(callee.getExpression().getText())
      ) {
        const argument = unwrapExpression(call.getArguments()[0]);
        if (argument) mounted.push(argument);
      }
    }
    for (const expression of scope.getDescendantsOfKind(SyntaxKind.NewExpression)) {
      const constructor = unwrapExpression(expression.getExpression());
      if (!constructor) continue;
      if (Node.isIdentifier(constructor) && vueNames.has(constructor.getText())) {
        const options = unwrapExpression(expression.getArguments()[0]);
        if (options) mounted.push(options);
        continue;
      }
      const extended =
        extendedComponent(constructor) ??
        (Node.isIdentifier(constructor)
          ? extendedComponent(localInitializer(constructor))
          : undefined);
      if (extended) mounted.push(extended);
    }
    return mounted;
  };

  /** Vue-Optionsobjekt hinter einem Argument (direkt oder über einen lokalen Bezeichner). */
  const componentOptions = (argument: Node): Node | undefined => {
    const options = Node.isIdentifier(argument) ? localInitializer(argument) : argument;
    return options && Node.isObjectLiteralExpression(options) ? options : undefined;
  };
  const optionTemplate = (options: Node): string | null => {
    if (!Node.isObjectLiteralExpression(options)) return null;
    const property = options.getProperty("template");
    if (!property || !Node.isPropertyAssignment(property)) return null;
    return templateText(unwrapExpression(property.getInitializer()));
  };
  /** Vue-spezifische Subjektnamen eines gemounteten Arguments (im Scope seiner Datei). */
  const vueArgumentNames = (argument: Node, collectTemplate: (text: string) => void): string[] => {
    const found: string[] = [];
    const options = componentOptions(argument);
    if (options) {
      found.push(...renderRootNames(options), ...objectMountNames(options));
      const template = optionTemplate(options);
      if (template !== null) collectTemplate(template);
    }
    const template = templateText(argument);
    if (template !== null) collectTemplate(template);
    return found;
  };

  const addArgumentSubjects = (argument: Node) => {
    addJsxSubjects(argument);
    if (Node.isIdentifier(argument)) names.add(argument.getText());
    for (const name of objectMountNames(argument)) names.add(name);
    if (isVue) {
      for (const name of vueArgumentNames(argument, (text) => templates.push(text))) {
        names.add(name);
      }
    }
  };

  interface HelperSummary {
    /** Parameterindizes, die nachweislich gemountet werden. */
    indexes: Set<number>;
    /** Feste First-Party-Subjekte, die der Helper selbst mountet (nur Vue). */
    paths: Set<string>;
    pluginInstalled: boolean;
  }
  const summarizeHelper = (
    fn: { node: Node; parameters: string[] },
    source: SourceFile,
    scope: BindingScope | null,
  ): HelperSummary => {
    const summary: HelperSummary = { indexes: new Set(), paths: new Set(), pluginInstalled: false };
    const parameters = new Set(fn.parameters);
    for (const argument of mountedArguments(fn.node, source)) {
      const resolved =
        isVue && Node.isIdentifier(argument) ? localInitializer(argument) : undefined;
      const usedNames = new Set(
        [argument, ...(resolved ? [resolved] : [])].flatMap((node) => [
          ...(Node.isIdentifier(node) ? [node.getText()] : []),
          ...node.getDescendantsOfKind(SyntaxKind.Identifier).map((id) => id.getText()),
        ]),
      );
      fn.parameters.forEach((parameter, index) => {
        if (usedNames.has(parameter)) summary.indexes.add(index);
      });
      if (!isVue || !scope) continue;
      const fixed = [
        ...(Node.isIdentifier(argument) ? [argument.getText()] : []),
        ...vueArgumentNames(argument, () => undefined),
      ];
      for (const name of fixed) {
        if (parameters.has(name)) continue;
        const binding = resolveBinding(scope, name);
        if (binding && !transparentWrapper(name, binding)) summary.paths.add(binding.path);
      }
    }
    if (isVue && scope) summary.pluginInstalled = usesFirstPartyPlugin(source, scope);
    return summary;
  };
  const helperSummaryCache = new Map<string, HelperSummary>();
  const importedHelperSummary = (binding: SubjectBinding): HelperSummary => {
    const cacheKey = `${binding.target.getFilePath()}\0${binding.importedName}`;
    const cached = helperSummaryCache.get(cacheKey);
    if (cached) return cached;
    const summary: HelperSummary = { indexes: new Set(), paths: new Set(), pluginInstalled: false };
    const declarations = binding.target.getExportedDeclarations().get(binding.importedName) ?? [];
    for (const declaration of declarations) {
      const fn = functionDescriptor(declaration);
      if (!fn) continue;
      const scope = isVue ? bindingScope(repo, declaration.getSourceFile()) : null;
      // React-Pfad unverändert: Renderer-Erkennung im Scope des aufgelösten Importziels.
      const source = isVue ? declaration.getSourceFile() : binding.target;
      const partial = summarizeHelper(fn, source, scope);
      for (const index of partial.indexes) summary.indexes.add(index);
      for (const file of partial.paths) summary.paths.add(file);
      summary.pluginInstalled ||= partial.pluginInstalled;
    }
    helperSummaryCache.set(cacheKey, summary);
    return summary;
  };
  const helperBinding = (call: Node): SubjectBinding | undefined => {
    if (!Node.isCallExpression(call)) return undefined;
    const expression = call.getExpression();
    if (Node.isIdentifier(expression)) return bindings.get(expression.getText());
    if (!Node.isPropertyAccessExpression(expression)) return undefined;
    const namespace = expression.getExpression().getText();
    const target = namespaceTargets.get(namespace);
    if (!target) return undefined;
    const importedName = expression.getName();
    return {
      importedName,
      target,
      path: canonicalPath(target, importedName),
    };
  };
  // Testlokale Helfer: ihr Rumpf wird ohnehin mitgescannt, hier zählt nur der Parameterfluss.
  const localHelperSummary = (call: Node): HelperSummary | undefined => {
    if (!isVue || !Node.isCallExpression(call)) return undefined;
    const expression = call.getExpression();
    if (!Node.isIdentifier(expression) || bindings.has(expression.getText())) return undefined;
    const declaration = localComponents.get(expression.getText());
    const fn = declaration && functionDescriptor(declaration);
    return fn ? summarizeHelper(fn, testSf, null) : undefined;
  };

  for (const argument of mountedArguments(testSf, testSf)) addArgumentSubjects(argument);
  for (const call of testSf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const binding = helperBinding(call);
    // First-Party-Helfer mit Renderer-Namen (`mountFromProps`) mounten ggf. eine feste Komponente.
    if (isRendererCall(call, testSf) && !(isVue && binding)) continue;
    const summary = binding ? importedHelperSummary(binding) : localHelperSummary(call);
    if (!summary) continue;
    for (const index of summary.indexes) {
      const argument = unwrapExpression(call.getArguments()[index]);
      if (argument) addArgumentSubjects(argument);
    }
    for (const file of summary.paths) directPaths.add(file);
    if (summary.pluginInstalled) pluginInstalled = true;
  }

  if (isVue && templates.length > 0) {
    const registrations = new Map<string, string>();
    for (const call of testSf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "component") continue;
      const [tag, component] = call.getArguments().map((argument) => unwrapExpression(argument));
      const tagText = staticString(tag);
      if (tagText && component && Node.isIdentifier(component)) {
        registrations.set(pascalTag(tagText), component.getText());
      }
    }
    for (const template of templates) {
      for (const tag of templateTags(template)) {
        const pascal = pascalTag(tag);
        for (const [localName] of bindings) {
          if (!namespaceTargets.has(localName) && pascalTag(localName) === pascal) {
            names.add(localName);
          }
        }
        const registered = registrations.get(pascal);
        if (registered) names.add(registered);
        const global = pluginInstalled ? repoComponentIndex(repo).get(pascal) : undefined;
        if (global?.size === 1) directPaths.add([...global][0]);
      }
    }
  }

  const subjects = new Set<string>(directPaths);
  for (const name of names) {
    const binding = bindingForName(name);
    if (binding) subjects.add(binding.path);
  }
  repoCache.set(testSf, subjects);
  return subjects;
}

export function filterSubjectTests(
  repo: RepoModel,
  stufe: string,
  entrySf: SourceFile,
  testSfs: SourceFile[],
): SourceFile[] {
  if (stufe !== "S1" && stufe !== "S2") return testSfs;
  const entryPath = entrySf.getFilePath();
  return testSfs.filter((t) => {
    const subjects = mountSubjectPaths(repo, t);
    if (stufe === "S2") return subjects.has(entryPath);
    return ![...subjects].some((p) => p !== entryPath);
  });
}

/**
 * E2E-Specs (Playwright/Cypress) importieren das Programm nicht — sie zählen als direkte
 * Tests des S4-Artefakts des Repos (Protokoll 04, Amendment zu Protokoll 03: S4 = E2E oder Unit).
 */
export function e2eTestFiles(repo: RepoModel): SourceFile[] {
  return repo.project.getSourceFiles().filter((sf) => {
    if (!isTestFile(sf) && !/\/(e2e|cypress)\//.test(sf.getFilePath())) return false;
    const text = sf.getFullText();
    return /@playwright\/test|from\s+['"]cypress['"]|\bcy\.\w+\(/.test(text);
  });
}

export function countTestCases(text: string): { numTests: number; numAssertions: number } {
  const numTests = (
    text.match(
      /\b(?:it|test)(?:\.(?:each|only|skip|todo|concurrent)\([^)]*\)|\.(?:only|skip|todo|concurrent))*\s*\(/g,
    ) ?? []
  ).length;
  const numAssertions = (text.match(/\bexpect\s*\(/g) ?? []).length;
  return { numTests, numAssertions };
}

/** Heuristik Protokoll 04 A4: framework-API-Signale schlagen DOM-Signale. */
export function classifyPortierungsdistanz(testTexts: string[]): Portierungsdistanz {
  const all = testTexts.join("\n");
  const frameworkApi =
    /\brenderHook\s*\(/.test(all) ||
    /@vue\/test-utils/.test(all) ||
    /\b(?:mount|shallowMount)\s*\(/.test(all) ||
    /\bwrapper\.vm\b/.test(all) ||
    /react-test-renderer/.test(all) ||
    /\bwithSetup\s*\(/.test(all);
  if (frameworkApi) return "framework-api-zentriert";
  const dom =
    /@testing-library\//.test(all) ||
    /\bscreen\s*\./.test(all) ||
    /\bfireEvent\b|\buserEvent\b/.test(all);
  if (dom) return "dom-zentriert";
  return "unbestimmt";
}

/** vi.mock/jest.mock auf Pfade innerhalb der Closure (Protokoll 04 D2). */
export function mocksOnClosure(
  repo: RepoModel,
  testSfs: SourceFile[],
  closurePaths: Set<string>,
): string[] {
  const hits = new Set<string>();
  for (const sf of testSfs) {
    const text = sf.getFullText();
    for (const m of text.matchAll(/\b(?:vi|jest)\.(?:mock|doMock)\(\s*['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      const target = resolveSpecifier(repo, sf.getFilePath(), spec);
      if (target && closurePaths.has(target.getFilePath())) {
        hits.add(path.relative(repo.root, target.getFilePath()));
      }
    }
  }
  return [...hits];
}
