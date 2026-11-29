import * as path from "node:path";
import type { MigrationTaskManifest } from "../../experiment-core/src/index.js";
import { writeFilesTransactionally } from "../../experiment-core/src/model-output.js";

const STUB_TEXT =
  "[tests-only] Quelltext entfernt — implementiere diese Datei anhand der sichtbaren Tests neu.";

const BLOCK_COMMENT = new Set([".css", ".scss", ".less"]);
const MARKUP_COMMENT = new Set([".vue", ".html"]);

/**
 * Marker, der im Arm `tests-only` den Quelltext der Entry-Datei ersetzt. Der Stub steht sowohl im
 * Arbeitsbaum als auch im ENTRY-Block des Prompts; nur so trifft der SEARCH-Block des Modells.
 * Im Framework-Strang ersetzt er allein den Quellblock der Entry-Datei in den Promptvorlagen.
 */
export function testsOnlyStub(filePath: string): string {
  const extension = path.posix.extname(filePath).toLowerCase();
  if (MARKUP_COMMENT.has(extension)) return `<!-- ${STUB_TEXT} -->\n`;
  if (BLOCK_COMMENT.has(extension)) return `/* ${STUB_TEXT} */\n`;
  return `// ${STUB_TEXT}\n`;
}

/** Entry-Dateien der Aufgabe; ältere Manifeste ohne Rollen fallen auf die Entry-Deklaration zurück. */
export function entryTargetPaths(task: MigrationTaskManifest): string[] {
  const entries = (task.sourceFiles ?? [])
    .filter((source) => source.role === "entry")
    .map((source) => source.targetPath);
  return entries.length ? entries : [task.entry.targetPath];
}

/**
 * Ersetzt die Entry-Dateien im Arbeitsbaum durch den Stub; Closure-Dateien bleiben unberührt.
 * Schreibt über denselben tmp+rename-Weg wie die Modell-Edits: die aus dem Datensatz-Image
 * kopierten Before-Dateien sind read-only, ein direktes writeFileSync scheitert mit EACCES.
 */
export function applyTestsOnlyStubs(workspace: string, task: MigrationTaskManifest): string[] {
  const stubbed = entryTargetPaths(task);
  writeFilesTransactionally(
    workspace,
    new Map(stubbed.map((target) => [target, testsOnlyStub(target)])),
  );
  return stubbed;
}
