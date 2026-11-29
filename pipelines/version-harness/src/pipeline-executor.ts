/** Fachliche Zustandsübergänge eines bereits vorbereiteten Repository-Workers. */
import * as path from "node:path";
import type { Candidate } from "./types.js";
import {
  eligibilityArtifactPath,
  evaluateEligibility,
  hashQualificationTree,
  type EligibilityArtifact,
} from "./eligibility.js";
import { evaluateEligibilityBatched, type EligibilityWorkerExecutor } from "./eligibility-batch.js";
import type { GitProvenance } from "./provenance.js";
import { preflightFingerprintSha256 } from "./carry-over.js";
import { PREFLIGHT_SYMBOL_POLICY_VERSION } from "./symbol-policy.js";
import type { ScopedRun } from "./run.js";
import {
  eligibilityState,
  newRepositoryState,
  poolEntry,
  readPipelineState,
  structuralExclusionReasons,
  summaryTriageStatus,
  symbolEvidenceIsCurrent,
  type PipelinePreflightView,
  type PipelineSymbolState,
  type PipelineValidationView,
  type QualificationSummaryEntry,
  type RepositoryPipelineState,
  type RepositoryPipelineStatus,
} from "./pipeline-state.js";

export interface RepositoryArtifactInput {
  candidate: Candidate;
  preflight: any;
  validation: any;
  symbols: any;
  preflightCurrent: boolean;
  validationCurrent: boolean;
  symbolsCurrent: boolean;
  infrastructureFailure: boolean;
  technicalFailure: boolean;
}

export interface RepositoryPipelineInput extends RepositoryArtifactInput {
  workDir: string;
  dataRoot: string;
  repoRoot: string;
  force: boolean;
  collectCoverage?: boolean;
  qualificationGit: GitProvenance;
}

export interface PrecomputedEligibility {
  artifacts: Map<string, EligibilityArtifact>;
  errors: Map<string, string>;
}

function repositoryAssessment(options: RepositoryArtifactInput): {
  status: RepositoryPipelineStatus;
  readyForEligibility: boolean;
  preflight: PipelinePreflightView | null;
  validation: PipelineValidationView | null;
} {
  const affectedRunnable = options.preflightCurrent
    ? Number(options.preflight?.counts?.affectedRunnable ?? 0)
    : null;
  const preflight = options.preflightCurrent
    ? {
        generatedAt: options.preflight.generatedAt,
        affectedRunnable: affectedRunnable!,
      }
    : null;
  const validation = options.validationCurrent
    ? {
        schemaVersion: options.validation.schemaVersion ?? "legacy",
        pairStableGreen: Boolean(options.validation.pairStableGreen),
        generatedAt: options.validation.generatedAt,
        infrastructureFailure: options.infrastructureFailure,
        technicalFailure: options.technicalFailure,
        before: options.validation.before?.stableGreen ?? false,
        after: options.validation.after?.stableGreen ?? false,
        beforeFailure: options.validation.before?.failure ?? null,
        afterFailure: options.validation.after?.failure ?? null,
        ...(options.validation.environmentRepairs
          ? { environmentRepairs: options.validation.environmentRepairs }
          : {}),
      }
    : null;

  if (affectedRunnable === 0)
    return {
      status: "structural-excluded",
      readyForEligibility: false,
      preflight,
      validation,
    };
  // Der installationsfreie Preflight ist ausschließlich ein Kostenfilter vor der Vollvalidation.
  // Liegt eine aktuelle paargebundene Validation vor, ist die Aktualität des Preflight-Artefakts
  // gegenstandslos; andernfalls hielte jede Preflight-Policy-Anhebung bereits validierte
  // Repositories dauerhaft offen.
  if (options.validationCurrent) {
    if (options.infrastructureFailure)
      return {
        status: "infrastructure-retry",
        readyForEligibility: false,
        preflight,
        validation,
      };
    if (options.technicalFailure)
      return {
        status: "technical-retry",
        readyForEligibility: false,
        preflight,
        validation,
      };
    if (!options.validation.pairStableGreen) {
      const status =
        options.validation.before?.failure || options.validation.after?.failure
          ? "excluded"
          : "needs-diagnosis";
      return { status, readyForEligibility: false, preflight, validation };
    }
    if (!options.symbolsCurrent)
      return {
        status: "needs-diagnosis",
        readyForEligibility: false,
        preflight,
        validation,
      };
    return {
      status: "qualified",
      readyForEligibility: true,
      preflight,
      validation,
    };
  }
  if (!options.preflightCurrent)
    return {
      status: "pending-preflight",
      readyForEligibility: false,
      preflight,
      validation,
    };
  return {
    status: "pending-validation",
    readyForEligibility: false,
    preflight,
    validation,
  };
}

export function qualificationEntryFromArtifacts(
  options: RepositoryArtifactInput,
): QualificationSummaryEntry {
  const assessment = repositoryAssessment(options);
  // Legacy-Batchsummaries zählen ein validiertes grünes Paar bereits vor der Symbolstufe als
  // stable-green; die kanonische Pipeline hält fehlende Symbole dagegen bewusst offen.
  const triageStatus =
    options.validationCurrent && options.validation?.pairStableGreen
      ? "stable-green"
      : summaryTriageStatus(assessment.status);
  return {
    repo: options.candidate.full_name,
    before: options.candidate.before,
    after: options.candidate.after,
    distance: options.candidate.distance,
    preflight: assessment.preflight,
    validation: assessment.validation,
    triageStatus,
    symbols: assessment.readyForEligibility
      ? {
          generatedAt: options.symbols.generatedAt,
          total: options.symbols.counts?.total ?? 0,
          affectedRunnable: options.symbols.counts?.affectedRunnable ?? 0,
        }
      : null,
  };
}

function evaluateSymbols(
  options: RepositoryPipelineInput,
  precomputed?: PrecomputedEligibility,
): PipelineSymbolState[] {
  const afterTreeSha256 = hashQualificationTree(path.join(options.workDir, "after"));
  const goldCache = new Map<string, ScopedRun>();
  const previousState = readPipelineState(options.dataRoot, options.candidate.full_name);
  const previousSymbols = new Map(
    (previousState?.symbols ?? []).map((symbol) => [symbol.poolEntry.symbolId, symbol]),
  );

  return (options.symbols.symbols ?? []).map((symbol: any): PipelineSymbolState => {
    const exclusionReasons = structuralExclusionReasons(symbol);
    const base = poolEntry(options.candidate, symbol);
    if (exclusionReasons.length) {
      return {
        status: "structural-excluded",
        exclusionReasons,
        poolEntry: base,
        eligibility: null,
      };
    }
    const previousSymbol = previousSymbols.get(symbol.id);
    let artifact: ReturnType<typeof evaluateEligibility>;
    const precomputedError = precomputed?.errors.get(symbol.id);
    if (precomputedError) {
      const reason = precomputedError;
      console.error(`  Eligibility retry: ${symbol.id} (Vorbereitung: ${reason})`);
      return {
        status: "retry",
        exclusionReasons: [`eligibility-preparation-error:${reason}`],
        poolEntry: base,
        eligibility: null,
      };
    }
    const prepared = precomputed?.artifacts.get(symbol.id);
    if (precomputed && !prepared) {
      const reason = "Eligibility-Batch lieferte kein Symbolergebnis";
      console.error(`  Eligibility retry: ${symbol.id} (Vorbereitung: ${reason})`);
      return {
        status: "retry",
        exclusionReasons: [`eligibility-preparation-error:${reason}`],
        poolEntry: base,
        eligibility: null,
      };
    }
    if (prepared) {
      artifact = prepared;
    } else {
      try {
        artifact = evaluateEligibility({
          repoRoot: options.repoRoot,
          workDir: options.workDir,
          dataRoot: options.dataRoot,
          task: {
            framework: options.candidate.framework,
            repo: options.candidate.full_name,
            symbolId: symbol.id,
          },
          symbol,
          runnerFallback: options.symbols.runner,
          afterTreeSha256,
          force:
            options.force ||
            Boolean(
              previousSymbol &&
              previousSymbol.status !== "retry" &&
              !symbolEvidenceIsCurrent(previousSymbol, options.dataRoot),
            ),
          qualificationGit: options.qualificationGit,
          goldCache,
          collectCoverage: options.collectCoverage,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`  Eligibility retry: ${symbol.id} (Vorbereitung: ${reason})`);
        return {
          status: "retry",
          exclusionReasons: [`eligibility-preparation-error:${reason}`],
          poolEntry: base,
          eligibility: null,
        };
      }
    }
    if (artifact.status === "setup-error") {
      const stage = artifact.eligibility.setupStage ?? "unbekannt";
      const gate = stage === "baseline" ? artifact.baseline : artifact.goldCanary;
      const reason =
        stage === "static-gates"
          ? (artifact.staticGates?.checks.find((check) => check.result !== "pass")?.reason ??
            "static-gates-unavailable")
          : (gate?.failureReason ?? "unbekannter Ausführungsfehler");
      console.error(
        `  Eligibility retry: ${symbol.id} (${stage}: ${reason}; Artefakt: ${eligibilityArtifactPath(options.dataRoot, options.candidate.full_name, symbol.id)})`,
      );
      return {
        status: "retry",
        exclusionReasons: [`eligibility-setup-error:${stage}:${reason}`],
        poolEntry: base,
        eligibility: eligibilityState(options.dataRoot, artifact),
      };
    }
    const status = artifact.status === "eligible" ? "eligible" : "sensitivity-excluded";
    console.error(`  Eligibility ${artifact.status}: ${symbol.id}`);
    return {
      status,
      exclusionReasons: status === "sensitivity-excluded" ? [`eligibility-${artifact.status}`] : [],
      poolEntry: base,
      eligibility: eligibilityState(options.dataRoot, artifact),
    };
  });
}

export function buildRepositoryPipelineState(
  options: RepositoryPipelineInput,
  precomputed?: PrecomputedEligibility,
): RepositoryPipelineState {
  const assessment = repositoryAssessment(options);
  const symbols = assessment.readyForEligibility ? evaluateSymbols(options, precomputed) : [];
  const status = symbols.some((symbol) => symbol.status === "retry")
    ? "symbol-retry"
    : assessment.status;
  const state = newRepositoryState(
    options.candidate,
    status,
    assessment.preflight,
    assessment.validation,
    symbols,
  );
  return options.preflightCurrent
    ? {
        ...state,
        preflightFingerprint: {
          policyVersion: PREFLIGHT_SYMBOL_POLICY_VERSION,
          sha256: preflightFingerprintSha256(options.preflight),
        },
      }
    : state;
}

export async function buildRepositoryPipelineStateBatched(
  options: RepositoryPipelineInput,
  batch: {
    workerCount: number;
    executeWorker?: EligibilityWorkerExecutor;
  },
): Promise<RepositoryPipelineState> {
  const assessment = repositoryAssessment(options);
  if (!assessment.readyForEligibility) return buildRepositoryPipelineState(options);
  const symbols = (options.symbols.symbols ?? []).filter(
    (symbol: any) => structuralExclusionReasons(symbol).length === 0,
  );
  const afterTreeSha256 = hashQualificationTree(path.join(options.workDir, "after"));
  const forceSymbols = new Set<string>(
    options.collectCoverage
      ? symbols.map((symbol: any): string => String(symbol.id))
      : (readPipelineState(options.dataRoot, options.candidate.full_name)?.symbols ?? [])
          .filter(
            (symbol) =>
              symbol.status !== "retry" && !symbolEvidenceIsCurrent(symbol, options.dataRoot),
          )
          .map((symbol) => symbol.poolEntry.symbolId),
  );
  const result = await evaluateEligibilityBatched({
    request: {
      repoRoot: options.repoRoot,
      workDir: options.workDir,
      dataRoot: options.dataRoot,
      framework: options.candidate.framework,
      repo: options.candidate.full_name,
      runnerFallback: options.symbols.runner,
      afterTreeSha256,
      force: options.force,
      forceSymbolIds: [...forceSymbols],
      collectCoverage: options.collectCoverage,
      qualificationGit: options.qualificationGit,
    },
    symbols,
    workerCount: batch.workerCount,
    executeWorker: batch.executeWorker,
  });
  console.error(
    `  Eligibility-Batch: ${result.metrics.symbols} Symbole, ${result.metrics.workerProcesses} Worker, ${result.metrics.treeMaterializations} Vollmaterialisierungen, ${result.metrics.treeResets} inkrementelle Resets, ${result.metrics.wallClockMs} ms`,
  );
  return buildRepositoryPipelineState(options, result);
}
