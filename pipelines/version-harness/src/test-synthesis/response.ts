/** Antwortparsing der Testsynthese: genau ein Codeblock, sonst kontrollierter Fehlschlag. */

export type SynthesisResponseErrorKind = "no-code-block" | "empty-code-block";

export class SynthesisResponseError extends Error {
  constructor(
    readonly kind: SynthesisResponseErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "SynthesisResponseError";
  }
}

const FENCED_BLOCK = /```[\w.+-]*[ \t]*\r?\n([\s\S]*?)```/g;

/**
 * Extrahiert die Kandidatendatei aus der Modellantwort. Mehrere Codeblöcke sind zulässig — dann
 * gilt der längste, weil Modelle den Dateiinhalt gelegentlich um erklärende Schnipsel ergänzen.
 */
export function parseCandidateTestFile(output: string): string {
  const blocks = [...output.matchAll(FENCED_BLOCK)].map((match) => match[1]);
  if (blocks.length === 0) {
    throw new SynthesisResponseError(
      "no-code-block",
      "Modellantwort enthält keinen abgeschlossenen Codeblock",
    );
  }
  const longest = blocks.reduce((best, block) => (block.length > best.length ? block : best), "");
  const code = longest.replace(/\r\n/g, "\n").trimEnd();
  if (!code.trim()) {
    throw new SynthesisResponseError("empty-code-block", "Codeblock der Modellantwort ist leer");
  }
  return `${code}\n`;
}
