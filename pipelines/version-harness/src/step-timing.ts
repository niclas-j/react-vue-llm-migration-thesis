/** Laufzeitmessung je Qualifikationsschritt; reine Provenienz ohne Einfluss auf Entscheidungen. */
import * as fs from "node:fs";

/** Kindprozesse (validate.ts) hängen ihre Messungen als JSON-Zeilen an diese Datei an. */
export const TIMING_FILE_ENV = "VH_TIMING_FILE";

export type StepTimings = Record<string, number>;

export function formatTiming(repo: string, step: string, seconds: number): string {
  return `[zeit] ${repo} ${step} ${seconds.toFixed(1)}s`;
}

function roundSeconds(seconds: number): number {
  return Math.round(seconds * 10) / 10;
}

export function recordTiming(
  repo: string,
  step: string,
  seconds: number,
  file: string | undefined = process.env[TIMING_FILE_ENV],
): void {
  console.error(formatTiming(repo, step, seconds));
  if (!file) return;
  try {
    fs.appendFileSync(file, `${JSON.stringify({ step, seconds: roundSeconds(seconds) })}\n`);
  } catch {
    // Zeitmessung darf die Qualifikation nie abbrechen.
  }
}

export function timed<T>(repo: string, step: string, operation: () => T): T {
  const started = performance.now();
  try {
    return operation();
  } finally {
    recordTiming(repo, step, (performance.now() - started) / 1000);
  }
}

/** Summiert wiederholte Schritte (z. B. mehrere Build-Versuche) zu einer Sekundenangabe. */
export function addTiming(timings: StepTimings, step: string, seconds: number): StepTimings {
  timings[step] = roundSeconds((timings[step] ?? 0) + seconds);
  return timings;
}

export function readTimingFile(file: string): StepTimings {
  const timings: StepTimings = {};
  let content = "";
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return timings;
  }
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.step === "string" && Number.isFinite(entry?.seconds)) {
        addTiming(timings, entry.step, entry.seconds);
      }
    } catch {
      continue;
    }
  }
  return timings;
}

export function mergeTimings(...parts: StepTimings[]): StepTimings {
  const merged: StepTimings = {};
  for (const part of parts) {
    for (const [step, seconds] of Object.entries(part)) addTiming(merged, step, seconds);
  }
  return merged;
}

export interface TimingSummaryRow {
  step: string;
  repositories: number;
  sumSeconds: number;
  medianSeconds: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function summarizeTimings(records: StepTimings[]): TimingSummaryRow[] {
  const byStep = new Map<string, number[]>();
  for (const record of records) {
    for (const [step, seconds] of Object.entries(record)) {
      byStep.set(step, [...(byStep.get(step) ?? []), seconds]);
    }
  }
  return [...byStep.entries()]
    .map(([step, values]) => ({
      step,
      repositories: values.length,
      sumSeconds: roundSeconds(values.reduce((sum, value) => sum + value, 0)),
      medianSeconds: roundSeconds(median(values)),
    }))
    .sort((a, b) => b.sumSeconds - a.sumSeconds || a.step.localeCompare(b.step));
}

export function formatTimingSummary(rows: TimingSummaryRow[]): string[] {
  return rows.map(
    (row) =>
      `[zeit] Summe ${row.step}: ${row.sumSeconds.toFixed(1)}s über ${row.repositories} Repositories, Median ${row.medianSeconds.toFixed(1)}s`,
  );
}
