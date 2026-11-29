/**
 * Geteilte I/O- und String-Utilities für beide Harness-Phasen (Portierung, Migration).
 * Reine Helfer ohne Bündel-/Phasen-Wissen.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256Bytes } from "./fs.js";

export interface FileEntry {
  rel: string;
  content: string;
}

/** Verzeichnis rekursiv einlesen; rel = pfad relativ zu `dir`. */
export function readAll(dir: string): FileEntry[] {
  const out: FileEntry[] = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) walk(fp);
      else out.push({ rel: path.relative(dir, fp), content: fs.readFileSync(fp, "utf8") });
    }
  };
  walk(dir);
  // Stabile Reihenfolge: readdirSync liefert Verzeichnisreihenfolge, die sich zwischen Original und
  // Kopie eines Bündels unterscheidet — die Task-Kompilierung muss aber byteidentisch bleiben.
  return out.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
}

/** Ganze Fence-Zeile, mit oder ohne Sprachkennung. */
const FENCE_ZEILE = /^[ \t]*```[\w.-]*[ \t]*\r?$/;

export function stripFences(text: string): string {
  // Fences zaehlen nur als ganze Zeile: ein Fence in einem Doku-Kommentar (` * ```ts`) traegt ein
  // Praefix und darf den Block nicht schliessen — sonst landet nur das JSDoc-Beispiel in der Datei.
  // Der Inhalt reicht vom optionalen oeffnenden Fence bis zum ersten weiteren Fence; was danach
  // kommt (schliessender Fence, Prosa, der oeffnende Fence der naechsten Datei, wenn das Modell
  // ihn vor die FILE-Zeile setzt), gehoert nicht zur Datei.
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i += 1;
  if (i < lines.length && FENCE_ZEILE.test(lines[i])) i += 1;
  const body: string[] = [];
  for (; i < lines.length && !FENCE_ZEILE.test(lines[i]); i += 1) body.push(lines[i]);
  return body.join("\n").trim();
}

/** True when the text contains a whole-line code fence, i.e. at least one fenced code block. */
export function containsFencedBlock(text: string): boolean {
  return text.split("\n").some((line) => FENCE_ZEILE.test(line));
}

/** Pro-Lauf erzeugte Bookkeeping-Dateien, die nie über eine Phasengrenze mitkopiert werden
 *  (eine Quelle für seal.ts EXCLUDE und migration/run.ts SKIP_COPY, sonst driften die Listen). */
export const RUN_ARTIFACTS = [".vitest-report.json", "run-result.json", "run-log.txt"];

/** Multi-File-Antwort parsen: `// === FILE: <pfad> ===` + folgender (ggf. gefencter) Block. */
export function parseFiles(text: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /\/\/\s*===\s*FILE:\s*(.+?)\s*===\s*\r?\n([\s\S]*?)(?=\/\/\s*===\s*FILE:|$)/g;
  const fenceLine = /^```[\w.-]*\s*$/;
  for (const m of text.matchAll(re)) {
    const p = m[1]
      .trim()
      .replace(/^['"`]|['"`]$/g, "")
      .replace(/^\.\//, "");
    // Markierung steht selbst im Fence (Modell öffnet den Codeblock vor der FILE-Zeile): dann endet
    // der Inhalt am ersten schließenden Fence, sonst würde "```\n\n```tsx" als leerer Block gelesen.
    const previousLine = text.slice(0, m.index).trimEnd().split("\n").pop() ?? "";
    const firstLine = m[2].trimStart().split("\n")[0] ?? "";
    if (fenceLine.test(previousLine.trim()) && !fenceLine.test(firstLine.trim())) {
      const close = m[2].match(/^```\s*$/m);
      map.set(p, (close ? m[2].slice(0, close.index) : m[2]).trim() + "\n");
      continue;
    }
    map.set(p, stripFences(m[2]).trim() + "\n");
  }
  return map;
}

export function normalizeForHash(s: string): string {
  return (
    s
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+$/gm, "")
      .trimEnd() + "\n"
  );
}
export function sha256(s: string): string {
  return sha256Bytes(normalizeForHash(s));
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Sammelt Log-Zeilen für die persistierte run-log.txt und spiegelt sie auf stderr. */
export class Logger {
  lines: string[] = [];
  log(s: string): void {
    console.error(s);
    this.lines.push(s);
  }
  text(): string {
    return this.lines.join("\n") + "\n";
  }
}
