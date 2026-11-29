/**
 * Harte Testcode-Signaturen (C2-Verschärfung, Regel R3): Fehler, die ein portierter Test gegen den
 * Neutral-Stub unabhängig von jeder Implementierung wirft. Ein solcher Fehlschlag belegt keine
 * Sensitivität des Tests. Konservativ: nur eindeutige Signaturen gelten als "testcode", alles
 * andere als "impl" (Assertion-/Query-Klasse) oder "unklar".
 */
import ts from "ts-parser";
import { JEST_DOM_MATCHER_NAMES, usesUnimportedJestDom } from "./workspace-repairs.js";

export type TestFailureClass = "testcode" | "impl" | "unklar";

/** Signaturen, die nur auf Anforderung des Aufrufers gelten (Synth-Port); Original-Ports und ihre
 *  Gate-Ergebnisse bleiben davon unberührt. */
export const OPTIONAL_TESTCODE_SIGNATURES = [
  "matcher-fehlt",
  "children-als-prop",
  "element-abfrage",
  "test-utility-fremdimport",
  "dispatch-ohne-bubbles",
  "setup-global-ueberschrieben",
  "setvalue-als-change",
  "kein-spy",
  "vue-text-vorfahr",
  "classname-split",
  "text-ohne-trim",
  "farbe-literal",
  "fireevent-ereignisinstanz",
  "spyon-existiert-nicht",
  "projektimport-fehlt",
  "fremdimport-zusatz",
] as const;
export type OptionalTestcodeSignature = (typeof OPTIONAL_TESTCODE_SIGNATURES)[number];

export interface TestFailureInfo {
  /** Anzahl ausgeführter expect-Aufrufe bis zum Testende, falls der Runner sie liefert. */
  assertionCalls?: number;
  extraSignatures?: readonly OptionalTestcodeSignature[];
}

const IMPL_PATTERNS = [
  /^AssertionError\b/,
  /^Error: expect\(/,
  /^(?:TestingLibraryElementError|Error): Unable to (?:find|get|fire)\b/,
  /^Error: Cannot call \w+ on an empty DOMWrapper/,
  /^Error: Expected an HTMLElement/,
  /^Error: expected element to have/,
  /^Error: Snapshot .* mismatched/,
  /^Error: Timed out in waitUntil/,
];

const DOM_GLOBALS = new Set(["document", "window"]);

// Methoden, die jsdom nicht implementiert; vi.spyOn meldet dann "<name> does not exist".
const JSDOM_MISSING =
  /^Error: (?:scrollTo|scrollBy|scrollIntoView|scroll|animate|getAnimations|showModal|showPopover|hidePopover|togglePopover|setPointerCapture|releasePointerCapture|hasPointerCapture|elementFromPoint|elementsFromPoint|checkVisibility) does not exist\b/;

const MOCK_FACTORY =
  /^(?:Error: )?\[vitest\] (?:No "[^"]+" export is defined on the "[^"]+" mock|vi\.mock\(.*\) is not returning an object|There was an error when mocking a module)/;

// Schlüssel des Vitest-Testkontexts; alle anderen destrukturierten Namen sind ohne test.extend undefined.
const VITEST_CONTEXT_KEYS = new Set([
  "task",
  "expect",
  "skip",
  "signal",
  "onTestFailed",
  "onTestFinished",
  "annotate",
  "context",
]);

function firstLine(message: string): string {
  return (
    message
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

const MATCHER_MISSING =
  /^(?:\w*Error:\s*)?(?:Invalid Chai property: |expect\(.*\)\.(?:(?:not|resolves|rejects)\.)*[\w$]+ is not a function\b)/;

/** Aufruf eines Matchers, den `expect` nicht kennt; die Meldung kann auf die Zeile nach einem
 *  leeren `Error:` rutschen. */
function matcherMissing(message: string): boolean {
  const lines = message
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const head = /^\w*Error:$/.test(lines[0] ?? "") ? `${lines[0]} ${lines[1] ?? ""}` : lines[0];
  return MATCHER_MISSING.test(head ?? "");
}

const KEIN_SPY = /is not a spy or a call to a spy|received value must be a mock or spy function/;

const FARBVERGLEICH =
  /^AssertionError: expected '([^']*)' to (?:be|equal|deeply equal|strictly equal) '([^']*)'/;
const RGB_FARBE = /^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/;
const HEX_FARBE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
/** Farbkanäle `r,g,b` einer Hex-Schreibweise, sonst null. */
function farbkanaele(value: string): string | null {
  const text = value.trim().toLowerCase();
  if (!HEX_FARBE.test(text)) return null;
  const digits = text.slice(1);
  const wide = digits.length <= 4 ? [...digits].map((digit) => digit + digit).join("") : digits;
  return [0, 2, 4].map((at) => parseInt(wide.slice(at, at + 2), 16)).join(",");
}

/** `expected 'rgb(153, 0, 51)' to be '#903'` (auch umgekehrt): dieselbe Farbe, einmal in der von
 *  jsdom normalisierten Form, einmal als Hex-Wert. Farbnamen normalisiert jsdom nicht, sie zählen
 *  nicht. Gilt nur, wenn die Testdatei überhaupt einen Stil liest; sonst kann die Schreibweise
 *  selbst der Prüfgegenstand sein. */
function farbeLiteral(line: string, testCode: string | undefined): boolean {
  if (testCode === undefined || !/\.\s*style\b|\bgetComputedStyle\b/.test(testCode)) return false;
  const match = FARBVERGLEICH.exec(line);
  if (!match) return false;
  return [
    [match[1], match[2]],
    [match[2], match[1]],
  ].some(([normalized, literal]) => {
    const rgb = RGB_FARBE.exec(normalized.trim());
    return rgb !== null && farbkanaele(literal) === `${rgb[1]},${rgb[2]},${rgb[3]}`;
  });
}

const SPY_FEHLT =
  /^(?:Error: ([\w$]+) does not exist$|(?:Error: )?Cannot spy (?:on )?the ([\w$]+) property because it is not a function; undefined given instead)/;
const UMGEBUNGSOBJEKTE = new Set([
  "window",
  "document",
  "navigator",
  "globalThis",
  "global",
  "self",
  "console",
  "localStorage",
  "sessionStorage",
  "history",
  "location",
]);
const UMGEBUNGSKLASSEN =
  /^(?:File|Blob|FormData|URL|URLSearchParams|Date|Map|Set|Headers|Request|Response|Image|Audio|[A-Z]\w*Event|Event|[A-Z]\w*Observer|DataTransfer|FileReader|AbortController|XMLHttpRequest|WebSocket|Worker)$/;

/** Spioniert die Testdatei die genannte Methode auf einem Objekt der Umgebung aus (Global,
 *  `X.prototype`, `new File(…)`, `document.createElement(…)`)? Nur dann hängt die Meldung
 *  „does not exist“ nicht von der Lösung ab. */
function spyAufUmgebungsobjekt(method: string, testCode: string | undefined): boolean {
  if (testCode === undefined) return false;
  const source = parse(testCode);
  const umgebung = new Set<string>();
  const fromEnvironment = (expression: ts.Expression): boolean => {
    let current = expression;
    while (
      ts.isAsExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current)
    )
      current = current.expression;
    if (ts.isNewExpression(current))
      return ts.isIdentifier(current.expression) && UMGEBUNGSKLASSEN.test(current.expression.text);
    if (ts.isCallExpression(current)) {
      const chain = calleeChain(current.expression);
      return chain?.join(".") === "document.createElement";
    }
    const chain = calleeChain(current);
    if (!chain) return false;
    if (UMGEBUNGSOBJEKTE.has(chain[0])) return true;
    if (chain.length === 1) return umgebung.has(chain[0]);
    return chain[chain.length - 1] === "prototype" && /^[A-Z]/.test(chain[0]);
  };
  let found = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      fromEnvironment(node.initializer)
    )
      umgebung.add(node.name.text);
    if (ts.isCallExpression(node) && !found) {
      const chain = calleeChain(node.expression);
      const [target, name] = node.arguments;
      if (
        chain?.length === 2 &&
        (chain[0] === "vi" || chain[0] === "jest") &&
        chain[1] === "spyOn" &&
        target &&
        name &&
        ts.isStringLiteralLike(name) &&
        name.text === method
      )
        found = fromEnvironment(target);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

export function parse(code: string): ts.SourceFile {
  const asTs = ts.createSourceFile("t.ts", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (((asTs as any).parseDiagnostics?.length ?? 0) === 0) return asTs;
  return ts.createSourceFile("t.tsx", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function bindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) out.add(name.text);
  else
    for (const element of name.elements)
      if (!ts.isOmittedExpression(element)) bindingNames(element.name, out);
}

interface ModuleBindings {
  declared: Set<string>;
  used: Set<string>;
}

/** Laufzeitbindungen (ohne `declare`-Kontexte und Typimporte) und Wertverwendungen eines Moduls. */
function moduleBindings(source: ts.SourceFile): ModuleBindings {
  const declared = new Set<string>();
  const used = new Set<string>();
  const visit = (node: ts.Node, inType: boolean, inAmbient: boolean): void => {
    const ambient =
      inAmbient ||
      (ts.canHaveModifiers(node) &&
        (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword));
    if (!ambient) {
      if (ts.isImportClause(node) && !node.isTypeOnly && node.name) declared.add(node.name.text);
      else if (ts.isNamespaceImport(node) && !node.parent.isTypeOnly) declared.add(node.name.text);
      else if (ts.isImportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly)
        declared.add(node.name.text);
      else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) declared.add(node.name.text);
      else if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node))
        bindingNames(node.name, declared);
      else if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isClassDeclaration(node) ||
          ts.isClassExpression(node) ||
          ts.isEnumDeclaration(node)) &&
        node.name
      )
        declared.add(node.name.text);
    }
    const typeContext = inType || (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node));
    if (ts.isIdentifier(node) && !typeContext && !ambient) {
      const parent = node.parent;
      const isName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isQualifiedName(parent) && parent.right === node) ||
        ((ts.isPropertyAssignment(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isJsxAttribute(parent)) &&
          parent.name === node);
      if (!isName) used.add(node.text);
    }
    ts.forEachChild(node, (child) => visit(child, typeContext, ambient));
  };
  visit(source, false, false);
  return { declared, used };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Der Test setzt das Global selbst (z. B. `globalThis.X =`, `vi.stubGlobal('X', …)`). */
function providesGlobal(code: string, name: string): boolean {
  const n = escapeRegExp(name);
  return new RegExp(
    `\\b(?:globalThis|window|global|self)\\s*(?:\\.\\s*${n}\\b|\\[\\s*['"\`]${n}['"\`]\\s*\\])\\s*=(?!=)` +
      `|\\bstubGlobal\\s*\\(\\s*['"\`]${n}['"\`]` +
      `|\\bdefineProperty\\s*\\(\\s*(?:globalThis|window|global|self)\\s*,\\s*['"\`]${n}['"\`]`,
  ).test(code);
}

function undeclaredGlobal(name: string, testCode: string | undefined): boolean {
  if (DOM_GLOBALS.has(name)) return true;
  if (testCode === undefined) return false;
  const { declared, used } = moduleBindings(parse(testCode));
  return used.has(name) && !declared.has(name) && !providesGlobal(testCode, name);
}

export function calleeChain(expression: ts.Expression): string[] | null {
  if (ts.isIdentifier(expression)) return [expression.text];
  if (ts.isPropertyAccessExpression(expression)) {
    const head = calleeChain(expression.expression);
    return head ? [...head, expression.name.text] : null;
  }
  return null;
}

/** Destrukturierte Kontextnamen in `test(…, ({ page }) => …)`; null, wenn der Kontext erweitert werden kann. */
function undefinedFixtureNames(source: ts.SourceFile): Set<string> | null {
  const fixtures = new Set<string>();
  let extensible = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const chain = calleeChain(node.expression);
      if (chain?.includes("extend")) extensible = true;
      if (chain && ["beforeEach", "beforeAll", "afterEach", "aroundEach"].includes(chain[0])) {
        const callback = node.arguments.find(
          (arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
        ) as ts.ArrowFunction | ts.FunctionExpression | undefined;
        if (callback && callback.parameters.length > 0) extensible = true;
      }
      if (
        chain &&
        (chain[0] === "test" || chain[0] === "it") &&
        !chain.some((part) => part === "each" || part === "for" || part === "extend")
      ) {
        const callback = node.arguments.find(
          (arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
        ) as ts.ArrowFunction | ts.FunctionExpression | undefined;
        const first = callback?.parameters[0]?.name;
        if (first && ts.isObjectBindingPattern(first))
          for (const element of first.elements) {
            const key = element.propertyName ?? element.name;
            if (
              ts.isIdentifier(key) &&
              !VITEST_CONTEXT_KEYS.has(key.text) &&
              ts.isIdentifier(element.name)
            )
              fixtures.add(element.name.text);
          }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return extensible ? null : fixtures;
}

/** TypeError auf einem nie bereitgestellten Fixture-Parameter (z. B. Playwright `page`). */
function undefinedFixtureAccess(prop: string, testCode: string | undefined): boolean {
  if (testCode === undefined) return false;
  const source = parse(testCode);
  const fixtures = undefinedFixtureNames(source);
  if (!fixtures || fixtures.size === 0) return false;
  const receivers: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === prop)
      receivers.push(node.expression);
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === prop
    )
      receivers.push(node.expression);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return (
    receivers.length > 0 &&
    receivers.every((receiver) => ts.isIdentifier(receiver) && fixtures.has(receiver.text))
  );
}

/** Name der harten Testcode-Signatur oder null. `testCode` ist der Quelltext der Testdatei. */
export function testcodeSignature(
  message: string,
  testCode?: string,
  info: TestFailureInfo = {},
): string | null {
  if (info.extraSignatures?.includes("matcher-fehlt") && matcherMissing(message))
    return "matcher-fehlt";
  if (info.extraSignatures?.includes("kein-spy") && KEIN_SPY.test(message)) return "kein-spy";
  const line = firstLine(message);
  if (info.extraSignatures?.includes("farbe-literal") && farbeLiteral(line, testCode))
    return "farbe-literal";
  const reference = /^ReferenceError: ([A-Za-z_$][\w$]*) is not defined\b/.exec(line);
  if (reference) {
    const name = reference[1];
    if (DOM_GLOBALS.has(name)) return `umgebung-ohne-dom (${name})`;
    return undeclaredGlobal(name, testCode) ? `global-fehlt (${name})` : null;
  }
  if (/^Error: Invalid Chai property\b/.test(line)) return "matcher-nicht-registriert";
  if (/^Error: done\(\) callback is deprecated\b/.test(line)) return "done-callback";
  if (/\bENOENT\b/.test(line)) return "datei-fehlt";
  if (JSDOM_MISSING.test(line) || /^Error: Not implemented: /.test(line))
    return "jsdom-nicht-implementiert";
  if (info.extraSignatures?.includes("spyon-existiert-nicht")) {
    const spy = SPY_FEHLT.exec(line);
    if (spy && spyAufUmgebungsobjekt(spy[1] ?? spy[2], testCode)) return "spyon-existiert-nicht";
  }
  if (MOCK_FACTORY.test(line)) return "mock-factory";
  const fixture = /^TypeError: Cannot read properties of undefined \(reading '([^']+)'\)/.exec(
    line,
  );
  if (fixture && undefinedFixtureAccess(fixture[1], testCode))
    return `fixture-fehlt (${fixture[1]})`;
  if (/^Error: Test timed out in \d+ms/.test(line) && info.assertionCalls === 0)
    return "timeout-ohne-assertion";
  return null;
}

export function classifyTestFailure(
  message: string,
  testCode?: string,
  info: TestFailureInfo = {},
): TestFailureClass {
  if (testcodeSignature(message, testCode, info)) return "testcode";
  const line = firstLine(message);
  return IMPL_PATTERNS.some((pattern) => pattern.test(line)) ? "impl" : "unklar";
}

export interface TestcodeMuster {
  signature:
    | "done-callback"
    | "vue-mount-ref"
    | "vue-mount-ohne-attach"
    | "attribut-camelcase"
    | "html-formatiert"
    | "portal-wrapper-abfrage";
  line: number;
  hinweis: string;
}

export interface OptionalTestcodeMuster extends Omit<TestcodeMuster, "signature"> {
  signature: OptionalTestcodeSignature;
  /** Titel des umschließenden Tests, soweit statisch bestimmbar. */
  title?: string;
}

const JEST_DOM_CALL = new RegExp(`\\.(?:not\\.)?(${JEST_DOM_MATCHER_NAMES.join("|")})\\s*\\(`, "g");
const TEST_TITLE = /\b(?:it|test)(?:\.\w+)*\s*\(\s*(["'`])((?:\\.|(?!\1).)*)\1/;

/**
 * `matcher-fehlt` (nur auf Anforderung): jest-dom-Matcher in einer Testdatei, die sie nicht selbst
 * registriert. Gegen den Neutral-Stub bleibt der Fehler meist verdeckt, weil schon die Abfrage
 * davor scheitert; gegen eine echte Implementierung wirft der Matcher „Invalid Chai property“.
 * Der Aufrufer prüft vorab, dass das Zielprojekt die Matcher nicht global registriert.
 */
export function nichtRegistrierteMatcher(code: string): OptionalTestcodeMuster[] {
  if (!usesUnimportedJestDom([{ content: code }])) return [];
  const hits: OptionalTestcodeMuster[] = [];
  let title: string | undefined;
  code.split(/\r?\n/).forEach((text, index) => {
    title = TEST_TITLE.exec(text)?.[2] ?? title;
    if (/^\s*(?:\/\/|\*)/.test(text)) return;
    for (const match of text.matchAll(JEST_DOM_CALL))
      hits.push({
        signature: "matcher-fehlt",
        line: index + 1,
        ...(title === undefined ? {} : { title }),
        hinweis:
          `${title === undefined ? "" : `Test „${title}“: `}Matcher \`${match[1]}\` ist in dieser Datei ` +
          `nicht registriert (kein Import von '@testing-library/jest-dom', kein globales Setup); ` +
          `jest-dom so einbinden wie die Referenzports oder die DOM-Eigenschaft direkt prüfen ` +
          `(\`getAttribute\`, \`.value\`, \`.style\`).`,
      });
  });
  return hits;
}

export const TEST_AND_HOOKS = new Set([
  "it",
  "test",
  "beforeEach",
  "afterEach",
  "beforeAll",
  "afterAll",
]);
export const MOUNT_FUNCTIONS = new Set(["mount", "shallowMount"]);

export function propertyNamed(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression | null {
  for (const property of object.properties) {
    if (!property.name || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)))
      continue;
    if (property.name.text !== name) continue;
    if (ts.isPropertyAssignment(property)) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property)) return property.name;
  }
  return null;
}

/** Erster Parameter eines Test-/Hook-Callbacks, den der Test wie Jests `done` aufruft oder
 *  weiterreicht (Argument, JSX-Attribut, Zuweisung). Vitest übergibt dort den Testkontext, dessen
 *  Aufruf immer wirft; reine Eigenschaftszugriffe (`ctx.skip()`) sind Kontextnutzung. */
export function doneParameterUse(callback: ts.ArrowFunction | ts.FunctionExpression): boolean {
  const first = callback.parameters[0]?.name;
  if (!first || !ts.isIdentifier(first)) return false;
  const name = first.text;
  let used = false;
  const visit = (node: ts.Node): void => {
    if (used) return;
    if (ts.isIdentifier(node) && node.text === name) {
      const parent = node.parent;
      const propertyBase = ts.isPropertyAccessExpression(parent) && parent.expression === node;
      const propertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isJsxAttribute(parent) && parent.name === node);
      const declaration =
        (ts.isParameter(parent) ||
          ts.isVariableDeclaration(parent) ||
          ts.isBindingElement(parent)) &&
        parent.name === node;
      if (propertyBase) used = parent.name.text === "fail";
      else if (!propertyName && !declaration) used = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  if (callback.body) visit(callback.body);
  return used;
}

/**
 * Statisch sichere Testcode-Muster, die für jede Implementierung scheitern (Port-Gate in Budget A):
 * - `done-callback`: Jest-Callback-Stil `it('…', (done) => { …; done(); })`; Vitest übergibt den
 *   Testkontext, dessen Aufruf „done() callback is deprecated" wirft.
 * - `vue-mount-ref` (Vue-Ziel): `mount(C, { attrs: { ref } })` bzw. `props: { ref }`; @vue/test-utils
 *   überschreibt `ref` mit dem eigenen Mount-Ref, der übergebene Ref wird nie gesetzt.
 */
export function unbestehbareTestmuster(code: string, targetFw: string): TestcodeMuster[] {
  const source = parse(code);
  const hits: TestcodeMuster[] = [];
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const chain = calleeChain(node.expression);
      if (
        chain &&
        TEST_AND_HOOKS.has(chain[0]) &&
        !chain.some((part) => part === "each" || part === "for" || part === "extend")
      ) {
        const callback = node.arguments.find(
          (arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
        ) as ts.ArrowFunction | ts.FunctionExpression | undefined;
        if (callback && doneParameterUse(callback))
          hits.push({
            signature: "done-callback",
            line: line(node),
            hinweis:
              "Jest-`done`-Callback: Vitest ruft den Test ohne `done` auf; als async-Test bzw. mit Promise formulieren.",
          });
      }
      if (targetFw === "vue" && chain && MOUNT_FUNCTIONS.has(chain[chain.length - 1])) {
        const options = node.arguments[1];
        if (options && ts.isObjectLiteralExpression(options))
          for (const key of ["attrs", "props"]) {
            const value = propertyNamed(options, key);
            if (value && ts.isObjectLiteralExpression(value) && propertyNamed(value, "ref"))
              hits.push({
                signature: "vue-mount-ref",
                line: line(node),
                hinweis: `\`ref\` in mount(…, { ${key}: { ref } }) wird von @vue/test-utils überschrieben; Instanz über eine Wrapper-Komponente mit Template-Ref oder wrapper.vm ansprechen.`,
              });
          }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}
