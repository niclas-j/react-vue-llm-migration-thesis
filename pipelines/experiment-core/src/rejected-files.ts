/**
 * Feedback zu verworfenen Ausgabedateien (harness.workspaceFidelity=on): Dateien der letzten
 * Modellantwort, die nicht unter den erlaubten Zieldateien stehen, schreibt der Harness nicht.
 * Ohne Meldung hält das Modell sie für wirksam und sucht den Fehler an anderer Stelle.
 */
export const REJECTED_FILES_INTRO = "Verworfene Dateien der letzten Antwort:";
export const REJECTED_FILES_OUTRO =
  "Nur die erlaubten Zieldateien werden geschrieben; alle anderen Dateien im Arbeitsbaum bleiben unverändert.";

export function rejectedFileHint(file: string): string {
  return `Datei \`${file}\` verworfen: nicht unter den erlaubten Zieldateien, Inhalt nicht übernommen.`;
}

/** Leer ohne verworfene Datei; sonst der an das Rundenfeedback angehängte Block. */
export function renderRejectedFilesBlock(files: readonly string[]): string {
  const unique = [...new Set(files)].sort();
  return unique.length
    ? `${REJECTED_FILES_INTRO}\n${unique.map((file) => `- ${rejectedFileHint(file)}`).join("\n")}\n${REJECTED_FILES_OUTRO}`
    : "";
}

export const UNPARSED_EDITS_INTRO = "Nicht angewendete SEARCH/REPLACE-Blöcke der letzten Antwort:";
export const UNPARSED_EDITS_OUTRO =
  "Ein Block wirkt nur, wenn `// === EDIT: <pfad> ===` allein in der Zeile direkt vor `<<<<<<< SEARCH` steht und der Block mit `>>>>>>> REPLACE` endet. Die Zieldateien enthalten diese Änderungen nicht; maßgeblich ist der gezeigte bzw. zuletzt gezeigte Stand.";

/** Leer ohne verworfenen Block; sonst je Block die Zeile vor seinem SEARCH-Marker. */
export function renderUnparsedEditsBlock(precedingLines: readonly string[]): string {
  return precedingLines.length
    ? `${UNPARSED_EDITS_INTRO}\n${precedingLines.map((line) => `- Block nach der Zeile: ${line ? `\`${line}\`` : "(leer)"}`).join("\n")}\n${UNPARSED_EDITS_OUTRO}`
    : "";
}
