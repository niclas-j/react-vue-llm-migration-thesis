/**
 * Additions to the feedback after a rejected answer (`harness.editErrorFeedback=detailed`): which
 * SEARCH block failed, what happened to the working tree, and the diagnosis of the last check that
 * actually ran. A developer or coding agent sees all three in a real project; the bare message
 * `SEARCH-Block nicht gefunden: <file>` names none of them. Decision:
 * decisions/base-feedback-realism.md.
 */
import { fatalErrorExcerpt } from "../../experiment-core/src/index.js";
import type {
  EditFailureContext,
  MigrationResponseError,
} from "../../version-harness/src/migration-response.js";

export const EDIT_ERROR_SEARCH_MAX_LINES = 12;
export const EDIT_ERROR_SEARCH_MAX_CHARS = 600;
const OPEN_DIAGNOSIS_CHAR_LIMIT = 6000;

/** Holds for every output-contract error: answers are validated completely before the first write
 *  and edits are applied in memory, then written transactionally. */
export const REJECTED_ANSWER_NOTE =
  "Von deiner letzten Antwort wurde nichts übernommen: Es wurde kein Edit angewendet und keine Datei geschrieben, der Arbeitsbaum ist unverändert.";
/** Error text of an answer without any edit or file block (`missing-output`, no unexpected path). */
export const NO_EDIT_OUTPUT_MESSAGE =
  "Modellantwort enthält weder einen zulässigen Edit noch eine zulässige Datei.";
/** `harness.noEditFeedback=nudge`: appended after an answer without any edit or file block. */
export const NO_EDIT_NUDGE =
  "Eine Antwort ohne Edit lässt den Arbeitsbaum unverändert und verbraucht eine Runde des Budgets. Über die gezeigten Diagnosen und Dateien hinaus stehen keine weiteren Informationen zur Verfügung. Gib die Änderung aus, die du für am wahrscheinlichsten hältst, auch wenn die Ursache nicht sicher belegt ist; die nächste Prüfung zeigt, ob sie wirkt.";
export const OPEN_DIAGNOSIS_INTRO = "Weiterhin offen aus der letzten ausgeführten Prüfung:";
export const TRUNCATION_MARK = "… (gekürzt)";
const SEARCH_TEXT_LABEL = "SEARCH-Text";

export function searchExcerpt(search: string): string {
  const lines = search.split("\n");
  const head = lines.slice(0, EDIT_ERROR_SEARCH_MAX_LINES).join("\n");
  const excerpt = head.slice(0, EDIT_ERROR_SEARCH_MAX_CHARS);
  const truncated = lines.length > EDIT_ERROR_SEARCH_MAX_LINES || excerpt.length < head.length;
  return truncated ? `${excerpt}\n${TRUNCATION_MARK}` : excerpt;
}

/** Marker lines instead of a code fence: the profiles put `{{ERROR}}` inside a fence, which an
 *  inner fence would close. The markers differ from every edit marker of the answer format. */
function delimited(intro: string, label: string, text: string): string {
  return `${intro}\n--- ${label} ---\n${text}\n--- Ende ${label} ---`;
}

/** Names the failing edit; empty for error classes without a single failing block. */
export function renderEditFailureBlock(failure: EditFailureContext | undefined): string {
  if (!failure) return "";
  const file = failure.datei === undefined ? "" : `\`${failure.datei}\``;
  switch (failure.klasse) {
    case "search-nicht-gefunden":
      return failure.searchText === undefined
        ? ""
        : delimited(
            `Dieser SEARCH-Text wurde in ${file} nicht gefunden:`,
            SEARCH_TEXT_LABEL,
            searchExcerpt(failure.searchText),
          );
    case "search-mehrdeutig":
      return failure.searchText === undefined
        ? ""
        : delimited(
            `Dieser SEARCH-Text kommt in ${file} mehrfach vor${
              failure.matchCount === undefined ? "" : ` (${failure.matchCount} Treffer)`
            }; er muss dort genau einmal vorkommen:`,
            SEARCH_TEXT_LABEL,
            searchExcerpt(failure.searchText),
          );
    case "search-leer":
      return `Der SEARCH-Block eines Edits für ${file} war leer.`;
    case "search-wirkungslos":
      return "In jedem Edit deiner letzten Antwort waren SEARCH und REPLACE identisch.";
    default:
      return "";
  }
}

/** Files whose current content the feedback shows again although they did not change. */
export function editFailureFiles(failure: EditFailureContext | undefined): string[] {
  if (!failure) return [];
  return failure.datei === undefined ? [...(failure.files ?? [])] : [failure.datei];
}

export interface OpenDiagnosis {
  summary: string;
  /** Unexcerpted text of the check; rendered with the excerpt the model saw in that round. */
  text: string;
}

export function renderOpenDiagnosisBlock(diagnosis: OpenDiagnosis | null): string {
  if (!diagnosis) return "";
  return delimited(
    `${OPEN_DIAGNOSIS_INTRO} ${diagnosis.summary}`,
    "Diagnose",
    fatalErrorExcerpt(diagnosis.text, OPEN_DIAGNOSIS_CHAR_LIMIT),
  );
}

/** The answer contained no edit and no file block at all; not an answer that omits expected files
 *  or names only paths outside the task. */
export function isNoEditAnswer(error: MigrationResponseError | null): boolean {
  return (
    error !== null &&
    error.kind === "missing-output" &&
    error.unexpected.length === 0 &&
    error.message === NO_EDIT_OUTPUT_MESSAGE
  );
}
