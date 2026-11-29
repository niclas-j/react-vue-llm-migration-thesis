import * as fs from "node:fs";
import {
  rewriteRelativeSpecifiers,
  writeFilesTransactionally,
} from "../../experiment-core/src/index.js";
import { isJsxInTypeScript } from "../../version-harness/src/jsx-detection.js";
import { resolveWithin } from "../../version-harness/src/run.js";

/** Protokoll einer deterministischen Umbenennung; `round` ist die Reparaturrunde des Motors. */
export interface JsxRenameRecord {
  round: number;
  from: string;
  to: string;
}

const TS_MODULE = /\.ts$/;

/**
 * Benennt soeben geschriebene `.ts`-Dateien mit JSX-Inhalt nach `.tsx` um und zieht die Importe
 * der übrigen Modelldateien nach. Nur für Ziel react sinnvoll.
 */
export function renameJsxTsFiles(options: {
  workspace: string;
  round: number;
  files: readonly string[];
  /** Dateien, deren relative Importe nachgezogen werden dürfen — nie die geschützten Testdateien. */
  importers: Iterable<string>;
}): JsxRenameRecord[] {
  const renames: JsxRenameRecord[] = [];
  for (const file of options.files) {
    if (!TS_MODULE.test(file) || file.endsWith(".d.ts")) continue;
    const source = resolveWithin(options.workspace, file, "JSX-Prüfung");
    if (!fs.existsSync(source)) continue;
    const target = file.replace(TS_MODULE, ".tsx");
    const destination = resolveWithin(options.workspace, target, "JSX-Umbenennung");
    // Eine bereits vorhandene .tsx-Fassung würde sonst stillschweigend überschrieben.
    if (fs.existsSync(destination)) continue;
    if (!isJsxInTypeScript(fs.readFileSync(source, "utf8"), file)) continue;
    fs.renameSync(source, destination);
    renames.push({ round: options.round, from: file, to: target });
  }
  followJsxRenames({ workspace: options.workspace, renames, importers: options.importers });
  return renames;
}

/** Zieht die relativen Importe der `importers` auf bereits vollzogene Umbenennungen nach. */
export function followJsxRenames(options: {
  workspace: string;
  renames: ReadonlyArray<Pick<JsxRenameRecord, "from" | "to">>;
  importers: Iterable<string>;
}): void {
  if (!options.renames.length) return;
  const renamed = new Map(options.renames.map((rename) => [rename.from, rename.to]));
  const changed = new Map<string, string>();
  for (const importer of new Set([...options.importers].map((file) => renamed.get(file) ?? file))) {
    const absolute = resolveWithin(options.workspace, importer, "JSX-Import-Nachzug");
    if (!fs.existsSync(absolute)) continue;
    // Die endungslose Fassung löst auf die neue .tsx-Datei auf; explizite `.ts` täten es nicht mehr.
    const rewritten = rewriteRelativeSpecifiers(
      fs.readFileSync(absolute, "utf8"),
      importer,
      (base, specifier) => (renamed.has(base) ? specifier.replace(TS_MODULE, "") : null),
    );
    if (rewritten.rewrites.length) changed.set(importer, rewritten.content);
  }
  if (changed.size) writeFilesTransactionally(options.workspace, changed);
}
