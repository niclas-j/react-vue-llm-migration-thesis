/**
 * Rückmeldungen des Gesprächsmodus (`harness.repairContext=conversation`). Der Verlauf behält alles
 * Gesagte; eine Rückmeldung trägt deshalb nur Neues: Diagnose, die seit ihrer letzten Darstellung
 * geänderten Zieldateien, noch nicht gezeigte Testquellen, optional Kontextdateien und einmalig die
 * Edit-Formatanweisung. Entscheidung: decisions/repair-context-gespraech.md.
 */
import { errorSummary, fatalErrorExcerpt } from "../../experiment-core/src/index.js";

export const CHANGED_FILES_INTRO =
  "Aktueller Stand der Zieldateien, die sich seit ihrer letzten Darstellung im Gespräch geändert haben (Ausgangstext für SEARCH):";
export const UNCHANGED_FILES_INTRO =
  "Unveränderter aktueller Stand der Zieldatei(en) des fehlgeschlagenen Edits (Ausgangstext für SEARCH):";

/** Je Zieldatei der zuletzt im Gespräch dargestellte Inhalt — vom Modell als FILE-Block ausgegeben
 *  oder vom Harness gezeigt; `null` = als fehlend gezeigt. Weicht der Arbeitsbaum davon ab (Edits,
 *  Import-Normalisierung, JSX-Umbenennung, verworfene Antwort), wird die Datei erneut gezeigt. */
export class ConversationFileState {
  private readonly known = new Map<string, string | null>();

  noteModelFiles(files: ReadonlyMap<string, string>): void {
    for (const [file, content] of files) this.known.set(file, content);
  }

  /** Geänderte Dateien in der übergebenen Reihenfolge; markiert sie zugleich als gezeigt.
   *  `always` are returned even when unchanged (target of a failed edit), marked `unchanged`. */
  takeChanged(
    files: readonly string[],
    read: (file: string) => string | null,
    always: ReadonlySet<string> = new Set(),
  ): Array<{ path: string; content: string | null; unchanged?: true }> {
    const changed: Array<{ path: string; content: string | null; unchanged?: true }> = [];
    for (const file of files) {
      const content = read(file);
      const unchanged = this.known.has(file) && this.known.get(file) === content;
      if (unchanged && !always.has(file)) continue;
      this.known.set(file, content);
      changed.push({ path: file, content, ...(unchanged ? { unchanged: true as const } : {}) });
    }
    return changed;
  }
}

/** Platzhalter der Rückmeldevorlagen; ein einziger Ersetzungsdurchlauf, damit eingesetzter Code oder
 *  Testquelltext (Vue-Mustaches) nie erneut nach Platzhaltern durchsucht wird. */
const CONVERSATION_PLACEHOLDER =
  /\{\{(ERROR|ERROR_KIND|ERROR_SUMMARY|FAILURES|FAILING_TEST_SOURCES|CONTEXT_FILES_BLOCK|CHANGED_FILES_BLOCK|EDIT_FORMAT_BLOCK)\}\}/g;

export function renderConversationFeedback(
  template: string,
  values: {
    error?: string;
    errorAppendix?: string;
    errorKind?: string;
    failures?: readonly string[];
    failuresAppendix?: string;
    failingTestSources?: string;
    contextFiles?: string;
    changedFiles?: string;
    editFormat?: string;
  },
): string {
  // ERROR/FAILURES exakt wie im zustandslosen Modus (renderMigrationPromptTemplate): Auszug mit
  // derselben 6000-Zeichen-Grenze, Anhang danach.
  const rendered: Record<string, () => string> = {
    ERROR: () => {
      const excerpt = fatalErrorExcerpt(values.error ?? "", 6000);
      return values.errorAppendix ? `${excerpt}\n\n${values.errorAppendix}` : excerpt;
    },
    ERROR_KIND: () => values.errorKind ?? "haben Ausführungsfehler",
    ERROR_SUMMARY: () => errorSummary(values.errorKind),
    FAILURES: () => {
      const excerpt = fatalErrorExcerpt((values.failures ?? []).join("\n\n"), 6000);
      return values.failuresAppendix ? `${excerpt}\n\n${values.failuresAppendix}` : excerpt;
    },
    FAILING_TEST_SOURCES: () => values.failingTestSources ?? "",
    CONTEXT_FILES_BLOCK: () => values.contextFiles ?? "",
    CHANGED_FILES_BLOCK: () => values.changedFiles ?? "",
    EDIT_FORMAT_BLOCK: () => (values.editFormat ? `${values.editFormat}\n\n` : ""),
  };
  return template.replace(CONVERSATION_PLACEHOLDER, (_match, name: string) => rendered[name]());
}

/** Block der geänderten Zieldateien im Format des zustandslosen `{{CURRENT_FILES}}`. Files marked
 *  `unchanged` (re-shown target of a failed edit) follow in a block of their own, so that the intro
 *  never claims a change right after the note that the working tree is unchanged. */
export function renderChangedFilesBlock(
  files: ReadonlyArray<{ path: string; content: string | null; role: string; unchanged?: true }>,
): string {
  const block = (intro: string, group: typeof files): string =>
    group.length
      ? `${intro}\n${group
          .map(
            (file) =>
              `### ${file.role}: ${file.path}\n\`\`\`\n${file.content ?? "(fehlt)"}\n\`\`\``,
          )
          .join("\n\n")}\n\n`
      : "";
  return (
    block(
      CHANGED_FILES_INTRO,
      files.filter((file) => !file.unchanged),
    ) +
    block(
      UNCHANGED_FILES_INTRO,
      files.filter((file) => file.unchanged),
    )
  );
}
