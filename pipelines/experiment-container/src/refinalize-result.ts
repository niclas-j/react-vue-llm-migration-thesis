import * as fs from "node:fs";
import * as path from "node:path";
import {
  parseResultBundleManifest,
  validateResultBundle,
  type ExperimentResultBundleManifest,
} from "../../experiment-core/src/index.js";
import { countNotEvaluableRuns } from "./not-evaluable-runs.js";
import { finalizeResult } from "./run-support.js";

const REASON =
  "vollständiger Lauf mit not-evaluable-Runs (stopOnFailure=false); Exit-Semantik vor Harness-Fix";

export interface RefinalizeResultOptions {
  root: string;
  /** Selbsttest per `validateResultBundle`; nur für schmale Fixtures abschaltbar. */
  validate?: boolean;
}

export interface RefinalizeResultReport {
  experimentId: string;
  notEvaluableRuns: number;
  originalExitCode: number;
  refinalizedAt: string;
}

function assertPlanRanToCompletion(root: string): void {
  const summaryPath = path.join(root, "migration-plan-summary.json");
  if (!fs.existsSync(summaryPath)) {
    throw new Error("migration-plan-summary.json fehlt; Vollständigkeit ist nicht belegbar");
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8")) as Record<string, unknown>;
  if (summary.mode !== "run") throw new Error("migration-plan-summary.json ist kein Messlauf");
  if (summary.notStarted !== 0) {
    throw new Error(`Lauf ist unvollständig: notStarted=${String(summary.notStarted)}`);
  }
  if (summary.stoppedEarly !== false) {
    throw new Error("Lauf wurde vorzeitig abgebrochen (stoppedEarly)");
  }
  if (summary.completed !== summary.jobCount) {
    throw new Error(
      `Lauf ist unvollständig: completed=${String(summary.completed)} von jobCount=${String(summary.jobCount)}`,
    );
  }
}

/**
 * Hebt ein vollständig gelaufenes, aber als `_FAILED` finalisiertes Result-Bundle auf `success`.
 * Gedacht für Läufe, die vor dem Exit-Semantik-Fix nur wegen einzelner not-evaluable-Runs
 * abgelehnt wurden; das Datei-Inventar bleibt unangetastet.
 */
export function refinalizeResult(options: RefinalizeResultOptions): RefinalizeResultReport {
  const root = path.resolve(options.root);
  const failedPath = path.join(root, "_FAILED");
  if (!fs.existsSync(failedPath)) throw new Error("Result-Bundle trägt keinen _FAILED-Marker");
  if (fs.existsSync(path.join(root, "_SUCCESS"))) {
    throw new Error("Result-Bundle ist bereits mit _SUCCESS finalisiert");
  }
  assertPlanRanToCompletion(root);
  const manifestPath = path.join(root, "result-manifest.json");
  if (!fs.existsSync(manifestPath)) throw new Error("result-manifest.json fehlt");
  const manifest = parseResultBundleManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  if (manifest.status !== "failed") {
    throw new Error("Nur ein Result-Manifest mit status=failed ist nachfinalisierbar");
  }
  const notEvaluableRuns = countNotEvaluableRuns(root);
  const refinalizedAt = new Date().toISOString();
  const refinalized: ExperimentResultBundleManifest = {
    ...manifest,
    status: "success",
    exitCode: 0,
    notEvaluableRuns,
    finalization: {
      refinalizedAt,
      originalExitCode: manifest.exitCode,
      reason: REASON,
    },
  };
  finalizeResult(root, refinalized);
  fs.rmSync(failedPath);
  if (options.validate !== false) validateResultBundle(root);
  return {
    experimentId: manifest.experimentId,
    notEvaluableRuns,
    originalExitCode: manifest.exitCode,
    refinalizedAt,
  };
}
