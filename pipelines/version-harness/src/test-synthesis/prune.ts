/**
 * Test-Level-Pruning der Testsynthese (Prune & Retry).
 *
 * Das Qualitätsgate ist dateigranular: ein einziger roter Test verwirft den kompletten Kandidaten.
 * Da die Generierung im Überschuss läuft, ist das Verwerfen einzelner roter Tests die günstigere
 * Operation. Dieses Modul entfernt die namentlich gemeldeten roten `it`/`test`-Blöcke aus dem
 * Kandidatencode und steuert die Triage-Schleife (Lauf → Pruning → Lauf).
 *
 * Bewusst kein AST-Parser: der Kandidatencode ist beliebiges JS/TS/JSX, ein Parser-Fehlschlag wäre
 * ein zusätzlicher Ausfallpfad. Der Scanner balanciert Klammern string-, template-, regex- und
 * kommentarbewusst; alles, was er nicht eindeutig zuordnen kann, landet in `unmatched` und
 * verhindert das Pruning.
 */
import type { GateRunResult } from "./gate.js";

/** Höchstzahl der Prune-Runden je Kandidat; jede Runde kostet einen Triage-Lauf. */
export const MAX_PRUNE_ROUNDS = 2;

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;
const REGEX_PREFIX = new Set([
  "(",
  ",",
  "=",
  ":",
  "[",
  "!",
  "&",
  "|",
  "?",
  "{",
  "}",
  ";",
  "+",
  "-",
  "*",
  "%",
  "^",
  "~",
  "<",
  ">",
  "\n",
]);

function skipLineComment(code: string, i: number): number {
  const newline = code.indexOf("\n", i);
  return newline < 0 ? code.length : newline;
}

function skipBlockComment(code: string, i: number): number {
  const end = code.indexOf("*/", i + 2);
  return end < 0 ? code.length : end + 2;
}

function skipQuoted(code: string, i: number): number {
  const quote = code[i];
  for (let j = i + 1; j < code.length; j++) {
    const ch = code[j];
    if (ch === "\\") {
      j++;
      continue;
    }
    if (ch === quote) return j + 1;
    if (ch === "\n") return j;
  }
  return code.length;
}

function skipInterpolation(code: string, i: number): number {
  let depth = 0;
  let j = i;
  let previous: string | null = null;
  while (j < code.length) {
    const ch = code[j];
    if (ch === "{") {
      depth++;
      previous = ch;
      j++;
      continue;
    }
    if (ch === "}") {
      depth--;
      j++;
      if (depth === 0) return j;
      previous = ch;
      continue;
    }
    const skipped = skipAtomic(code, j, previous);
    if (skipped > j) {
      previous = code[skipped - 1];
      j = skipped;
      continue;
    }
    if (!/\s/.test(ch)) previous = ch;
    j++;
  }
  return code.length;
}

function skipTemplate(code: string, i: number): number {
  for (let j = i + 1; j < code.length; j++) {
    const ch = code[j];
    if (ch === "\\") {
      j++;
      continue;
    }
    if (ch === "`") return j + 1;
    if (ch === "$" && code[j + 1] === "{") j = skipInterpolation(code, j + 1) - 1;
  }
  return code.length;
}

function skipRegex(code: string, i: number): number {
  let inClass = false;
  for (let j = i + 1; j < code.length; j++) {
    const ch = code[j];
    if (ch === "\\") {
      j++;
      continue;
    }
    if (ch === "\n") return j;
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      let end = j + 1;
      while (end < code.length && IDENT_PART.test(code[end])) end++;
      return end;
    }
  }
  return code.length;
}

/** Überspringt String, Template, Kommentar oder Regex-Literal; sonst unverändert `i`. */
function skipAtomic(code: string, i: number, previous: string | null): number {
  const ch = code[i];
  if (ch === "'" || ch === '"') return skipQuoted(code, i);
  if (ch === "`") return skipTemplate(code, i);
  if (ch === "/" && code[i + 1] === "/") return skipLineComment(code, i);
  if (ch === "/" && code[i + 1] === "*") return skipBlockComment(code, i);
  // JSX: `</tag>` und `/>` sind keine Regex-Literale; als Regex gelesen verschluckten sie den Rest
  // der Zeile samt schließender Klammern und verschöben so die Blockgrenze.
  if (ch === "/" && (previous === "<" || code[i + 1] === ">")) return i;
  if (ch === "/" && (previous === null || REGEX_PREFIX.has(previous))) return skipRegex(code, i);
  return i;
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v" };

/** Liest das erste Argument als String-Literal; Template mit Interpolation liefert `null`. */
function readStringArgument(code: string, i: number): string | null {
  let j = i;
  while (j < code.length) {
    if (/\s/.test(code[j])) {
      j++;
      continue;
    }
    if (code[j] === "/" && code[j + 1] === "/") {
      j = skipLineComment(code, j);
      continue;
    }
    if (code[j] === "/" && code[j + 1] === "*") {
      j = skipBlockComment(code, j);
      continue;
    }
    break;
  }
  const quote = code[j];
  if (quote !== "'" && quote !== '"' && quote !== "`") return null;
  let value = "";
  for (let k = j + 1; k < code.length; k++) {
    const ch = code[k];
    if (ch === "\\") {
      const next = code[k + 1];
      value += ESCAPES[next] ?? next ?? "";
      k++;
      continue;
    }
    if (ch === quote) return value;
    if (quote === "`" && ch === "$" && code[k + 1] === "{") return null;
    if (quote !== "`" && ch === "\n") return null;
    value += ch;
  }
  return null;
}

/** Index hinter der zu `code[open]` passenden schließenden Klammer, sonst -1. */
function matchParen(code: string, open: number): number {
  let depth = 0;
  let i = open;
  let previous: string | null = null;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "(") {
      depth++;
      previous = ch;
      i++;
      continue;
    }
    if (ch === ")") {
      depth--;
      i++;
      if (depth === 0) return i;
      previous = ch;
      continue;
    }
    const skipped = skipAtomic(code, i, previous);
    if (skipped > i) {
      previous = code[skipped - 1];
      i = skipped;
      continue;
    }
    if (!/\s/.test(ch)) previous = ch;
    i++;
  }
  return -1;
}

interface TestCall {
  start: number;
  end: number;
  title: string | null;
}

/** Alle `it(`/`test(`-Aufrufe mit direktem String-Literal als erstem Argument. */
function collectTestCalls(code: string): TestCall[] {
  const calls: TestCall[] = [];
  let i = 0;
  let previous: string | null = null;
  while (i < code.length) {
    const ch = code[i];
    const skipped = skipAtomic(code, i, previous);
    if (skipped > i) {
      previous = code[skipped - 1];
      i = skipped;
      continue;
    }
    if (IDENT_START.test(ch)) {
      let j = i;
      while (j < code.length && IDENT_PART.test(code[j])) j++;
      const name = code.slice(i, j);
      if ((name === "it" || name === "test") && previous !== ".") {
        let k = j;
        while (k < code.length && /\s/.test(code[k])) k++;
        if (code[k] === "(") {
          const end = matchParen(code, k);
          if (end > 0) calls.push({ start: i, end, title: readStringArgument(code, k + 1) });
        }
      }
      previous = code[j - 1];
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) previous = ch;
    i++;
  }
  return calls;
}

/** Anzahl der im Code enthaltenen `it`/`test`-Blöcke — Vakuitätsprüfung nach dem Pruning. */
export function countTestCases(code: string): number {
  return collectTestCalls(code).length;
}

/** Titel und Quelltext je `it`/`test`-Block; `title` ist `null` bei dynamischem Titel. */
export function listTestCases(code: string): Array<{ title: string | null; text: string }> {
  return collectTestCalls(code).map((call) => ({
    title: call.title,
    text: code.slice(call.start, call.end),
  }));
}

/** Blockgrenze inklusive führender Einrückung, abschließendem Semikolon und Zeilenende. */
function blockRange(code: string, call: TestCall): { start: number; end: number } {
  let start = call.start;
  while (start > 0 && (code[start - 1] === " " || code[start - 1] === "\t")) start--;
  let end = call.end;
  while (code[end] === " " || code[end] === "\t") end++;
  if (code[end] === ";") end++;
  while (code[end] === " " || code[end] === "\t") end++;
  if (code[end] === "\r") end++;
  if (code[end] === "\n") end++;
  return { start, end };
}

/** Schneidet die übergebenen Blockgrenzen aus dem Code; überlappende Bereiche werden verschmolzen. */
function spliceRanges(code: string, ranges: Array<{ start: number; end: number }>): string {
  if (!ranges.length) return code;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  let result = "";
  let cursor = 0;
  for (const range of merged) {
    result += code.slice(cursor, range.start);
    cursor = range.end;
    // Der entfernte Block hinterlässt sonst eine doppelte Leerzeile am Nahtpunkt.
    if (/\n[ \t]*\n$/.test(result)) {
      const rest = code.slice(cursor);
      const blank = rest.match(/^(?:[ \t]*\r?\n)+/);
      if (blank) cursor += blank[0].length;
    }
  }
  return result + code.slice(cursor);
}

export interface TrimResult {
  code: string;
  /** Tests vor dem Zuschnitt. */
  before: number;
  /** Tests nach dem Zuschnitt. */
  after: number;
  /** Titel der entfernten Blöcke; `null` bei dynamisch zusammengesetztem Titel. */
  removedTitles: Array<string | null>;
}

/**
 * T2-Zuschnitt: behält die ersten `limit` `it`/`test`-Blöcke in Dateireihenfolge und entfernt die
 * überzähligen. Deterministisch und ohne Bezug auf Laufergebnisse — der Kopfkommentar und alles
 * vor dem ersten überzähligen Block bleiben unangetastet.
 */
export function trimToTestBudget(code: string, limit: number): TrimResult {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`T2-Bedarf muss ganzzahlig >=1 sein, war ${limit}`);
  }
  const calls = collectTestCalls(code);
  if (calls.length <= limit) {
    return { code, before: calls.length, after: calls.length, removedTitles: [] };
  }
  const surplus = calls.slice(limit);
  return {
    code: spliceRanges(
      code,
      surplus.map((call) => blockRange(code, call)),
    ),
    before: calls.length,
    after: limit,
    removedTitles: surplus.map((call) => call.title),
  };
}

export interface PruneResult {
  code: string;
  removed: string[];
  unmatched: string[];
}

/**
 * Entfernt die `it`/`test`-Blöcke, deren Titel exakt einem der übergebenen Titel entspricht.
 * Nicht auffindbare Titel (etwa aus `it.each` oder dynamisch zusammengesetzten Titeln) bleiben
 * in `unmatched`; der Aufrufer verwirft den Kandidaten dann, statt halb zu prunen.
 */
export function pruneFailingTests(code: string, titles: string[]): PruneResult {
  const wanted = [...new Set(titles)];
  const calls = collectTestCalls(code);
  const removed: string[] = [];
  const unmatched: string[] = [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const title of wanted) {
    const hits = calls.filter((call) => call.title === title);
    if (!hits.length) {
      unmatched.push(title);
      continue;
    }
    removed.push(title);
    for (const hit of hits) ranges.push(blockRange(code, hit));
  }
  if (!ranges.length) return { code, removed, unmatched };
  return { code: spliceRanges(code, ranges), removed, unmatched };
}

export interface PruningRound {
  removedTitles: string[];
  unmatchedTitles: string[];
  remainingTests: number;
}

export interface TriageOutcome {
  code: string;
  runs: GateRunResult[];
  rounds: PruningRound[];
  green: boolean;
  reason: string | null;
}

function isGreen(run: GateRunResult): boolean {
  return run.ok && run.numFailed === 0 && run.numTests > 0;
}

/**
 * Triage-Schleife: ein Kandidatenlauf, danach je Runde Pruning der roten Titel und ein erneuter
 * Lauf. `execute` erhält den jeweils aktuellen Code und führt ausschließlich die Kandidatendatei aus.
 */
export function runTriageWithPruning(options: {
  code: string;
  execute: (code: string) => GateRunResult;
  maxRounds?: number;
}): TriageOutcome {
  const maxRounds = options.maxRounds ?? MAX_PRUNE_ROUNDS;
  const runs: GateRunResult[] = [];
  const rounds: PruningRound[] = [];
  let code = options.code;
  let run = options.execute(code);
  runs.push(run);
  for (let round = 1; !isGreen(run); round++) {
    if (run.execError) {
      return {
        code,
        runs,
        rounds,
        green: false,
        reason: `Triage-Lauf ${runs.length}: ${run.execErrorKind ?? "Ausführungsfehler"}`,
      };
    }
    if (run.numTests === 0) {
      return {
        code,
        runs,
        rounds,
        green: false,
        reason: `Triage-Lauf ${runs.length}: Kandidatendatei führt keine Tests aus (vakuos)`,
      };
    }
    if (round > maxRounds) {
      return {
        code,
        runs,
        rounds,
        green: false,
        reason: `Kandidat nach ${maxRounds} Prune-Runden weiterhin rot (${run.numFailed} rote Tests)`,
      };
    }
    if (!run.failedTitles.length) {
      return {
        code,
        runs,
        rounds,
        green: false,
        reason: `Triage-Lauf ${runs.length}: rot ohne meldbare Testtitel`,
      };
    }
    const pruned = pruneFailingTests(code, run.failedTitles);
    if (pruned.unmatched.length) {
      rounds.push({
        removedTitles: [],
        unmatchedTitles: pruned.unmatched,
        remainingTests: countTestCases(code),
      });
      return {
        code,
        runs,
        rounds,
        green: false,
        reason: `Rote Tests nicht eindeutig entfernbar: ${pruned.unmatched.join(", ")}`,
      };
    }
    const remainingTests = countTestCases(pruned.code);
    rounds.push({
      removedTitles: pruned.removed,
      unmatchedTitles: [],
      remainingTests,
    });
    code = pruned.code;
    if (remainingTests === 0) {
      return {
        code,
        runs,
        rounds,
        green: false,
        reason: "Kandidat nach dem Pruning ohne verbleibende Tests",
      };
    }
    run = options.execute(code);
    runs.push(run);
  }
  return { code, runs, rounds, green: true, reason: null };
}
