/**
 * Absturz-Isolation: Stürzt der Runner mit der Kandidatendatei ab oder läuft ins Zeitlimit, gibt es
 * keinen Report und damit keine Titel für das Pruning. Die Tests laufen dann per Titel-Filter in
 * Teilmengen; Halbierung grenzt die abstürzenden oder hängenden Tests ein.
 */
import type { GateRunResult } from "../../version-harness/src/test-synthesis/gate.js";

/** Obergrenze der Isolationsläufe je Kandidat; jeder hängende Lauf kostet das volle Zeitlimit. */
export const MAX_ISOLATION_RUNS = 40;

/** Muster, das keinen Testnamen trifft: Die Datei wird geladen, aber kein Test ausgeführt. */
export const NO_TEST_PATTERN = "^\\b$ kein-test-passt";

export type CrashKind = "crash" | "timeout";

export interface CrashedTest {
  title: string;
  kind: CrashKind;
}

export interface CrashIsolation {
  /** `false`, wenn schon das Laden der Datei ohne Tests scheitert (echter Kollektionsfehler). */
  attempted: boolean;
  removed: CrashedTest[];
  runs: number;
  /** Lauflimit erreicht oder Absturz ließ sich keinem Titel zuordnen. */
  unresolved: boolean;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** Der volle Testname endet in jest und vitest mit dem Titel des `it`-Blocks. */
export function titlePattern(titles: string[]): string {
  return `(?:${titles.map(escapeRegExp).join("|")})$`;
}

export function isolateCrashingTests(options: {
  titles: string[];
  /** Führt die Kandidatendatei mit Titel-Filter aus. */
  execute: (testNamePattern: string) => GateRunResult;
  maxRuns?: number;
}): CrashIsolation {
  const maxRuns = options.maxRuns ?? MAX_ISOLATION_RUNS;
  const titles = [...new Set(options.titles)];
  let runs = 1;
  if (options.execute(NO_TEST_PATTERN).execError) {
    return { attempted: false, removed: [], runs, unresolved: false };
  }
  const removed: CrashedTest[] = [];
  let unresolved = false;
  const inspect = (subset: string[]): void => {
    if (!subset.length) return;
    if (runs >= maxRuns) {
      unresolved = true;
      return;
    }
    runs++;
    const run = options.execute(titlePattern(subset));
    if (!run.execError) return;
    if (subset.length === 1) {
      removed.push({
        title: subset[0],
        kind: run.execErrorKind === "timeout" ? "timeout" : "crash",
      });
      return;
    }
    const middle = Math.ceil(subset.length / 2);
    const before = removed.length;
    inspect(subset.slice(0, middle));
    inspect(subset.slice(middle));
    // Absturz nur im Zusammenspiel: keiner Hälfte zuordenbar.
    if (removed.length === before) unresolved = true;
  };
  inspect(titles);
  return { attempted: true, removed, runs, unresolved };
}
