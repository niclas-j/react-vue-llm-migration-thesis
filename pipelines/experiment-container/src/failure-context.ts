/**
 * Kontextdateien des Gesprächsmodus (`harness.failureContextFiles=on`): die Arbeitsbaumdateien, auf
 * die Diagnosen und Stacktraces einer Rückmeldung zeigen und die das Modell sonst nicht sieht, als
 * Ausschnitt um die genannte Stelle; bei Modul-nicht-gefunden einmal je Gespräch die installierten
 * Pakete. Ersetzt, was der Agent per read_file/grep selbst holen würde. Rein deterministisch: gleiche
 * Meldung und gleicher Arbeitsbaum ergeben denselben Block.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256 } from "../../experiment-core/src/index.js";

/** Halbe Fensterbreite um eine genannte Zeile. */
export const CONTEXT_WINDOW_LINES = 40;
/** Bis zu dieser Länge geht eine Datei vollständig in den Block. */
export const CONTEXT_WHOLE_FILE_LINES = 200;
/** Gesamtdeckel der Kontextdateien je Rückmeldung (Zeichen). */
export const CONTEXT_FILES_CHAR_LIMIT = 12_000;

export const CONTEXT_FILES_INTRO =
  "Arbeitsbaumdateien, auf die die Meldungen zeigen (nicht editierbar, nur zur Orientierung; Zeilennummern vorangestellt):";
export const INSTALLED_PACKAGES_INTRO =
  "Im Paket installierte Abhängigkeiten (aus package.json, im Arbeitsbaum auflösbar):";
export const STUBBED_PACKAGES_INTRO =
  "In der Testumgebung werden diese Importe durch Stubs ersetzt (sie lassen sich auflösen, ihre Exporte sind aber Platzhalter ohne echtes Verhalten):";
export const PLACEHOLDER_MODULES_INTRO =
  "Diese Module im Arbeitsbaum sind Platzhalter (sie existieren und lassen sich importieren, ihre Exporte haben aber kein echtes Verhalten):";

export interface FailureReference {
  /** Workspace-relativer POSIX-Pfad. */
  path: string;
  /** 1-basiert; `null`, wenn die Meldung keine Zeile nennt. */
  line: number | null;
  /** Bei Auflösungsfehlern der nicht gefundene Spezifizierer; ohne Zeile wird um ihn zentriert. */
  specifier?: string;
}

const RESOLVE_EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".d.ts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  "/index.ts",
  "/index.tsx",
  "/index.d.ts",
  "/index.js",
  "/index.vue",
];

const FILE_TOKEN = String.raw`(?:[A-Za-z]:)?[\w@.\-+~/\\]*[\w@\-+~]\.(?:d\.ts|[cm]?[jt]sx?|vue)`;
/** `pfad(zeile,spalte): error` (tsc, vue-tsc). */
const TSC_REFERENCE = new RegExp(String.raw`(${FILE_TOKEN})\((\d+),\d+\)`, "g");
/** `pfad:zeile[:spalte]` (Stackframes, „Fehlerort:", Vite-Rahmen). */
const LINE_REFERENCE = new RegExp(String.raw`(${FILE_TOKEN}):(\d+)(?::\d+)?`, "g");
/** Vite/Vitest: `Failed to resolve import "x" from "pfad"`. */
const RESOLVE_FAILURE = /Failed to resolve import ["']([^"']+)["'] from ["']([^"']+)["']/g;
/** tsc: `typeof import("/abs/pfad/ohne/endung")`. */
const TYPEOF_IMPORT = /import\(["']([^"']+)["']\)/g;

/** Meldet eine Diagnose ein nicht auflösbares Modul? Dann hilft die Paketliste. */
export const MODULE_NOT_FOUND =
  /\bTS2307\b|Failed to resolve import|Cannot find module|Could not resolve ["']|Module not found/;

function insideWorkspace(workspace: string, absolute: string): string | null {
  const relative = path.relative(workspace, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

function isFile(absolute: string): boolean {
  try {
    return fs.statSync(absolute).isFile();
  } catch {
    return false;
  }
}

/** Pfad aus einer Meldung auf eine existierende Datei im Arbeitsbaum abbilden. Relative Pfade gelten
 *  ab Paketwurzel (tsc, Vitest) bzw. Arbeitsbaumwurzel; absolute nur innerhalb des Arbeitsbaums. */
export function resolveReferencePath(
  workspace: string,
  packageRoot: string,
  raw: string,
  tryExtensions = false,
): string | null {
  const cleaned = raw.replace(/\\/g, "/").replace(/^file:\/\//, "");
  const bases = path.isAbsolute(cleaned)
    ? [cleaned]
    : [path.join(workspace, packageRoot, cleaned), path.join(workspace, cleaned)];
  for (const base of bases) {
    for (const extension of tryExtensions ? RESOLVE_EXTENSIONS : [""]) {
      const candidate = path.resolve(`${base}${extension}`);
      const relative = insideWorkspace(workspace, candidate);
      if (relative !== null && isFile(candidate)) return relative;
    }
  }
  return null;
}

/** Alle Dateistellen einer Meldung in Reihenfolge des ersten Auftretens; je Pfad und Zeile einmal. */
export function extractFailureReferences(
  text: string,
  workspace: string,
  packageRoot: string,
): FailureReference[] {
  const found: Array<FailureReference & { index: number }> = [];
  const add = (
    index: number,
    raw: string,
    line: number | null,
    extensions = false,
    spec?: string,
  ) => {
    const resolved = resolveReferencePath(workspace, packageRoot, raw, extensions);
    if (resolved === null) return;
    found.push({ index, path: resolved, line, ...(spec === undefined ? {} : { specifier: spec }) });
  };
  for (const match of text.matchAll(TSC_REFERENCE)) {
    add(match.index!, match[1], Number(match[2]));
  }
  for (const match of text.matchAll(LINE_REFERENCE)) {
    add(match.index!, match[1], Number(match[2]));
  }
  for (const match of text.matchAll(RESOLVE_FAILURE)) {
    add(match.index!, match[2], null, false, match[1]);
  }
  for (const match of text.matchAll(TYPEOF_IMPORT)) {
    if (!path.isAbsolute(match[1]) && !match[1].startsWith(".")) continue;
    add(match.index!, match[1], null, true);
  }
  found.sort((left, right) => left.index - right.index);
  const seen = new Set<string>();
  const references: FailureReference[] = [];
  for (const { index: _index, ...reference } of found) {
    const key = `${reference.path}:${reference.line ?? ""}:${reference.specifier ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    references.push(reference);
  }
  return references;
}

type LineRange = [number, number];

/** Je Datei der im Gespräch gezeigte Stand: Inhaltshash und bereits gezeigte Zeilenbereiche. Ändert
 *  sich der Inhalt, gilt die Datei als ungezeigt. */
export class FailureContextState {
  private readonly shown = new Map<string, { hash: string; ranges: LineRange[] }>();
  packageListShown = false;

  covered(file: string, hash: string, range: LineRange): boolean {
    const entry = this.shown.get(file);
    if (!entry || entry.hash !== hash) return false;
    return entry.ranges.some(([from, to]) => from <= range[0] && range[1] <= to);
  }

  mark(file: string, hash: string, range: LineRange): void {
    const entry = this.shown.get(file);
    if (!entry || entry.hash !== hash) this.shown.set(file, { hash, ranges: [range] });
    else entry.ranges.push(range);
  }
}

function windowsFor(
  references: readonly FailureReference[],
  lines: readonly string[],
): LineRange[] {
  const total = lines.length;
  if (total <= CONTEXT_WHOLE_FILE_LINES) return [[1, Math.max(total, 1)]];
  const windows = references.map((reference): LineRange => {
    let center = reference.line;
    if (center === null && reference.specifier !== undefined) {
      const hit = lines.findIndex(
        (line) =>
          line.includes(`"${reference.specifier}"`) || line.includes(`'${reference.specifier}'`),
      );
      center = hit >= 0 ? hit + 1 : null;
    }
    if (center === null) return [1, Math.min(total, 2 * CONTEXT_WINDOW_LINES + 1)];
    const clamped = Math.min(Math.max(center, 1), total);
    return [
      Math.max(1, clamped - CONTEXT_WINDOW_LINES),
      Math.min(total, clamped + CONTEXT_WINDOW_LINES),
    ];
  });
  windows.sort((left, right) => left[0] - right[0]);
  const merged: LineRange[] = [];
  for (const window of windows) {
    const last = merged.at(-1);
    if (last && window[0] <= last[1] + 1) last[1] = Math.max(last[1], window[1]);
    else merged.push([...window]);
  }
  return merged;
}

function renderExcerpt(file: string, lines: readonly string[], range: LineRange): string {
  const width = String(range[1]).length;
  const body = lines
    .slice(range[0] - 1, range[1])
    .map((line, offset) => `${String(range[0] + offset).padStart(width)}| ${line}`)
    .join("\n");
  const scope =
    range[0] === 1 && range[1] >= lines.length
      ? `vollständig, ${lines.length} Zeilen`
      : `Zeilen ${range[0]}–${range[1]} von ${lines.length}`;
  return `### ${file} (${scope})\n\`\`\`\n${body}\n\`\`\``;
}

export interface FailureContextBlock {
  text: string;
  files: Array<{ path: string; from: number; to: number }>;
  omitted: string[];
  packageList: boolean;
}

/**
 * Block der Kontextdateien einer Rückmeldung. `excluded` sind Dateien, die das Modell bereits
 * sieht oder nie sehen darf (Lösungs- und Testdateien); `node_modules` bleibt stets außen vor.
 * Reihenfolge = erstes Auftreten in der Meldung; was den Deckel sprengen würde, entfällt und wird
 * namentlich genannt, bleibt aber für spätere Rückmeldungen ungezeigt.
 */
export function failureContextBlock(options: {
  text: string;
  workspace: string;
  packageRoot: string;
  excluded: ReadonlySet<string>;
  state: FailureContextState;
  charLimit?: number;
}): FailureContextBlock {
  const limit = options.charLimit ?? CONTEXT_FILES_CHAR_LIMIT;
  const references = extractFailureReferences(
    options.text,
    options.workspace,
    options.packageRoot,
  ).filter(
    (reference) =>
      !options.excluded.has(reference.path) && !/(?:^|\/)node_modules\//.test(reference.path),
  );
  const byFile = new Map<string, FailureReference[]>();
  for (const reference of references) {
    byFile.set(reference.path, [...(byFile.get(reference.path) ?? []), reference]);
  }
  const blocks: string[] = [];
  const files: FailureContextBlock["files"] = [];
  const omitted: string[] = [];
  let remaining = limit;
  for (const [file, fileReferences] of byFile) {
    const content = fs.readFileSync(path.join(options.workspace, file), "utf8");
    const hash = sha256(content);
    const lines = content.replace(/\n$/, "").split("\n");
    for (const range of windowsFor(fileReferences, lines)) {
      if (options.state.covered(file, hash, range)) continue;
      const block = renderExcerpt(file, lines, range);
      if (block.length + 2 > remaining) {
        if (!omitted.includes(file)) omitted.push(file);
        continue;
      }
      remaining -= block.length + 2;
      blocks.push(block);
      files.push({ path: file, from: range[0], to: range[1] });
      options.state.mark(file, hash, range);
    }
  }
  const parts: string[] = [];
  if (blocks.length) parts.push(`${CONTEXT_FILES_INTRO}\n\n${blocks.join("\n\n")}`);
  if (omitted.length) {
    parts.push(`Wegen des Umfangs hier nicht gezeigt: ${omitted.join(", ")}`);
  }
  let packageList = false;
  if (!options.state.packageListShown && MODULE_NOT_FOUND.test(options.text)) {
    const installed = installedPackages(options.workspace, options.packageRoot);
    options.state.packageListShown = true;
    packageList = true;
    parts.push(renderInstalledPackagesList(installed));
  }
  return {
    text: parts.length ? `${parts.join("\n\n")}\n\n` : "",
    files,
    omitted,
    packageList,
  };
}

export function renderInstalledPackagesList(
  installed: ReadonlyArray<{ name: string; version: string }>,
): string {
  return `${INSTALLED_PACKAGES_INTRO}\n${
    installed.length
      ? installed.map((entry) => `- ${entry.name} ${entry.version}`).join("\n")
      : "(keine)"
  }`;
}

/** Block of `{{INSTALLED_PACKAGES_BLOCK}}` in the initial prompt (`installedPackages=prompt`);
 *  empty without a resolvable package. `environmentStubs=prompt` appends a paragraph per non-empty
 *  stub list; with both lists empty the block is the one without the switch. */
export function renderInstalledPackagesBlock(
  installed: ReadonlyArray<{ name: string; version: string }>,
  environmentStubs?: { packages: readonly string[]; modules: readonly string[] },
): string {
  const stubs = [
    ...(environmentStubs?.packages.length
      ? [`${STUBBED_PACKAGES_INTRO} ${environmentStubs.packages.join(", ")}`]
      : []),
    ...(environmentStubs?.modules.length
      ? [`${PLACEHOLDER_MODULES_INTRO} ${environmentStubs.modules.join(", ")}`]
      : []),
  ];
  return installed.length || stubs.length
    ? `${[renderInstalledPackagesList(installed), ...stubs].join("\n\n")}\n\n`
    : "";
}

/** dependencies/devDependencies der package.json im Paketroot, die vom Paketroot aus in einem
 *  node_modules des Arbeitsbaums auflösbar sind; alphabetisch, mit installierter Version. */
export function installedPackages(
  workspace: string,
  packageRoot: string,
): Array<{ name: string; version: string }> {
  const root = path.join(workspace, packageRoot);
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const field of ["dependencies", "devDependencies"]) {
    const entries = manifest[field];
    if (entries && typeof entries === "object") {
      for (const name of Object.keys(entries)) names.add(name);
    }
  }
  const installed: Array<{ name: string; version: string }> = [];
  for (const name of [...names].sort()) {
    let directory = root;
    for (;;) {
      const candidate = path.join(directory, "node_modules", name, "package.json");
      if (fs.existsSync(candidate)) {
        let version = "?";
        try {
          version = String(JSON.parse(fs.readFileSync(candidate, "utf8")).version ?? "?");
        } catch {
          // Unlesbare package.json: Paket ist auflösbar, Version unbekannt.
        }
        installed.push({ name, version });
        break;
      }
      if (path.resolve(directory) === path.resolve(workspace)) break;
      directory = path.dirname(directory);
    }
  }
  return installed;
}
