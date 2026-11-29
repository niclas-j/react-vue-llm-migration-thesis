import type { UnresolvedImport } from "./import-rewrite.js";

/**
 * Feedback zu unauflösbaren relativen Importen der Modellausgabe. Die Meldungen benennen
 * ausschließlich Pfade und Spezifizierer der laufenden Aufgabe — kein Datensatz-, Repo- oder
 * Symbolwissen. Entscheidungsgrundlage: rohe TS2307-Zeilen verleiten das Modell dazu, Endungen zu
 * raten, statt die fehlende Datei zu liefern.
 */
export const MODULE_CLOSURE_INTRO = "Nicht auflösbare relative Importe:";

export function moduleClosureHint(
  unresolved: UnresolvedImport,
  helperFilesAllowed = false,
): string {
  if (unresolved.target === null) {
    return helperFilesAllowed
      ? `${unresolved.file}: \`${unresolved.specifier}\` importiert, aber im Workspace nicht ` +
          "vorhanden — Datei als Hilfsdatei mit ausgeben (eigener FILE-Block) oder Import entfernen."
      : `${unresolved.file}: \`${unresolved.specifier}\` importiert, aber im Workspace nicht ` +
          "vorhanden und nicht ausgebbar — Import entfernen oder auf gelieferte Module beschränken.";
  }
  return (
    `${unresolved.file}: \`${unresolved.specifier}\` importiert, aber nicht geliefert — Datei ` +
    `\`${unresolved.target}\` muss mit ausgegeben werden.`
  );
}

/** Leer, solange nichts offen ist; sonst der an das Rundenfeedback angehängte Block. */
export function renderModuleClosureBlock(hints: readonly string[]): string {
  return hints.length
    ? `${MODULE_CLOSURE_INTRO}\n${hints.map((hint) => `- ${hint}`).join("\n")}`
    : "";
}

/** Ohne offene Importe bleibt die Fehlermeldung der Runde unverändert. */
export function withModuleClosureBlock(message: string, hints: readonly string[]): string {
  const block = renderModuleClosureBlock(hints);
  return block ? `${message}\n\n${block}` : message;
}
