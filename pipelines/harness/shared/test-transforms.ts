/**
 * Deterministische, semantikerhaltende Reparaturen versiegelter Testports (modellfrei). Jede
 * Transformation ändert nur Ausführungsform, Testaufbau oder das Subjekt einer Assertion, nie deren
 * Prüfung: Anzahl der Tests und `expect`-Aufrufe bleibt gleich, Matcher-Kette und
 * Erwartungsargumente ebenso; die ersten vier Arten lassen den ganzen Assertion-Text unverändert
 * (von `applyTestTransforms` je Schritt geprüft).
 *
 * - `concurrent-sequenziell`: `test.concurrent`/`it.concurrent`/`describe.concurrent` -> ohne
 *   `.concurrent`, wenn die Datei Testing Library (render/renderHook/act) nutzt. Nebenläufige Tests
 *   teilen sich Dokument und act-Umgebung; sequenziell ist eine zulässige Ausführung derselben Tests.
 * - `done-promise`: Jest-`done`-Callback -> Promise-Form. `done()` löst auf, `done(error)` mit einem
 *   Error verwirft; die Quelltests rufen `done` ohne Argument auf, weitergereichte Ereignis-Payloads
 *   (`onStart={done}`) gelten daher nicht als Fehler.
 * - `vue-mount-attach` (nur React -> Vue): `mount(…)` hängt wie Testing Librarys `render` an
 *   `document.body` an und wird wie deren Auto-Cleanup nach jedem Test abgebaut
 *   (`enableAutoUnmount(afterEach)`), wenn die Datei Dokument-Assertions (`toBeInTheDocument`, `toBeVisible`,
 *   `toHaveFocus`, `document.activeElement`) auf gemounteten Elementen prüft.
 * - `jest-dom-eigenbau`: entfernt lokale `expect.extend`-Registrierungen, die ausschließlich
 *   jest-dom-Matcher nachbauen (samt passender `declare module 'vitest'`-Deklaration), wenn die Datei
 *   jest-dom nicht selbst importiert. Die Quelltests nutzen dieselben Matcher aus jest-dom; der
 *   Harness registriert jest-dom dann global. Nachbauten weichen ab (Beispiel: `toHaveClass` als
 *   `classList.contains` ist mit „a b" nie erfüllbar). `expect.extend` ist Registrierung, keine
 *   Assertion; die Assertions bleiben unverändert.
 * - `vue-attach-to` (Vue-Ziel): wie `vue-mount-attach`, aber für alles Dokument-Verhalten, das nur
 *   eingehängt gilt (Sichtbarkeit, Fokus, Klick/Submit — ein nicht eingehängtes Formular wird nie
 *   abgeschickt —, user-event, dokumentweite Suche); ergänzt `attachTo` auch, wenn die Datei
 *   einzelne Mounts schon eingehängt hat. `enableAutoUnmount` nur, wenn weder Datei noch Setup es
 *   aufrufen und jeder Wrapper in genau einem Test lebt (nicht aus `beforeAll`, describe-Rumpf
 *   oder Modulebene, nicht in äußerer Variable über Tests hinweg).
 * - `attribut-kleinschreibung` (Vue-Ziel): `attributes('tabIndex')` -> `attributes('tabindex')`.
 *   VTU liest die DOM-Attributnamen, die in HTML klein (bzw. `class`/`for`) heißen; die
 *   camelCase-Form ist der React-Propname und nie ein Schlüssel.
 * - `html-normalisierung` (Vue-Ziel): `expect(W.html()).toBe('<div><p>…</p></div>')` ->
 *   `W.html({ raw: true })`, wenn das Erwartungsliteral einzeilig ist und ein Kindelement enthält,
 *   das js-beautify auf eine eigene Zeile setzt. `raw` liefert dasselbe Markup ohne den
 *   eingefügten Leerraum.
 * - `portal-dokument` (React -> Vue, nur mit Portal-Beleg der Testdatei): Abfragen über den
 *   Wrapper (`W.find/findAll/get`, `W.element.querySelector(All)`) im Subjekt einer Assertion laufen
 *   wie die Testing-Library-Abfragen der Quelltests über `document.body`; Mounts werden eingehängt,
 *   damit der Inhalt mit und ohne Teleport im Dokument steht. Nicht bei mehr als einem Wrapper je
 *   Test, Interaktionsketten, Zählungen (`length`, `toHaveLength`) und `text()`.
 * - `vue-wrapper-destrukturiert` (Vue-Ziel): `const { unmount } = mount(…)` -> `const w = mount(…),
 *   unmount = w.unmount.bind(w)`. Testing Librarys `render` liefert ungebundene Funktionen, die
 *   Methoden des VTU-Wrappers brauchen ihr `this`; destrukturiert wirft jeder Aufruf.
 * - `modul-isolation` (Vue -> React, nur mit Beleg im Quelltest): der Quelltest erzeugt je Test einen
 *   frischen Pinia-Store (`createPinia`), der Port teilt Modulzustand über alle Tests. Die
 *   First-Party-Importe des Ports werden in `beforeEach` nach `vi.resetModules()` neu geladen, so dass
 *   jeder Test wie im Original mit frischem Store-Zustand beginnt. Nur wenn die Bindungen
 *   ausschließlich in Tests, Hooks oder Hilfsfunktionen gelesen werden und der Test kein gemocktes
 *   Modul selbst importiert.
 * - `enzyme-portal-interaktion` (React -> Vue, nur mit Beleg: Portal in der Quelle, Enzyme im
 *   Quelltest): `W.find('sel').trigger(…)`/`.setValue(…)` außerhalb von Assertions sucht wie
 *   Enzymes `find` auch im Portal- bzw. Teleport-Inhalt. Der Wrapper wird zuerst durchsucht, nur
 *   ohne Treffer `document.body`; Assertions bleiben unverändert.
 * - `vue-aktualisierung-abwarten` (React -> Vue): `W.setProps(…)`/`W.find(…).trigger(…)` u. a. als
 *   eigene Anweisung im Testrumpf -> `await …`, der Test-Callback wird bei Bedarf `async`. Testing
 *   Librarys `rerender`/`fireEvent` laufen in `act` und haben das Rendern beim Rücksprung
 *   abgeschlossen; die VTU-Gegenstücke liefern ein Promise, das erst nach dem Vue-Rendern (`nextTick`)
 *   auflöst. Nur direkt im Testrumpf (nicht in übergebenen Callbacks) und nur auf gemounteten Wrappern.
 * - `vue-trigger-eventinit` (React -> Vue): `bubbles`/`cancelable` aus dem Optionsobjekt von
 *   `.trigger(evt, {…})` entfernen, ohne übrige Optionen `.trigger(evt)`. VTU 2 überschreibt beide
 *   beim Erzeugen mit den Werten seiner Ereignistabelle, die Optionen wirken also nie; danach weist
 *   es jede Option dem Ereignis zu, sucht den Setter aber nur am konkreten Prototyp (`MouseEvent`)
 *   und wirft auf dem Getter von `Event.prototype` („Cannot set property bubbles“). `composed`
 *   wirkt beim Erzeugen und bleibt stehen.
 * - `vue-null-leer` (React -> Vue): `${x.value}` in einem Template-Literal als Kind von `h(…)` ->
 *   `${x.value ?? ""}`, wenn `x` in der Datei als `ref(null)`/`ref()`/`shallowRef(null)` angelegt
 *   ist. JSX gibt `{null}`/`{undefined}` leer aus, die Interpolation „null“; nur in vom Testport
 *   erzeugten Testkomponenten.
 * - `vue-eigener-text` (React -> Vue): `W.findAll('*').filter((w) => w.text() === X)` vergleicht
 *   statt des gesamten Nachkommen-Texts nur die eigenen Textknoten (Testing Librarys `getByText`,
 *   `getNodeText` samt Leerraum-Normalisierung). `text()` trifft sonst auch jedes umschließende
 *   Element. Nur `.filter` mit Gleichheitsvergleich, nicht in Assertions.
 * - `vue-mount-abwarten` (React -> Vue, nur wenn der Quelltest Testing Librarys `render` nutzt):
 *   steht direkt nach einem Mount (`mount(…)`, lokaler Mount-Helfer oder `mount…`-Helfer) eine
 *   Assertion auf diesem Wrapper, wird davor `await nextTick()` eingefügt. `render` läuft in
 *   `act` und spült die beim Mounten ausgelösten Effekte samt Neu-Rendern; VTU rendert beim Mount
 *   nur synchron, die dabei angestoßenen Aktualisierungen (`onMounted`, Registrierung beim
 *   Elternteil) rendert der Scheduler erst im nächsten Tick. `nextTick` spült genau diese
 *   Warteschlange, nicht ausstehende Promises (wie `act` ohne `await`). Nur in `it`/`test`-Rümpfen.
 * - `vue-findby-abwarten` (React -> Vue, nur mit Beleg im Quelltest): eine Assertion, die im
 *   gleichnamigen Quelltest wiederholt geprüft wird (`expect(await screen.findBy…(…))` oder in
 *   `waitFor(() => …)`), steht im Port als einmalige Prüfung. Sie wird in `await vi.waitFor(() =>
 *   { … })` gesetzt (gleiches Zeitfenster wie `findBy`/`waitFor`, 1000 ms); aufeinanderfolgende
 *   Assertions aus demselben `waitFor` bleiben eine Gruppe. Nur wenn Port- und Quelltest gleich
 *   viele Assertions haben (Zuordnung nach Reihenfolge) und die Assertion direkt im Testrumpf steht.
 * - `react-hook-rendern` (Vue -> React): direkter Aufruf eines importierten First-Party-Hooks
 *   (`use…`) als eigene Anweisung bzw. Initialisierung im Testrumpf -> `renderHook(() =>
 *   useX(…)).result.current`. Ein Vue-Composable darf außerhalb einer Komponente laufen, ein
 *   React-Hook nur im Rendern. Nur wenn das Ergebnis höchstens als Subjekt von `expect(…)` gelesen
 *   wird (Form des Rückgabewerts, keine weiteren Aufrufe), nicht in Assertions und nicht, wenn
 *   `renderHook` anders gebunden ist.
 *
 * Nur auf Anforderung (`SYNTH_TEST_TRANSFORMS`, nicht in `standard`):
 * - `getattribute-undefined`: `expect(el.getAttribute(x)).toBeUndefined()` -> `.toBeNull()`.
 *   `getAttribute` liefert für ein fehlendes Attribut `null`; die Prüfung „Attribut fehlt“ bleibt
 *   dieselbe (einzige Art, die den Matcher ändert). Nicht bei optionaler Kette und `.not`.
 * - `vue-auto-unmount` (Vue-Ziel, nur mit Beleg): `enableAutoUnmount(afterEach)` in einer Datei,
 *   die `mount` verwendet und nicht in jedem Test abräumt.
 *
 * Nur auf Anforderung für gezielte Seal-Reparaturen (`TARGETED_TEST_TRANSFORMS`, nicht in `standard`):
 * - `store-aktion-spy` (Vue -> React, nur mit Beleg: die Quelltests nutzen `createTestingPinia`):
 *   `const S = useXStore()` im Testrumpf, danach `expect(S.m).toHaveBeenCalled…` ohne Spy ->
 *   `vi.spyOn(S, 'm')` direkt nach der Deklaration. `createTestingPinia` kapselt jede Store-Aktion
 *   in einen Spy (mit `stubActions: false` durchreichend wie `vi.spyOn`); der Port verliert diese
 *   Kapselung, ohne sie verlangt die Assertion einen Spy im Produktcode.
 * - `vi-mock-original-erhalten` (nur mit Beleg: der Quelltest mockt ein Paket, und ein Modul im
 *   Testgraphen wertet beim Laden einen Export aus, den die Factory weglässt — Scan-Regel
 *   `modul-mock-unvollstaendig`/`-erzwingt-umbau`): eine geschlossene `vi.mock`-Factory eines
 *   Erstmoduls -> `async (importOriginal) => ({ ...(await importOriginal()), … })`. Das portierte Erstmodul bündelt mehr Exporte als das im Original
 *   gemockte Paket; die übrigen Exporte (z. B. `createSlice`) bleiben die echten. Die gemockten
 *   Namen sind dieselben.
 * - `vitest-umgebung-dom`: `@vitest-environment node` aus dem Docblock entfernen, wenn die Datei
 *   über Testing Library oder `@vue/test-utils` rendert (das braucht ein DOM); es gilt die
 *   Projektumgebung. Der Docblock stammt aus einem Quelltest, der ohne Rendern auskam.
 * - `style-tohavestyle` (React -> Vue, nur mit Beleg: der Quelltest prüft `toHaveStyle` mit
 *   demselben Literal): `expect(E.getAttribute('style')).toContain('p: v')` ->
 *   `expect(E).toHaveStyle('p: v')`. Der Roh-String des style-Attributs hängt von der Serialisierung
 *   ab (`:style`-Bindung normalisiert Farben und Abstände), `toHaveStyle` vergleicht wie im Original
 *   die berechneten Deklarationen. Einzige Art neben `getattribute-undefined`, die den Matcher
 *   ändert; Subjekt und Erwartungsliteral bleiben.
 * - `react-keypress-charcode` (Vue -> React, nur mit Beleg: der Quelltest löst
 *   `trigger('keypress.<taste>')` aus): `fireEvent.keyPress(E, { key: 'Enter' })` ohne `charCode`
 *   -> `{ key: 'Enter', charCode: 13 }` (Leertaste 32, druckbare Zeichen ihr Code). VTU setzt den
 *   Tastencode beim Auslösen; Reacts `onKeyPress` verwirft ein keypress mit `charCode` 0.
 * - `vue-attachto-mountelement` (React -> Vue, nur mit Beleg: der Quelltest liest
 *   `container.<kinder>` aus `render`): `C.childNodes` u. a. auf einem frisch erzeugten Element `C`,
 *   das als `attachTo: C` an genau einen Mount geht -> `(C.firstElementChild ?? C).childNodes`.
 *   Testing Librarys `render` rendert direkt in `container`, VTU hängt in `C` erst ein eigenes
 *   Mount-Element ein und rendert dort hinein.
 * - `dragevent-datatransfer` (nur mit Beleg: der Quelltest setzt `dataTransfer` auf ein einfaches
 *   Ereignis- bzw. Mock-Objekt): `new DragEvent(t, { …, dataTransfer: D })` ->
 *   `Object.assign(new Event(t, { … }), { dataTransfer: D })`. Die DOM-Umgebung übernimmt
 *   `dataTransfer` aus dem Init-Objekt nicht; das Original übergibt das Objekt direkt.
 */
import ts from "ts-parser";
import {
  calleeChain,
  doneParameterUse,
  MOUNT_FUNCTIONS,
  parse,
  propertyNamed,
  TEST_AND_HOOKS,
} from "./testcode-signatures.js";
import { JEST_DOM_MATCHER_NAMES } from "./workspace-repairs.js";

export const TEST_TRANSFORM_KINDS = [
  "concurrent-sequenziell",
  "done-promise",
  "vue-mount-attach",
  "jest-dom-eigenbau",
  "vue-attach-to",
  "attribut-kleinschreibung",
  "html-normalisierung",
  "portal-dokument",
  "vue-wrapper-destrukturiert",
  "modul-isolation",
  "enzyme-portal-interaktion",
  "vue-aktualisierung-abwarten",
  "vue-trigger-eventinit",
  "vue-null-leer",
  "vue-eigener-text",
  "react-hook-rendern",
  "vue-mount-abwarten",
  "vue-findby-abwarten",
  "getattribute-undefined",
  "vue-auto-unmount",
  "store-aktion-spy",
  "vi-mock-original-erhalten",
  "vitest-umgebung-dom",
  "style-tohavestyle",
  "react-keypress-charcode",
  "vue-attachto-mountelement",
  "dragevent-datatransfer",
] as const;
export type TestTransformKind = (typeof TEST_TRANSFORM_KINDS)[number];

/** Reihenfolge für den Reseal aller Seals (`--transform=standard`): `vue-attach-to` ersetzt
 *  `vue-mount-attach`; `portal-dokument` vor `vue-attach-to`, weil es selbst einhängt. */
export const STANDARD_TEST_TRANSFORMS: readonly TestTransformKind[] = [
  "vue-wrapper-destrukturiert",
  "modul-isolation",
  "concurrent-sequenziell",
  "done-promise",
  "jest-dom-eigenbau",
  "portal-dokument",
  "enzyme-portal-interaktion",
  "html-normalisierung",
  "attribut-kleinschreibung",
  "vue-attach-to",
  "vue-aktualisierung-abwarten",
  "vue-trigger-eventinit",
  "vue-null-leer",
  "vue-eigener-text",
  "react-hook-rendern",
  "vue-mount-abwarten",
  "vue-findby-abwarten",
];

/** Nur auf Anforderung des Aufrufers (Synth-Port); nicht Teil von `standard`, Original-Ports und
 *  Reseals bleiben davon unberührt. */
export const SYNTH_TEST_TRANSFORMS: readonly TestTransformKind[] = [
  "getattribute-undefined",
  "vue-auto-unmount",
];

/** Gezielte Seal-Reparaturen (Reseal mit ausdrücklich genannten Arten); nicht Teil von
 *  `standard`. */
export const TARGETED_TEST_TRANSFORMS: readonly TestTransformKind[] = [
  "store-aktion-spy",
  "vi-mock-original-erhalten",
  "vitest-umgebung-dom",
  "style-tohavestyle",
  "react-keypress-charcode",
  "vue-attachto-mountelement",
  "dragevent-datatransfer",
];

/** Arten, die das Subjekt einer Assertion umschreiben; für sie gilt die Formvariante der
 *  Invariante (Matcher-Kette und Erwartungsargumente unverändert), sonst die Textgleichheit. */
const SUBJECT_KINDS = new Set<TestTransformKind>([
  "vue-attach-to",
  "attribut-kleinschreibung",
  "html-normalisierung",
  "portal-dokument",
]);

export interface TestTransformContext {
  sourceFw: string;
  targetFw: string;
  /** Test-Setup-Dateien rufen bereits `enableAutoUnmount` auf (zweiter Aufruf wirft). */
  autoUnmountInSetup?: boolean;
  /** Quell-Closure rendert nachweislich in ein Portal und der Quelltest dieser Datei sucht
   *  dokumentweit (je Testdatei, siehe `portalEvidence`). */
  portalEvidence?: boolean;
  /** Der Quelltest dieser Datei erzeugt je Test einen frischen Store (`createPinia`). */
  sourceStoreReset?: boolean;
  /** Quell-Closure rendert in ein Portal und der Quelltest dieser Datei nutzt Enzyme, dessen
   *  `find` dem React-Baum samt Portal-Inhalt folgt (siehe `enzymePortalEvidence`). */
  enzymePortalEvidence?: boolean;
  /** Quelltest dieser Datei (Beleg für `vue-mount-abwarten` und `vue-findby-abwarten`). */
  sourceTest?: string;
  /** Ein Original-Zieltest des Seals ruft `enableAutoUnmount` auf (Beleg für `vue-auto-unmount`). */
  autoUnmountBeleg?: boolean;
  /** Die Quelltests des Seals (samt Helfern) nutzen `createTestingPinia` (Beleg für
   *  `store-aktion-spy`). */
  sourceTestingPinia?: boolean;
  /** `vi.mock`-Pfade dieser Datei, deren Factory einen beim Laden ausgewerteten Export weglässt
   *  (Scan-Regel `modul-mock-unvollstaendig`/`-erzwingt-umbau`; Beleg für
   *  `vi-mock-original-erhalten`). */
  unvollstaendigeMocks?: () => ReadonlySet<string>;
}

export interface TestTransformResult {
  code: string;
  applied: { kind: TestTransformKind; count: number }[];
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

function applyEdits(code: string, edits: Edit[]): string {
  let out = code;
  for (const edit of [...edits].sort((a, b) => b.start - a.start))
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

function visitAll(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => visitAll(child, visit));
}

const TESTING_LIBRARY =
  /['"]@testing-library\/(?:react|vue|preact|react-hooks)['"]|\brenderHook\s*\(|\bact\s*\(/;

function concurrentSequential(code: string): { code: string; count: number } {
  if (!TESTING_LIBRARY.test(code)) return { code, count: 0 };
  const source = parse(code);
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isPropertyAccessExpression(node) || node.name.text !== "concurrent") return;
    const chain = calleeChain(node.expression);
    if (!chain || !["it", "test", "describe"].includes(chain[0])) return;
    edits.push({ start: node.expression.getEnd(), end: node.getEnd(), text: "" });
  });
  return { code: applyEdits(code, edits), count: edits.length };
}

function freshName(base: string, taken: string): string {
  let name = base;
  for (let i = 2; new RegExp(`\\b${name}\\b`).test(taken); i++) name = `${base}${i}`;
  return name;
}

function donePromise(code: string): { code: string; count: number } {
  const source = parse(code);
  const edits: Edit[] = [];
  let count = 0;
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    const chain = calleeChain(node.expression);
    if (!chain || !TEST_AND_HOOKS.has(chain[0])) return;
    if (chain.some((part) => part === "each" || part === "for" || part === "extend")) return;
    const callback = node.arguments.find(
      (arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
    ) as ts.ArrowFunction | ts.FunctionExpression | undefined;
    if (!callback || !doneParameterUse(callback)) return;
    if (callback.parameters.length !== 1) return;
    if (callback.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword))
      return;
    const param = callback.parameters[0];
    if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) return;
    const name = param.name.text;
    const bodyText = callback.body.getText(source);
    if (new RegExp(`\\b${name}\\s*\\.\\s*fail\\b`).test(bodyText)) return;
    const resolve = freshName("resolveTest", bodyText);
    const reject = freshName("rejectTest", bodyText);
    const inner = ts.isBlock(callback.body) ? bodyText.slice(1, -1) : ` ${bodyText};\n`;
    const promise =
      `new Promise<void>((${resolve}, ${reject}) => {\n` +
      `  const ${name} = (error?: unknown): void => (error instanceof Error ? ${reject}(error) : ${resolve}());` +
      `${inner.startsWith("\n") ? "" : "\n"}${inner}})`;
    const paramsStart = callback.parameters.pos;
    const hasParens = code.slice(callback.getStart(source), paramsStart).includes("(");
    edits.push(
      hasParens
        ? { start: paramsStart, end: callback.parameters.end, text: "" }
        : { start: param.getStart(source), end: param.getEnd(), text: "()" },
    );
    count++;
    edits.push({
      start: callback.body.getStart(source),
      end: callback.body.getEnd(),
      text: ts.isArrowFunction(callback) ? promise : `{ return ${promise}; }`,
    });
  });
  return { code: applyEdits(code, edits), count };
}

const DOCUMENT_ASSERTION =
  /\.toBeInTheDocument\s*\(|\.toBeVisible\s*\(|\.toHaveFocus\s*\(|document\.activeElement/;

function vueMountAttach(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.sourceFw !== "react" || context.targetFw !== "vue") return { code, count: 0 };
  if (!DOCUMENT_ASSERTION.test(code) || /\battachTo\s*:/.test(code)) return { code, count: 0 };
  const source = parse(code);
  let vtuImport: ts.ImportDeclaration | undefined;
  let vitestImport: ts.ImportDeclaration | undefined;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    if (statement.moduleSpecifier.text === "@vue/test-utils") vtuImport = statement;
    if (statement.moduleSpecifier.text === "vitest") vitestImport = statement;
  }
  const namedOf = (declaration: ts.ImportDeclaration | undefined) => {
    const bindings = declaration?.importClause?.namedBindings;
    return bindings && ts.isNamedImports(bindings) ? bindings : undefined;
  };
  const vtuNamed = namedOf(vtuImport);
  if (!vtuImport || !vtuNamed) return { code, count: 0 };
  const mountNames = new Set(
    vtuNamed.elements
      .filter((element) => MOUNT_FUNCTIONS.has((element.propertyName ?? element.name).text))
      .map((element) => element.name.text),
  );
  const edits: Edit[] = [];
  let mounts = 0;
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (!mountNames.has(node.expression.text) || node.arguments.length === 0) return;
    const options = node.arguments[1];
    mounts++;
    if (!options) {
      edits.push({
        start: node.arguments[0].getEnd(),
        end: node.arguments[0].getEnd(),
        text: ", { attachTo: document.body }",
      });
    } else if (ts.isObjectLiteralExpression(options)) {
      if (propertyNamed(options, "attachTo")) return;
      const last = options.properties[options.properties.length - 1];
      edits.push(
        last
          ? { start: last.getEnd(), end: last.getEnd(), text: ", attachTo: document.body" }
          : {
              start: options.getStart(source),
              end: options.getEnd(),
              text: "{ attachTo: document.body }",
            },
      );
    } else {
      edits.push({
        start: options.getStart(source),
        end: options.getEnd(),
        text: `{ ...${options.getText(source)}, attachTo: document.body }`,
      });
    }
  });
  if (mounts === 0) return { code, count: 0 };
  const has = (named: ts.NamedImports | undefined, name: string) =>
    named?.elements.some((element) => element.name.text === name) ?? false;
  if (!has(vtuNamed, "enableAutoUnmount")) {
    const lastElement = vtuNamed.elements[vtuNamed.elements.length - 1];
    edits.push({
      start: lastElement.getEnd(),
      end: lastElement.getEnd(),
      text: ", enableAutoUnmount",
    });
  }
  const vitestNamed = namedOf(vitestImport);
  if (vitestNamed && !has(vitestNamed, "afterEach")) {
    const lastElement = vitestNamed.elements[vitestNamed.elements.length - 1];
    edits.push({ start: lastElement.getEnd(), end: lastElement.getEnd(), text: ", afterEach" });
  }
  const lastImport = [...source.statements].reverse().find(ts.isImportDeclaration)!;
  edits.push({
    start: lastImport.getEnd(),
    end: lastImport.getEnd(),
    text: "\n\nenableAutoUnmount(afterEach);",
  });
  return { code: applyEdits(code, edits), count: mounts };
}

interface VueTestImports {
  vtuImport: ts.ImportDeclaration;
  vtuNamed: ts.NamedImports;
  vitestNamed?: ts.NamedImports;
  hasVitestImport: boolean;
  mountNames: Set<string>;
}

function namedImportsOf(
  declaration: ts.ImportDeclaration | undefined,
): ts.NamedImports | undefined {
  const bindings = declaration?.importClause?.namedBindings;
  return bindings && ts.isNamedImports(bindings) ? bindings : undefined;
}

function vueTestImports(source: ts.SourceFile): VueTestImports | null {
  let vtuImport: ts.ImportDeclaration | undefined;
  let vitestImport: ts.ImportDeclaration | undefined;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    if (statement.importClause?.isTypeOnly) continue;
    if (statement.moduleSpecifier.text === "@vue/test-utils") vtuImport ??= statement;
    if (statement.moduleSpecifier.text === "vitest") vitestImport ??= statement;
  }
  const vtuNamed = namedImportsOf(vtuImport);
  if (!vtuImport || !vtuNamed) return null;
  const mountNames = new Set(
    vtuNamed.elements
      .filter((element) => MOUNT_FUNCTIONS.has((element.propertyName ?? element.name).text))
      .map((element) => element.name.text),
  );
  return {
    vtuImport,
    vtuNamed,
    vitestNamed: namedImportsOf(vitestImport),
    hasVitestImport: Boolean(vitestImport),
    mountNames,
  };
}

function isMountCall(node: ts.Node, mountNames: Set<string>): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    mountNames.has(node.expression.text) &&
    node.arguments.length > 0
  );
}

const hasNamedImport = (named: ts.NamedImports | undefined, name: string): boolean =>
  named?.elements.some((element) => element.name.text === name) ?? false;

function addNamedImport(named: ts.NamedImports, name: string, edits: Edit[]): void {
  if (hasNamedImport(named, name)) return;
  const last = named.elements[named.elements.length - 1];
  if (last) edits.push({ start: last.getEnd(), end: last.getEnd(), text: `, ${name}` });
  else edits.push({ start: named.getStart() + 1, end: named.getEnd() - 1, text: ` ${name} ` });
}

/** Art des Test- bzw. Hook-Aufrufs (`it`, `test.each(…)`, `beforeEach`, `describe` …). */
function testCallKind(call: ts.CallExpression): string | undefined {
  const callee = ts.isCallExpression(call.expression)
    ? call.expression.expression
    : call.expression;
  const chain = calleeChain(callee);
  if (!chain) return undefined;
  return TEST_AND_HOOKS.has(chain[0]) || chain[0] === "describe" ? chain[0] : undefined;
}

/** Nächster umschließender Test- oder Hook-Callback (`kind`) bzw. eine benannte Hilfsfunktion. */
function enclosingScope(
  node: ts.Node,
): { kind: string; fn: ts.Node } | { helper: string; fn: ts.Node } | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (!ts.isFunctionLike(current)) continue;
    const parent = current.parent;
    if (parent && ts.isCallExpression(parent) && parent.arguments.includes(current as never)) {
      const kind = testCallKind(parent);
      if (kind) return { kind, fn: current };
      continue;
    }
    if (ts.isFunctionDeclaration(current) && current.name)
      return { helper: current.name.text, fn: current };
    if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
      return { helper: parent.name.text, fn: current };
  }
  return undefined;
}

interface MountSite {
  node: ts.Node;
  /** it/test/beforeEach/…; `undefined` = Modulebene bzw. describe-Rumpf. */
  kind?: string;
  test?: ts.Node;
  /** In Schleife oder übergebenem Callback: eine Stelle, womöglich mehrere Wrapper. `it.each`-Zeilen sind
   *  eigene Tests mit eigenem afterEach und zählen wie ein normaler Testrumpf. */
  repeated?: boolean;
}

/** Ob zwischen `node` und `until` eine Schleife oder ein als Argument übergebener Callback liegt. */
function repeatedBetween(node: ts.Node, until: ts.Node | undefined): boolean {
  for (let current = node.parent; current && current !== until; current = current.parent) {
    if (
      ts.isForStatement(current) ||
      ts.isForOfStatement(current) ||
      ts.isForInStatement(current) ||
      ts.isWhileStatement(current) ||
      ts.isDoStatement(current)
    )
      return true;
    // Jeder Callback, der als Argument übergeben wird und nicht selbst Test-/Hook-Rumpf ist
    // (die enden hier als `until`), kann mehrfach laufen: forEach, Array.from, eigene Helfer …
    const parent = current.parent;
    if (
      ts.isFunctionLike(current) &&
      parent &&
      ts.isCallExpression(parent) &&
      parent.arguments.includes(current as never)
    )
      return true;
  }
  return false;
}

/** Alle Stellen, an denen ein Wrapper entsteht: `mount(…)` direkt in Tests/Hooks oder Aufrufe
 *  lokaler Hilfsfunktionen, die mounten (rekursiv bis zu ihren Aufrufstellen). */
function mountSites(source: ts.SourceFile, mountNames: Set<string>): MountSite[] {
  const sites: MountSite[] = [];
  const helperCalls = new Map<string, ts.CallExpression[]>();
  visitAll(source, (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const list = helperCalls.get(node.expression.text) ?? [];
      list.push(node);
      helperCalls.set(node.expression.text, list);
    }
  });
  const seen = new Set<string>();
  const place = (node: ts.Node, repeatedInHelper = false): void => {
    const scope = enclosingScope(node);
    const repeated = repeatedInHelper || repeatedBetween(node, scope?.fn);
    if (!scope) return void sites.push({ node, repeated });
    if ("kind" in scope)
      return void sites.push({
        node,
        kind: scope.kind === "describe" ? undefined : scope.kind,
        test: scope.fn,
        repeated,
      });
    const key = `${scope.helper}:${repeated}`;
    if (seen.has(key)) return;
    seen.add(key);
    for (const call of helperCalls.get(scope.helper) ?? []) place(call, repeated);
  };
  visitAll(source, (node) => {
    if (isMountCall(node, mountNames)) place(node);
  });
  return sites;
}

/** Wrapper-Bindung aus `x = <site>`/`const x = <site>`: Name und ob sie im selben Callback deklariert ist. */
function siteBinding(site: MountSite, source: ts.SourceFile): { shared: boolean } {
  let node: ts.Node = site.node;
  while (
    node.parent &&
    (ts.isAwaitExpression(node.parent) ||
      ts.isParenthesizedExpression(node.parent) ||
      ts.isAsExpression(node.parent) ||
      ts.isNonNullExpression(node.parent))
  )
    node = node.parent;
  const parent = node.parent;
  if (
    !parent ||
    !ts.isBinaryExpression(parent) ||
    parent.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
    !ts.isIdentifier(parent.left)
  )
    return { shared: false };
  const name = parent.left.text;
  let declaredInside = false;
  visitAll(site.test ?? source, (inner) => {
    if (ts.isVariableDeclaration(inner) && ts.isIdentifier(inner.name) && inner.name.text === name)
      declaredInside = true;
  });
  return { shared: !declaredInside };
}

/** Auto-Unmount nach jedem Test ist nur sicher, wenn jeder Wrapper in genau einem Test lebt:
 *  gemountet im Test selbst oder in `beforeEach`, nicht in `beforeAll`, im describe-Rumpf oder auf
 *  Modulebene, und kein Test legt seinen Wrapper in eine äußere Variable für spätere Tests. */
function autoUnmountSafe(source: ts.SourceFile, mountNames: Set<string>): boolean {
  return mountSites(source, mountNames).every((site) => {
    if (site.repeated) return false;
    if (site.kind === "beforeEach") return true;
    if (site.kind !== "it" && site.kind !== "test") return false;
    return !siteBinding(site, source).shared;
  });
}

/** `attachTo: document.body` an jedem `mount(…)` ohne `attachTo`. Nicht-literale Optionen werden
 *  nur gespreizt, wenn die Datei sonst nirgends `attachTo` setzt (sonst könnte ein bewusst
 *  gewähltes Ziel überschrieben werden). */
function attachMountEdits(
  code: string,
  source: ts.SourceFile,
  mountNames: Set<string>,
  edits: Edit[],
): number {
  const fileAttaches = /\battachTo\b/.test(code);
  let count = 0;
  visitAll(source, (node) => {
    if (!isMountCall(node, mountNames)) return;
    const options = node.arguments[1];
    if (!options) {
      edits.push({
        start: node.arguments[0].getEnd(),
        end: node.arguments[0].getEnd(),
        text: ", { attachTo: document.body }",
      });
    } else if (ts.isObjectLiteralExpression(options)) {
      if (propertyNamed(options, "attachTo")) return;
      if (fileAttaches && options.properties.some(ts.isSpreadAssignment)) return;
      const last = options.properties[options.properties.length - 1];
      edits.push(
        last
          ? { start: last.getEnd(), end: last.getEnd(), text: ", attachTo: document.body" }
          : {
              start: options.getStart(source),
              end: options.getEnd(),
              text: "{ attachTo: document.body }",
            },
      );
    } else {
      if (fileAttaches) return;
      edits.push({
        start: options.getStart(source),
        end: options.getEnd(),
        text: `{ ...${options.getText(source)}, attachTo: document.body }`,
      });
    }
    count++;
  });
  return count;
}

/** Bindung des Wrappers an einer Mount-Stelle (`x = mount(…)`, `const x = mount(…)`). */
function siteBindingName(site: MountSite): string | undefined {
  let node: ts.Node = site.node;
  while (
    node.parent &&
    (ts.isAwaitExpression(node.parent) ||
      ts.isParenthesizedExpression(node.parent) ||
      ts.isAsExpression(node.parent) ||
      ts.isNonNullExpression(node.parent))
  )
    node = node.parent;
  const parent = node.parent;
  if (
    parent &&
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    parent.right === node &&
    ts.isIdentifier(parent.left)
  )
    return parent.left.text;
  if (parent && ts.isVariableDeclaration(parent) && parent.initializer === node)
    return ts.isIdentifier(parent.name) ? parent.name.text : undefined;
  return undefined;
}

/** Geltungsbereich eines Hooks: sein describe-Callback bzw. die Datei; in anderem Rahmen offen. */
function hookRange(hookCall: ts.Node, source: ts.SourceFile): ts.Node | undefined {
  const scope = enclosingScope(hookCall);
  if (!scope) return source;
  return "kind" in scope && scope.kind === "describe" ? scope.fn : undefined;
}

/** Ob nach jedem Test schon abgeräumt wird: `enableAutoUnmount` in Datei oder Setup, oder jede
 *  Mount-Stelle hat einen `afterEach`, der genau ihre Wrapper-Bindung abräumt
 *  (`w.unmount()`/`w?.unmount()`) und dessen describe die Stelle umfasst. */
function cleanupPresent(
  code: string,
  source: ts.SourceFile,
  mountNames: Set<string>,
  context: TestTransformContext,
): boolean {
  if (context.autoUnmountInSetup || /\benableAutoUnmount\s*\(/.test(code)) return true;
  const afterEachs: { range: ts.Node; unmounted: Set<string> }[] = [];
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || testCallKind(node) !== "afterEach") return;
    const range = hookRange(node, source);
    if (range) afterEachs.push({ range, unmounted: unconditionalUnmounts(node) });
  });
  if (!afterEachs.length) return false;
  const sites = mountSites(source, mountNames);
  return (
    sites.length > 0 &&
    sites.every((site) => {
      const name = siteBindingName(site);
      if (!name) return false;
      return afterEachs.some(
        (hook) =>
          site.node.pos >= hook.range.pos &&
          site.node.end <= hook.range.end &&
          hook.unmounted.has(name),
      );
    })
  );
}

/** Bindungen, die ein `afterEach`-Callback unbedingt abräumt: `w.unmount()`/`w?.unmount()` als
 *  Ausdruckskörper oder als Anweisung auf oberster Ebene des Rumpfs (nicht in if/try/Schleife). */
function unconditionalUnmounts(hookCall: ts.CallExpression): Set<string> {
  const names = new Set<string>();
  const callback = hookCall.arguments.find(
    (arg): arg is ts.ArrowFunction | ts.FunctionExpression =>
      ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
  );
  if (!callback) return names;
  const expressions = ts.isBlock(callback.body)
    ? callback.body.statements.filter(ts.isExpressionStatement).map((st) => st.expression)
    : [callback.body];
  for (let expression of expressions) {
    while (ts.isAwaitExpression(expression) || ts.isParenthesizedExpression(expression))
      expression = expression.expression;
    if (
      ts.isCallExpression(expression) &&
      !expression.arguments.length &&
      ts.isPropertyAccessExpression(expression.expression) &&
      expression.expression.name.text === "unmount" &&
      ts.isIdentifier(expression.expression.expression)
    )
      names.add(expression.expression.expression.text);
  }
  return names;
}

/** Irgendein Abräumen in der Datei (`enableAutoUnmount`, `afterEach` mit `unmount()`), auch über
 *  Listen o. ä. — verhindert nur doppeltes Auto-Unmount, berechtigt nicht zum Einhängen. */
function unmountsAnywhere(
  code: string,
  source: ts.SourceFile,
  context: TestTransformContext,
): boolean {
  if (context.autoUnmountInSetup || /\benableAutoUnmount\s*\(/.test(code)) return true;
  let found = false;
  visitAll(source, (node) => {
    if (found || !ts.isCallExpression(node) || testCallKind(node) !== "afterEach") return;
    found = node.arguments.some((arg) => /\.unmount\s*\(/.test(arg.getText(source)));
  });
  return found;
}

/** Abräumen eingehängter Wrapper: vorhanden, sicher einfügbar oder keins von beidem — dann darf
 *  nicht eingehängt werden, sonst blieben Wrapper früherer Tests im Dokument. */
function unmountCleanup(
  code: string,
  source: ts.SourceFile,
  imports: VueTestImports,
  context: TestTransformContext,
): "vorhanden" | "einfuegen" | undefined {
  if (mountSites(source, imports.mountNames).some((site) => site.repeated)) return undefined;
  if (cleanupPresent(code, source, imports.mountNames, context)) return "vorhanden";
  return autoUnmountSafe(source, imports.mountNames) ? "einfuegen" : undefined;
}

/** `enableAutoUnmount(afterEach)` nach dem letzten Import (nur bei `unmountCleanup` = einfuegen;
 *  ein zweiter Aufruf würde werfen). */
function autoUnmountEdits(source: ts.SourceFile, imports: VueTestImports, edits: Edit[]): number {
  addNamedImport(imports.vtuNamed, "enableAutoUnmount", edits);
  let prefix = "";
  if (imports.vitestNamed) addNamedImport(imports.vitestNamed, "afterEach", edits);
  else if (!imports.hasVitestImport) prefix = '\nimport { afterEach } from "vitest";';
  const lastImport = [...source.statements].reverse().find(ts.isImportDeclaration)!;
  edits.push({
    start: lastImport.getEnd(),
    end: lastImport.getEnd(),
    text: `${prefix}\n\nenableAutoUnmount(afterEach);`,
  });
  return 1;
}

const ATTACH_TRIGGER = new RegExp(
  [
    String.raw`\.toBeVisible\s*\(`,
    String.raw`\.isVisible\s*\(`,
    String.raw`\.toBeInTheDocument\s*\(`,
    String.raw`\.toHaveFocus\s*\(`,
    String.raw`\.focus\s*\(`,
    String.raw`document\.activeElement`,
    String.raw`\.trigger\s*\(\s*['"\x60](?:click|submit)['"\x60]`,
    String.raw`['"]@testing-library\/user-event['"]`,
    String.raw`\bscreen\.`,
    String.raw`document\.(?:querySelector|getElementBy|body\b)`,
  ].join("|"),
);

/** Ob die Datei Dokument-Verhalten prüft (Sichtbarkeit, Fokus, Klick/Submit, user-event,
 *  dokumentweite Suche), das nur an einem eingehängten Wrapper wie im Browser gilt. */
export function needsDocumentAttach(code: string): boolean {
  return ATTACH_TRIGGER.test(code.replace(/\battachTo\s*:\s*document\.body\b/g, ""));
}

function vueAttachTo(code: string, context: TestTransformContext): { code: string; count: number } {
  if (context.targetFw !== "vue" || !needsDocumentAttach(code)) return { code, count: 0 };
  const source = parse(code);
  const imports = vueTestImports(source);
  if (!imports || !imports.mountNames.size) return { code, count: 0 };
  const edits: Edit[] = [];
  const mounts = attachMountEdits(code, source, imports.mountNames, edits);
  // Schon eingehängt: Auto-Unmount nur nachrüsten, wenn die Datei gar nicht abräumt (sonst doppelt).
  if (!mounts) {
    if (unmountsAnywhere(code, source, context) || !autoUnmountSafe(source, imports.mountNames))
      return { code, count: 0 };
    const unmount = autoUnmountEdits(source, imports, edits);
    return { code: applyEdits(code, edits), count: unmount };
  }
  const cleanup = unmountCleanup(code, source, imports, context);
  if (!cleanup) return { code, count: 0 };
  const unmount = cleanup === "einfuegen" ? autoUnmountEdits(source, imports, edits) : 0;
  return { code: applyEdits(code, edits), count: mounts + unmount };
}

/** React-DOM-Propnamen, die im DOM als HTML-Attribut anders heißen. SVG-Attribute (viewBox, …)
 *  stehen bewusst nicht darin: sie behalten im DOM ihre Schreibweise. */
export const REACT_DOM_ATTRIBUTES: Readonly<Record<string, string>> = {
  acceptCharset: "accept-charset",
  accessKey: "accesskey",
  allowFullScreen: "allowfullscreen",
  autoComplete: "autocomplete",
  autoFocus: "autofocus",
  autoPlay: "autoplay",
  className: "class",
  colSpan: "colspan",
  contentEditable: "contenteditable",
  crossOrigin: "crossorigin",
  dateTime: "datetime",
  encType: "enctype",
  enterKeyHint: "enterkeyhint",
  formAction: "formaction",
  formNoValidate: "formnovalidate",
  htmlFor: "for",
  httpEquiv: "http-equiv",
  inputMode: "inputmode",
  maxLength: "maxlength",
  minLength: "minlength",
  noValidate: "novalidate",
  playsInline: "playsinline",
  readOnly: "readonly",
  referrerPolicy: "referrerpolicy",
  rowSpan: "rowspan",
  spellCheck: "spellcheck",
  srcSet: "srcset",
  tabIndex: "tabindex",
  useMap: "usemap",
};

const isStringish = (node: ts.Node | undefined): node is ts.StringLiteralLike =>
  Boolean(node) && (ts.isStringLiteral(node!) || ts.isNoSubstitutionTemplateLiteral(node!));

function replaceLiteral(literal: ts.StringLiteralLike, source: ts.SourceFile, text: string): Edit {
  const raw = literal.getText(source);
  return { start: literal.getStart(source), end: literal.getEnd(), text: raw[0] + text + raw[0] };
}

/** Fundstellen von VTU-`attributes('camelCase')`/`attributes().camelCase` mit HTML-Gegenstück. */
function camelCaseAttributeEdits(source: ts.SourceFile): Edit[] {
  const edits: Edit[] = [];
  const mapped = (name: string) =>
    Object.hasOwn(REACT_DOM_ATTRIBUTES, name) ? REACT_DOM_ATTRIBUTES[name] : undefined;
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (node.expression.name.text !== "attributes") return;
    const arg = node.arguments[0];
    if (node.arguments.length === 1 && isStringish(arg)) {
      const target = mapped(arg.text);
      if (target) edits.push(replaceLiteral(arg, source, target));
      return;
    }
    if (node.arguments.length) return;
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      const target = mapped(parent.name.text);
      if (!target) return;
      const valid = /^[A-Za-z_$][\w$]*$/.test(target);
      edits.push({
        start: valid ? parent.name.getStart(source) : node.getEnd(),
        end: parent.getEnd(),
        text: valid ? target : `["${target}"]`,
      });
    } else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
      const key = parent.argumentExpression;
      const target = isStringish(key) ? mapped(key.text) : undefined;
      if (target) edits.push(replaceLiteral(key as ts.StringLiteralLike, source, target));
    }
  });
  return edits;
}

function attributeLowercase(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.targetFw !== "vue" || !/\battributes\s*\(/.test(code)) return { code, count: 0 };
  const edits = camelCaseAttributeEdits(parse(code));
  return { code: applyEdits(code, edits), count: edits.length };
}

const HTML_EQUALITY = new Set(["toBe", "toEqual", "toStrictEqual", "toContain"]);
/** Elemente, die js-beautify (über VTU `html()`) inline lässt; nur Kinder außerhalb dieser Menge
 *  erzeugen Zeilenumbrüche und Einrückung. */
const BEAUTIFY_INLINE = new Set(
  (
    "a abbr area audio b bdi bdo br button canvas cite code data datalist del dfn em embed i " +
    "iframe img input ins kbd keygen label map mark math meter noscript object output pre " +
    "progress q ruby s samp select small span strong sub sup svg template textarea time u var " +
    "video wbr text acronym big strike tt"
  ).split(" "),
);

/** Erwartungsliteral, das nur in Rohform (`outerHTML`) gleich sein kann: einzeilig und mit einem
 *  Kindelement, das js-beautify auf eine eigene Zeile setzt. */
export function formattedHtmlLiteral(text: string): boolean {
  if (/\n/.test(text)) return false;
  const tags = [...text.matchAll(/<([a-zA-Z][\w-]*)/g)].map((match) => match[1].toLowerCase());
  if (tags.length < 2) return false;
  return tags.slice(1).some((tag) => !BEAUTIFY_INLINE.has(tag));
}

/** `expect(W.html()).toBe('<div><p>…</p></div>')`: VTU formatiert `html()` mehrzeilig, das
 *  einzeilige Erwartungsliteral stammt aus dem Roh-HTML des Quelltests. */
function formattedHtmlEdits(source: ts.SourceFile): Edit[] {
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (!HTML_EQUALITY.has(node.expression.name.text)) return;
    const expectCall = node.expression.expression;
    if (!ts.isCallExpression(expectCall) || !ts.isIdentifier(expectCall.expression)) return;
    if (expectCall.expression.text !== "expect" || expectCall.arguments.length !== 1) return;
    const subject = expectCall.arguments[0];
    if (!ts.isCallExpression(subject) || subject.arguments.length) return;
    if (!ts.isPropertyAccessExpression(subject.expression)) return;
    if (subject.expression.name.text !== "html") return;
    const expected = node.arguments[0];
    if (node.arguments.length !== 1 || !isStringish(expected)) return;
    if (!formattedHtmlLiteral(expected.text)) return;
    edits.push({ start: subject.arguments.pos, end: subject.arguments.end, text: "{ raw: true }" });
  });
  return edits;
}

function htmlNormalisation(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.targetFw !== "vue" || !/\.html\s*\(\s*\)/.test(code)) return { code, count: 0 };
  const edits = formattedHtmlEdits(parse(code));
  return { code: applyEdits(code, edits), count: edits.length };
}

const PORTAL_SOURCE = new RegExp(
  [
    String.raw`\bcreatePortal\s*\(`,
    String.raw`<\s*[A-Z]\w*Portal\b`,
    String.raw`['"](?:@radix-ui\/react-(?:dialog|alert-dialog|popover|tooltip|portal|dropdown-menu|select|hover-card|context-menu|menubar|navigation-menu|toast)|@headlessui\/react|@floating-ui\/react|@reach\/(?:portal|dialog)|react-portal|react-modal|reactjs-popup)['"]`,
  ].join("|"),
);
const DOCUMENT_WIDE_QUERY =
  /\bscreen\.|\b(?:get|query|find)(?:All)?By[A-Z]\w*\s*\(|document\.(?:body|querySelector|getElementBy)/;

const CONTAINER_QUERY =
  /\bcontainer\s*\.\s*(?:querySelector(?:All)?|getElementsBy\w+|firstChild|children|childNodes|innerHTML)\b/;

/** Beleg für `portal-dokument` je Testdatei: die React-Quelle rendert in ein Portal (createPortal,
 *  Portal-Komponente oder Portal-Paket) und der zugehörige Quelltest sucht dokumentweit (Testing
 *  Library/document), ohne container-bezogene Abfragen (die nur den Render-Container sehen). */
export function portalEvidence(closureCode: readonly string[], sourceTest: string | undefined) {
  return (
    sourceTest !== undefined &&
    closureCode.some((code) => PORTAL_SOURCE.test(code)) &&
    DOCUMENT_WIDE_QUERY.test(sourceTest) &&
    !CONTAINER_QUERY.test(sourceTest)
  );
}

const WRAPPER_TYPE = /\bVueWrapper\b|ReturnType<\s*typeof\s+(?:mount|shallowMount)\s*>/;
const PORTAL_QUERIES = new Set(["find", "findAll", "get"]);

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isAwaitExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current)
  )
    current = current.expression;
  return current;
}

/** Bezeichner, die einen gemounteten Wrapper halten: Ergebnis von mount bzw. einer lokalen
 *  Hilfsfunktion, die mount zurückgibt, oder als VueWrapper typisiert. */
function wrapperIdentifiers(source: ts.SourceFile, mountNames: Set<string>): Set<string> {
  const helpers = new Set<string>();
  const returnsMount = (fn: ts.SignatureDeclaration & { body?: ts.Node }): boolean => {
    if (!fn.body) return false;
    if (!ts.isBlock(fn.body))
      return isMountCall(unwrapExpression(fn.body as ts.Expression), mountNames);
    const locals = new Set<string>();
    let returns = false;
    visitAll(fn.body, (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        isMountCall(unwrapExpression(node.initializer), mountNames)
      )
        locals.add(node.name.text);
      if (ts.isReturnStatement(node) && node.expression) {
        const value = unwrapExpression(node.expression);
        if (isMountCall(value, mountNames) || (ts.isIdentifier(value) && locals.has(value.text)))
          returns = true;
      }
    });
    return returns;
  };
  visitAll(source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && returnsMount(node))
      helpers.add(node.name.text);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
      returnsMount(node.initializer)
    )
      helpers.add(node.name.text);
  });
  const producesWrapper = (expression: ts.Expression | undefined): boolean => {
    if (!expression) return false;
    const value = unwrapExpression(expression);
    if (isMountCall(value, mountNames)) return true;
    return (
      ts.isCallExpression(value) &&
      ts.isIdentifier(value.expression) &&
      helpers.has(value.expression.text)
    );
  };
  const names = new Set<string>();
  visitAll(source, (node) => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
      if (node.type && WRAPPER_TYPE.test(node.type.getText(source))) names.add(node.name.text);
      if (ts.isVariableDeclaration(node) && producesWrapper(node.initializer))
        names.add(node.name.text);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      producesWrapper(node.right)
    )
      names.add(node.left.text);
  });
  return names;
}

const INTERACTIONS = new Set([
  "trigger",
  "setValue",
  "setChecked",
  "setSelected",
  "setData",
  "setProps",
  "focus",
  "click",
  "dispatchEvent",
]);

/** Kette über einer Abfrage (`W.find(…).trigger(…)`, `W.findAll(…).length`) bis zum äußersten Glied. */
function chainAbove(node: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  let current = node;
  while (current.parent) {
    const parent = current.parent;
    const continues =
      ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === current) ||
      (ts.isCallExpression(parent) && parent.expression === current) ||
      ts.isAwaitExpression(parent) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isNonNullExpression(parent);
    if (!continues) break;
    out.push(parent);
    current = parent;
  }
  return out;
}

/** Steht die Abfrage im Subjekt einer Assertion (`expect(<hier>)…`), und welcher Matcher folgt? */
function assertionSubjectMatcher(query: ts.CallExpression): string | undefined {
  const chain = chainAbove(query);
  const top = chain.length ? chain[chain.length - 1] : query;
  const expectCall = top.parent;
  if (
    !expectCall ||
    !ts.isCallExpression(expectCall) ||
    !ts.isIdentifier(expectCall.expression) ||
    expectCall.expression.text !== "expect" ||
    expectCall.arguments[0] !== top
  )
    return undefined;
  let matcher: ts.Node = expectCall;
  while (ts.isPropertyAccessExpression(matcher.parent) && matcher.parent.expression === matcher) {
    matcher = matcher.parent;
    const name = (matcher as ts.PropertyAccessExpression).name.text;
    if (name !== "not" && name !== "resolves" && name !== "rejects") return name;
  }
  return "";
}

/** Abfrage darf über das Dokument laufen: im Assertion-Subjekt, ohne Interaktion und ohne Zählung. */
function documentQueryAllowed(query: ts.CallExpression, all: boolean): boolean {
  const chain = chainAbove(query);
  const names = chain.flatMap((node) =>
    ts.isPropertyAccessExpression(node) ? [node.name.text] : [],
  );
  if (names.some((name) => INTERACTIONS.has(name))) return false;
  const matcher = assertionSubjectMatcher(query);
  if (matcher === undefined) return false;
  if (all && (names.includes("length") || matcher === "toHaveLength")) return false;
  return true;
}

/** Abfragen über den Wrapper, die bei teleportiertem Inhalt ins Leere gehen, wie die Quelltests
 *  über das ganze Dokument stellen: `W.find/findAll/get` und `W.element.querySelector(All)`, nur
 *  im Subjekt einer Assertion, ohne Interaktionskette und ohne Zählung. Nur wenn jeder betroffene
 *  Test genau einen Wrapper hat (sonst wäre das Dokument mehrdeutig). */
function portalDocument(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.targetFw !== "vue" || context.sourceFw !== "react" || !context.portalEvidence)
    return { code, count: 0 };
  const source = parse(code);
  const imports = vueTestImports(source);
  if (!imports || !imports.mountNames.size) return { code, count: 0 };
  const wrappers = wrapperIdentifiers(source, imports.mountNames);
  if (!wrappers.size) return { code, count: 0 };
  const sites = mountSites(source, imports.mountNames);
  if (
    sites.some((site) => site.kind !== "it" && site.kind !== "test" && site.kind !== "beforeEach")
  )
    return { code, count: 0 };
  const cleanup = unmountCleanup(code, source, imports, context);
  if (!cleanup) return { code, count: 0 };
  const edits: Edit[] = [];
  const touchedTests = new Set<ts.Node>();
  let queries = 0;
  let viaDomWrapper = false;
  let outsideTest = false;
  visitAll(source, (node) => {
    if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (!wrappers.has(node.expression.text)) return;
    const parent = node.parent;
    let edit: Edit | undefined;
    if (
      PORTAL_QUERIES.has(node.name.text) &&
      ts.isCallExpression(parent) &&
      parent.expression === node &&
      documentQueryAllowed(parent, node.name.text === "findAll")
    ) {
      edit = {
        start: node.expression.getStart(source),
        end: node.expression.getEnd(),
        text: "new DOMWrapper(document.body)",
      };
      viaDomWrapper = true;
    } else if (
      node.name.text === "element" &&
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === node &&
      (parent.name.text === "querySelector" || parent.name.text === "querySelectorAll") &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent &&
      documentQueryAllowed(parent.parent, parent.name.text === "querySelectorAll")
    )
      edit = { start: node.getStart(source), end: node.getEnd(), text: "document.body" };
    if (!edit) return;
    const scope = enclosingScope(node);
    if (!scope || !("kind" in scope) || (scope.kind !== "it" && scope.kind !== "test"))
      outsideTest = true;
    else touchedTests.add(scope.fn);
    edits.push(edit);
    queries++;
  });
  if (!queries || outsideTest) return { code, count: 0 };
  // beforeEach gilt für alle Tests seines describe-Callbacks (samt inneren) bzw. auf Modulebene
  // für alle Tests der Datei; in anderem Rahmen (Hilfsfunktion) ist die Zuordnung offen.
  const sitesFor = (test: ts.Node): number =>
    sites.filter((site) => {
      if (site.test === test) return true;
      if (site.kind !== "beforeEach" || !site.test) return false;
      const range = hookRange(site.test.parent!, source);
      if (!range) return true;
      return test.pos >= range.pos && test.end <= range.end;
    }).length;
  if ([...touchedTests].some((test) => sitesFor(test) !== 1)) return { code, count: 0 };
  if (viaDomWrapper) addNamedImport(imports.vtuNamed, "DOMWrapper", edits);
  attachMountEdits(code, source, imports.mountNames, edits);
  if (cleanup === "einfuegen") autoUnmountEdits(source, imports, edits);
  return { code: applyEdits(code, edits), count: queries };
}

/** Methoden des VTU-Wrappers (brauchen `this`); andere Felder (`vm`, `element`) werden gelesen. */
const VUE_WRAPPER_METHODS = new Set([
  "attributes",
  "classes",
  "emitted",
  "exists",
  "find",
  "findAll",
  "findAllComponents",
  "findComponent",
  "get",
  "getComponent",
  "html",
  "isDisabled",
  "isVisible",
  "props",
  "setData",
  "setProps",
  "setValue",
  "text",
  "trigger",
  "unmount",
]);

/** `const { unmount, … } = mount(…)`: Wrapper binden, Methoden mit `bind` herauslösen. */
function vueWrapperDestructured(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.targetFw !== "vue" || !/\{[^}]*\}\s*=\s*(?:await\s+)?\w+\s*\(/.test(code))
    return { code, count: 0 };
  const source = parse(code);
  const imports = vueTestImports(source);
  if (!imports || !imports.mountNames.size) return { code, count: 0 };
  const edits: Edit[] = [];
  let taken = code;
  visitAll(source, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isObjectBindingPattern(node.name)) return;
    if (!node.initializer || !isMountCall(unwrapExpression(node.initializer), imports.mountNames))
      return;
    const elements = node.name.elements;
    if (
      !elements.length ||
      elements.some(
        (element) =>
          element.dotDotDotToken ||
          element.initializer ||
          !ts.isIdentifier(element.name) ||
          (element.propertyName &&
            !ts.isIdentifier(element.propertyName) &&
            !ts.isStringLiteral(element.propertyName)),
      )
    )
      return;
    const property = (element: ts.BindingElement) =>
      (element.propertyName as ts.Identifier | ts.StringLiteral | undefined)?.text ??
      (element.name as ts.Identifier).text;
    if (!elements.some((element) => VUE_WRAPPER_METHODS.has(property(element)))) return;
    const wrapper = freshName("mountedWrapper", taken);
    taken += ` ${wrapper}`;
    const access = (name: string) =>
      /^[A-Za-z_$][\w$]*$/.test(name)
        ? `${wrapper}.${name}`
        : `${wrapper}[${JSON.stringify(name)}]`;
    const bindings = elements.map((element) => {
      const name = property(element);
      const value = VUE_WRAPPER_METHODS.has(name)
        ? `${access(name)}.bind(${wrapper})`
        : access(name);
      return `${(element.name as ts.Identifier).text} = ${value}`;
    });
    edits.push({
      start: node.getStart(source),
      end: node.getEnd(),
      text: `${wrapper} = ${node.initializer.getText(source)}, ${bindings.join(", ")}`,
    });
  });
  return { code: applyEdits(code, edits), count: edits.length };
}

/** Pinia-Store je Test im Quelltest (`createPinia()`/`createTestingPinia()`). */
export const SOURCE_STORE_RESET = /\b(?:createPinia|createTestingPinia)\s*\(/;
const FIRST_PARTY_SPEC = /^(?:\.{1,2}\/|@\/|~\/|src\/|#\/)/;

/** Ob jede Wertverwendung der Bindung in einem Test-/Hook-Callback oder einer benannten
 *  Hilfsfunktion liegt (nicht auf Modulebene oder im describe-Rumpf). */
function usedOnlyAtTestTime(source: ts.SourceFile, names: Set<string>): boolean {
  let ok = true;
  visitAll(source, (node) => {
    if (!ok || !ts.isIdentifier(node) || !names.has(node.text)) return;
    const parent = node.parent;
    if (
      ts.isImportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent) ||
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node)
    )
      return;
    for (let current: ts.Node | undefined = parent; current; current = current.parent)
      if (ts.isTypeNode(current) || ts.isTypeQueryNode(current)) return;
    const scope = enclosingScope(node);
    if (!scope) ok = false;
    else if ("kind" in scope && scope.kind === "describe") ok = false;
  });
  return ok;
}

/** First-Party-Importe neu laden, damit jeder Test frischen Modulzustand (Store) sieht. */
function moduleIsolation(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.sourceFw !== "vue" || context.targetFw !== "react" || !context.sourceStoreReset)
    return { code, count: 0 };
  if (/\bresetModules\s*\(|\b(?:createPinia|createTestingPinia)\s*\(/.test(code))
    return { code, count: 0 };
  const source = parse(code);
  const mocked = new Set<string>();
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || !node.arguments[0]) return;
    const chain = calleeChain(node.expression);
    if (chain?.[0] === "vi" && ["mock", "doMock"].includes(chain[1] ?? "")) {
      const spec = node.arguments[0];
      if (ts.isStringLiteralLike(spec)) mocked.add(spec.text);
    }
  });
  let vitestImport: ts.ImportDeclaration | undefined;
  const converted: {
    declaration: ts.ImportDeclaration;
    spec: string;
    lets: string[];
    assign: string;
  }[] = [];
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const spec = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (spec === "vitest" && clause && !clause.isTypeOnly) vitestImport ??= statement;
    if (!FIRST_PARTY_SPEC.test(spec)) continue;
    if (!clause) continue;
    if (clause.isTypeOnly) continue;
    if (mocked.has(spec)) return { code, count: 0 };
    const typeOf = (member: string) =>
      `typeof import(${JSON.stringify(spec)})[${JSON.stringify(member)}]`;
    const lets: string[] = [];
    const pattern: string[] = [];
    const typeOnly: string[] = [];
    let namespace: string | undefined;
    if (clause.name) {
      lets.push(`let ${clause.name.text}!: ${typeOf("default")};`);
      pattern.push(`default: ${clause.name.text}`);
      names.add(clause.name.text);
    }
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      namespace = bindings.name.text;
      lets.push(`let ${namespace}!: typeof import(${JSON.stringify(spec)});`);
      names.add(namespace);
    } else if (bindings)
      for (const element of bindings.elements) {
        if (element.isTypeOnly) {
          typeOnly.push(element.getText(source).replace(/^type\s+/, ""));
          continue;
        }
        const imported = (element.propertyName ?? element.name).text;
        const local = element.name.text;
        lets.push(`let ${local}!: ${typeOf(imported)};`);
        pattern.push(imported === local ? local : `${JSON.stringify(imported)}: ${local}`);
        names.add(local);
      }
    if (!lets.length) continue;
    const load = `await import(${JSON.stringify(spec)})`;
    const assign = namespace ? `${namespace} = ${load};` : `({ ${pattern.join(", ")} } = ${load});`;
    if (typeOnly.length)
      lets.unshift(`import type { ${typeOnly.join(", ")} } from ${JSON.stringify(spec)};`);
    converted.push({ declaration: statement, spec, lets, assign });
  }
  if (!converted.length || !usedOnlyAtTestTime(source, names)) return { code, count: 0 };
  const edits: Edit[] = converted.map((entry) => ({
    start: entry.declaration.getStart(source),
    end: entry.declaration.getEnd(),
    text: entry.lets.join("\n"),
  }));
  const needed = ["beforeEach", "vi"];
  let prefix = "";
  const vitestNamed = namedImportsOf(vitestImport);
  if (vitestNamed) for (const name of needed) addNamedImport(vitestNamed, name, edits);
  else prefix = `import { ${needed.join(", ")} } from "vitest";\n`;
  const lastImport = [...source.statements].reverse().find(ts.isImportDeclaration)!;
  edits.push({
    start: lastImport.getEnd(),
    end: lastImport.getEnd(),
    text:
      `\n${prefix}\n// Wie im Quelltest (frischer Store je Test): Modulzustand vor jedem Test neu laden.\n` +
      `beforeEach(async () => {\n  vi.resetModules();\n${converted.map((entry) => `  ${entry.assign}`).join("\n")}\n});`,
  });
  return { code: applyEdits(code, edits), count: converted.length };
}

const ENZYME_IMPORT = /\bfrom\s+['"]enzyme['"]|\brequire\(\s*['"]enzyme['"]\s*\)/;

/** Beleg für `enzyme-portal-interaktion` je Testdatei: die React-Quelle rendert in ein Portal und
 *  der Quelltest nutzt Enzyme (dessen `find` Portal-Inhalt im React-Baum mit durchsucht). */
export function enzymePortalEvidence(
  closureCode: readonly string[],
  sourceTest: string | undefined,
) {
  return (
    sourceTest !== undefined &&
    ENZYME_IMPORT.test(sourceTest) &&
    closureCode.some((code) => PORTAL_SOURCE.test(code))
  );
}

const PORTAL_INTERACTIONS = new Set(["trigger", "setValue"]);

function insideExpect(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent)
    if (isExpectCall(current)) return true;
  return false;
}

function enzymePortalInteraction(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.targetFw !== "vue" || context.sourceFw !== "react" || !context.enzymePortalEvidence)
    return { code, count: 0 };
  const source = parse(code);
  const imports = vueTestImports(source);
  if (!imports || !imports.mountNames.size) return { code, count: 0 };
  const wrappers = wrapperIdentifiers(source, imports.mountNames);
  if (!wrappers.size) return { code, count: 0 };
  const helper = freshName("findMitPortal", code);
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (node.expression.name.text !== "find" || node.arguments.length !== 1) return;
    const selector = node.arguments[0]!;
    if (!ts.isStringLiteralLike(selector)) return;
    const target = node.expression.expression;
    const base = unwrapExpression(target);
    if (!ts.isIdentifier(base) || !wrappers.has(base.text)) return;
    const access = node.parent;
    if (
      !ts.isPropertyAccessExpression(access) ||
      access.expression !== node ||
      !PORTAL_INTERACTIONS.has(access.name.text) ||
      !ts.isCallExpression(access.parent) ||
      access.parent.expression !== access ||
      insideExpect(node)
    )
      return;
    edits.push({
      start: node.getStart(source),
      end: node.getEnd(),
      text: `${helper}(${target.getText(source)}, ${selector.getText(source)})`,
    });
  });
  if (!edits.length) return { code, count: 0 };
  const count = edits.length;
  addNamedImport(imports.vtuNamed, "DOMWrapper", edits);
  const lastImport = [...source.statements].reverse().find(ts.isImportDeclaration)!;
  edits.push({
    start: lastImport.getEnd(),
    end: lastImport.getEnd(),
    text:
      `\n\n// Wie Enzymes \`find\` im Quelltest: auch Portal- bzw. Teleport-Inhalt durchsuchen.\n` +
      `function ${helper}(wrapper: { find(selector: string): DOMWrapper<Element> }, selector: string): DOMWrapper<Element> {\n` +
      `  const found = wrapper.find(selector);\n` +
      `  return found.exists() ? found : new DOMWrapper(document.body).find(selector);\n}`,
  });
  return { code: applyEdits(code, edits), count };
}

const JEST_DOM_NAMES = new Set(JEST_DOM_MATCHER_NAMES);
const JEST_DOM_IMPORT = /['"]@testing-library\/jest-dom(?:\/[^'"]*)?['"]/;

function memberName(member: ts.Node): string | undefined {
  const name = (member as { name?: ts.PropertyName }).name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}

function isExpectExtend(node: ts.Node): node is ts.ExpressionStatement {
  if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return false;
  const chain = calleeChain(node.expression.expression);
  return chain?.length === 2 && chain[0] === "expect" && chain[1] === "extend";
}

function jestDomOwnMatchers(code: string): { code: string; count: number } {
  if (JEST_DOM_IMPORT.test(code)) return { code, count: 0 };
  const source = parse(code);
  const edits: Edit[] = [];
  const removed = new Set<string>();
  const whole = (node: ts.Node): Edit => {
    let end = node.getEnd();
    while (code[end] === "\n" || code[end] === "\r") end++;
    return { start: node.getStart(source), end, text: "" };
  };
  for (const statement of source.statements) {
    if (!isExpectExtend(statement)) continue;
    const call = statement.expression as ts.CallExpression;
    const matchers = call.arguments[0];
    if (call.arguments.length !== 1 || !matchers || !ts.isObjectLiteralExpression(matchers))
      continue;
    const names = matchers.properties.map(memberName);
    if (!names.length || names.some((name) => !name || !JEST_DOM_NAMES.has(name))) continue;
    names.forEach((name) => removed.add(name!));
    edits.push(whole(statement));
  }
  if (!edits.length) return { code, count: 0 };
  if (optionalSubjectMatchers(source).some((name) => removed.has(name))) return { code, count: 0 };
  for (const statement of source.statements) {
    if (!ts.isModuleDeclaration(statement) || !ts.isStringLiteral(statement.name)) continue;
    if (statement.name.text !== "vitest" || !statement.body || !ts.isModuleBlock(statement.body))
      continue;
    const members = statement.body.statements.flatMap<ts.Node>((inner) =>
      ts.isInterfaceDeclaration(inner) ? [...inner.members] : [inner],
    );
    if (members.length && members.every((member) => removed.has(memberName(member) ?? "")))
      edits.push(whole(statement));
  }
  return { code: applyEdits(code, edits), count: removed.size };
}

/** Matcher, deren Subjekt eine optionale Kette ist (`queryByText(w, 'x')?.element`): Sie liefert
 *  `undefined`, wo die Quelle (`queryBy…` aus Testing Library) `null` liefert. jest-dom lehnt
 *  `undefined` ab, der lokale Nachbau nicht; er bleibt dann stehen. */
function optionalSubjectMatchers(source: ts.SourceFile): string[] {
  const names: string[] = [];
  for (const head of expectChainHeads(source)) {
    let call: ts.Node = head;
    while (ts.isCallExpression(call) && !isExpectCall(call))
      call = (call as ts.CallExpression).expression;
    while (ts.isPropertyAccessExpression(call)) call = call.expression;
    if (!isExpectCall(call)) continue;
    let subject: ts.Expression | undefined = call.arguments[0];
    while (subject && ts.isParenthesizedExpression(subject)) subject = subject.expression;
    if (!subject || !ts.isOptionalChain(subject)) continue;
    if (ts.isCallExpression(head) && ts.isPropertyAccessExpression(head.expression))
      names.push(head.expression.name.text);
  }
  return names;
}

/** Alle `expect(…)`-Ketten bis zu ihrem äußersten Glied, auch in Callbacks (`vi.waitFor(() =>
 *  expect(…))`, `nextTick().then(() => expect(…))`), in Quellreihenfolge. */
function expectChainHeads(source: ts.SourceFile): ts.Expression[] {
  const out: ts.Expression[] = [];
  visitAll(source, (node) => {
    if (!isExpectCall(node)) return;
    let head: ts.Expression = node;
    while (
      head.parent &&
      (((ts.isPropertyAccessExpression(head.parent) || ts.isElementAccessExpression(head.parent)) &&
        head.parent.expression === head) ||
        (ts.isCallExpression(head.parent) && head.parent.expression === head))
    )
      head = head.parent as ts.Expression;
    out.push(head);
  });
  return out;
}

/** `expect(…)`, `expect.soft(…)` und `expect.poll(…)`. */
function isExpectCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text === "expect";
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "expect" &&
    (callee.name.text === "soft" || callee.name.text === "poll")
  );
}

/** Text aller `expect(…)`-Ketten in Quellreihenfolge (ohne `expect.extend`-Registrierungen) — die
 *  Transformationen dürfen ihn nicht ändern. */
export function assertionTexts(code: string): string[] {
  const source = parse(code);
  return expectChainHeads(source).map((head) => head.getText(source).replace(/\s+/g, " "));
}

/** Form aller Assertions ohne ihr Subjekt: Matcher-Kette samt Erwartungsargumenten. */
export function assertionShapes(code: string): string[] {
  const source = parse(code);
  return expectChainHeads(source).map((head) => {
    let call: ts.Node = head;
    while (!isExpectCall(call))
      call = (call as ts.CallExpression | ts.PropertyAccessExpression).expression;
    const text = head.getText(source);
    const tail = text.slice(call.getEnd() - head.getStart(source));
    return `expect(…)${tail.replace(/\s+/g, " ")}`;
  });
}

const ATTRIBUTE_ALTERNATION = Object.keys(REACT_DOM_ATTRIBUTES).join("|");

/** Je Subjekt-Art die einzige erlaubte Änderung am Assertion-Text, als Normalform: vorher und
 *  nachher müssen nach der Normalisierung gleich sein (Mount-Optionen, Attributnamen, `html()`-Form, Abfragewurzel). */
const SUBJECT_NORMALIZERS: Partial<Record<TestTransformKind, (text: string) => string>> = {
  "vue-attach-to": (text) =>
    text
      .replace(/\{ \.\.\.([^{}]+?), attachTo: document\.body \}/g, "$1")
      .replace(/, \{ attachTo: document\.body \}/g, "")
      .replace(/, attachTo: document\.body/g, "")
      .replace(/\{ attachTo: document\.body \}/g, "{}"),
  "attribut-kleinschreibung": (text) =>
    text
      .replace(
        new RegExp(String.raw`(\.attributes\(\s*)(['"\x60])(${ATTRIBUTE_ALTERNATION})\2`, "g"),
        (_m, head: string, quote: string, name: string) =>
          `${head}${quote}${REACT_DOM_ATTRIBUTES[name]}${quote}`,
      )
      .replace(
        new RegExp(String.raw`(\.attributes\(\s*\))\.(${ATTRIBUTE_ALTERNATION})\b`, "g"),
        (_m, head: string, name: string) => {
          const target = REACT_DOM_ATTRIBUTES[name];
          return /^[A-Za-z_$][\w$]*$/.test(target) ? `${head}.${target}` : `${head}["${target}"]`;
        },
      )
      .replace(
        new RegExp(String.raw`(\.attributes\(\s*\)\[)(['"])(${ATTRIBUTE_ALTERNATION})\2`, "g"),
        (_m, head: string, quote: string, name: string) =>
          `${head}${quote}${REACT_DOM_ATTRIBUTES[name]}${quote}`,
      ),
  "html-normalisierung": (text) => text.replace(/\.html\(\s*\)/g, ".html({ raw: true })"),
  "getattribute-undefined": (text) => text.replace(/\.toBeUndefined\(\)$/, ".toBeNull()"),
  "style-tohavestyle": (text) =>
    text.replace(
      /^expect\((.+)\.getAttribute\((['"])style\2\)\)\.toContain\(/,
      "expect($1).toHaveStyle(",
    ),
  "vue-attachto-mountelement": (text) =>
    text.replace(/\(([A-Za-z_$][\w$]*)\.firstElementChild \?\? \1\)\./g, "$1."),
  "portal-dokument": (text) =>
    text
      // Umbruch vor dem Abfrageglied der Kette (`wrapper\n.get(…)`), nach der Leerraum-Normalform ein Leerzeichen.
      .replace(/ (?=\.(?:find|findAll|get|element|querySelector(?:All)?)\b)/g, "")
      .replace(
        /(?<![\w$.)\]])[A-Za-z_$][\w$]*\.(find|findAll|get)\(/g,
        "new DOMWrapper(document.body).$1(",
      )
      .replace(
        /(?<![\w$.)\]])[A-Za-z_$][\w$]*\.element\.(querySelector(?:All)?)\(/g,
        "document.body.$1(",
      ),
};

export function assertionInvariant(
  kind: TestTransformKind,
  before: string,
  after: string,
): boolean {
  const normalize = SUBJECT_NORMALIZERS[kind] ?? ((text: string) => text);
  const a = assertionTexts(before).map(normalize);
  const b = assertionTexts(after).map(normalize);
  if (a.join("\n") !== b.join("\n")) return false;
  return (
    !SUBJECT_KINDS.has(kind) ||
    assertionShapes(before).join("\n") === assertionShapes(after).join("\n")
  );
}

/** Zählprotokoll: Testfälle (it/test samt Modifikatoren) und alle `expect(…)`-Aufrufe. */
export function testAndExpectCounts(code: string): { tests: number; expects: number } {
  const source = parse(code);
  let tests = 0;
  let expects = 0;
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    if (isExpectCall(node)) expects++;
    const chain = calleeChain(node.expression);
    if (chain && (chain[0] === "it" || chain[0] === "test") && node.arguments.length >= 2) tests++;
  });
  return { tests, expects };
}

function transformStep(
  kind: TestTransformKind,
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  switch (kind) {
    case "concurrent-sequenziell":
      return concurrentSequential(code);
    case "done-promise":
      return donePromise(code);
    case "vue-mount-attach":
      return vueMountAttach(code, context);
    case "jest-dom-eigenbau":
      return jestDomOwnMatchers(code);
    case "vue-attach-to":
      return vueAttachTo(code, context);
    case "attribut-kleinschreibung":
      return attributeLowercase(code, context);
    case "html-normalisierung":
      return htmlNormalisation(code, context);
    case "portal-dokument":
      return portalDocument(code, context);
    case "vue-wrapper-destrukturiert":
      return vueWrapperDestructured(code, context);
    case "modul-isolation":
      return moduleIsolation(code, context);
    case "enzyme-portal-interaktion":
      return enzymePortalInteraction(code, context);
    case "vue-aktualisierung-abwarten":
      return vueAwaitUpdate(code, context);
    case "vue-trigger-eventinit":
      return vueTriggerEventInit(code, context);
    case "vue-null-leer":
      return vueNullEmpty(code, context);
    case "vue-eigener-text":
      return vueOwnText(code, context);
    case "react-hook-rendern":
      return reactHookRender(code, context);
    case "vue-mount-abwarten":
      return vueAwaitMount(code, context);
    case "vue-findby-abwarten":
      return vueAwaitFindBy(code, context);
    case "getattribute-undefined":
      return getAttributeUndefined(code);
    case "vue-auto-unmount":
      return vueAutoUnmount(code, context);
    case "store-aktion-spy":
      return storeActionSpy(code, context);
    case "vi-mock-original-erhalten":
      return viMockKeepOriginal(code, context);
    case "vitest-umgebung-dom":
      return vitestDomEnvironment(code);
    case "style-tohavestyle":
      return styleToHaveStyle(code, context);
    case "react-keypress-charcode":
      return reactKeyPressCharCode(code, context);
    case "vue-attachto-mountelement":
      return vueAttachToMountElement(code, context);
    case "dragevent-datatransfer":
      return dragEventDataTransfer(code, context);
  }
}

/** `expect(el.getAttribute(x)).toBeUndefined()` -> `.toBeNull()`: `getAttribute` liefert für ein
 *  fehlendes Attribut `null`, nie `undefined` (anders als `attributes(x)` von @vue/test-utils).
 *  Nicht bei optionaler Kette im Subjekt (sie kann selbst `undefined` liefern) und nicht bei
 *  `.not`. */
function getAttributeUndefined(code: string): { code: string; count: number } {
  if (!code.includes("getAttribute") || !code.includes("toBeUndefined")) return { code, count: 0 };
  const source = parse(code);
  const edits: Edit[] = [];
  for (const head of expectChainHeads(source)) {
    if (!ts.isCallExpression(head) || head.arguments.length) continue;
    const matcher = head.expression;
    if (!ts.isPropertyAccessExpression(matcher) || matcher.name.text !== "toBeUndefined") continue;
    if (!isExpectCall(matcher.expression)) continue;
    let subject: ts.Expression | undefined = matcher.expression.arguments[0];
    while (
      subject &&
      (ts.isParenthesizedExpression(subject) ||
        ts.isNonNullExpression(subject) ||
        ts.isAsExpression(subject))
    )
      subject = subject.expression;
    if (
      !subject ||
      !ts.isCallExpression(subject) ||
      !ts.isPropertyAccessExpression(subject.expression) ||
      subject.expression.name.text !== "getAttribute"
    )
      continue;
    let optional = false;
    visitAll(subject, (node) => {
      if (ts.isOptionalChain(node)) optional = true;
    });
    if (optional) continue;
    edits.push({
      start: matcher.name.getStart(source),
      end: matcher.name.getEnd(),
      text: "toBeNull",
    });
  }
  return { code: applyEdits(code, edits), count: edits.length };
}

const RTL_IMPORT = /['"]@testing-library\/react['"]/;

/** `enableAutoUnmount(afterEach)` in einem Vue-Port, der mountet und nicht abräumt. Testing
 *  Library räumt nach jedem Test selbst auf; ohne Abräumen bleiben Komponenten früherer Tests
 *  aktiv. Nur mit Beleg (Quelltest nutzt Testing Library oder ein Original-Zieltest des Seals ruft
 *  `enableAutoUnmount` auf) und nur, wenn jeder Wrapper in genau einem Test lebt. */
function vueAutoUnmount(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.targetFw !== "vue") return { code, count: 0 };
  const rtl = context.sourceTest !== undefined && RTL_IMPORT.test(context.sourceTest);
  if (!rtl && !context.autoUnmountBeleg) return { code, count: 0 };
  const source = parse(code);
  const imports = vueTestImports(source);
  if (!imports || !imports.mountNames.size) return { code, count: 0 };
  const sites = mountSites(source, imports.mountNames);
  if (!sites.length || unmountsAnywhere(code, source, context)) return { code, count: 0 };
  const unmountsItself = (site: MountSite): boolean =>
    (site.kind === "it" || site.kind === "test") &&
    site.test !== undefined &&
    /\.unmount\s*\(/.test(site.test.getText(source));
  if (sites.every(unmountsItself)) return { code, count: 0 };
  if (!autoUnmountSafe(source, imports.mountNames)) return { code, count: 0 };
  const edits: Edit[] = [];
  const count = autoUnmountEdits(source, imports, edits);
  return { code: applyEdits(code, edits), count };
}

/** VTU-Methoden, deren Promise erst nach dem Vue-Rendern auflöst (Testing Library: synchron in `act`). */
const VUE_ASYNC_UPDATES = new Set([
  "setProps",
  "setData",
  "setValue",
  "setChecked",
  "setSelected",
  "trigger",
]);

/** Wurzel einer Aufrufkette (`W.get(…).trigger` -> `W`). */
function chainRoot(node: ts.Expression): ts.Expression {
  let current = node;
  for (;;) {
    if (
      ts.isPropertyAccessExpression(current) ||
      ts.isElementAccessExpression(current) ||
      ts.isCallExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current)
    )
      current = current.expression;
    else return current;
  }
}

/** Nicht abgewartete VTU-Aktualisierung als eigene Anweisung im Testrumpf -> `await`. */
function vueAwaitUpdate(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.sourceFw !== "react" || context.targetFw !== "vue") return { code, count: 0 };
  if (![...VUE_ASYNC_UPDATES].some((name) => code.includes(`.${name}(`))) return { code, count: 0 };
  const source = parse(code);
  const imports = vueTestImports(source);
  if (!imports || !imports.mountNames.size) return { code, count: 0 };
  const wrappers = wrapperIdentifiers(source, imports.mountNames);
  if (!wrappers.size) return { code, count: 0 };
  // Abfragen auf einem Wrapper (`const button = W.find('button')`) halten dessen Elemente.
  visitAll(source, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    const value = unwrapExpression(node.initializer);
    if (!ts.isCallExpression(value)) return;
    const root = chainRoot(value);
    if (ts.isIdentifier(root) && wrappers.has(root.text)) wrappers.add(node.name.text);
  });
  const edits: Edit[] = [];
  const madeAsync = new Set<ts.Node>();
  visitAll(source, (node) => {
    if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return;
    const call = node.expression;
    if (!ts.isPropertyAccessExpression(call.expression)) return;
    if (!VUE_ASYNC_UPDATES.has(call.expression.name.text)) return;
    const root = chainRoot(call.expression.expression);
    if (!ts.isIdentifier(root) || !wrappers.has(root.text)) return;
    let fn: ts.Node | undefined;
    for (let current = node.parent; current; current = current.parent) {
      if (ts.isFunctionLike(current)) {
        fn = current;
        break;
      }
    }
    if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return;
    const owner = fn.parent;
    if (!owner || !ts.isCallExpression(owner) || !owner.arguments.includes(fn as never)) return;
    const kind = testCallKind(owner);
    if (kind !== "it" && kind !== "test") return;
    if (fn.asteriskToken || fn.parameters.length) return;
    const isAsync = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
    if (!isAsync && !madeAsync.has(fn)) {
      madeAsync.add(fn);
      const start = fn.getStart(source);
      edits.push({ start, end: start, text: "async " });
    }
    const at = call.getStart(source);
    edits.push({ start: at, end: at, text: "await " });
  });
  const count = edits.length - madeAsync.size;
  return { code: count ? applyEdits(code, edits) : code, count };
}

/** Testing Librarys `render` (läuft in `act`) im Quelltest. */
const RTL_RENDER_IMPORT =
  /import\s*\{[^}]*\brender\b[^}]*\}\s*from\s*['"]@testing-library\/react['"]/;
const MOUNT_HELPER_NAME = /^mount[A-Z][\w$]*$/;

/** Callback eines `it`/`test`-Aufrufs (nicht `each`), dessen Rumpf ein Block ist. */
function testCallback(
  node: ts.Node,
): ((ts.ArrowFunction | ts.FunctionExpression) & { body: ts.Block }) | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const kind = testCallKind(node);
  if (kind !== "it" && kind !== "test") return undefined;
  if (ts.isCallExpression(node.expression)) return undefined;
  const fn = node.arguments.find(
    (arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
  ) as ts.ArrowFunction | ts.FunctionExpression | undefined;
  if (!fn || !ts.isBlock(fn.body) || fn.asteriskToken || fn.parameters.length) return undefined;
  return fn as (ts.ArrowFunction | ts.FunctionExpression) & { body: ts.Block };
}

const isAsyncFn = (fn: ts.FunctionLikeDeclaration): boolean =>
  fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;

/** Ausdrucksanweisung `expect(…)…;` (ohne `await`). */
function expectStatementCall(statement: ts.Statement): ts.CallExpression | undefined {
  if (!ts.isExpressionStatement(statement)) return undefined;
  let call: ts.Node = statement.expression;
  while (ts.isCallExpression(call) || ts.isPropertyAccessExpression(call)) {
    if (isExpectCall(call)) return call;
    call = call.expression;
  }
  return undefined;
}

/** Nach einem Mount mit anschließender Wrapper-Assertion `await nextTick()` einfügen. */
function vueAwaitMount(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (!isReactToVue(context) || !context.sourceTest || !RTL_RENDER_IMPORT.test(context.sourceTest))
    return { code, count: 0 };
  const source = parse(code);
  const imports = vueTestImports(source);
  const mountNames = imports?.mountNames ?? new Set<string>();
  const isMountLike = (expression: ts.Expression): boolean => {
    const value = unwrapExpression(expression);
    if (!ts.isCallExpression(value) || !ts.isIdentifier(value.expression)) return false;
    const name = value.expression.text;
    return (
      isMountCall(value, mountNames) ||
      MOUNT_HELPER_NAME.test(name) ||
      helperReturnsWrapper(source, name, mountNames)
    );
  };
  const edits: Edit[] = [];
  const madeAsync = new Set<ts.Node>();
  let count = 0;
  visitAll(source, (node) => {
    const fn = testCallback(node);
    if (!fn) return;
    const statements = fn.body.statements;
    for (let i = 0; i + 1 < statements.length; i++) {
      const statement = statements[i];
      let wrapper: string | undefined;
      if (ts.isVariableStatement(statement)) {
        const [declaration] = statement.declarationList.declarations;
        if (
          statement.declarationList.declarations.length === 1 &&
          ts.isIdentifier(declaration.name) &&
          declaration.initializer &&
          isMountLike(declaration.initializer)
        )
          wrapper = declaration.name.text;
      } else if (
        ts.isExpressionStatement(statement) &&
        ts.isBinaryExpression(statement.expression) &&
        statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(statement.expression.left) &&
        isMountLike(statement.expression.right)
      )
        wrapper = statement.expression.left.text;
      if (!wrapper) continue;
      const expectCall = expectStatementCall(statements[i + 1]);
      const subject = expectCall?.arguments[0];
      if (!subject) continue;
      let reads = false;
      visitAll(subject, (inner) => {
        if (ts.isIdentifier(inner) && inner.text === wrapper) reads = true;
      });
      if (!reads) continue;
      if (!isAsyncFn(fn) && !madeAsync.has(fn)) {
        madeAsync.add(fn);
        const start = fn.getStart(source);
        edits.push({ start, end: start, text: "async " });
      }
      const next = statements[i + 1];
      const at = next.getStart(source);
      const lineStart = code.lastIndexOf("\n", at - 1) + 1;
      const indent = code.slice(lineStart, at);
      edits.push({
        start: at,
        end: at,
        text: `await nextTick();\n${/^\s*$/.test(indent) ? indent : ""}`,
      });
      count++;
    }
  });
  if (!count) return { code, count: 0 };
  const vue = source.statements.find(
    (statement): statement is ts.ImportDeclaration =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "vue" &&
      !statement.importClause?.isTypeOnly &&
      Boolean(namedImportsOf(statement)),
  );
  const vueNamed = namedImportsOf(vue);
  if (vueNamed) addNamedImport(vueNamed, "nextTick", edits);
  else edits.push({ start: 0, end: 0, text: "import { nextTick } from 'vue';\n" });
  return { code: applyEdits(code, edits), count };
}

/** Lokale Hilfsfunktion `name`, die einen Wrapper zurückgibt (wie in `wrapperIdentifiers`). */
function helperReturnsWrapper(
  source: ts.SourceFile,
  name: string,
  mountNames: Set<string>,
): boolean {
  let found = false;
  visitAll(source, (node) => {
    let fn: ts.FunctionLikeDeclaration | undefined;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) fn = node;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    )
      fn = node.initializer;
    if (!fn?.body) return;
    if (!ts.isBlock(fn.body)) {
      if (isMountCall(unwrapExpression(fn.body as ts.Expression), mountNames)) found = true;
      return;
    }
    visitAll(fn.body, (inner) => {
      if (
        ts.isReturnStatement(inner) &&
        inner.expression &&
        isMountCall(unwrapExpression(inner.expression), mountNames)
      )
        found = true;
    });
  });
  return found;
}

const FIND_BY = /^find(?:All)?By[A-Z]/;
const WAIT_FOR = new Set(["waitFor", "waitForExpect"]);

/** Titel eines `it`/`test`-Aufrufs, wenn er ein einfaches Literal ist. */
function testTitle(call: ts.CallExpression): string | undefined {
  const title = call.arguments[0];
  return title && ts.isStringLiteralLike(title) ? title.text : undefined;
}

/** Je Assertion des Quelltests: Gruppe der wiederholten Prüfung (`waitFor`-Aufruf bzw. eigenes
 *  `findBy`) oder `undefined` für einmalige Prüfungen; `null`, wenn der Titel nicht eindeutig ist. */
function sourceRetryGroups(sourceTest: string): Map<string, (ts.Node | undefined)[] | null> {
  const source = parse(sourceTest);
  const out = new Map<string, (ts.Node | undefined)[] | null>();
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    const kind = testCallKind(node);
    if ((kind !== "it" && kind !== "test") || ts.isCallExpression(node.expression)) return;
    const title = testTitle(node);
    if (title === undefined) return;
    if (out.has(title)) return void out.set(title, null);
    const groups: (ts.Node | undefined)[] = [];
    visitAll(node, (inner) => {
      if (!isExpectCall(inner)) return;
      let group: ts.Node | undefined;
      visitAll(inner.arguments[0] ?? inner, (part) => {
        if (
          ts.isAwaitExpression(part) &&
          ts.isCallExpression(part.expression) &&
          ts.isPropertyAccessExpression(part.expression.expression) &&
          FIND_BY.test(part.expression.expression.name.text)
        )
          group ??= part;
        if (
          ts.isAwaitExpression(part) &&
          ts.isCallExpression(part.expression) &&
          ts.isIdentifier(part.expression.expression) &&
          FIND_BY.test(part.expression.expression.text)
        )
          group ??= part;
      });
      for (
        let current = inner.parent;
        !group && current && current !== node;
        current = current.parent
      ) {
        if (
          ts.isCallExpression(current) &&
          ts.isIdentifier(current.expression) &&
          WAIT_FOR.has(current.expression.text)
        )
          group = current;
      }
      groups.push(group);
    });
    out.set(title, groups);
  });
  return out;
}

/** Einmalige Assertions, die der Quelltest wiederholt prüft, in `vi.waitFor` setzen. */
function vueAwaitFindBy(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (!isReactToVue(context) || !context.sourceTest) return { code, count: 0 };
  if (!/\bfind(?:All)?By[A-Z]|\bwaitFor\s*\(/.test(context.sourceTest)) return { code, count: 0 };
  const retry = sourceRetryGroups(context.sourceTest);
  const source = parse(code);
  const edits: Edit[] = [];
  const madeAsync = new Set<ts.Node>();
  let count = 0;
  visitAll(source, (node) => {
    const fn = testCallback(node);
    if (!fn) return;
    const title = testTitle(node as ts.CallExpression);
    const groups = title === undefined ? undefined : retry.get(title);
    if (!groups || !groups.some(Boolean)) return;
    const portExpects: ts.CallExpression[] = [];
    visitAll(fn.body, (inner) => {
      if (isExpectCall(inner)) portExpects.push(inner);
    });
    if (portExpects.length !== groups.length) return;
    const statements = fn.body.statements;
    const before = count;
    let run: { start: ts.Statement; end: ts.Statement; group: ts.Node } | undefined;
    const flush = () => {
      if (!run) return;
      const start = run.start.getStart(source);
      const end = run.end.getEnd();
      const lineStart = code.lastIndexOf("\n", start - 1) + 1;
      const indent = code.slice(lineStart, start);
      const pad = /^\s*$/.test(indent) ? indent : "";
      const body = code
        .slice(start, end)
        .split("\n")
        .map((line, index) => (index === 0 ? `${pad}  ${line}` : line ? `  ${line}` : line))
        .join("\n");
      edits.push({ start, end, text: `await vi.waitFor(() => {\n${body}\n${pad}});` });
      count++;
      run = undefined;
    };
    for (const statement of statements) {
      const call = expectStatementCall(statement);
      const index = call ? portExpects.indexOf(call) : -1;
      let only = index >= 0;
      if (only)
        visitAll(statement, (inner) => {
          if (inner !== call && isExpectCall(inner)) only = false;
          // Der eingesetzte Callback ist synchron; eine Anweisung mit `await` wartet bereits selbst.
          if (ts.isAwaitExpression(inner)) only = false;
        });
      const group = only ? groups[index] : undefined;
      if (!group) {
        flush();
        continue;
      }
      if (run && run.group === group) run.end = statement;
      else {
        flush();
        run = { start: statement, end: statement, group };
      }
    }
    flush();
    if (count > before && !isAsyncFn(fn) && !madeAsync.has(fn)) {
      madeAsync.add(fn);
      const at = fn.getStart(source);
      edits.push({ start: at, end: at, text: "async " });
    }
  });
  if (!count) return { code, count: 0 };
  const vitest = source.statements.find(
    (statement): statement is ts.ImportDeclaration =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "vitest" &&
      !statement.importClause?.isTypeOnly &&
      Boolean(namedImportsOf(statement)),
  );
  const named = namedImportsOf(vitest);
  if (named) addNamedImport(named, "vi", edits);
  else edits.push({ start: 0, end: 0, text: "import { vi } from 'vitest';\n" });
  return { code: applyEdits(code, edits), count };
}

/** Von VTU 2 beim Erzeugen überschriebene Ereignis-Optionen. */
const VTU_OVERRIDDEN_EVENT_INIT = new Set(["bubbles", "cancelable"]);

const isReactToVue = (context: TestTransformContext): boolean =>
  context.sourceFw === "react" && context.targetFw === "vue";

function vueTriggerEventInit(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (!isReactToVue(context) || !code.includes(".trigger(")) return { code, count: 0 };
  const source = parse(code);
  if (!vueTestImports(source)) return { code, count: 0 };
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (node.expression.name.text !== "trigger" || node.arguments.length !== 2) return;
    const options = node.arguments[1];
    if (!ts.isObjectLiteralExpression(options) || insideExpect(node)) return;
    const name = (p: ts.ObjectLiteralElementLike) =>
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ? p.name.text
        : undefined;
    const keep = options.properties.filter((p) => !VTU_OVERRIDDEN_EVENT_INIT.has(name(p) ?? ""));
    if (keep.length === options.properties.length) return;
    if (!keep.length) {
      edits.push({ start: node.arguments[0].getEnd(), end: options.getEnd(), text: "" });
      return;
    }
    edits.push({
      start: options.getStart(source),
      end: options.getEnd(),
      text: `{ ${keep.map((p) => p.getText(source)).join(", ")} }`,
    });
  });
  return { code: edits.length ? applyEdits(code, edits) : code, count: edits.length };
}

/** `ref(null)`, `ref<T | null>(null)`, `ref()`, `ref(undefined)` (auch `shallowRef`). */
function isNullableRef(declaration: ts.VariableDeclaration): boolean {
  const init = declaration.initializer;
  if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression)) return false;
  if (init.expression.text !== "ref" && init.expression.text !== "shallowRef") return false;
  const [arg] = init.arguments;
  return (
    init.arguments.length === 0 ||
    (init.arguments.length === 1 &&
      (arg.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isIdentifier(arg) && arg.text === "undefined")))
  );
}

function bindsName(name: ts.BindingName, text: string): boolean {
  if (ts.isIdentifier(name)) return name.text === text;
  return name.elements.some(
    (element) => !ts.isOmittedExpression(element) && bindsName(element.name, text),
  );
}

/** Deklaration, an die `id` lexikalisch gebunden ist (Block-, Funktions- und Dateiebene). */
function localDeclaration(id: ts.Identifier): ts.Node | undefined {
  for (let current: ts.Node | undefined = id.parent; current; current = current.parent) {
    if (ts.isBlock(current) || ts.isSourceFile(current) || ts.isModuleBlock(current)) {
      for (const statement of current.statements) {
        if (ts.isVariableStatement(statement)) {
          const hit = statement.declarationList.declarations.find((d) =>
            bindsName(d.name, id.text),
          );
          if (hit) return hit;
        } else if (
          (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
          statement.name?.text === id.text
        )
          return statement;
        else if (ts.isImportDeclaration(statement) && statement.importClause) {
          const clause = statement.importClause;
          const named = clause.namedBindings;
          if (
            clause.name?.text === id.text ||
            (named && ts.isNamespaceImport(named) && named.name.text === id.text) ||
            (named &&
              ts.isNamedImports(named) &&
              named.elements.some((e) => e.name.text === id.text))
          )
            return statement;
        }
      }
    }
    if (ts.isFunctionLike(current)) {
      const parameter = current.parameters.find((p) => bindsName(p.name, id.text));
      if (parameter) return parameter;
    }
  }
  return undefined;
}

function vueNullEmpty(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (!isReactToVue(context) || !code.includes("${")) return { code, count: 0 };
  const source = parse(code);
  let hName: string | undefined;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    if (statement.moduleSpecifier.text !== "vue" || statement.importClause?.isTypeOnly) continue;
    const named = namedImportsOf(statement);
    const element = named?.elements.find((e) => (e.propertyName ?? e.name).text === "h");
    if (element) hName = element.name.text;
  }
  if (!hName) return { code, count: 0 };
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (node.expression.text !== hName) return;
    for (const arg of node.arguments.slice(1)) {
      if (!ts.isTemplateExpression(arg)) continue;
      for (const span of arg.templateSpans) {
        const value = span.expression;
        if (
          ts.isPropertyAccessExpression(value) &&
          value.name.text === "value" &&
          ts.isIdentifier(value.expression)
        ) {
          const declaration = localDeclaration(value.expression);
          if (
            declaration &&
            ts.isVariableDeclaration(declaration) &&
            ts.isIdentifier(declaration.name) &&
            isNullableRef(declaration)
          )
            edits.push({ start: value.getEnd(), end: value.getEnd(), text: ' ?? ""' });
        }
      }
    }
  });
  return { code: edits.length ? applyEdits(code, edits) : code, count: edits.length };
}

function vueOwnText(code: string, context: TestTransformContext): { code: string; count: number } {
  if (!isReactToVue(context) || !/\.findAll\(\s*['"]\*['"]\s*\)/.test(code))
    return { code, count: 0 };
  const source = parse(code);
  if (!vueTestImports(source)) return { code, count: 0 };
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (node.expression.name.text !== "filter" || node.arguments.length !== 1) return;
    const all = node.expression.expression;
    if (
      !ts.isCallExpression(all) ||
      !ts.isPropertyAccessExpression(all.expression) ||
      all.expression.name.text !== "findAll" ||
      all.arguments.length !== 1 ||
      !isStringish(all.arguments[0]) ||
      all.arguments[0].text !== "*"
    )
      return;
    const callback = node.arguments[0];
    if (!ts.isArrowFunction(callback) || callback.parameters.length !== 1) return;
    const param = callback.parameters[0].name;
    if (!ts.isIdentifier(param) || !ts.isBinaryExpression(callback.body)) return;
    const body = callback.body;
    if (body.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return;
    if (insideExpect(node)) return;
    const isText = (side: ts.Expression) =>
      ts.isCallExpression(side) &&
      side.arguments.length === 0 &&
      ts.isPropertyAccessExpression(side.expression) &&
      side.expression.name.text === "text" &&
      ts.isIdentifier(side.expression.expression) &&
      side.expression.expression.text === param.text;
    const side = isText(body.left) ? body.left : isText(body.right) ? body.right : undefined;
    if (!side) return;
    const n = freshName("knoten", callback.getText(source));
    edits.push({
      start: side.getStart(source),
      end: side.getEnd(),
      text:
        `Array.from(${param.text}.element.childNodes).filter((${n}) => ${n}.nodeType === 3)` +
        `.map((${n}) => ${n}.textContent).join('').replace(/\\s+/g, ' ').trim()`,
    });
  });
  return { code: edits.length ? applyEdits(code, edits) : code, count: edits.length };
}

const HOOK_NAME = /^use[A-Z0-9_]/;
const REACT_TESTING_LIBRARY = "@testing-library/react";

/** Das Hook-Ergebnis wird nur als Subjekt von `expect(…)` gelesen: der Test prüft die Form des
 *  Rückgabewerts, nicht dessen Verhalten nach weiteren Aufrufen außerhalb des Renderns. */
function onlyExpectSubject(declaration: ts.VariableDeclaration, body: ts.Block): boolean {
  if (!ts.isIdentifier(declaration.name)) return false;
  const name = declaration.name.text;
  let ok = true;
  visitAll(body, (node) => {
    if (!ok || !ts.isIdentifier(node) || node.text !== name || node === declaration.name) return;
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
    if (!isExpectCall(parent) || parent.arguments[0] !== node) ok = false;
  });
  return ok;
}

function reactHookRender(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.sourceFw !== "vue" || context.targetFw !== "react") return { code, count: 0 };
  const source = parse(code);
  const hooks = new Set<string>();
  let rtlNamed: ts.NamedImports | undefined;
  let renderHookBound = false;
  let lastImport: ts.ImportDeclaration | undefined;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    lastImport = statement;
    const spec = statement.moduleSpecifier.text;
    const named = namedImportsOf(statement);
    if (spec === REACT_TESTING_LIBRARY && !statement.importClause?.isTypeOnly && named)
      rtlNamed ??= named;
    for (const element of named?.elements ?? []) {
      if (element.name.text === "renderHook")
        renderHookBound ||=
          spec !== REACT_TESTING_LIBRARY ||
          (element.propertyName ?? element.name).text !== "renderHook";
      if (FIRST_PARTY_SPEC.test(spec) && !element.isTypeOnly && HOOK_NAME.test(element.name.text))
        hooks.add(element.name.text);
    }
  }
  if (!hooks.size || renderHookBound) return { code, count: 0 };
  let declared = false;
  visitAll(source, (node) => {
    if (
      (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isParameter(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === "renderHook"
    )
      declared = true;
  });
  if (declared) return { code, count: 0 };
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (!hooks.has(node.expression.text)) return;
    const binding = localDeclaration(node.expression);
    if (!binding || !ts.isImportDeclaration(binding)) return;
    const parent = node.parent;
    const statement = ts.isExpressionStatement(parent)
      ? parent
      : ts.isVariableDeclaration(parent) && parent.initializer === node
        ? parent.parent?.parent
        : undefined;
    if (!statement || !(ts.isExpressionStatement(statement) || ts.isVariableStatement(statement)))
      return;
    const block = statement.parent;
    if (!block || !ts.isBlock(block)) return;
    const fn = block.parent;
    if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return;
    const owner = fn.parent;
    if (!owner || !ts.isCallExpression(owner) || !owner.arguments.includes(fn as never)) return;
    const kind = testCallKind(owner);
    if (kind !== "it" && kind !== "test") return;
    if (ts.isVariableDeclaration(parent) && !onlyExpectSubject(parent, block)) return;
    const call = node.getText(source);
    edits.push({
      start: node.getStart(source),
      end: node.getEnd(),
      text: ts.isExpressionStatement(parent)
        ? `renderHook(() => ${call})`
        : `renderHook(() => ${call}).result.current`,
    });
  });
  if (!edits.length) return { code, count: 0 };
  const count = edits.length;
  if (rtlNamed) addNamedImport(rtlNamed, "renderHook", edits);
  else if (lastImport)
    edits.push({
      start: lastImport.getEnd(),
      end: lastImport.getEnd(),
      text: `\nimport { renderHook } from '${REACT_TESTING_LIBRARY}';`,
    });
  else
    edits.push({
      start: 0,
      end: 0,
      text: `import { renderHook } from '${REACT_TESTING_LIBRARY}';\n`,
    });
  return { code: applyEdits(code, edits), count };
}

const SPY_MATCHERS = new Set([
  "toHaveBeenCalled",
  "toHaveBeenCalledWith",
  "toHaveBeenCalledTimes",
  "toHaveBeenLastCalledWith",
  "toHaveBeenNthCalledWith",
  "toBeCalled",
  "toBeCalledWith",
  "toBeCalledTimes",
  "lastCalledWith",
  "nthCalledWith",
  "toHaveReturned",
  "toHaveReturnedWith",
]);
const STORE_HOOK = /^use[A-Z][\w$]*Store$/;

/** `vi` aus `vitest` gebunden; sonst Edit für den Import. */
function ensureViImport(source: ts.SourceFile, edits: Edit[]): void {
  let vitestNamed: ts.NamedImports | undefined;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    if (statement.moduleSpecifier.text !== "vitest" || statement.importClause?.isTypeOnly) continue;
    vitestNamed ??= namedImportsOf(statement);
  }
  if (vitestNamed) addNamedImport(vitestNamed, "vi", edits);
  else edits.push({ start: 0, end: 0, text: "import { vi } from 'vitest'\n" });
}

/** Spy-Kapselung der Store-Aktionen wie `createTestingPinia` (siehe Kopfkommentar). */
function storeActionSpy(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.sourceFw !== "vue" || context.targetFw !== "react" || !context.sourceTestingPinia)
    return { code, count: 0 };
  if (!/Store\s*\(/.test(code)) return { code, count: 0 };
  const source = parse(code);
  const storeHooks = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    if (!FIRST_PARTY_SPEC.test(statement.moduleSpecifier.text)) continue;
    for (const element of namedImportsOf(statement)?.elements ?? [])
      if (!element.isTypeOnly && STORE_HOOK.test(element.name.text))
        storeHooks.add(element.name.text);
  }
  if (!storeHooks.size) return { code, count: 0 };
  const edits: Edit[] = [];
  let count = 0;
  visitAll(source, (node) => {
    const fn = testCallback(node);
    if (!fn) return;
    for (const statement of fn.body.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (
          !ts.isIdentifier(declaration.name) ||
          !init ||
          !ts.isCallExpression(init) ||
          !ts.isIdentifier(init.expression) ||
          !storeHooks.has(init.expression.text)
        )
          continue;
        const store = declaration.name.text;
        const actions: string[] = [];
        visitAll(fn.body, (inner) => {
          if (!isExpectCall(inner)) return;
          const subject = inner.arguments[0];
          if (
            !subject ||
            !ts.isPropertyAccessExpression(subject) ||
            !ts.isIdentifier(subject.expression) ||
            subject.expression.text !== store
          )
            return;
          const matcher = inner.parent;
          let name: string | undefined;
          if (ts.isPropertyAccessExpression(matcher) && matcher.expression === inner) {
            name = matcher.name.text;
            if (name === "not" && ts.isPropertyAccessExpression(matcher.parent))
              name = matcher.parent.name.text;
          }
          if (!name || !SPY_MATCHERS.has(name)) return;
          if (!actions.includes(subject.name.text)) actions.push(subject.name.text);
        });
        const spied = actions.filter(
          (action) =>
            !new RegExp(
              String.raw`vi\.spyOn\(\s*${store}\s*,\s*['"]${action}['"]|\b${store}\.${action}\s*=|vi\.mocked\(\s*${store}\.${action}\b`,
            ).test(code),
        );
        if (!spied.length) continue;
        const indent = /[ \t]*$/.exec(code.slice(0, statement.getStart(source)))?.[0] ?? "";
        edits.push({
          start: statement.getEnd(),
          end: statement.getEnd(),
          text: spied.map((action) => `\n${indent}vi.spyOn(${store}, '${action}')`).join(""),
        });
        count += spied.length;
      }
    }
  });
  if (!count) return { code, count: 0 };
  ensureViImport(source, edits);
  return { code: applyEdits(code, edits), count };
}

const PACKAGE_MOCK = /\b(?:jest|vi)\.(?:mock|doMock)\(\s*(['"])(?![./~#]|@\/|src\/)[^'"]+\1/;

/** Geschlossene `vi.mock`-Factory eines Erstmoduls um die echten Exporte ergänzen (siehe
 *  Kopfkommentar). */
function viMockKeepOriginal(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (!context.sourceTest || !PACKAGE_MOCK.test(context.sourceTest)) return { code, count: 0 };
  if (!code.includes("vi.mock")) return { code, count: 0 };
  const evidence = context.unvollstaendigeMocks?.();
  if (!evidence?.size) return { code, count: 0 };
  const source = parse(code);
  const edits: Edit[] = [];
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression))
      continue;
    const call = statement.expression;
    const chain = calleeChain(call.expression);
    if (!chain || chain[0] !== "vi" || chain[1] !== "mock" || call.arguments.length !== 2) continue;
    const [spec, factory] = call.arguments;
    if (!ts.isStringLiteralLike(spec) || !FIRST_PARTY_SPEC.test(spec.text)) continue;
    if (!evidence.has(spec.text)) continue;
    if (!ts.isArrowFunction(factory) || factory.parameters.length) continue;
    if (factory.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) continue;
    let body: ts.Node = factory.body;
    while (ts.isParenthesizedExpression(body)) body = body.expression;
    if (!ts.isObjectLiteralExpression(body)) continue;
    if (body.properties.some((p) => ts.isSpreadAssignment(p))) continue;
    const bodyText = factory.body.getText(source);
    const original = freshName("importOriginal", bodyText);
    edits.push({
      start: factory.getStart(source),
      end: body.getStart(source) + 1,
      text: `async (${original}) => ({\n  ...(await ${original}<Record<string, unknown>>()),`,
    });
    edits.push({ start: body.getEnd(), end: factory.getEnd(), text: ")" });
  }
  return { code: applyEdits(code, edits), count: edits.length / 2 };
}

const DOM_RENDERING =
  /['"]@testing-library\/(?:react|vue|preact|dom)['"]|['"]@vue\/test-utils['"]|['"]@testing-library\/react-hooks['"]/;
const NODE_ENVIRONMENT_LINE = /^[ \t]*\*?[ \t]*@vitest-environment[ \t]+node[ \t]*$/m;

/** `@vitest-environment node` entfernen, wenn die Datei rendert (siehe Kopfkommentar). */
function vitestDomEnvironment(code: string): { code: string; count: number } {
  if (!DOM_RENDERING.test(code)) return { code, count: 0 };
  const source = parse(code);
  const first = source.statements[0];
  const header = code.slice(0, first ? first.getStart(source) : code.length);
  const match = NODE_ENVIRONMENT_LINE.exec(header);
  if (!match) return { code, count: 0 };
  const lineStart = match.index;
  const lineEnd =
    lineStart + match[0].length + (header[lineStart + match[0].length] === "\n" ? 1 : 0);
  const without = header.slice(0, lineStart) + header.slice(lineEnd);
  const cleaned = without.replace(/\/\*\*?(?:\s*\*)*\s*\*\/[ \t]*\n?/g, (comment) =>
    /[^\s*/]/.test(comment) ? comment : "",
  );
  return {
    code: cleaned.replace(/^\s*\n/, "") + code.slice(header.length),
    count: 1,
  };
}

function stripWrappers(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current)
  )
    current = current.expression;
  return current;
}

/** Literalwerte aller `toHaveStyle('…')`-Erwartungen eines Quelltests. */
function sourceStyleLiterals(sourceTest: string): Set<string> {
  const out = new Set<string>();
  const source = parse(sourceTest);
  visitAll(source, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "toHaveStyle" &&
      node.arguments.length === 1 &&
      isStringish(node.arguments[0])
    )
      out.add((node.arguments[0] as ts.StringLiteralLike).text);
  });
  return out;
}

/** `expect(E.getAttribute('style')).toContain(L)` -> `expect(E).toHaveStyle(L)` (Kopfkommentar). */
function styleToHaveStyle(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (!isReactToVue(context) || !context.sourceTest || !code.includes("getAttribute"))
    return { code, count: 0 };
  const evidence = sourceStyleLiterals(context.sourceTest);
  if (!evidence.size) return { code, count: 0 };
  const source = parse(code);
  const edits: Edit[] = [];
  for (const head of expectChainHeads(source)) {
    if (!ts.isCallExpression(head) || head.arguments.length !== 1) continue;
    const matcher = head.expression;
    if (!ts.isPropertyAccessExpression(matcher) || matcher.name.text !== "toContain") continue;
    if (!isExpectCall(matcher.expression) || matcher.expression.arguments.length !== 1) continue;
    const literal = head.arguments[0];
    if (!isStringish(literal) || !evidence.has(literal.text)) continue;
    const subject = stripWrappers(matcher.expression.arguments[0]);
    if (
      !ts.isCallExpression(subject) ||
      !ts.isPropertyAccessExpression(subject.expression) ||
      subject.expression.questionDotToken ||
      subject.expression.name.text !== "getAttribute" ||
      subject.arguments.length !== 1 ||
      !isStringish(subject.arguments[0]) ||
      subject.arguments[0].text !== "style"
    )
      continue;
    const subjectArg = matcher.expression.arguments[0];
    edits.push({
      start: subjectArg.getStart(source),
      end: subjectArg.getEnd(),
      text: subject.expression.expression.getText(source),
    });
    edits.push({
      start: matcher.name.getStart(source),
      end: matcher.name.getEnd(),
      text: "toHaveStyle",
    });
  }
  return { code: applyEdits(code, edits), count: edits.length / 2 };
}

const VTU_KEYPRESS = /\.trigger\(\s*(['"`])keypress(?:\.[\w.]+)?\1/;

function keyCharCode(key: string): number | undefined {
  if (key === "Enter") return 13;
  if (key === " " || key === "Spacebar") return 32;
  return [...key].length === 1 ? key.codePointAt(0) : undefined;
}

/** `fireEvent.keyPress(E, { key })` ohne `charCode` -> mit `charCode` (Kopfkommentar). */
function reactKeyPressCharCode(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (context.sourceFw !== "vue" || context.targetFw !== "react") return { code, count: 0 };
  if (!context.sourceTest || !VTU_KEYPRESS.test(context.sourceTest) || !code.includes("keyPress"))
    return { code, count: 0 };
  const source = parse(code);
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isCallExpression(node) || node.arguments.length !== 2 || insideExpect(node)) return;
    const callee = node.expression;
    if (
      !ts.isPropertyAccessExpression(callee) ||
      callee.name.text !== "keyPress" ||
      !ts.isIdentifier(callee.expression) ||
      callee.expression.text !== "fireEvent"
    )
      return;
    const init = node.arguments[1];
    if (!ts.isObjectLiteralExpression(init)) return;
    const names = init.properties.map((p) =>
      ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ? p.name.text
        : undefined,
    );
    if (names.includes("charCode") || names.some((name) => name === undefined)) return;
    const keyProp = init.properties.find(
      (p): p is ts.PropertyAssignment =>
        ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "key",
    );
    if (!keyProp || !isStringish(keyProp.initializer)) return;
    const charCode = keyCharCode(keyProp.initializer.text);
    if (charCode === undefined) return;
    const last = init.properties[init.properties.length - 1];
    edits.push({ start: last.getEnd(), end: last.getEnd(), text: `, charCode: ${charCode}` });
  });
  return { code: applyEdits(code, edits), count: edits.length };
}

const RTL_CONTAINER_CHILDREN =
  /\bcontainer\.(?:childNodes|children|firstChild|firstElementChild|lastChild|childElementCount|innerHTML|hasChildNodes)\b/;
const CHILD_READS = new Set([
  "childNodes",
  "children",
  "firstChild",
  "firstElementChild",
  "lastChild",
  "childElementCount",
  "innerHTML",
  "hasChildNodes",
]);

function isCreateElementCall(node: ts.Expression | undefined): boolean {
  return (
    !!node &&
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "createElement" &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "document"
  );
}

/** Kinder-Lesezugriffe auf ein `attachTo`-Element -> auf das VTU-Mount-Element (Kopfkommentar). */
function vueAttachToMountElement(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (!isReactToVue(context) || !context.sourceTest || !code.includes("attachTo"))
    return { code, count: 0 };
  if (!RTL_CONTAINER_CHILDREN.test(context.sourceTest)) return { code, count: 0 };
  const source = parse(code);
  const imports = vueTestImports(source);
  if (!imports) return { code, count: 0 };
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
    if (!isCreateElementCall(node.initializer)) return;
    const name = node.name.text;
    const scope = node.parent?.parent?.parent;
    if (!scope) return;
    let attachUses = 0;
    let otherUses = 0;
    const reads: ts.PropertyAccessExpression[] = [];
    visitAll(scope, (child) => {
      if (!ts.isIdentifier(child) || child.text !== name || child === node.name) return;
      const parent = child.parent;
      if (
        ts.isPropertyAssignment(parent) &&
        parent.initializer === child &&
        ts.isIdentifier(parent.name) &&
        parent.name.text === "attachTo"
      ) {
        const call: ts.Node | undefined = parent.parent?.parent;
        if (call && ts.isCallExpression(call) && isMountCall(call, imports.mountNames))
          attachUses++;
        else otherUses++;
        return;
      }
      if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === child &&
        CHILD_READS.has(parent.name.text)
      ) {
        reads.push(parent);
        return;
      }
      otherUses++;
    });
    if (attachUses !== 1 || !reads.length) return;
    for (const read of reads)
      edits.push({
        start: read.expression.getStart(source),
        end: read.expression.getEnd(),
        text: `(${name}.firstElementChild ?? ${name})`,
      });
  });
  return { code: applyEdits(code, edits), count: edits.length };
}

const SOURCE_PLAIN_DATATRANSFER = /\.dataTransfer\s*=|\bdataTransfer\s*:/;

/** `new DragEvent(t, { …, dataTransfer: D })` -> `Object.assign(new Event(t, …), { dataTransfer: D })`. */
function dragEventDataTransfer(
  code: string,
  context: TestTransformContext,
): { code: string; count: number } {
  if (!context.sourceTest || !code.includes("DragEvent")) return { code, count: 0 };
  if (
    !SOURCE_PLAIN_DATATRANSFER.test(context.sourceTest) ||
    /\bnew\s+DragEvent\s*\(/.test(context.sourceTest)
  )
    return { code, count: 0 };
  const source = parse(code);
  const edits: Edit[] = [];
  visitAll(source, (node) => {
    if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (node.expression.text !== "DragEvent" || node.arguments?.length !== 2) return;
    if (insideExpect(node)) return;
    const init = node.arguments[1];
    if (!ts.isObjectLiteralExpression(init)) return;
    const transfer = init.properties.find(
      (p): p is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
        (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
        ts.isIdentifier(p.name) &&
        p.name.text === "dataTransfer",
    );
    if (!transfer) return;
    if (
      init.properties.some(
        (p) => !ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p),
      )
    )
      return;
    const rest = init.properties.filter((p) => p !== transfer).map((p) => p.getText(source));
    const value = ts.isPropertyAssignment(transfer)
      ? transfer.initializer.getText(source)
      : transfer.name.text;
    const type = node.arguments[0].getText(source);
    const event = rest.length ? `new Event(${type}, { ${rest.join(", ")} })` : `new Event(${type})`;
    edits.push({
      start: node.getStart(source),
      end: node.getEnd(),
      text: `Object.assign(${event}, { dataTransfer: ${value} })`,
    });
  });
  return { code: applyEdits(code, edits), count: edits.length };
}

/** Eine Transformation hätte Assertions, Test- oder Assertion-Zahl bzw. die Syntax verletzt. */
export class TestTransformInvariantError extends Error {
  override name = "TestTransformInvariantError";
}

export function applyTestTransforms(
  code: string,
  kinds: readonly TestTransformKind[],
  context: TestTransformContext,
): TestTransformResult {
  let current = code;
  const applied: TestTransformResult["applied"] = [];
  for (const kind of kinds) {
    const step = transformStep(kind, current, context);
    if (step.count === 0) continue;
    if (!assertionInvariant(kind, current, step.code))
      throw new TestTransformInvariantError(`Testtransformation ${kind} hat Assertions verändert`);
    current = step.code;
    applied.push({ kind, count: step.count });
  }
  if (applied.length) {
    const before = testAndExpectCounts(code);
    const after = testAndExpectCounts(current);
    if (before.tests !== after.tests || before.expects !== after.expects)
      throw new TestTransformInvariantError(
        "Testtransformation hat Test- oder Assertion-Zahl verändert",
      );
    if ((parse(current) as any).parseDiagnostics?.length)
      throw new TestTransformInvariantError("Testtransformation erzeugt keinen gültigen Quelltext");
  }
  return { code: current, applied };
}

/** Code-Lint (Gate ab v9): Muster, die eine der Subjekt-/Aufbau-Transformationen beheben würde.
 *  Nach `applyTestTransforms` mit denselben Arten ist die Liste leer. */
export const LINT_TRANSFORMS = {
  "vue-attach-to": {
    signature: "vue-mount-ohne-attach",
    hinweis:
      "Dokument-Verhalten (Sichtbarkeit, Fokus, Klick/Submit, user-event, dokumentweite Suche) an einem nicht eingehängten Mount; attachTo: document.body und enableAutoUnmount(afterEach) setzen.",
  },
  "attribut-kleinschreibung": {
    signature: "attribut-camelcase",
    hinweis:
      "attributes() liefert DOM-Attributnamen (tabindex, class, for); der React-Propname in camelCase ist nie ein Schlüssel.",
  },
  "html-formatiert": {
    signature: "html-formatiert",
    hinweis:
      "html() formatiert mehrzeilig; ein einzeiliges Markup-Literal mit Block-Kindelement verlangt html({ raw: true }).",
  },
  "portal-dokument": {
    signature: "portal-wrapper-abfrage",
    hinweis:
      "Die Quelle rendert in ein Portal und der Quelltest sucht dokumentweit; Abfragen über den Wrapper finden teleportierten Inhalt nicht.",
  },
} as const;

export type TransformLintSignature =
  (typeof LINT_TRANSFORMS)[keyof typeof LINT_TRANSFORMS]["signature"];

const LINT_KIND: Record<keyof typeof LINT_TRANSFORMS, TestTransformKind> = {
  "vue-attach-to": "vue-attach-to",
  "attribut-kleinschreibung": "attribut-kleinschreibung",
  "html-formatiert": "html-normalisierung",
  "portal-dokument": "portal-dokument",
};

export function transformierbareTestmuster(
  code: string,
  context: TestTransformContext,
): { signature: TransformLintSignature; line: number; hinweis: string }[] {
  const hits: { signature: TransformLintSignature; line: number; hinweis: string }[] = [];
  for (const [key, lint] of Object.entries(LINT_TRANSFORMS) as [
    keyof typeof LINT_TRANSFORMS,
    (typeof LINT_TRANSFORMS)[keyof typeof LINT_TRANSFORMS],
  ][]) {
    let step: { code: string; count: number };
    try {
      step = transformStep(LINT_KIND[key], code, context);
    } catch {
      continue;
    }
    if (!step.count) continue;
    let first = 0;
    while (first < code.length && code[first] === step.code[first]) first++;
    const line = code.slice(0, first).split("\n").length;
    hits.push({ signature: lint.signature, line, hinweis: `${lint.hinweis} (${step.count}×)` });
  }
  return hits;
}
