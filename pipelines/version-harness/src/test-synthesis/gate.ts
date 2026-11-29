/**
 * Qualitätsgate der Testsynthese (decisions/testsynthese-20er.md, Parameter 4, 6, 7, 8).
 *
 * Reine Entscheidungslogik über bereits erhobenen Laufresultaten — die Ausführung selbst liegt
 * im CLI. So bleibt die 5×-Regel, die Vakuitätsprüfung und der Original-bleibt-grün-Vergleich
 * ohne Repository-Checkouts testbar.
 */

/** Deckel zusätzlicher Tests je Symbol (Parameter 4). */
export const T2_TEST_CAP = 15;

/** Überschussfaktor der Kandidatengenerierung (Parameter 8). */
export const SURPLUS_FACTOR = 2;

/** Anzahl der Gold-Läufe, die alle grün sein müssen (Parameter 6, TestGen-LLM). */
export const GATE_COLLECT_RUNS = 5;

/** T2-Bedarf: min(⌈1,0·N⌉, 15) zusätzliche Tests bei N Original-Tests. */
export function t2TestDemand(originalNumTests: number): number {
  return Math.min(Math.ceil(originalNumTests), T2_TEST_CAP);
}

/** Zu generierende Kandidatentests: doppelter T2-Bedarf. */
export function requestedCandidateTests(originalNumTests: number): number {
  return SURPLUS_FACTOR * t2TestDemand(originalNumTests);
}

/** Minimum request of the cross-framework rule (`harness/synthese/synthesize.ts`). */
export const MIN_FACTOR_REQUESTED_TESTS = 6;

/** Cross-framework request rule: max(6, ⌈factor · min(N, 15)⌉). */
export function requestedCandidateTestsWithFactor(
  originalNumTests: number,
  factor: number,
): number {
  const demand = Math.min(Math.max(originalNumTests, 0), T2_TEST_CAP);
  // toFixed absorbs floating-point residue (1.4 · 15 = 21.000000000000004).
  return Math.max(MIN_FACTOR_REQUESTED_TESTS, Math.ceil(Number((factor * demand).toFixed(6))));
}

export interface GateRunResult {
  ok: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
  execError: boolean;
  execErrorKind: string | null;
  /** Letzte stderr-Zeichen bei execError — sonst null, um die Manifeste klein zu halten. */
  stderrTail?: string | null;
  /** Titel der fehlgeschlagenen Tests — Eingabe des Test-Level-Prunings. */
  failedTitles: string[];
}

export interface GateCollectRun {
  run: number;
  /** Nur die Kandidatendatei — belegt Nicht-Vakuität. */
  candidate: GateRunResult;
  /** Original-Suite plus Kandidatendatei — belegt, dass der Kandidat nichts bricht. */
  combined: GateRunResult;
}

/** Führt genau eine gescopte Testauswahl aus; das CLI hinterlegt hier `runScoped`. */
export type ScopedExecutor = (testFiles: string[]) => GateRunResult;

/** Je Gate-Lauf ein Kandidaten- und ein Gesamtlauf — Vakuität und Regression getrennt messbar. */
export function collectGateRuns(options: {
  execute: ScopedExecutor;
  originalTestFiles: string[];
  candidatePath: string;
  runs?: number;
}): GateCollectRun[] {
  const total = options.runs ?? GATE_COLLECT_RUNS;
  const collected: GateCollectRun[] = [];
  for (let run = 1; run <= total; run++) {
    collected.push({
      run,
      candidate: options.execute([options.candidatePath]),
      combined: options.execute([...options.originalTestFiles, options.candidatePath]),
    });
  }
  return collected;
}

export type GateVerdict = "passed" | "collection-failed" | "flaky-or-red";

export interface GateDecision {
  verdict: GateVerdict;
  reason: string | null;
}

function isCollectionFailure(result: GateRunResult): boolean {
  return result.execErrorKind === "collection";
}

export function evaluateGate(options: {
  runs: GateCollectRun[];
  originalNumTests: number;
  originalNumPassed: number;
  expectedRuns?: number;
}): GateDecision {
  const expectedRuns = options.expectedRuns ?? GATE_COLLECT_RUNS;
  if (options.runs.length !== expectedRuns) {
    return {
      verdict: "flaky-or-red",
      reason: `Gate unvollständig: ${options.runs.length}/${expectedRuns} Läufe`,
    };
  }
  for (const entry of options.runs) {
    if (isCollectionFailure(entry.candidate) || isCollectionFailure(entry.combined)) {
      return {
        verdict: "collection-failed",
        reason: `Lauf ${entry.run}: Kandidatendatei kollektiert nicht fehlerfrei`,
      };
    }
  }
  for (const entry of options.runs) {
    if (entry.candidate.numTests === 0) {
      return {
        verdict: "flaky-or-red",
        reason: `Lauf ${entry.run}: Kandidatendatei führt keine Tests aus (vakuos)`,
      };
    }
    if (!entry.candidate.ok || entry.candidate.numFailed > 0) {
      return {
        verdict: "flaky-or-red",
        reason: `Lauf ${entry.run}: Kandidatentests nicht vollständig grün`,
      };
    }
    if (!entry.combined.ok || entry.combined.numFailed > 0) {
      return {
        verdict: "flaky-or-red",
        reason: `Lauf ${entry.run}: Gesamtsuite mit Kandidat nicht grün`,
      };
    }
    if (entry.combined.numTests - entry.candidate.numTests !== options.originalNumTests) {
      return {
        verdict: "flaky-or-red",
        reason:
          `Lauf ${entry.run}: Original-Testzahl verändert ` +
          `(erwartet ${options.originalNumTests}, beobachtet ${entry.combined.numTests - entry.candidate.numTests})`,
      };
    }
    if (entry.combined.numPassed - entry.candidate.numPassed !== options.originalNumPassed) {
      return {
        verdict: "flaky-or-red",
        reason:
          `Lauf ${entry.run}: bestandene Original-Tests verändert ` +
          `(erwartet ${options.originalNumPassed}, beobachtet ${entry.combined.numPassed - entry.candidate.numPassed})`,
      };
    }
  }
  return { verdict: "passed", reason: null };
}

export interface SourceCheckMeasured {
  status: "measured";
  numTests: number;
  numFailed: number;
  numPassed: number;
  /** Anteil der auf dem Source-Stand fehlschlagenden Kandidatentests (F→P-Quote). */
  fToP: number;
  perTest: Array<{ title: string; status: "failed" }>;
}

export interface SourceCheckNotMeasurable {
  status: "not-measurable";
  reason: string;
}

export type SourceCheck = SourceCheckMeasured | SourceCheckNotMeasurable;

/**
 * F→P-Kennzahl aus einem Kandidatenlauf auf dem Source-Stand. Ein Lauf, der gar nicht erst
 * kollektiert oder keine Tests ausführt, liefert keine Kennzahl — das ist kein Fehler (Parameter 7).
 */
export function summarizeSourceCheck(run: GateRunResult, failedTitles: string[]): SourceCheck {
  if (run.execError || run.numTests === 0) {
    return {
      status: "not-measurable",
      reason: run.execErrorKind ?? "keine ausgeführten Tests auf dem Source-Stand",
    };
  }
  return {
    status: "measured",
    numTests: run.numTests,
    numFailed: run.numFailed,
    numPassed: run.numPassed,
    fToP: run.numFailed / run.numTests,
    perTest: failedTitles.map((title) => ({ title, status: "failed" as const })),
  };
}
