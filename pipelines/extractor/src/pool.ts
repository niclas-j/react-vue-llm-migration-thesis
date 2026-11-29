/**
 * Gemeinsame Pool-Logik für sample.ts (Ziehung) und zellen-check.ts (Realitätscheck):
 * Gate-Semantik (Protokoll 04/05) und Ketten-Erkennung (Protokoll 05 B4).
 */
import * as fs from "node:fs";
import type { DiscoveryOutput, SymbolRecord } from "./types.js";

export interface PoolEntry extends SymbolRecord {
  repo: string;
  direction: string;
  /** global eindeutig: repo + lokale id */
  gid: string;
}

export interface Chain {
  direction: string;
  repo: string;
  vollstaendig: boolean; // S1⊂S2⊂S3 vs. Fallback 2 benachbarte Stufen
  members: string[]; // gids
}

/** In-place gruppieren (kein Neuallozieren der Gruppe pro Element wie beim Spread-Idiom). */
export function groupBy<T, K>(items: T[], key: (t: T) => K): Map<K, T[]> {
  const m = new Map<K, T[]>();
  for (const it of items) {
    const arr = m.get(key(it));
    if (arr) arr.push(it);
    else m.set(key(it), [it]);
  }
  return m;
}

export type Gate =
  | "minLocEntry"
  | "tokenBudget"
  | "hasDirectTest"
  | "coverageVerified"
  | "eigenstaendig";

/** Nicht erfüllte Gates in Protokollreihenfolge (04/05). */
export function failedGates(s: SymbolRecord): Gate[] {
  const failed: Gate[] = [];
  if (!s.gates.minLocEntry) failed.push("minLocEntry");
  if (!s.gates.tokenBudget) failed.push("tokenBudget");
  if (!s.gates.hasDirectTest) failed.push("hasDirectTest");
  // coverageVerified === false: Entry-Modul von T(s) nicht ausgeführt (Protokoll 04 B3);
  // undefined/null (Verify nicht gelaufen bzw. nur E2E) schließt nicht aus
  if (s.gates.coverageVerified === false) failed.push("coverageVerified");
  if (s.gates.eigenstaendig === false) failed.push("eigenstaendig");
  return failed;
}

/** Gate-Prädikat; `ignore` blendet Gates aus, die in der jeweiligen Stufe noch nicht erhoben sind. */
export function gatesPass(ignore: readonly Gate[] = []): (s: SymbolRecord) => boolean {
  return (s) => failedGates(s).every((gate) => ignore.includes(gate));
}

export const allGates = gatesPass();

export function loadPool(files: string[]): {
  pool: PoolEntry[];
  repoMeta: Record<string, { framework: string; accessDate: string }>;
} {
  const pool: PoolEntry[] = [];
  const repoMeta: Record<string, { framework: string; accessDate: string }> = {};
  for (const f of files) {
    const d: DiscoveryOutput = JSON.parse(fs.readFileSync(f, "utf8"));
    repoMeta[d.meta.repo] = { framework: d.meta.framework, accessDate: d.meta.accessDate };
    for (const s of d.symbols) {
      pool.push({
        ...s,
        repo: d.meta.repo,
        direction: d.meta.direction,
        gid: `${d.meta.repo}/${s.id}`,
      });
    }
  }
  pool.sort((a, b) => a.gid.localeCompare(b.gid));
  return { pool, repoMeta };
}

/**
 * Kettenprädikat aus Protokoll 05 B4: das äußere Symbol schließt das innere über seine
 * Closure ein. Einzige Definition — scan-shortlist.ts nutzt sie ebenfalls.
 */
export function containsClosure(
  outer: { entryFile: string; closureFiles: string[] },
  inner: { entryFile: string },
): boolean {
  return outer.entryFile !== inner.entryFile && outer.closureFiles.includes(inner.entryFile);
}

/** Zerlegung in die Kettenstufen S1/S2/S3; die Aggregation bleibt beim Aufrufer. */
export function chainStages<T extends { stufe: string }>(
  entries: T[],
): { s1: T[]; s2: T[]; s3: T[] } {
  return {
    s1: entries.filter((entry) => entry.stufe === "S1"),
    s2: entries.filter((entry) => entry.stufe === "S2"),
    s3: entries.filter((entry) => entry.stufe === "S3"),
  };
}

export function findChains(pool: PoolEntry[]): Chain[] {
  const eligible = pool.filter(allGates);
  const byRepo = groupBy(eligible, (e) => e.repo);
  const chains: Chain[] = [];
  for (const [repo, entries] of byRepo) {
    const { s1, s2, s3 } = chainStages(entries);
    const contains = containsClosure;
    for (const a of s1)
      for (const b of s2) {
        if (!contains(b, a)) continue;
        let full = false;
        for (const c of s3) {
          if (contains(c, b)) {
            chains.push({
              direction: a.direction,
              repo,
              vollstaendig: true,
              members: [a.gid, b.gid, c.gid],
            });
            full = true;
          }
        }
        if (!full)
          chains.push({
            direction: a.direction,
            repo,
            vollstaendig: false,
            members: [a.gid, b.gid],
          });
      }
    // Fallback-Paare S2⊂S3 ohne passendes S1
    for (const b of s2)
      for (const c of s3) {
        if (
          contains(c, b) &&
          !chains.some((ch) => ch.members.includes(b.gid) && ch.members.includes(c.gid))
        ) {
          chains.push({
            direction: b.direction,
            repo,
            vollstaendig: false,
            members: [b.gid, c.gid],
          });
        }
      }
  }
  return chains;
}

/** Maximale Zahl disjunkter Ketten (greedy, vollständige zuerst) — obere Schranke dafür,
 *  was eine Ziehung ohne Doppelzählung erreichen kann. */
export function maxDisjointChains(chains: Chain[]): Chain[] {
  const used = new Set<string>();
  const picked: Chain[] = [];
  const ordered = [
    ...chains.filter((c) => c.vollstaendig),
    ...chains.filter((c) => !c.vollstaendig),
  ];
  for (const c of ordered) {
    if (c.members.some((m) => used.has(m))) continue;
    picked.push(c);
    for (const m of c.members) used.add(m);
  }
  return picked;
}
