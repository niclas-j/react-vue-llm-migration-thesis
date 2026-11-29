/**
 * Provenienz- und Ergebnisartefakte der Testsynthese (decisions/testsynthese-20er.md, Parameter 10).
 *
 * Eigene Schemakennung: `test-synthesis-manifest-v1` ist in experiment-core/src/test-synthesis.ts
 * bereits an ein strukturell anderes Dokument (Testpaar-Manifest der coverage-geführten Synthese)
 * gebunden; eine Doppelbelegung würde dessen Leseprüfungen aushebeln.
 */
import * as path from "node:path";
import { createHash } from "node:crypto";
import { writeJsonAtomic } from "../../../experiment-core/src/fs.js";
import type { GateCollectRun, GateRunResult, GateVerdict, SourceCheck } from "./gate.js";
import type { PruningRound } from "./prune.js";

export const TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA =
  "test-synthesis-candidate-manifest-v1" as const;
export const TEST_SYNTHESIS_SUMMARY_SCHEMA = "test-synthesis-summary-v1" as const;

export type SynthesisStatus =
  | "passed"
  | "generation-failed"
  | "collection-failed"
  | "flaky-or-red"
  | "skipped-ineligible"
  | "workspace-error";

export interface SynthesisGenerator {
  provider: string;
  model: string;
  responseModel: string | null;
  promptVersion: string;
  promptSha256: string;
  samplingSeed: number;
  temperature: number;
  generatedAt: string;
}

export interface SynthesisLlmUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens: number | null;
  attempts: number;
}

export interface CandidateManifest {
  schemaVersion: typeof TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA;
  dataset: string;
  repo: string;
  symbolId: string;
  status: SynthesisStatus;
  reason: string | null;
  candidate: {
    executionPath: string;
    artifact: string;
    sha256: string;
    requestedTests: number;
    t2Demand: number;
  } | null;
  original: {
    testFiles: string[];
    numTests: number;
    numPassed: number;
  };
  generator: SynthesisGenerator | null;
  llmUsage: SynthesisLlmUsage | null;
  /** Null, solange keine Prune-Runde stattfand; `candidate.sha256` bezieht sich auf die geprunte Datei. */
  pruning: CandidatePruning | null;
  /** Titles removed by the snapshot filter before the first run; absent in older manifests. */
  snapshotFilter?: { removedTitles: string[] } | null;
  /** Test count before and after the cap of the cross-framework rule; absent without it. */
  trim?: { before: number; after: number } | null;
  gate: {
    /** Vorlauf: Kandidat allein, je Prune-Runde ein weiterer Lauf. */
    triageRuns: GateRunResult[];
    collectRuns: GateCollectRun[];
    verdict: GateVerdict | null;
  };
  sourceCheck: SourceCheck | null;
}

export interface CandidatePruning {
  rounds: PruningRound[];
  /** SHA256 der ungeprunten Kandidatendatei. */
  originalSha256: string;
}

export interface DatasetSummary {
  schemaVersion: typeof TEST_SYNTHESIS_SUMMARY_SCHEMA;
  dataset: string;
  generatedAt: string;
  counts: Record<SynthesisStatus, number>;
  symbols: number;
  /** Überlebensquote: bestandene Kandidaten je bearbeitetem (nicht übersprungenem) Symbol. */
  survivalRate: number | null;
  entries: Array<{
    symbolId: string;
    repo: string;
    status: SynthesisStatus;
    reason: string | null;
    fToP: number | null;
  }>;
}

const STATUSES: SynthesisStatus[] = [
  "passed",
  "generation-failed",
  "collection-failed",
  "flaky-or-red",
  "skipped-ineligible",
  "workspace-error",
];

/** Kurzer, kollisionsarmer Fingerabdruck einer Symbol-ID. */
export function symbolDigest(symbolId: string): string {
  return createHash("sha256").update(symbolId).digest("hex").slice(0, 12);
}

/** Deterministischer, lesbarer Verzeichnisname je Symbol — ohne Zeitstempel. */
export function symbolSlug(symbolId: string): string {
  const readable = symbolId
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 56);
  return `${readable || "symbol"}__${symbolDigest(symbolId)}`;
}

export function symbolOutputDir(outRoot: string, dataset: string, symbolId: string): string {
  return path.join(outRoot, dataset, symbolSlug(symbolId));
}

export function writeCandidateManifest(directory: string, manifest: CandidateManifest): string {
  const file = path.join(directory, "manifest.json");
  writeJsonAtomic(file, manifest);
  return file;
}

export function buildDatasetSummary(options: {
  dataset: string;
  generatedAt: string;
  manifests: CandidateManifest[];
}): DatasetSummary {
  const counts = Object.fromEntries(
    STATUSES.map((status) => [
      status,
      options.manifests.filter((manifest) => manifest.status === status).length,
    ]),
  ) as Record<SynthesisStatus, number>;
  const attempted =
    options.manifests.length - counts["skipped-ineligible"] - counts["workspace-error"];
  return {
    schemaVersion: TEST_SYNTHESIS_SUMMARY_SCHEMA,
    dataset: options.dataset,
    generatedAt: options.generatedAt,
    counts,
    symbols: options.manifests.length,
    survivalRate: attempted > 0 ? counts.passed / attempted : null,
    entries: options.manifests.map((manifest) => ({
      symbolId: manifest.symbolId,
      repo: manifest.repo,
      status: manifest.status,
      reason: manifest.reason,
      fToP: manifest.sourceCheck?.status === "measured" ? manifest.sourceCheck.fToP : null,
    })),
  };
}

export function writeDatasetSummary(
  outRoot: string,
  summary: DatasetSummary,
  fileName = "summary.json",
): string {
  const file = path.join(outRoot, summary.dataset, fileName);
  writeJsonAtomic(file, summary);
  return file;
}
