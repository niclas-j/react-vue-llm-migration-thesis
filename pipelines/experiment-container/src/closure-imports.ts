import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Der Job-Arbeitsbaum ist Gold-After plus Before-Overlay der Closure. Dateien außerhalb der
 * Closure importieren aus Closure-Dateien Exporte, die erst Gold einführt — das Overlay erzeugt
 * so per Konstruktion baumelnde Importe in Dateien, die das Modell nie sieht. Dieses Modul findet
 * diese Kopplungen durch reine Modul-Auflösung und rendert sie als Promptblock.
 */

const SOURCE_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".vue", ".svelte"];
const RESOLUTION_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue"];
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  "coverage",
  ".nuxt",
  ".output",
]);

export const CLOSURE_IMPORTS_LINE_CAP = 40;

/** Wirksame Ausbaustufen des Faktors; `off` erreicht dieses Modul nie. */
export type ClosureImportMode = "on" | "missing-exports";

export interface ClosureImportEntry {
  /** Importierende Datei außerhalb der Closure, im Pfadnamensraum des Task-Manifests. */
  file: string;
  /** Importierte Closure-Datei, wie sie in `allowedFiles` steht. */
  target: string;
  /** Originalnamen der importierten Bindungen; `*` für Namespace- und Sternchen-Re-Exporte. */
  names: string[];
  /** Ob die Anweisung ein Re-Export ist (`export … from`). */
  reexport: boolean;
  /** Nur bei `missing-exports`: importierte Namen, die die Zieldatei derzeit nicht exportiert. */
  missing?: string[];
}

export interface ClosureImportScan {
  /** Anzahl der gescannten Quelldateien außerhalb von Closure und Testvertrag. */
  dateien: number;
  modus: ClosureImportMode;
  eintraege: ClosureImportEntry[];
}

/** ES-Import-/Re-Export-Anweisungen mit relativem Spezifizierer, inklusive `import('./x')`. */
const IMPORT_STATEMENT =
  /(?:\bimport\s+(?<bindings>[^'"();]*?)\s*from\s*|\bexport\s+(?<exports>[^'"();]*?)\s*from\s*|\bimport\s*\(\s*|\bimport\s+)(?<quote>['"])(?<specifier>\.[^'"]*)\k<quote>/g;

const VUE_SCRIPT_BLOCK = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;

function scriptContent(file: string, content: string): string {
  if (!file.endsWith(".vue")) return content;
  return [...content.matchAll(VUE_SCRIPT_BLOCK)].map((match) => match[1]).join("\n");
}

/** Importierte Originalnamen einer Bindungsklausel; `*` steht für Namespace bzw. `export *`. */
function bindingNames(clause: string | undefined): string[] {
  if (clause === undefined) return [];
  const trimmed = clause.trim();
  if (!trimmed || trimmed === "*") return ["*"];
  const namen = new Set<string>();
  if (/^\*\s+as\s+/.test(trimmed) || /^type\s+\*\s+as\s+/.test(trimmed)) namen.add("*");
  const braces = trimmed.match(/\{([\s\S]*)\}/);
  if (braces) {
    for (const teil of braces[1].split(",")) {
      const name = teil
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        .trim();
      if (name && name !== "*") namen.add(name);
    }
  }
  const vorBrace = trimmed
    .split("{")[0]
    .replace(/^type\s+/, "")
    .trim();
  const defaultName = vorBrace.replace(/,$/, "").trim();
  if (defaultName && !defaultName.startsWith("*")) namen.add(defaultName);
  return [...namen].sort();
}

/** Kommentare, damit ein `export` in einem Kommentar keine Exportmenge vortäuscht. */
const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

/** Benannte Deklarationen; `const enum` steht vor `const`, sonst greift die kürzere Variante. */
const EXPORTED_DECLARATION =
  /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\s*\*?|class|const\s+enum|const|let|var|enum|interface|type|namespace|module)\s+([A-Za-z_$][\w$]*)/g;
const EXPORTED_PATTERN =
  /\bexport\s+(?:declare\s+)?(?:const|let|var)\s*(?:\{([^}]*)\}|\[([^\]]*)\])/g;
/** Lokale Exportlisten ohne `from`; Re-Exporte fängt die Unbekannt-Regel vorher ab. */
const EXPORT_CLAUSE = /\bexport\s+(?:type\s+)?\{([^}]*)\}\s*(?!from\b)/g;
const RE_EXPORT = /\bexport\s*(?:\*|\{[^}]*\})[^;\n]*?\bfrom\b/;
const COMMONJS_EXPORT = /\bmodule\s*\.\s*exports\b|\bexports\s*\.\s*[A-Za-z_$][\w$]*\s*=/;

/** Bezeichner einer Destrukturierung: `{ a, b: c, ...rest }` exportiert `a`, `c`, `rest`. */
function patternNames(clause: string): string[] {
  const namen: string[] = [];
  for (const teil of clause.split(",")) {
    const ohneDefault = teil.split("=")[0];
    const letzter = ohneDefault.split(":").at(-1)!;
    const name = letzter.replace(/^\s*\.\.\./, "").trim();
    if (/^[A-Za-z_$][\w$]*$/.test(name)) namen.push(name);
  }
  return namen;
}

/**
 * Exportierte Namen einer Datei, oder `null`, wenn die Menge nicht sicher bestimmbar ist
 * (Re-Exporte, CommonJS). Strings werden bewusst nicht behandelt: ein `"export const x"` in einem
 * Stringliteral kommt in Anwendungsquellen praktisch nicht vor, und ein zusätzlich erkannter Name
 * kann nur zu einer fehlenden, nie zu einer falschen Markierung führen.
 */
export function exportedNames(file: string, content: string): Set<string> | null {
  if (file.endsWith(".vue") || file.endsWith(".svelte")) return new Set(["default"]);
  const quelle = content.replace(COMMENTS, "");
  if (RE_EXPORT.test(quelle) || COMMONJS_EXPORT.test(quelle)) return null;
  const namen = new Set<string>();
  for (const match of quelle.matchAll(EXPORTED_DECLARATION)) namen.add(match[1]);
  for (const match of quelle.matchAll(EXPORTED_PATTERN)) {
    for (const name of patternNames(match[1] ?? match[2])) namen.add(name);
  }
  for (const match of quelle.matchAll(EXPORT_CLAUSE)) {
    for (const teil of match[1].split(",")) {
      const name = teil
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)
        .at(-1)!
        .trim();
      if (name) namen.add(name);
    }
  }
  if (/\bexport\s+default\b/.test(quelle)) namen.add("default");
  return namen;
}

function collectSourceFiles(root: string): string[] {
  const gefunden: string[] = [];
  const walk = (relative: string): void => {
    const absolute = path.join(root, relative);
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const next = relative ? path.posix.join(relative, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        walk(next);
      } else if (entry.isFile() && SOURCE_EXTENSIONS.includes(path.extname(entry.name))) {
        gefunden.push(next);
      }
    }
  };
  if (!fs.existsSync(root)) return gefunden;
  walk("");
  return gefunden.sort();
}

/** Kandidatenpfade eines relativen Spezifizierers: exakt, mit Endung, als Verzeichnisindex. */
function resolutionCandidates(from: string, specifier: string): string[] {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  return [
    base,
    ...RESOLUTION_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...RESOLUTION_EXTENSIONS.map((extension) => path.posix.join(base, `index${extension}`)),
  ];
}

/**
 * Scannt den Baum unterhalb von `packageRoot` nach Dateien, die aus Closure-Dateien importieren.
 * Alias-Importe (`@/…`) bleiben außen vor: ihre Auflösung bräuchte die Bundler-Konfiguration des
 * Repositories, und der Faktor soll reine Modul-Auflösung bleiben.
 */
export function scanClosureImports(options: {
  /** Absolutes Verzeichnis, das gescannt wird (Paketroot des Bauabschnitts). */
  scanRoot: string;
  /** Präfix, das die gescannten Pfade in die Namensräume des Task-Manifests hebt. */
  pathPrefix: string;
  closureFiles: readonly string[];
  testFiles: readonly string[];
  modus: ClosureImportMode;
}): ClosureImportScan {
  const closure = new Set(options.closureFiles);
  const ausgenommen = new Set([...options.closureFiles, ...options.testFiles]);
  const prefix = options.pathPrefix === "." ? "" : options.pathPrefix;
  const eintraege: ClosureImportEntry[] = [];
  let dateien = 0;
  /** Exportmengen der Zieldateien, einmal je Ziel aus dem Job-Arbeitsbaum gelesen. */
  const exporte = new Map<string, Set<string> | null>();
  const zielExporte = (target: string): Set<string> | null => {
    if (exporte.has(target)) return exporte.get(target)!;
    const relativ = prefix
      ? target.startsWith(`${prefix}/`)
        ? target.slice(prefix.length + 1)
        : null
      : target;
    let menge: Set<string> | null = null;
    if (relativ !== null) {
      try {
        const quelle = fs.readFileSync(path.join(options.scanRoot, relativ), "utf8");
        menge = exportedNames(relativ, quelle);
      } catch {
        menge = null;
      }
    }
    exporte.set(target, menge);
    return menge;
  };
  for (const gescannt of collectSourceFiles(options.scanRoot)) {
    const file = prefix ? path.posix.join(prefix, gescannt) : gescannt;
    if (ausgenommen.has(file)) continue;
    dateien += 1;
    let content: string;
    try {
      content = fs.readFileSync(path.join(options.scanRoot, gescannt), "utf8");
    } catch {
      continue;
    }
    const proZiel = new Map<string, { names: Set<string>; reexport: boolean }>();
    for (const match of scriptContent(file, content).matchAll(IMPORT_STATEMENT)) {
      const { bindings, exports, specifier } = match.groups!;
      const target = resolutionCandidates(file, specifier).find((candidate) =>
        closure.has(candidate),
      );
      if (target === undefined) continue;
      const vorhanden = proZiel.get(target) ?? { names: new Set<string>(), reexport: false };
      for (const name of bindingNames(bindings ?? exports)) vorhanden.names.add(name);
      if (exports !== undefined) vorhanden.reexport = true;
      proZiel.set(target, vorhanden);
    }
    for (const [target, treffer] of proZiel) {
      const names = [...treffer.names].sort();
      eintraege.push({
        file,
        target,
        names,
        reexport: treffer.reexport,
        ...(options.modus === "missing-exports"
          ? { missing: fehlendeNamen(names, zielExporte(target)) }
          : {}),
      });
    }
  }
  eintraege.sort((links, rechts) =>
    links.file === rechts.file
      ? links.target.localeCompare(rechts.target)
      : links.file.localeCompare(rechts.file),
  );
  return { dateien, modus: options.modus, eintraege };
}

/** Bei Namespace-Import (`*`) oder unbekannter Exportmenge ist kein Einzelname bestimmbar. */
function fehlendeNamen(names: readonly string[], exportiert: Set<string> | null): string[] {
  if (exportiert === null || names.includes("*")) return [];
  return names.filter((name) => !exportiert.has(name));
}

function eintragZeile(entry: ClosureImportEntry, modus: ClosureImportMode): string {
  const verb = entry.reexport ? "re-exportiert" : "importiert";
  const namen =
    entry.names.length === 0
      ? "(ohne Bindung)"
      : entry.names.length === 1 && entry.names[0] === "*"
        ? "*"
        : `{ ${entry.names.join(", ")} }`;
  const zeile = `- ${entry.file} ${verb} ${namen} aus ${entry.target}`;
  if (modus !== "missing-exports" || !entry.missing?.length) return zeile;
  return `${zeile} — davon exportiert ${entry.target} derzeit nicht: ${entry.missing.join(", ")}`;
}

export function renderClosureImportsBlock(
  entries: readonly ClosureImportEntry[],
  modus: ClosureImportMode = "on",
): string {
  if (!entries.length) return "";
  const zeilen = entries
    .slice(0, CLOSURE_IMPORTS_LINE_CAP)
    .map((entry) => eintragZeile(entry, modus));
  const rest = entries.length - zeilen.length;
  if (rest > 0) zeilen.push(`… und ${rest} weitere`);
  const einleitung =
    modus === "missing-exports"
      ? "Die folgenden Dateien außerhalb der Closure importieren aus Closure-Dateien und werden " +
        "nach der Migration mitgebaut. Diese Importe müssen auflösbar sein; Namen, die die " +
        "Closure-Datei derzeit nicht exportiert, sind im Zuge der Migration dort anzulegen:\n"
      : "Die folgenden Dateien außerhalb der Closure importieren aus Closure-Dateien und werden nach " +
        "der Migration mitgebaut. Diese Importe müssen weiterhin auflösbar bleiben:\n";
  return `${einleitung}${zeilen.join("\n")}\n\n`;
}
