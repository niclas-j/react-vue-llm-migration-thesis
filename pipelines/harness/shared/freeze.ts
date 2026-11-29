/**
 * Einfrieren der portierten Tests (Q6.1) und Integritäts-Re-Check (Q6.2). Der eingefrorene
 * SHA-256 ist normalisiert (CRLF/Trailing-Whitespace), damit ein Re-Check nur echte inhaltliche
 * Änderungen als Invaliditätsklasse meldet, nicht Zeilenende-/Whitespace-Rauschen.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256 } from "./io.js";
import { BundleContext, isTestPathRel, portTargets } from "./bundle.js";

/** Die einzufrierenden Zieldateien: portierte Tests + Test-Helfer unter tests/. Rein über den
 *  Pfad, damit auch vertragslose Helfer (Mocks, Setup) gegen Änderungen geschützt bleiben. */
export function frozenTestPaths(ctx: BundleContext): string[] {
  return portTargets(ctx)
    .map((p) => p.target)
    .filter((t) => isTestPathRel(t) || t.startsWith("tests/"));
}

export function freezeTests(scaffold: string, paths: string[]): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const t of paths) {
    const fp = path.join(scaffold, t);
    if (!fs.existsSync(fp)) continue;
    hashes[t] = sha256(fs.readFileSync(fp, "utf8"));
    fs.chmodSync(fp, 0o444);
  }
  return hashes;
}

export function unfreeze(scaffold: string, paths: string[]): void {
  for (const t of paths) {
    try {
      fs.chmodSync(path.join(scaffold, t), 0o644);
    } catch {
      /* fehlt ggf. */
    }
  }
}

export function hashRecheck(
  scaffold: string,
  frozen: Record<string, string>,
): { match: boolean; changed: string[] } {
  const changed: string[] = [];
  for (const [t, h] of Object.entries(frozen)) {
    const fp = path.join(scaffold, t);
    const now = fs.existsSync(fp) ? sha256(fs.readFileSync(fp, "utf8")) : "<fehlt>";
    if (now !== h) changed.push(t);
  }
  return { match: changed.length === 0, changed };
}
