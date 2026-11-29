/**
 * Zentrale Pool-Gates + Kurations-Score — die EINE Quelle für alle Skripte der Such- und
 * Extraktor-Pipeline (discover, scan, rank, deep-check, review).
 *
 * Die Werte sind protokollierte Methodenentscheidungen, bewusst KEINE CLI-Parameter
 * (ein Override an der Kommandozeile wäre ein unbelegter Schwellenwert). Jedes Skript
 * schreibt sie in sein Ausgabe-Artefakt, damit Läufe ohne Code-Archäologie nachvollziehbar
 * bleiben.
 */

export const GATES = {
  /** Trivialitäts-Gate: Entry < 10 LOC fällt raus (S4 ausgenommen) — Protokoll 05 A2 [LIT: aminJMigBenchBenchmarkEvaluating2026] */
  minLocEntry: 10,
  /** Token-Budget für Bündel + Tests — Protokoll 05 A3 [eigen, vorläufig] */
  maxTokens: 32_000,
};

/** Gewichte/Caps der [eigen]-Sortierhilfe (Ranking ≠ Auswahl, Protokoll 01 Amendment).
 *  Gewichtung folgt den Engpässen aus dem Pool-Probelauf (S1/Ketten knapp, S2 reichlich). */
export const SCORE = {
  weights: { s1: 3, s2: 1, s3: 2, chainsFull: 4, chainsPartial: 1, s4: 2 },
  caps: { stufe: 10, chains: 5 },
};

export interface AusbeuteFelder {
  stufen?: Record<string, { total: number; passing: number }>;
  chainsFull?: number;
  chainsPartial?: number;
  s4TokensMin?: number | null;
}

export function score(s: AusbeuteFelder): number {
  const p = (st: string) => s.stufen?.[st]?.passing ?? 0;
  const s4ok = p("S4") >= 1 || (s.s4TokensMin != null && s.s4TokensMin <= GATES.maxTokens) ? 1 : 0;
  const w = SCORE.weights;
  const c = SCORE.caps;
  return (
    w.s1 * Math.min(p("S1"), c.stufe) +
    w.s2 * Math.min(p("S2"), c.stufe) +
    w.s3 * Math.min(p("S3"), c.stufe) +
    w.chainsFull * Math.min(s.chainsFull ?? 0, c.chains) +
    w.chainsPartial * Math.min(s.chainsPartial ?? 0, c.chains) +
    w.s4 * s4ok
  );
}

/** Formel-Text für Reports — aus denselben Werten generiert, kann nicht vom Code abweichen. */
export function scoreFormel(): string {
  const w = SCORE.weights;
  const c = SCORE.caps;
  return (
    `Score = ${w.s1}·min(S1✓,${c.stufe}) + ${w.s2}·min(S2✓,${c.stufe}) + ` +
    `${w.s3}·min(S3✓,${c.stufe}) + ${w.chainsFull}·min(KettenVoll,${c.chains}) + ` +
    `${w.chainsPartial}·min(KettenTeil,${c.chains}) + ${w.s4}·(S4 ≤ ${GATES.maxTokens / 1000}k Tokens)`
  );
}
