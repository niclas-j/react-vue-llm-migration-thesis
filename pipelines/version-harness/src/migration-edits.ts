import * as fs from "node:fs";
import { resolveInside } from "../../experiment-core/src/fs.js";
import { writeFilesTransactionally } from "../../experiment-core/src/model-output.js";

export interface SearchReplaceEdit {
  path: string;
  search: string;
  replacement: string;
}

export interface ValidatedSearchReplaceEdits {
  accepted: SearchReplaceEdit[];
  unexpected: string[];
}

/** Maschinenlesbare Klasse eines nicht anwendbaren Edits; jede Fehlermeldung trägt genau eine. */
export const EDIT_FEHLER_KLASSEN = [
  "marker-unvollstaendig",
  "marker-verschachtelt",
  "kein-edit",
  "search-leer",
  "search-wirkungslos",
  "search-nicht-gefunden",
  "search-mehrdeutig",
  "datei-fehlt",
  "fallback-verboten",
  "edit-und-datei",
] as const;
export type EditFehlerKlasse = (typeof EDIT_FEHLER_KLASSEN)[number];

/** Wo der Edit gescheitert ist: beim Parsen, bei der Closure-Prüfung oder beim Anwenden. */
export type EditFehlerStage = "parse" | "validate" | "apply";

export interface EditFehlerDetails {
  datei?: string;
  /** Nur bei `search-nicht-gefunden` unter exakter Suche: rein diagnostisch, es wird nichts
   *  angewendet. */
  tolerantHaetteGetroffen?: boolean;
  /** SEARCH text of the failing block. Feedback only (`editErrorFeedback=detailed`): never part of
   *  the round protocol, see `editFehlerProtokoll`. */
  searchText?: string;
  /** Number of matches of an ambiguous SEARCH block. Feedback only. */
  matchCount?: number;
  /** Files the edits addressed when no single block is at fault (`search-wirkungslos`).
   *  Feedback only. */
  files?: string[];
}

/** Form, in der eine gescheiterte Runde im Rundenprotokoll landet. */
export interface EditFehlerProtokoll extends Pick<
  EditFehlerDetails,
  "datei" | "tolerantHaetteGetroffen"
> {
  klasse: EditFehlerKlasse;
  stage: EditFehlerStage;
}

export class MigrationEditError extends Error {
  constructor(
    message: string,
    readonly klasse: EditFehlerKlasse,
    readonly details: EditFehlerDetails = {},
  ) {
    super(message);
    this.name = "MigrationEditError";
  }
}

export function editFehlerProtokoll(
  error: MigrationEditError,
  stage: EditFehlerStage,
): EditFehlerProtokoll {
  return {
    klasse: error.klasse,
    stage,
    ...(error.details.datei === undefined ? {} : { datei: error.details.datei }),
    ...(error.details.tolerantHaetteGetroffen === undefined
      ? {}
      : { tolerantHaetteGetroffen: error.details.tolerantHaetteGetroffen }),
  };
}

/** Experimentfaktor: exakte Suche (Altverhalten) oder gestufte, whitespace-tolerante Suche. */
export const EDIT_MATCHINGS = ["exact", "tolerant"] as const;
export type EditMatching = (typeof EDIT_MATCHINGS)[number];
export const DEFAULT_EDIT_MATCHING: EditMatching = "exact";

/** 0 = exakt, 1 = Zeilen rechts getrimmt, 2 = einrückungsfrei. */
export type EditMatchStufe = 0 | 1 | 2;

export interface EditMatchEintrag {
  datei: string;
  matchStufe: EditMatchStufe;
}

export interface SearchReplaceApplication {
  /** Berührte Dateien in der Reihenfolge ihres ersten Edits. */
  files: string[];
  angewendeteBloecke: number;
  matchStufen: EditMatchEintrag[];
}

const EDIT_BLOCK =
  /^\/\/ === EDIT: ([^\r\n]+) ===[ \t]*\r?\n<<<<<<< SEARCH[ \t]*\r?\n([\s\S]*?)\r?\n=======[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??>>>>>>> REPLACE[ \t]*(?=\r?\n|$)/gm;

const NESTED_MARKER = /^(?:<<<<<<< SEARCH|=======|>>>>>>> REPLACE|\/\/ === EDIT:)/m;

const EDIT_KOPFZEILE = /^\/\/ === EDIT: [^\r\n]+ ===[ \t]*$/;
const FENCE_MIT_SPRACHE = /^`{3,}[^\s`]*[ \t]*$/;
const FENCE_LEER = /^`{3,}[ \t]*$/;
const REPLACE_MARKER = /^>>>>>>> REPLACE[ \t]*$/;
const SEARCH_MARKER = /^<<<<<<< SEARCH[ \t]*$/;

/**
 * Entfernt Markdown-Fences, die manche Modelle um den Editblock legen: eine Fence direkt nach der
 * Kopfzeile und eine Schluss-Fence direkt nach `>>>>>>> REPLACE`. Nur an diesen beiden Positionen,
 * damit Fences innerhalb von SEARCH/REPLACE-Text (legitimer Dateiinhalt) unberührt bleiben.
 */
export function stripEditFences(output: string): { text: string; entfernt: number } {
  const ohneCr = (zeile: string): string => (zeile.endsWith("\r") ? zeile.slice(0, -1) : zeile);
  const behalten: string[] = [];
  let entfernt = 0;
  for (const zeile of output.split("\n")) {
    const kern = ohneCr(zeile);
    const vorherige = behalten.at(-1);
    const vorher = vorherige === undefined ? "" : ohneCr(vorherige);
    if (
      (EDIT_KOPFZEILE.test(vorher) && FENCE_MIT_SPRACHE.test(kern)) ||
      (REPLACE_MARKER.test(vorher) && FENCE_LEER.test(kern))
    ) {
      entfernt += 1;
      continue;
    }
    behalten.push(zeile);
  }
  return { text: entfernt === 0 ? output : behalten.join("\n"), entfernt };
}

export function ergaenzeFolgekopfzeilen(output: string): { text: string; ergaenzt: number } {
  const ohneCr = (zeile: string): string => (zeile.endsWith("\r") ? zeile.slice(0, -1) : zeile);
  const zeilen: string[] = [];
  let kopfzeile: string | null = null;
  let letzteInhaltszeile = "";
  let ergaenzt = 0;
  for (const zeile of output.split("\n")) {
    const kern = ohneCr(zeile);
    if (EDIT_KOPFZEILE.test(kern)) kopfzeile = zeile;
    if (SEARCH_MARKER.test(kern) && REPLACE_MARKER.test(letzteInhaltszeile) && kopfzeile !== null) {
      zeilen.push(kopfzeile);
      ergaenzt += 1;
    }
    zeilen.push(zeile);
    if (kern.trim() !== "") letzteInhaltszeile = kern;
  }
  return { text: ergaenzt === 0 ? output : zeilen.join("\n"), ergaenzt };
}

/** Kopfzeile, die hinter Text in derselben Zeile steht (`…check.// === EDIT: a.ts ===`), gefolgt
 *  von `<<<<<<< SEARCH` (optional nach einer Fence-Zeile). Nur diese Form wird getrennt: Ohne den
 *  SEARCH-Marker in der Folgezeile ist es kein Editblock, und innerhalb eines Blocks wäre der
 *  Marker ohnehin ein verschachtelter Marker. */
const EINGEBETTETER_EDIT_KOPF =
  /^([^\r\n]*?\S)[ \t]*(\/\/ === EDIT: [^\r\n]+ ===[ \t]*)(?=\r?\n(?:`{3,}[^\s`]*[ \t]*\r?\n)?<<<<<<< SEARCH[ \t]*(?:\r?\n|$))/gm;

/** Setzt eingebettete EDIT-Kopfzeilen an den Zeilenanfang, damit der Block geparst wird statt
 *  still zu entfallen. Der FILE-Parser erkennt Köpfe ebenfalls mitten in der Zeile. */
export function trenneEingebetteteEditKoepfe(output: string): { text: string; getrennt: number } {
  let getrennt = 0;
  const text = output.replace(EINGEBETTETER_EDIT_KOPF, (_match, davor: string, kopf: string) => {
    getrennt += 1;
    return `${davor}\n${kopf}`;
  });
  return { text: getrennt === 0 ? output : text, getrennt };
}

const SEARCH_MARKER_LOSE = /^[ \t]*<{7}[ \t]*SEARCH[ \t]*$/;

/** SEARCH-Marker, die zu keinem geparsten Block gehören, je mit der Zeile davor (gekürzt), damit
 *  die Rückmeldung den verworfenen Block benennen kann. Erwartet den Text, den
 *  `parseSearchReplaceEdits` gesehen hat. */
export function ungeparsteSearchMarker(text: string): string[] {
  const { text: ergaenzt } = ergaenzeFolgekopfzeilen(stripEditFences(text).text);
  const belegt = new Set<number>();
  for (const match of ergaenzt.matchAll(EDIT_BLOCK)) {
    const kopfEnde = match.index! + match[0].indexOf("\n") + 1;
    belegt.add(ergaenzt.slice(0, kopfEnde).split("\n").length - 1);
  }
  const zeilen = ergaenzt
    .split("\n")
    .map((zeile) => (zeile.endsWith("\r") ? zeile.slice(0, -1) : zeile));
  const offen: string[] = [];
  for (const [index, zeile] of zeilen.entries()) {
    if (!SEARCH_MARKER_LOSE.test(zeile) || belegt.has(index)) continue;
    const davor = (zeilen[index - 1] ?? "").trim();
    offen.push(davor.length > 120 ? `${davor.slice(0, 117)}...` : davor);
  }
  return offen;
}

/** Liest kompakte, pfadgebundene SEARCH/REPLACE-Blöcke aus einer Modellantwort. */
export function parseSearchReplaceEdits(output: string): SearchReplaceEdit[] {
  const { text } = ergaenzeFolgekopfzeilen(stripEditFences(output).text);
  const edits = [...text.matchAll(EDIT_BLOCK)].map((match) => ({
    path: match[1].trim(),
    search: match[2],
    replacement: match[3] ?? "",
  }));
  // Der non-greedy Block-Regex schneidet verschachtelte Marker mitten heraus; die Reste landeten
  // sonst wörtlich in der Datei und zerstören sie syntaktisch.
  for (const edit of edits) {
    if (NESTED_MARKER.test(edit.search) || NESTED_MARKER.test(edit.replacement)) {
      throw new MigrationEditError(
        `Verschachtelte Edit-Marker in ${edit.path}: SEARCH/REPLACE-Blöcke dürfen keine weiteren Marker enthalten`,
        "marker-verschachtelt",
        { datei: edit.path },
      );
    }
  }
  return edits;
}

export function validateSearchReplaceEdits(
  edits: SearchReplaceEdit[],
  allowedFiles: string[],
): ValidatedSearchReplaceEdits {
  const allowed = new Set(allowedFiles);
  const accepted: SearchReplaceEdit[] = [];
  const unexpected = new Set<string>();
  for (const edit of edits) {
    if (allowed.has(edit.path)) accepted.push(edit);
    else unexpected.add(edit.path);
  }
  return { accepted, unexpected: [...unexpected].sort() };
}

function occurrences(content: string, search: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const index = content.indexOf(search, offset);
    if (index < 0) return count;
    count++;
    offset = index + Math.max(1, search.length);
  }
}

type LineEnding = "\n" | "\r\n";

function detectLineEnding(content: string): LineEnding {
  const firstLf = content.indexOf("\n");
  return firstLf > 0 && content[firstLf - 1] === "\r" ? "\r\n" : "\n";
}

function withFileLineEndings(value: string, eol: LineEnding): string {
  return value.replace(/\r\n|\r|\n/g, eol);
}

/** Einrückungspräfix einer Zeile. */
function indentation(line: string): string {
  return /^[ \t]*/.exec(line)![0];
}

function minIndentation(lines: readonly string[]): number {
  const filled = lines.filter((line) => line.trim());
  if (!filled.length) return 0;
  return Math.min(...filled.map((line) => indentation(line).length));
}

function matchPositions(
  lines: readonly string[],
  searchLines: readonly string[],
  normalize: (line: string) => string,
): number[] {
  const positions: number[] = [];
  for (let start = 0; start + searchLines.length <= lines.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < searchLines.length; offset += 1) {
      if (normalize(lines[start + offset]!) !== normalize(searchLines[offset]!)) {
        matches = false;
        break;
      }
    }
    if (matches) positions.push(start);
  }
  return positions;
}

type ToleranterBefund =
  | { art: "ersetzt"; stufe: EditMatchStufe; inhalt: string }
  | { art: "mehrdeutig"; stufe: EditMatchStufe; treffer: number }
  | { art: "kein-treffer" };

const TOLERANTE_STUFEN: ReadonlyArray<[EditMatchStufe, (line: string) => string]> = [
  [1, (line) => line.trimEnd()],
  [2, (line) => line.trim()],
];

/**
 * Gestufte Suche nach dem Vorbild der Agentenwerkzeuge (`pipelines/agent-poc/src/tools.ts`): erst
 * zeilenweise rechts getrimmt, dann einrückungsfrei. Sie greift nur, wenn die exakte Suche keinen
 * Treffer hat; jede Stufe verlangt genau einen Treffer. Auf Stufe 2 übernimmt der Ersatztext die
 * Einrückung der getroffenen ersten Zeile, abzüglich seines eigenen Mindest-Indents.
 */
function tolerantMatch(
  content: string,
  search: string,
  replacement: string,
  eol: LineEnding,
): ToleranterBefund {
  const lines = content.split(eol);
  const searchLines = search.split(eol);
  const replacementLines = replacement.split(eol);
  for (const [stufe, normalize] of TOLERANTE_STUFEN) {
    const positions = matchPositions(lines, searchLines, normalize);
    if (positions.length > 1) return { art: "mehrdeutig", stufe, treffer: positions.length };
    if (positions.length !== 1) continue;
    const start = positions[0]!;
    let replaced = replacementLines;
    if (stufe === 2) {
      const prefix = indentation(lines[start]!);
      const strip = minIndentation(replacementLines);
      replaced = replacementLines.map((line) => (line.trim() ? prefix + line.slice(strip) : line));
    }
    return {
      art: "ersetzt",
      stufe,
      inhalt: [
        ...lines.slice(0, start),
        ...replaced,
        ...lines.slice(start + searchLines.length),
      ].join(eol),
    };
  }
  return { art: "kein-treffer" };
}

/**
 * Wendet alle Edits zunächst im Speicher und anschließend dateiübergreifend atomar an. Jeder
 * SEARCH-Block muss im aktuellen Zwischenstand exakt einmal vorkommen; unter
 * `editMatching=tolerant` darf die gestufte Suche einspringen, wenn er exakt nicht vorkommt.
 */
export function applySearchReplaceEditsReported(
  treeDir: string,
  edits: SearchReplaceEdit[],
  options: { editMatching?: EditMatching } = {},
): SearchReplaceApplication {
  const editMatching = options.editMatching ?? DEFAULT_EDIT_MATCHING;
  if (edits.length === 0) {
    throw new MigrationEditError("Kein SEARCH/REPLACE-Edit erhalten", "kein-edit");
  }
  const contents = new Map<string, string>();
  const originalEols = new Map<string, LineEnding>();
  const order: string[] = [];
  const matchStufen: EditMatchEintrag[] = [];
  for (const edit of edits) {
    if (!edit.search) {
      throw new MigrationEditError(`Leerer SEARCH-Block: ${edit.path}`, "search-leer", {
        datei: edit.path,
      });
    }
    const absolute = resolveInside(treeDir, edit.path, "Unsicherer Edit-Zielpfad");
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink()) {
      throw new MigrationEditError(`Edit-Zieldatei fehlt: ${edit.path}`, "datei-fehlt", {
        datei: edit.path,
      });
    }
    let content = contents.get(edit.path);
    let eol = originalEols.get(edit.path);
    if (content === undefined) {
      content = fs.readFileSync(absolute, "utf8");
      eol = detectLineEnding(content);
    }
    const search = withFileLineEndings(edit.search, eol!);
    const replacement = withFileLineEndings(edit.replacement, eol!);
    /** Ein wirkungsloser Edit wird übersprungen, statt die restliche Antwort zu verwerfen — und
     *  gilt nicht als berührte Datei. */
    if (search === replacement) continue;
    const count = occurrences(content, search);
    if (count > 1) {
      throw new MigrationEditError(
        `SEARCH-Block ist nicht eindeutig (${count} Treffer): ${edit.path}`,
        "search-mehrdeutig",
        { datei: edit.path, searchText: edit.search, matchCount: count },
      );
    }
    let updated: string;
    let matchStufe: EditMatchStufe = 0;
    if (count === 1) {
      updated = content.replace(search, () => replacement);
    } else if (editMatching === "exact") {
      // Rein diagnostisch: was eine tolerante Suche getroffen hätte, wird nicht angewendet.
      throw new MigrationEditError(
        `SEARCH-Block nicht gefunden: ${edit.path}`,
        "search-nicht-gefunden",
        {
          datei: edit.path,
          tolerantHaetteGetroffen:
            tolerantMatch(content, search, replacement, eol!).art === "ersetzt",
          searchText: edit.search,
        },
      );
    } else {
      const befund = tolerantMatch(content, search, replacement, eol!);
      if (befund.art === "mehrdeutig") {
        throw new MigrationEditError(
          `SEARCH-Block ist nicht eindeutig (${befund.treffer} Treffer, ` +
            `Stufe ${befund.stufe}): ${edit.path}`,
          "search-mehrdeutig",
          { datei: edit.path, searchText: edit.search, matchCount: befund.treffer },
        );
      }
      if (befund.art === "kein-treffer") {
        throw new MigrationEditError(
          `SEARCH-Block nicht gefunden: ${edit.path}`,
          "search-nicht-gefunden",
          { datei: edit.path, tolerantHaetteGetroffen: false, searchText: edit.search },
        );
      }
      updated = befund.inhalt;
      matchStufe = befund.stufe;
    }
    if (!contents.has(edit.path)) {
      originalEols.set(edit.path, eol!);
      order.push(edit.path);
    }
    contents.set(edit.path, updated);
    matchStufen.push({ datei: edit.path, matchStufe });
  }
  if (order.length === 0) {
    throw new MigrationEditError(
      "Nur wirkungslose SEARCH/REPLACE-Edits erhalten",
      "search-wirkungslos",
      { files: [...new Set(edits.map((edit) => edit.path))] },
    );
  }
  writeFilesTransactionally(treeDir, contents);
  return { files: order, angewendeteBloecke: matchStufen.length, matchStufen };
}

/** Altsignatur: nur die berührten Dateien, exakte Suche. */
export function applySearchReplaceEdits(treeDir: string, edits: SearchReplaceEdit[]): string[] {
  return applySearchReplaceEditsReported(treeDir, edits).files;
}
