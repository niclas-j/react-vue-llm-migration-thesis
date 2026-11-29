/**
 * Prompt-Template der Testsynthese (decisions/testsynthese-20er.md, Parameter 2 und 3).
 *
 * Genau ein Template, versioniert und über seinen SHA256 in jedem Manifest verankert. Änderungen
 * am Template verändern den Hash und machen alte Kandidaten als "andere Generierung" erkennbar.
 */
import { sha256Bytes } from "../../../experiment-core/src/fs.js";

export const TEST_SYNTHESIS_PROMPT_VERSION = "version-test-synthesis-v2";

export const TEST_SYNTHESIS_SYSTEM_PROMPT = [
  "Du bist ein erfahrener Testautor für JavaScript- und TypeScript-Projekte.",
  "Du schreibst ausschließlich zusätzliche Tests für bestehenden, unveränderten Produktivcode.",
  "Du änderst niemals den Produktivcode und kopierst niemals vorhandene Tests.",
].join("\n");

export interface SynthesisPromptSource {
  path: string;
  content: string;
}

export interface SynthesisPromptInput {
  framework: string;
  symbolId: string;
  entryFile: string;
  entrySymbol: string;
  runner: string;
  candidatePath: string;
  requestedTests: number;
  sources: SynthesisPromptSource[];
  existingTests: SynthesisPromptSource[];
}

function sourceBlock(label: string, entries: SynthesisPromptSource[]): string {
  return entries
    .map((entry) => `=== ${label}: ${entry.path} ===\n${entry.content.trimEnd()}\n`)
    .join("\n");
}

export function buildSynthesisUserPrompt(input: SynthesisPromptInput): string {
  return [
    `Framework: ${input.framework}`,
    `Testrunner: ${input.runner}`,
    `Fokales Symbol: ${input.entrySymbol} (${input.entryFile})`,
    "",
    "## Produktivcode (unveränderlich)",
    "",
    sourceBlock("QUELLE", input.sources),
    "## Vorhandene Testdateien (Stil-, Import- und Setup-Referenz)",
    "",
    sourceBlock("TEST", input.existingTests),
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
    "",
    "## Ausgabeformat",
    "",
    "Antworte mit der kompletten Testdatei in EINEM einzigen Codeblock (```), ohne weiteren Text",
    "vor oder nach dem Codeblock.",
  ].join("\n");
}

export interface BuiltSynthesisPrompt {
  systemPrompt: string;
  userPrompt: string;
  promptSha256: string;
  promptVersion: typeof TEST_SYNTHESIS_PROMPT_VERSION;
}

export function buildSynthesisPrompt(input: SynthesisPromptInput): BuiltSynthesisPrompt {
  const systemPrompt = TEST_SYNTHESIS_SYSTEM_PROMPT;
  const userPrompt = buildSynthesisUserPrompt(input);
  return {
    systemPrompt,
    userPrompt,
    promptSha256: sha256Bytes(`${TEST_SYNTHESIS_PROMPT_VERSION}\0${systemPrompt}\0${userPrompt}`),
    promptVersion: TEST_SYNTHESIS_PROMPT_VERSION,
  };
}
