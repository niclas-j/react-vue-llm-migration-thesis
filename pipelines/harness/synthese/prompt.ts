/**
 * Prompt der Quellseiten-Synthese im Cross-Framework-Strang. Eigene Version neben
 * `version-test-synthesis-v2`: der Kontext stammt aus dem Seal (Closure, Quelltests, Testhelfer)
 * und die Regeln binden die Tests an framework-neutral beobachtbares Verhalten, damit sie sich ins
 * Ziel-Framework portieren lassen.
 */
import { sha256Bytes } from "../../experiment-core/src/fs.js";
import type { FrameworkSynthTask, SynthFile } from "./framework-dataset.js";

export const FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION = "framework-source-test-synthesis-v4";

export const CLOSURE_TOKEN_BUDGET = 30_000;
export const TEST_TOKEN_BUDGET = 30_000;

export const FRAMEWORK_SOURCE_SYNTHESIS_SYSTEM_PROMPT = [
  "Du bist ein erfahrener Testautor für React- und Vue-Projekte in JavaScript und TypeScript.",
  "Du schreibst ausschließlich zusätzliche Tests für bestehenden, unveränderten Produktivcode.",
  "Du änderst niemals den Produktivcode und kopierst niemals vorhandene Tests.",
].join("\n");

/** Grobe Schätzung ohne Tokenizer-Abhängigkeit; der Deckel ist eine Größenordnung, kein Vertrag. */
export function approximateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function isBinary(content: string): boolean {
  return content.includes("\u0000") || content.includes("�");
}

export interface BudgetedFiles {
  shown: SynthFile[];
  omitted: string[];
}

/** Nimmt Dateien in Reihenfolge auf, bis das Budget erschöpft ist; die erste Datei immer. */
export function selectWithinBudget(files: SynthFile[], tokenBudget: number): BudgetedFiles {
  const shown: SynthFile[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const file of files) {
    if (isBinary(file.content)) {
      omitted.push(file.path);
      continue;
    }
    const cost = approximateTokens(file.content);
    if (shown.length && used + cost > tokenBudget) {
      omitted.push(file.path);
      continue;
    }
    shown.push(file);
    used += cost;
  }
  return { shown, omitted };
}

function block(label: string, files: SynthFile[]): string {
  return files
    .map((file) => `=== ${label}: ${file.path} ===\n${file.content.trimEnd()}\n`)
    .join("\n");
}

function omittedNote(omitted: string[]): string[] {
  if (!omitted.length) return [];
  return [
    `Aus Platzgründen nicht gezeigt (${omitted.length} Dateien, vorhanden und unverändert):`,
    ...omitted.map((file) => `- ${file}`),
    "",
  ];
}

export interface FrameworkSynthesisPromptInput {
  task: FrameworkSynthTask;
  runner: string;
  candidatePath: string;
  requestedTests: number;
}

export function buildFrameworkSynthesisUserPrompt(input: FrameworkSynthesisPromptInput): string {
  const { task } = input;
  const closure = selectWithinBudget(task.closureFiles, CLOSURE_TOKEN_BUDGET);
  const tests = selectWithinBudget([...task.sourceTests, ...task.helperFiles], TEST_TOKEN_BUDGET);
  const sourceTestPaths = new Set(task.sourceTests.map((file) => file.path));
  return [
    `Framework: ${task.sourceFramework}`,
    `Testrunner: ${input.runner}`,
    `Fokales Symbol: ${task.entrySymbol} (${task.entryFile})`,
    "Alle Pfade sind relativ zur Paketwurzel.",
    "",
    "## Produktivcode (unveränderlich)",
    "",
    block("QUELLE", closure.shown),
    ...omittedNote(closure.omitted),
    "## Vorhandene Testdateien (Stil-, Import- und Setup-Referenz)",
    "",
    block(
      "TEST",
      tests.shown.filter((file) => sourceTestPaths.has(file.path)),
    ),
    "## Vorhandene Testhelfer",
    "",
    block(
      "HELFER",
      tests.shown.filter((file) => !sourceTestPaths.has(file.path)),
    ) || "(keine)\n",
    ...omittedNote(tests.omitted),
    "## Aufgabe",
    "",
    `Schreibe ${input.requestedTests} zusätzliche Tests für bisher nicht abgedecktes Verhalten des`,
    "fokalen Symbols. Es gelten folgende Regeln:",
    "",
    "1. Verwende dieselbe Testbibliothek und dasselbe Setup wie die vorhandenen Testdateien",
    "   (identische Imports, Mocks, Hilfsfunktionen und Konventionen).",
    "2. Liefere GENAU EINE neue, vollständige Testdatei. Sie muss ohne die vorhandenen Testdateien",
    "   eigenständig lauffähig sein.",
    `3. Die Datei wird unter dem Pfad ${input.candidatePath} abgelegt; wähle relative Importpfade`,
    "   passend zu diesem Ablageort.",
    "4. Kopiere keinen vorhandenen Test und keine vorhandene Assertion.",
    "5. Ändere den Produktivcode nicht und lege keine weiteren Dateien an.",
    "6. Die Tests müssen gegen den oben gezeigten Produktivcode grün sein.",
    "7. Halte die Struktur flach: genau ein `describe`-Block, keine verschachtelten `describe`-Blöcke.",
    "8. Jeder Test ist in sich abgeschlossen: kein geteilter mutabler Zustand zwischen Tests und",
    "   kein Verlass auf die Ausführungsreihenfolge. Jeder Test muss auch allein grün sein.",
    "9. Vergib eindeutige Testtitel; kein Titel darf doppelt vorkommen.",
    "10. Verwende kein `it.each` und kein `test.each`; schreibe jeden Fall als eigenen `it`-Block",
    "    mit statischem Titel-Stringliteral.",
    "11. Keine Snapshot-Tests: `toMatchSnapshot` und `toMatchInlineSnapshot` sind verboten.",
    "12. Prüfe nur von außen beobachtbares Verhalten über die öffentliche Schnittstelle: Props,",
    "    Argumente, ausgelöste Events und Callbacks, gerendertes DOM, Rückgabewerte. Greife nicht",
    "    auf Framework-Interna zu (kein `wrapper.vm`, keine Komponenteninstanz, keine Fiber- oder",
    "    Instanz-Interna, keine privaten Felder).",
    "13. Führe keine neuen Mocks auf die oben gezeigten Produktivmodule ein. Verwende nur Helfer",
    "    und Pakete, die die vorhandenen Testdateien bereits importieren; keine neuen Dateien und",
    "    keine neuen Abhängigkeiten.",
    "14. Texte, Selektoren, Rollen, Attribute und andere Literale in Assertions müssen im gezeigten",
    "    Produktivcode oder in den gezeigten Tests belegt sein; erfinde keine.",
    "15. Jede verwendete Testfunktion (`describe`, `it`/`test`, `expect`, `vi`/`jest`,",
    "    `beforeEach`, `afterEach`, `beforeAll`, `afterAll`) muss so verfügbar sein wie in den",
    "    gezeigten Tests. Importieren die vorhandenen Tests diese Funktionen explizit aus dem",
    "    Runner-Paket, dann importiere ebenfalls ALLE von dir verwendeten Namen explizit; verlasse",
    "    dich nicht auf globale Testfunktionen, die die vorhandenen Tests nicht nutzen.",
    "16. Prüfe nur von außen beobachtbares Verhalten: gerenderte Ausgabe, Rückgabewerte nach",
    "    Inhalt, Aufrufe übergebener Callbacks und gemockter Module. Keine Prüfung der Bauart: kein",
    "    `typeof Komponente`, keine Prüfung, ob ein Export Funktion, Objekt oder Klasse ist, keine",
    "    Prüfung auf `$$typeof`, `displayName`, `__vccOpts` oder Ähnliches.",
    "17. Keine Referenzidentität auf zurückgegebenen Zustands- oder Optionsobjekten: `toBe` nur für",
    "    Primitive und für Objekte, die der Test selbst hineingereicht hat und unverändert",
    "    durchgereicht zurückerwartet; im Zweifel `toEqual` bzw. `toStrictEqual`.",
    "18. Keine Tests für Ref-Weiterleitung (`forwardRef`, Callback-Refs, `ref`-Prop, Template-Refs,",
    "    `expose`) und keine für Framework-interne Lebenszyklus-Reihenfolgen oder die Zahl der",
    "    Renderdurchläufe.",
    "19. Sprich nur das fokale Symbol und Module an, die die vorhandenen Tests bereits importieren.",
    "    Keine statische API mitmigrierter Hilfsmodule oder Stores (`getState`, `setState`,",
    "    Direktzuweisung an Store-Felder oder Refs); stelle Vorbedingungen nur über die öffentlichen",
    "    Aktionen her. Bei mehreren Exporten prüfe nur die, die die vorhandenen Tests importieren.",
    "20. Keine Assertions, die davon abhängen, was ein im Test selbst definierter Stub rendert oder",
    "    als Attribut ausgibt; kein `shallowMount` und kein Stubben von Kindkomponenten, wenn die",
    "    vorhandenen Tests das nicht tun.",
    "21. Selektoren nur über Klassen, Rollen, Text oder Attribute aus dem gezeigten Code – nicht über",
    "    plattformspezifische, nicht standardisierte Tagnamen (z. B. `image`, `view`, `text` aus",
    "    Mini-Programm-Frameworks).",
    "22. Keine Framework-Interna und -Diagnosedaten: keine `__v_`-/`$`-Schlüssel, kein",
    "    `componentStack`, keine Prüfung der Argumente von Ref-Callbacks, keine Listener-Objekte",
    "    gemockter Fremdhooks, kein `instanceof` auf Ereignisobjekten (stattdessen `type`, `target`).",
    "23. Bei Hooks/Composables keine Tests auf erneutes Rendern mit geänderten Argumenten oder",
    "    Dependency-Arrays, wenn die vorhandenen Tests diese Nutzung nicht zeigen.",
    "24. Keine Tests, deren Erwartung von einem Provider, Kontext oder einer Locale abhängt, die die",
    "    vorhandenen Tests nicht selbst setzen.",
    "25. Beschränke Assertions auf das im Titel genannte Verhalten; prüfe Vorbedingungen nicht mit",
    "    eigenen strengen Assertions; formuliere negative Assertions so, dass sie nicht an einem",
    "    fehlenden Element mit einer Ausnahme scheitern.",
    "",
    "## Ausgabeformat",
    "",
    "Antworte mit der kompletten Testdatei in EINEM einzigen Codeblock (```), ohne weiteren Text",
    "vor oder nach dem Codeblock.",
  ].join("\n");
}

export interface BuiltFrameworkSynthesisPrompt {
  systemPrompt: string;
  userPrompt: string;
  promptSha256: string;
  promptVersion: typeof FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION;
}

export function buildFrameworkSynthesisPrompt(
  input: FrameworkSynthesisPromptInput,
): BuiltFrameworkSynthesisPrompt {
  const systemPrompt = FRAMEWORK_SOURCE_SYNTHESIS_SYSTEM_PROMPT;
  const userPrompt = buildFrameworkSynthesisUserPrompt(input);
  return {
    systemPrompt,
    userPrompt,
    promptSha256: sha256Bytes(
      `${FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION}\0${systemPrompt}\0${userPrompt}`,
    ),
    promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
  };
}
