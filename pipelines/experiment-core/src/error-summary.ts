/**
 * Readable sentence per error kind of a static round evaluation, for the template placeholder
 * `{{ERROR_SUMMARY}}`. `{{ERROR_KIND}}` inserts the raw kind and reads as a sentence fragment
 * ("Die migrierten Module invalid-edit."). See decisions/base-feedback-realism.md.
 */
import type { TestProcessFailureKind } from "./test-execution.js";

/** Every error kind the round-based runner puts into a static evaluation: output-contract errors,
 *  pre-scripts (`<script>-failed`), the test process and the post-pass validation. The mapped
 *  type breaks the build when a new test process failure kind has no sentence. */
export type StaticRoundErrorKind =
  | "missing-output"
  | "invalid-edit"
  | "typecheck-failed"
  | "build-failed"
  | "post-pass-failed"
  | "collection"
  | TestProcessFailureKind;

const TEST_RUN = "Der Testlauf mit den migrierten Modulen";

export const ERROR_SUMMARIES: Readonly<Record<StaticRoundErrorKind, string>> = {
  "missing-output":
    "Deine letzte Antwort enthielt keine verwertbare Ausgabe: weder einen zulässigen Edit noch eine zulässige Datei, oder eine erwartete Zieldatei fehlt.",
  "invalid-edit":
    "Mindestens ein SEARCH/REPLACE-Edit deiner letzten Antwort ließ sich nicht anwenden.",
  "typecheck-failed": "Die migrierten Module bestehen die Typprüfung nicht.",
  "build-failed": "Der Build mit den migrierten Modulen schlägt fehl.",
  "post-pass-failed":
    "Die Tests bestehen, aber die nachgelagerte Prüfung der migrierten Module (Typprüfung oder Build) schlägt fehl.",
  collection: "Die Tests können die migrierten Module nicht laden.",
  "pretest-failed": `${TEST_RUN} scheitert bereits an einem vorbereitenden Schritt.`,
  "test-selection-empty": `${TEST_RUN} hat keinen einzigen Test ausgeführt.`,
  "test-timeout": `${TEST_RUN} wurde wegen Zeitüberschreitung abgebrochen.`,
  "memory-pressure": `${TEST_RUN} wurde wegen Speichermangels abgebrochen.`,
  "output-overflow": `${TEST_RUN} wurde abgebrochen, weil er zu viel Ausgabe erzeugt hat.`,
  "process-signal": `${TEST_RUN} wurde durch ein Signal beendet, bevor Ergebnisse vorlagen.`,
  "process-spawn-error": `${TEST_RUN} konnte nicht gestartet werden.`,
  "report-error": `${TEST_RUN} hat keinen auswertbaren Ergebnisbericht geliefert.`,
  "thread-exhaustion": `${TEST_RUN} ist abgebrochen, weil keine weiteren Threads gestartet werden konnten.`,
  "filesystem-write-error": `${TEST_RUN} ist an einem Schreibfehler im Dateisystem gescheitert.`,
  "runner-process-error": `${TEST_RUN} ist abgebrochen, bevor Ergebnisse vorlagen.`,
};

/** Summary of an open assertion round in the feedback after a rejected answer. */
export const ASSERTION_FAILURE_SUMMARY =
  "Die migrierten Module sind ausführbar, aber Tests schlagen fehl.";

export function errorSummary(errorKind: string | undefined): string {
  if (errorKind === undefined) return "Die Prüfung der migrierten Module ist fehlgeschlagen.";
  return Object.hasOwn(ERROR_SUMMARIES, errorKind)
    ? ERROR_SUMMARIES[errorKind as StaticRoundErrorKind]
    : `Die Prüfung der migrierten Module ist fehlgeschlagen (${errorKind}).`;
}
