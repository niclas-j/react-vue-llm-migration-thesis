/**
 * Modellfreie Regeln für „private Verträge" portierter Zieltests: Der Port koppelt den Test an
 * Objekte, die nur der Test kennt (eigene Schlüssel, nachgebaute Pakete), an unvollständige
 * Modul-Mocks oder an Spies, die niemand anlegt. Reine Analyse für `scan:testport`; kein Gate.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "ts-parser";
import { migrateTargets, type BundleContext } from "./bundle.js";
import { calleeChain, parse } from "./testcode-signatures.js";

export type VertragsTyp =
  | "test-eigener-schluessel"
  | "nachbau-geteilter-zustand"
  | "nachbau-statt-import-heuristisch"
  | "modul-mock-unvollstaendig"
  | "modul-mock-erzwingt-umbau"
  | "spy-ohne-setup"
  | "spy-ohne-setup-heuristisch"
  | "vue-aktualisierung-ohne-await";

export interface VertragsTreffer {
  typ: VertragsTyp;
  beleg: string;
  /** Modulpfad des `vi.mock` (nur Modul-Mock-Regeln). */
  mockSpec?: string;
}

export interface TestDatei {
  /** Pfad im Zielgerüst. */
  rel: string;
  content: string;
  /** Quelldatei des Originals (Quell-Framework), falls vorhanden. */
  original?: { rel: string; content: string };
}

/** Pakete der Framework- und Testinfrastruktur: ihr Ersatz im Ziel ist idiomatische Übersetzung. */
const INFRASTRUKTUR =
  /^(?:react|react-dom|react-is|react-test-renderer|preact|vue|vue-demi|@vue\/.*|@testing-library\/.*|vitest|@vitest\/.*|jest|@jest\/.*|jest-.*|enzyme|enzyme-.*|@types\/.*|sinon|chai|msw|@mswjs\/.*|happy-dom|jsdom)$/;

const SPY_MATCHER =
  /^(?:toHaveBeenCalled|toHaveBeenCalledTimes|toHaveBeenCalledWith|toHaveBeenLastCalledWith|toHaveBeenNthCalledWith|toBeCalled|toBeCalledTimes|toBeCalledWith|lastCalledWith|nthCalledWith|toHaveReturned|toHaveReturnedTimes|toHaveReturnedWith|toHaveLastReturnedWith|toHaveNthReturnedWith|toReturn|toReturnWith)$/;

function anhaengen<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function packageRoot(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function stripModuleExtension(rel: string): string {
  return rel.replace(/\.(?:[cm]?[jt]sx?|vue)$/, "").replace(/\/index$/, "");
}

function line(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

interface ImportBinding {
  local: string;
  imported: string;
  spec: string;
  typeOnly: boolean;
}

function importBindings(source: ts.SourceFile): ImportBinding[] {
  const out: ImportBinding[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const spec = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (!clause) continue;
    const typeOnly = clause.isTypeOnly;
    if (clause.name) out.push({ local: clause.name.text, imported: "default", spec, typeOnly });
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements)
        out.push({
          local: element.name.text,
          imported: (element.propertyName ?? element.name).text,
          spec,
          typeOnly: typeOnly || element.isTypeOnly,
        });
    if (bindings && ts.isNamespaceImport(bindings))
      out.push({ local: bindings.name.text, imported: "*", spec, typeOnly });
  }
  return out;
}

/** Bezeichner, auf dem ein Ausdruck wie `Modul.x ?? Modul.default` oder `(a as T)!` aufsetzt. */
function wurzel(expression: ts.Expression): string | null {
  let node: ts.Expression = expression;
  for (;;) {
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      node = node.expression;
    else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      node = node.expression;
    else if (
      ts.isBinaryExpression(node) &&
      [
        ts.SyntaxKind.QuestionQuestionToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.AmpersandAmpersandToken,
      ].includes(node.operatorToken.kind)
    )
      node = node.left;
    else break;
  }
  return ts.isIdentifier(node) ? node.text : null;
}

/** Laufzeitwirksame Deklarationen (const/let/var, function, class) mit Zeile, auf allen Ebenen.
 *  Umbenennungen echter Importe (`const x = Modul.x`) zählen nicht als Nachbau. */
function declarations(
  source: ts.SourceFile,
  importe: ReadonlySet<string> = new Set(),
): Map<string, number> {
  const out = new Map<string, number>();
  const add = (name: ts.BindingName | undefined, node: ts.Node) => {
    if (!name) return;
    if (ts.isIdentifier(name)) {
      if (!out.has(name.text)) out.set(name.text, line(source, node));
    } else
      for (const element of name.elements)
        if (!ts.isOmittedExpression(element)) add(element.name, node);
  };
  const visit = (node: ts.Node): void => {
    // Ohne Initialisierer ist es ein Platzhalter für einen späteren Import (`await import(…)`).
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      !importe.has(wurzel(node.initializer) ?? "")
    )
      add(node.name, node);
    else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name)
      add(node.name, node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function workspaceModule(ctx: BundleContext, spec: string, fromRel: string): string | null {
  const resolved = ctx.resolveTargetRel(spec, fromRel);
  if (resolved) return stripModuleExtension(resolved);
  if (spec.startsWith("src/")) return stripModuleExtension(spec);
  return null;
}

/** Datei im Zielgerüst zu einem Modulpfad ohne Endung. */
function moduleFile(scaffold: string, module: string): string | null {
  for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".vue"])
    for (const candidate of [module + ext, `${module}/index${ext}`])
      if (fs.existsSync(path.join(scaffold, candidate))) return candidate;
  return null;
}

interface Rollen {
  loesung: Set<string>;
  fest: Set<string>;
  helfer: Set<string>;
}

function rollen(ctx: BundleContext): Rollen {
  const loesung = new Set(migrateTargets(ctx).map((t) => stripModuleExtension(t.target)));
  return {
    loesung,
    fest: new Set(
      ctx.agnosticFiles
        .map((file) => stripModuleExtension(ctx.srcToTarget(file.rel)))
        .filter((module) => !loesung.has(module)),
    ),
    helfer: new Set(
      ctx.helperBundle.map((file) => stripModuleExtension(ctx.srcToTarget(file.rel))),
    ),
  };
}

/**
 * Regel A: Der Test erzeugt einen Provide-/Context-Schlüssel selbst (`Symbol()`, `createContext()`,
 * `InjectionKey`) und stellt darüber Werte bereit. Produktcode kann diesen Schlüssel nicht
 * importieren, ein `inject`/`useContext` der Lösung erreicht den Wert nie.
 */
export function testEigenerSchluessel(file: TestDatei): VertragsTreffer[] {
  if (file.original && eigeneSchluessel(file.original.content).size > 0) return [];
  return [...eigeneSchluessel(file.content)].map(([name, key]) => ({
    typ: "test-eigener-schluessel" as const,
    beleg: `${file.rel}:${key.line} ${name} = ${key.art}, als Provide-Schlüssel genutzt in Z. ${key.use}`,
  }));
}

/** Testlokale Schlüssel mit Provide-Verwendung (Name -> Deklarations-/Verwendungszeile). */
function eigeneSchluessel(
  content: string,
): Map<string, { line: number; art: string; use: number }> {
  const source = parse(content);
  const keys = new Map<string, { line: number; art: string }>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let init: ts.Expression = node.initializer;
      while (ts.isAsExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
      const typ = node.type?.getText(source) ?? "";
      let art: string | null = null;
      if (ts.isCallExpression(init)) {
        const chain = calleeChain(init.expression)?.join(".");
        if (chain === "Symbol" || chain === "Symbol.for") art = "Symbol()";
        else if (chain === "createContext" || chain === "React.createContext")
          art = "createContext()";
      }
      if (!art && /\bInjectionKey\b/.test(typ)) art = "InjectionKey";
      if (art) keys.set(node.name.text, { line: line(source, node), art });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const result = new Map<string, { line: number; art: string; use: number }>();
  if (keys.size === 0) return result;

  const uses = new Map<string, number>();
  const use = (name: string, node: ts.Node) => {
    if (keys.has(name) && !uses.has(name)) uses.set(name, line(source, node));
  };
  const scan = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const chain = calleeChain(node.expression);
      const first = node.arguments[0];
      if (chain && chain[chain.length - 1] === "provide" && first && ts.isIdentifier(first))
        use(first.text, node);
    }
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "provide" &&
      ts.isObjectLiteralExpression(node.initializer)
    )
      for (const property of node.initializer.properties)
        if (
          property.name &&
          ts.isComputedPropertyName(property.name) &&
          ts.isIdentifier(property.name.expression)
        )
          use(property.name.expression.text, property);
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "Provider" &&
      ts.isIdentifier(node.expression)
    )
      use(node.expression.text, node);
    ts.forEachChild(node, scan);
  };
  scan(source);
  for (const [name, use] of uses) result.set(name, { ...keys.get(name)!, use });
  return result;
}

/** Namen, die Zustand tragen oder teilen: Hooks, Fabriken, Provider/Context/Store, Atome. */
const ZUSTANDSTRAEGER =
  /^(?:use[A-Z]\w*|create[A-Z]\w*|atom\w*|\w*(?:Provider|Context|Store|store|Atom|Client|client))$/;

/** Lokale Klassen und mit `new Map/Set/WeakMap/…` oder `reactive/ref` belegte Bezeichner. */
function zustandsDeklarationen(source: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name) out.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      if (
        (ts.isNewExpression(init) &&
          /^(?:Map|Set|WeakMap|WeakSet|EventTarget)$/.test(init.expression.getText(source))) ||
        (ts.isCallExpression(init) &&
          /^(?:reactive|ref|shallowRef|createStore)$/.test(init.expression.getText(source)))
      )
        out.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/**
 * Regel B: Der Original-Test importiert Namen aus einem Paket bzw. Erstmodul, der Port baut sie
 * lokal nach. Teilt sich das Paket mit dem Produktcode (Closure importiert es ebenfalls), liest die
 * Lösung den echten bzw. ihren eigenen Nachbau, der Test den privaten: kein gemeinsamer Zustand.
 */
export function nachbauStattImport(
  ctx: BundleContext,
  file: TestDatei,
  installiert: ReadonlySet<string>,
): VertragsTreffer[] {
  if (!file.original) return [];
  const original = parse(file.original.content);
  const port = parse(file.content);
  const portImports = new Set(importBindings(port).map((binding) => binding.local));
  const lokal = declarations(port, portImports);
  const closurePakete = new Set<string>();
  for (const closureFile of ctx.closureBundle)
    for (const binding of importBindings(parse(closureFile.content)))
      if (!binding.spec.startsWith(".") && !ctx.resolveTargetRel(binding.spec, closureFile.rel))
        closurePakete.add(packageRoot(binding.spec));

  const lokalerZustand = zustandsDeklarationen(port);
  const hits: VertragsTreffer[] = [];
  const paketNamen = new Map<string, string[]>();
  const modulNamen = new Map<string, string[]>();
  for (const binding of importBindings(original)) {
    if (binding.typeOnly || binding.imported === "*" || binding.imported === "default") continue;
    if (portImports.has(binding.local) || !lokal.has(binding.local)) continue;
    const modul = workspaceModule(ctx, binding.spec, file.original.rel);
    if (modul) {
      anhaengen(modulNamen, binding.spec, binding.local);
      continue;
    }
    if (binding.spec.startsWith(".")) continue;
    const paket = packageRoot(binding.spec);
    if (INFRASTRUKTUR.test(paket)) continue;
    anhaengen(paketNamen, binding.spec, binding.local);
  }
  for (const [spec, namen] of paketNamen) {
    const paket = packageRoot(spec);
    const geteilt =
      closurePakete.has(paket) &&
      namen.some((name) => ZUSTANDSTRAEGER.test(name) || lokalerZustand.has(name));
    const belegZeilen = namen.map((name) => `${name} Z. ${lokal.get(name)}`).join(", ");
    hits.push({
      typ: geteilt ? "nachbau-geteilter-zustand" : "nachbau-statt-import-heuristisch",
      beleg:
        `${file.rel}:${Math.min(...namen.map((name) => lokal.get(name)!))} lokaler Nachbau von ` +
        `'${spec}' (${belegZeilen}); Original ${file.original.rel} importiert das Paket` +
        `${installiert.has(paket) ? "" : ", im Ziel nicht installiert"}` +
        `${geteilt ? ", Produktcode nutzt dasselbe Paket" : ""}`,
    });
  }
  for (const [spec, namen] of modulNamen)
    hits.push({
      typ: "nachbau-statt-import-heuristisch",
      beleg:
        `${file.rel}:${Math.min(...namen.map((name) => lokal.get(name)!))} lokaler Nachbau von ` +
        `Erstmodul '${spec}' (${namen.map((name) => `${name} Z. ${lokal.get(name)}`).join(", ")}); ` +
        `Produktcode nutzt die Originale, die Identität unterscheidet sich`,
    });
  return hits;
}

/** `vi.mock(spec, () => ({ … }))` ohne importOriginal und ohne Spread. */
function geschlosseneMocks(
  source: ts.SourceFile,
): Array<{ spec: string; keys: Set<string>; line: number }> {
  const found: Array<{ spec: string; keys: Set<string>; line: number }> = [];
  const objectOf = (fn: ts.ArrowFunction | ts.FunctionExpression) => {
    let body: ts.Node | undefined = fn.body;
    if (body && ts.isBlock(body)) body = body.statements.find(ts.isReturnStatement)?.expression;
    while (body && ts.isParenthesizedExpression(body)) body = body.expression;
    return body && ts.isObjectLiteralExpression(body) ? body : null;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const chain = calleeChain(node.expression);
      const factory = node.arguments[1];
      if (
        chain?.length === 2 &&
        (chain[0] === "vi" || chain[0] === "jest") &&
        (chain[1] === "mock" || chain[1] === "doMock") &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        factory &&
        (ts.isArrowFunction(factory) || ts.isFunctionExpression(factory)) &&
        factory.parameters.length === 0
      ) {
        const object = objectOf(factory);
        if (object && !object.properties.some(ts.isSpreadAssignment)) {
          const keys = new Set<string>();
          for (const property of object.properties)
            if (
              property.name &&
              (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
            )
              keys.add(property.name.text);
          found.push({ spec: node.arguments[0].text, keys, line: line(source, node) });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Bezeichner, die beim Laden des Moduls ausgewertet werden (außerhalb von Funktionsrümpfen). */
function topLevelReferences(
  source: ts.SourceFile,
  names: ReadonlySet<string>,
): Map<string, number> {
  const out = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessor(node) ||
      ts.isSetAccessor(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isImportDeclaration(node) ||
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)
    )
      return;
    if (ts.isIdentifier(node) && names.has(node.text) && !out.has(node.text)) {
      const parent = node.parent;
      const isName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node);
      if (!isName) out.set(node.text, line(source, node));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const IMPORT_SPEC_ALL =
  /(?:from\s*|import\s*\(\s*|import\s+|export\s+\*\s+from\s*|export\s*\{[^}]*\}\s*from\s*)(['"])([^'"]+)\1/g;

interface Modul {
  /** Pfad, unter dem Importe aufgelöst werden (Quellpfad bei Lösungsmodulen). */
  rel: string;
  /** Anzeigepfad im Zielgerüst. */
  ziel: string;
  content: string;
  rolle: "loesung" | "fest";
}

/** Module des Zielprojekts; Lösungsmodule mit dem Quellcode der Closure, weil das Gerüst dort nur
 *  Stubs enthält und eine treue Portierung dieselben Importe trägt. */
function zielModule(ctx: BundleContext): Map<string, Modul> {
  const { loesung } = rollen(ctx);
  const out = new Map<string, Modul>();
  for (const file of ctx.closureBundle) {
    const ziel = ctx.srcToTarget(file.rel);
    const module = stripModuleExtension(ziel);
    const scaffoldFile = path.join(ctx.scaffold, ziel);
    if (loesung.has(module))
      out.set(module, { rel: file.rel, ziel, content: file.content, rolle: "loesung" });
    else
      out.set(module, {
        rel: ziel,
        ziel,
        content: fs.existsSync(scaffoldFile) ? fs.readFileSync(scaffoldFile, "utf8") : file.content,
        rolle: "fest",
      });
  }
  return out;
}

/** Vom Test aus erreichbare Module; gemockte Module werden nicht weiterverfolgt. */
function erreichbareModule(
  ctx: BundleContext,
  start: TestDatei,
  module: ReadonlyMap<string, Modul>,
  gemockt: ReadonlySet<string>,
  helferZiele: ReadonlySet<string>,
): Set<string> {
  const seen = new Set<string>();
  const queue: Array<{ rel: string; content: string }> = [start];
  while (queue.length) {
    const { rel, content } = queue.pop()!;
    for (const match of content.matchAll(IMPORT_SPEC_ALL)) {
      const target = workspaceModule(ctx, match[2], rel);
      if (!target || seen.has(target)) continue;
      seen.add(target);
      if (gemockt.has(target)) continue;
      const bekannt = module.get(target);
      if (bekannt) queue.push(bekannt);
      else if (helferZiele.has(target)) {
        const file = moduleFile(ctx.scaffold, target);
        if (file)
          queue.push({
            rel: file,
            content: fs.readFileSync(path.join(ctx.scaffold, file), "utf8"),
          });
      }
    }
  }
  return seen;
}

/**
 * Regel C: `vi.mock` ersetzt ein Erstmodul vollständig, ein Modul im Testgraphen importiert davon
 * einen Namen, den die Factory nicht liefert, und wertet ihn schon beim Laden aus; Vitest wirft dann
 * beim Import. Ist der Importeur fest vorgegeben, scheitert jede Lösung (`modul-mock-unvollstaendig`);
 * ist er ein Lösungsmodul, besteht nur eine Lösung, die von der Modulstruktur der Quelle abweicht
 * (`modul-mock-erzwingt-umbau`).
 */
export function modulMockUnvollstaendig(ctx: BundleContext, file: TestDatei): VertragsTreffer[] {
  const source = parse(file.content);
  const mocks = geschlosseneMocks(source)
    .map((mock) => ({ ...mock, module: workspaceModule(ctx, mock.spec, file.rel) }))
    .filter((mock): mock is typeof mock & { module: string } => mock.module !== null);
  if (mocks.length === 0) return [];
  const { loesung, helfer } = rollen(ctx);
  const module = zielModule(ctx);
  const gemockt = new Set(mocks.map((mock) => mock.module));
  const erreichbar = erreichbareModule(ctx, file, module, gemockt, helfer);
  const hits: VertragsTreffer[] = [];
  for (const mock of mocks) {
    const fehlend: Record<Modul["rolle"], string[]> = { fest: [], loesung: [] };
    for (const name of erreichbar) {
      const importer = module.get(name);
      if (!importer || gemockt.has(name) || /\.vue$/.test(importer.rel)) continue;
      const parsed = parse(importer.content);
      const namen = new Map<string, string>();
      for (const binding of importBindings(parsed))
        if (
          !binding.typeOnly &&
          binding.imported !== "*" &&
          workspaceModule(ctx, binding.spec, importer.rel) === mock.module &&
          !mock.keys.has(binding.imported)
        )
          namen.set(binding.local, binding.imported);
      if (namen.size === 0) continue;
      for (const [local, zeile] of topLevelReferences(parsed, new Set(namen.keys())))
        fehlend[importer.rolle].push(
          `${namen.get(local)} (${importer.rolle === "loesung" ? `Quelle ${importer.rel}` : importer.ziel}:${zeile})`,
        );
    }
    const art = loesung.has(mock.module) ? "Lösungsmodul" : "festes Modul";
    if (fehlend.fest.length)
      hits.push({
        typ: "modul-mock-unvollstaendig",
        mockSpec: mock.spec,
        beleg: `${file.rel}:${mock.line} vi.mock('${mock.spec}', ${art}) ohne ${fehlend.fest.join(", ")}; feste Datei wertet den Namen beim Laden aus`,
      });
    else if (fehlend.loesung.length)
      hits.push({
        typ: "modul-mock-erzwingt-umbau",
        mockSpec: mock.spec,
        beleg: `${file.rel}:${mock.line} vi.mock('${mock.spec}', ${art}) ohne ${fehlend.loesung.join(", ")}; Lösungsmodule der Quelle werten den Namen beim Laden aus`,
      });
  }
  return hits;
}

function rootIdentifier(expression: ts.Expression): ts.Identifier | null {
  let current: ts.Expression = expression;
  for (;;) {
    if (ts.isIdentifier(current)) return current;
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
      current = current.expression;
    else if (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current))
      current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else return null;
  }
}

/**
 * Regel D: `expect(x).toHaveBeenCalled…` auf einen Wert aus einem Closure-Modul (direkt importiert
 * oder Rückgabe eines importierten Aufrufs wie `useUserStore()`), ohne dass Test oder Port-Helfer
 * ihn per `vi.spyOn`, `vi.mock`, `vi.fn`-Zuweisung oder `createTestingPinia` kapseln. Nur ein Spy im
 * Produktcode bestünde. Blockierend, wenn das Original an dieser Stelle einen Spy-Mechanismus hatte.
 */
export function spyOhneSetup(
  ctx: BundleContext,
  file: TestDatei,
  portHelfer: readonly string[],
  originalHelfer: readonly string[],
): VertragsTreffer[] {
  const source = parse(file.content);
  const { loesung, fest, helfer } = rollen(ctx);
  const imports = new Map<string, { module: string; spec: string }>();
  for (const binding of importBindings(source)) {
    if (binding.typeOnly) continue;
    const module = workspaceModule(ctx, binding.spec, file.rel);
    if (module && !helfer.has(module) && (loesung.has(module) || fest.has(module)))
      imports.set(binding.local, { module, spec: binding.spec });
  }
  if (imports.size === 0) return [];
  const abgeleitet = new Map<string, { module: string; spec: string; via: string }>();
  const visitDecl = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      let init: ts.Expression = node.initializer;
      while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init))
        init = init.expression;
      const root = ts.isCallExpression(init) ? rootIdentifier(init.expression) : null;
      const quelle = root ? imports.get(root.text) : undefined;
      if (quelle) {
        const names = new Set<string>();
        const collect = (name: ts.BindingName) => {
          if (ts.isIdentifier(name)) names.add(name.text);
          else
            for (const element of name.elements)
              if (!ts.isOmittedExpression(element)) collect(element.name);
        };
        collect(node.name);
        for (const name of names) abgeleitet.set(name, { ...quelle, via: root!.text });
      }
    }
    ts.forEachChild(node, visitDecl);
  };
  visitDecl(source);

  const helferText = portHelfer.join("\n");
  const originalText = [file.original?.content ?? "", ...originalHelfer].join("\n");
  const kapselt = (text: string, name: string, module: string, fromRel: string): boolean => {
    if (/\bcreateTestingPinia\s*\(/.test(text)) return true;
    const escaped = name.replace(/[$]/g, "\\$");
    if (new RegExp(`\\b(?:vi|jest)\\s*\\.\\s*(?:spyOn|mocked)\\s*\\(\\s*${escaped}\\b`).test(text))
      return true;
    if (
      new RegExp(`(?<![.\\w$])${escaped}(?:\\.[\\w$]+)*\\s*=\\s*(?:vi|jest)\\s*\\.\\s*fn\\b`).test(
        text,
      )
    )
      return true;
    for (const mock of text.matchAll(
      /\b(?:vi|jest)\s*\.\s*(?:mock|doMock)\s*\(\s*(['"])([^'"]+)\1/g,
    ))
      if (workspaceModule(ctx, mock[2], fromRel) === module) return true;
    return false;
  };

  const hits: VertragsTreffer[] = [];
  const gemeldet = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      SPY_MATCHER.test(node.expression.name.text)
    ) {
      let expectCall: ts.Expression = node.expression.expression;
      while (
        ts.isPropertyAccessExpression(expectCall) &&
        ["not", "resolves", "rejects"].includes(expectCall.name.text)
      )
        expectCall = expectCall.expression;
      const subject =
        ts.isCallExpression(expectCall) &&
        ts.isIdentifier(expectCall.expression) &&
        expectCall.expression.text === "expect"
          ? expectCall.arguments[0]
          : undefined;
      const root = subject ? rootIdentifier(subject) : null;
      const direkt = root ? imports.get(root.text) : undefined;
      const viaAufruf = root ? abgeleitet.get(root.text) : undefined;
      const quelle = direkt ?? viaAufruf;
      if (subject && root && quelle && subject !== root) {
        const text = subject.getText(source);
        const namen = viaAufruf ? [root.text, viaAufruf.via] : [root.text];
        const portKapselt = namen.some((name) =>
          kapselt(`${file.content}\n${helferText}`, name, quelle.module, file.rel),
        );
        if (!gemeldet.has(text) && !portKapselt) {
          gemeldet.add(text);
          const originalRel = file.original?.rel ?? file.rel;
          const originalSpy = namen.some((name) =>
            kapselt(originalText, name, quelle.module, originalRel),
          );
          hits.push({
            typ: originalSpy ? "spy-ohne-setup" : "spy-ohne-setup-heuristisch",
            beleg:
              `${file.rel}:${line(source, node)} expect(${text}).${node.expression.name.text} ` +
              `ohne Spy (${viaAufruf ? `${viaAufruf.via}() aus ` : ""}'${quelle.spec}')` +
              (originalSpy ? "; Original kapselt per Spy-Mechanismus" : ""),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

const VUE_AKTUALISIERUNG = new Set(["setProps", "setData"]);

/**
 * Regel E (Vue-Ziel): `wrapper.setProps(…)`/`setData(…)` ohne `await`, direkt gefolgt von einer
 * Assertion. Vue rendert erst im nächsten Tick; die Quelle (`rerender`) lief synchron in `act`.
 */
export function vueAktualisierungOhneAwait(file: TestDatei): VertragsTreffer[] {
  const source = parse(file.content);
  const hits: VertragsTreffer[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBlock(node))
      node.statements.forEach((statement, index) => {
        if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression))
          return;
        const callee = statement.expression.expression;
        if (!ts.isPropertyAccessExpression(callee) || !VUE_AKTUALISIERUNG.has(callee.name.text))
          return;
        const next = node.statements[index + 1];
        if (!next || !ts.isExpressionStatement(next)) return;
        let expression: ts.Expression = next.expression;
        while (ts.isCallExpression(expression) || ts.isPropertyAccessExpression(expression))
          expression = expression.expression;
        if (ts.isIdentifier(expression) && expression.text === "expect")
          hits.push({
            typ: "vue-aktualisierung-ohne-await",
            beleg: `${file.rel}:${line(source, statement)} ${callee.name.text}(…) ohne await, Assertion in Z. ${line(source, next)}`,
          });
      });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}
