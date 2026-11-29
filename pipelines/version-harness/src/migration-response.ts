import { containsFencedBlock, parseFiles, stripFences } from "../../experiment-core/src/io.js";
import {
  MigrationEditError,
  applySearchReplaceEditsReported,
  editFehlerProtokoll,
  parseSearchReplaceEdits,
  stripEditFences,
  trenneEingebetteteEditKoepfe,
  ungeparsteSearchMarker,
  validateSearchReplaceEdits,
  type EditFehlerDetails,
  type EditFehlerKlasse,
  type EditFehlerProtokoll,
  type EditMatchEintrag,
  type EditMatching,
} from "./migration-edits.js";
import { validateChangedFiles, writeFilesTransactionally } from "./output-files.js";

export type MigrationResponseErrorKind = "missing-output" | "invalid-edit";

export class MigrationResponseError extends Error {
  constructor(
    readonly kind: MigrationResponseErrorKind,
    message: string,
    readonly unexpected: string[] = [],
    /** Nur bei kind=invalid-edit: maschinenlesbare Fehlerklasse für das Rundenprotokoll. */
    readonly editFehler?: EditFehlerProtokoll,
    /** Full details of the failed edit for the model feedback (`editErrorFeedback=detailed`);
     *  unlike `editFehler` never written to the round protocol. */
    readonly editFailure?: EditFailureContext,
  ) {
    super(message);
    this.name = "MigrationResponseError";
  }
}

export interface EditFailureContext extends EditFehlerDetails {
  klasse: EditFehlerKlasse;
}

export function editFailureContext(error: MigrationEditError): EditFailureContext {
  return { klasse: error.klasse, ...error.details };
}

export interface AppliedMigrationResponse {
  mode: "search-replace" | "full-file-fallback";
  receivedFiles: string[];
  unexpected: string[];
  /** Nur im Modus `search-replace`: Zahl der erfolgreich angewendeten SEARCH/REPLACE-Blöcke. */
  angewendeteBloecke?: number;
  /** Nur unter `editMatching=tolerant`: verwendete Suchstufe je angewendetem Block. */
  matchStufen?: EditMatchEintrag[];
  /** Nur wenn die Antwort Markdown-Fences um Editblöcke gelegt hatte: Zahl entfernter Fence-Zeilen. */
  fencesEntfernt?: number;
  /** Nur wenn SEARCH-Marker ohne geparsten Block übrig blieben: je Block die Zeile vor dem Marker. */
  ungeparsteBloecke?: string[];
}

/** Erkennt liegengebliebene Patchmarker, die nicht als vollständiger Edit geparst wurden. */
export function containsUnparsedPatchMarker(output: string): boolean {
  return output
    .split(/\r?\n/)
    .some((line) => /^\s*(?:\/\/\s*===\s*EDIT\s*:|<{7,}|={7,}|>{7,})(?:\s|$)/.test(line));
}

export function ungeparsteBloeckeFeld(text: string): { ungeparsteBloecke?: string[] } {
  const offen = ungeparsteSearchMarker(text);
  return offen.length ? { ungeparsteBloecke: offen } : {};
}

/** Validiert und materialisiert genau eine Modellantwort innerhalb der eingefrorenen Closure. */
export function applyMigrationResponse(options: {
  output: string;
  treeDir: string;
  allowedFiles: string[];
  /** Default `exact`: unverändertes Altverhalten. */
  editMatching?: EditMatching;
}): AppliedMigrationResponse {
  const output = trenneEingebetteteEditKoepfe(options.output).text;
  const { text: bereinigt, entfernt: fencesEntfernt } = stripEditFences(output);
  let edits;
  try {
    edits = parseSearchReplaceEdits(bereinigt);
  } catch (error) {
    if (!(error instanceof MigrationEditError)) throw error;
    throw new MigrationResponseError(
      "invalid-edit",
      error.message,
      [],
      editFehlerProtokoll(error, "parse"),
    );
  }
  if (edits.length > 0) {
    const validated = validateSearchReplaceEdits(edits, options.allowedFiles);
    if (validated.accepted.length === 0) {
      throw new MigrationResponseError(
        "missing-output",
        `Modellantwort enthält keinen zulässigen Closure-Edit.` +
          (validated.unexpected.length ? `\nUnerwartet: ${validated.unexpected.join(", ")}` : ""),
        validated.unexpected,
      );
    }
    try {
      const applied = applySearchReplaceEditsReported(options.treeDir, validated.accepted, {
        editMatching: options.editMatching,
      });
      return {
        mode: "search-replace",
        receivedFiles: [...applied.files].sort(),
        unexpected: validated.unexpected,
        angewendeteBloecke: applied.angewendeteBloecke,
        ...(options.editMatching === "tolerant" ? { matchStufen: applied.matchStufen } : {}),
        ...(fencesEntfernt > 0 ? { fencesEntfernt } : {}),
        ...ungeparsteBloeckeFeld(bereinigt),
      };
    } catch (error) {
      if (!(error instanceof MigrationEditError)) throw error;
      throw new MigrationResponseError(
        "invalid-edit",
        error.message,
        validated.unexpected,
        editFehlerProtokoll(error, "apply"),
        editFailureContext(error),
      );
    }
  }

  if (containsUnparsedPatchMarker(output)) {
    throw new MigrationResponseError(
      "invalid-edit",
      "Modellantwort enthält unvollständige SEARCH/REPLACE-Marker; Full-File-Fallback wird verweigert.",
      [],
      { klasse: "marker-unvollstaendig", stage: "validate" },
    );
  }

  const files = parseFiles(options.output);
  if (
    files.size === 0 &&
    options.allowedFiles.length === 1 &&
    containsFencedBlock(options.output)
  ) {
    files.set(options.allowedFiles[0], stripFences(options.output) + "\n");
  }
  const validated = validateChangedFiles(files, options.allowedFiles);
  if (validated.accepted.size === 0) {
    throw new MigrationResponseError(
      "missing-output",
      `Modellantwort enthält weder einen zulässigen Closure-Edit noch eine zulässige geänderte Closure-Datei.` +
        (validated.unexpected.length ? `\nUnerwartet: ${validated.unexpected.join(", ")}` : ""),
      validated.unexpected,
    );
  }
  writeFilesTransactionally(options.treeDir, validated.accepted);
  return {
    mode: "full-file-fallback",
    receivedFiles: [...validated.accepted.keys()].sort(),
    unexpected: validated.unexpected,
  };
}
