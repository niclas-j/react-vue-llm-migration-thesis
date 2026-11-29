/** Kanonischer Zustand der automatischen Repository- und Symbolqualifikation. */
import * as path from "node:path";
import {
  hashFile,
  readJsonFileIfExists,
  sha256Bytes,
  writeJsonAtomic,
} from "../../experiment-core/src/fs.js";
import { repoSlug } from "./config.js";
import type { Candidate } from "./types.js";
import {
  ELIGIBILITY_POLICY,
  eligibilityArtifactPath,
  type EligibilityArtifact,
} from "./eligibility.js";
import {
  PREVIOUS_ELIGIBILITY_POLICY_VERSION,
  VALIDATION_POLICY_VERSION,
} from "./harness-policy.js";
import { staticGateRulesSha256 } from "./static-gate-rules.js";
import {
  MANUALLY_EXCLUDED_STATUS,
  manualExclusionDecision,
  manualExclusionReason,
  manualRepositoryExclusionDecision,
  readManualExclusions,
  type ManualExclusionEntry,
  type ManualExclusionOverlay,
  type ManualRepositoryExclusionEntry,
} from "./manual-exclusions.js";
import { SYMBOL_POLICY_VERSION, SYMBOL_POOL_SCHEMA } from "./symbol-policy.js";

export const PIPELINE_STATE_SCHEMA = "version-corpus-pipeline-repository-v2";

export type RepositoryPipelineStatus =
  | "pending-preflight"
  | "structural-excluded"
  | "pending-validation"
  | "infrastructure-retry"
  | "technical-retry"
  | "needs-diagnosis"
  | "excluded"
  | "qualified"
  | "symbol-retry";

export type SymbolPipelineStatus =
  | "structural-excluded"
  | "eligible"
  | "sensitivity-excluded"
  | "retry";

export interface PipelinePoolEntry {
  framework: Candidate["framework"];
  repo: string;
  symbolId: string;
  stufe: string;
  symbolFingerprintSha256: string;
  before: Candidate["before"];
  after: Candidate["after"];
  distance: Candidate["distance"];
  afterFiles: string[];
  beforeFiles: string[];
  filePairs: Array<{ after: string; before: string | null }>;
  testFiles: string[];
  beforeTestFiles: string[];
  languageBefore: "ts" | "js" | "mixed";
  languageAfter: "ts" | "js" | "mixed";
  languageTransition: string;
  languageClass: "ts" | "js" | "mixed";
}

export interface PipelinePreflightView {
  generatedAt?: string;
  affectedRunnable: number;
}

export interface PipelineValidationView {
  schemaVersion: string;
  pairStableGreen: boolean;
  generatedAt?: string;
  infrastructureFailure: boolean;
  technicalFailure: boolean;
  before: boolean;
  after: boolean;
  beforeFailure: unknown;
  afterFailure: unknown;
  /** Umgebungsreparaturen der Validierung (z. B. umgeschriebene npm-Mirror-URLs), nur falls erfolgt. */
  environmentRepairs?: unknown;
}

export interface QualificationSummaryEntry {
  repo: string;
  before: Candidate["before"];
  after: Candidate["after"];
  distance: Candidate["distance"];
  preflight: PipelinePreflightView | null;
  validation: PipelineValidationView | null;
  triageStatus: string;
  symbols: {
    generatedAt?: string;
    total: number;
    affectedRunnable: number;
  } | null;
  /** Nur abgeleitete Terminalentscheidung; der kanonische Pipelinezustand bleibt unverändert. */
  manualExclusion?: ManualRepositoryExclusionEntry;
  carryOver?: PipelineCarryOver;
}

export interface PipelineEligibilityState {
  status: EligibilityArtifact["status"] | "missing";
  eligible: boolean | null;
  artifactPath: string;
  artifactSha256: string | null;
  inputFingerprintSha256: string | null;
  symbolDefinitionSha256: string | null;
  evidencePolicy: string | null;
  acceptedBy: "exact-policy" | "compatible-success" | null;
  nodeVersion: string | null;
  generatedAt: string | null;
  /** Absent for artifacts without static gates (schema v2). */
  staticGates?: {
    outcome: string;
    /** Absent in states written before the rules hash was recorded. */
    rulesSha256?: string;
    rejectReasons: string[];
    flagReasons: string[];
  };
}

export interface PipelineSymbolState {
  status: SymbolPipelineStatus;
  exclusionReasons: string[];
  poolEntry: PipelinePoolEntry;
  eligibility: PipelineEligibilityState | null;
}

/** Kanonischer Preflight-Fingerprint, damit spätere Policy-Anhebungen ohne Arbeitsordner vergleichen. */
export interface PipelinePreflightFingerprint {
  policyVersion: number;
  sha256: string;
}

/**
 * Nachweis, dass eine Qualifikation über eine Symbolpolicy-Anhebung übernommen statt neu
 * berechnet wurde (siehe carry-over.ts).
 */
export interface PipelineCarryOver {
  fromSymbolPolicy: number;
  toSymbolPolicy: number;
  fromPreflightPolicy: number;
  toPreflightPolicy: number;
  reason: "preflight-identisch";
  preflightSha256: string;
  at: string;
  previous?: PipelineCarryOver;
}

export interface RepositoryPipelineState {
  schemaVersion: typeof PIPELINE_STATE_SCHEMA;
  generatedAt: string;
  policy: {
    validation: typeof VALIDATION_POLICY_VERSION;
    symbols: typeof SYMBOL_POLICY_VERSION;
    eligibility: typeof ELIGIBILITY_POLICY;
  };
  candidate: {
    repo: string;
    framework: string;
    beforeSha: string;
    afterSha: string;
    packageRoot: string;
    before: Candidate["before"];
    after: Candidate["after"];
    distance: Candidate["distance"];
  };
  repositoryStatus: RepositoryPipelineStatus;
  preflight: PipelinePreflightView | null;
  validation: PipelineValidationView | null;
  symbols: PipelineSymbolState[];
  lastProcessingError?: {
    recordedAt: string;
    reason: string;
  };
  preflightFingerprint?: PipelinePreflightFingerprint;
  carryOver?: PipelineCarryOver;
  /** Reine Laufzeitprovenienz in Sekunden; nie Teil von Abgleich oder Fingerprints. */
  timings?: Record<string, number>;
}

export function pipelineStatePath(dataRoot: string, repo: string): string {
  return path.join(dataRoot, "pipeline-state", `${repoSlug(repo)}.json`);
}

export function readPipelineState(dataRoot: string, repo: string): RepositoryPipelineState | null {
  try {
    const state = readJsonFileIfExists<any>(pipelineStatePath(dataRoot, repo));
    return state?.schemaVersion === PIPELINE_STATE_SCHEMA ? state : null;
  } catch {
    return null;
  }
}

/**
 * Whether a stored state belongs to the candidate under the current policies. The derived views
 * also accept a state still on the previous eligibility policy (`acceptPreviousEligibilityPolicy`):
 * its symbols keep their evidence, and freshness is reported per symbol.
 */
export function pipelineStateMatchesCandidate(
  state: RepositoryPipelineState | null,
  candidate: Candidate,
  options: { acceptPreviousEligibilityPolicy?: boolean } = {},
): state is RepositoryPipelineState {
  const eligibilityPolicy = state?.policy.eligibility as string | undefined;
  return (
    state?.schemaVersion === PIPELINE_STATE_SCHEMA &&
    state.policy.validation === VALIDATION_POLICY_VERSION &&
    state.policy.symbols === SYMBOL_POLICY_VERSION &&
    (eligibilityPolicy === ELIGIBILITY_POLICY ||
      (options.acceptPreviousEligibilityPolicy === true &&
        eligibilityPolicy === PREVIOUS_ELIGIBILITY_POLICY_VERSION)) &&
    state.candidate.repo === candidate.full_name &&
    state.candidate.framework === candidate.framework &&
    state.candidate.beforeSha === candidate.before.sha &&
    state.candidate.afterSha === candidate.after.sha &&
    state.candidate.packageRoot === (candidate.packageRoot ?? ".")
  );
}

export function repositoryStateIsOpen(
  state: RepositoryPipelineState,
  dataRoot: string,
  exclusions: ManualExclusionOverlay = readManualExclusions(dataRoot),
): boolean {
  const repositoryDecision = manualRepositoryExclusionDecision(
    state.repositoryStatus,
    state.candidate.repo,
    exclusions,
  );
  if (repositoryDecision.effect === "excluded") return false;
  if (
    [
      "pending-preflight",
      "pending-validation",
      "infrastructure-retry",
      "technical-retry",
      "needs-diagnosis",
    ].includes(state.repositoryStatus)
  ) {
    return true;
  }
  const open = state.symbols.filter((symbol) => !manualExclusionOf(symbol, exclusions));
  if (state.repositoryStatus === "symbol-retry") {
    if (open.some((symbol) => symbol.status === "retry")) return true;
  }
  return open.some((symbol) => !symbolEvidenceIsCurrent(symbol, dataRoot));
}

function manualExclusionOf(
  symbol: PipelineSymbolState,
  exclusions: ManualExclusionOverlay,
): ManualExclusionEntry | null {
  const decision = manualExclusionDecision(
    symbol,
    symbol.poolEntry.repo,
    symbol.poolEntry.symbolId,
    exclusions,
  );
  return decision.effect === "excluded" ? decision.entry : null;
}

export function symbolEvidenceIsCurrent(symbol: PipelineSymbolState, dataRoot: string): boolean {
  if (symbol.status === "structural-excluded") return true;
  const evidence = symbol.eligibility;
  if (!evidence?.artifactSha256) return false;
  const artifactFile = path.join(dataRoot, evidence.artifactPath);
  try {
    return hashFile(artifactFile) === evidence.artifactSha256;
  } catch {
    return false;
  }
}

export function structuralExclusionReasons(symbol: any): string[] {
  const reasons: string[] = [];
  if (!symbol.affected) reasons.push("nicht-migrationsbetroffen");
  if (!symbol.directTestsBothSides) reasons.push("direkte-Tests-nicht-beidseitig");
  if (!symbol.matchUnambiguous) reasons.push("Matching-fehlt-oder-mehrdeutig");
  if (symbol.neu) reasons.push("kein-Vorher-Symbol");
  return reasons;
}

export function symbolFingerprint(symbol: any): string {
  const relevant = {
    symbolId: symbol.id,
    afterFiles: symbol.afterFiles,
    beforeFiles: symbol.beforeFiles,
    filePairs: symbol.filePairs,
    testFiles: symbol.testFiles,
    beforeTestFiles: symbol.beforeTestFiles,
  };
  return sha256Bytes(JSON.stringify(relevant));
}

export function poolEntry(candidate: Candidate, symbol: any): PipelinePoolEntry {
  return {
    framework: candidate.framework,
    repo: candidate.full_name,
    symbolId: symbol.id,
    stufe: symbol.stufe,
    symbolFingerprintSha256: symbolFingerprint(symbol),
    before: candidate.before,
    after: candidate.after,
    distance: candidate.distance,
    afterFiles: symbol.afterFiles,
    beforeFiles: symbol.beforeFiles,
    filePairs: symbol.filePairs,
    testFiles: symbol.testFiles,
    beforeTestFiles: symbol.beforeTestFiles,
    languageBefore: symbol.languageBefore,
    languageAfter: symbol.languageAfter,
    languageTransition: symbol.languageTransition,
    languageClass: symbol.languageClass,
  };
}

export function eligibilityState(
  dataRoot: string,
  artifact: EligibilityArtifact,
): NonNullable<PipelineSymbolState["eligibility"]> {
  const artifactFile = eligibilityArtifactPath(
    dataRoot,
    artifact.task.repo,
    artifact.task.symbolId,
  );
  return {
    status: artifact.status,
    eligible: artifact.eligibility.eligible,
    artifactPath: path.relative(dataRoot, artifactFile),
    artifactSha256: hashFile(artifactFile),
    inputFingerprintSha256: artifact.input.fingerprintSha256,
    symbolDefinitionSha256: artifact.input.symbolDefinitionSha256,
    evidencePolicy: artifact.input.policy,
    acceptedBy:
      artifact.input.policy === ELIGIBILITY_POLICY ? "exact-policy" : "compatible-success",
    nodeVersion: artifact.input.nodeVersion,
    generatedAt: artifact.generatedAt,
    ...(artifact.staticGates
      ? {
          staticGates: {
            outcome: artifact.staticGates.outcome,
            rulesSha256: artifact.staticGates.rulesSha256,
            rejectReasons: uniqueReasons(artifact.staticGates.checks, "reject"),
            flagReasons: uniqueReasons(artifact.staticGates.checks, "flag"),
          },
        }
      : {}),
  };
}

function uniqueReasons(
  checks: NonNullable<EligibilityArtifact["staticGates"]>["checks"],
  result: "reject" | "flag",
): string[] {
  return [
    ...new Set(checks.filter((check) => check.result === result).map((c) => c.reason)),
  ].sort();
}

export function writePipelineState(dataRoot: string, state: RepositoryPipelineState): void {
  writeJsonAtomic(pipelineStatePath(dataRoot, state.candidate.repo), state);
}

export function summaryTriageStatus(
  status: RepositoryPipelineStatus | typeof MANUALLY_EXCLUDED_STATUS,
): string {
  if (status === MANUALLY_EXCLUDED_STATUS) return MANUALLY_EXCLUDED_STATUS;
  if (status === "structural-excluded") return "structural-zero";
  if (status === "excluded") return "classified-failure";
  if (status === "qualified" || status === "symbol-retry") return "stable-green";
  return status;
}

export function qualificationCounts(entries: QualificationSummaryEntry[]) {
  const count = (status: string) => entries.filter((entry) => entry.triageStatus === status).length;
  return {
    candidates: entries.length,
    preflightEvaluated: entries.filter((entry) => entry.preflight).length,
    preflightRejected: count("structural-zero"),
    evaluated: entries.filter((entry) => entry.validation).length,
    protocolV2: entries.filter(
      (entry) => entry.validation?.schemaVersion === "version-validation-v2",
    ).length,
    protocolV3: entries.filter(
      (entry) => entry.validation?.schemaVersion === "version-validation-v3",
    ).length,
    stableGreen: count("stable-green"),
    withSymbols: entries.filter((entry) => entry.symbols).length,
    pendingPreflight: count("pending-preflight"),
    structuralZero: count("structural-zero"),
    pendingValidation: count("pending-validation"),
    infrastructureRetry: count("infrastructure-retry"),
    technicalRetry: count("technical-retry"),
    needsDiagnosis: count("needs-diagnosis"),
    classifiedFailure: count("classified-failure"),
    manuallyExcluded: count(MANUALLY_EXCLUDED_STATUS),
  };
}

function countBy<T>(entries: readonly T[], key: (entry: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of entries) {
    const value = key(entry);
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

type RepositoryExclusionDecision = ReturnType<typeof manualRepositoryExclusionDecision>;

interface ResolvedCandidate {
  candidate: Candidate;
  /** null, wenn kein zum Kandidaten passender Zustand vorliegt. */
  state: RepositoryPipelineState | null;
  decision: RepositoryExclusionDecision | null;
}

interface DecidedSymbol {
  symbol: PipelineSymbolState;
  exclusion: ManualExclusionEntry | null;
}

const OPEN_TRIAGE_STATUSES = [
  "pending-preflight",
  "pending-validation",
  "infrastructure-retry",
  "technical-retry",
  "needs-diagnosis",
];

/** Liest je Kandidat den Zustand und trifft die manuelle Exklusionsentscheidung genau einmal. */
function resolveCandidates(
  dataRoot: string,
  candidates: Candidate[],
  exclusions: ManualExclusionOverlay,
): ResolvedCandidate[] {
  return candidates.map((candidate) => {
    const state = readPipelineState(dataRoot, candidate.full_name);
    if (
      !pipelineStateMatchesCandidate(state, candidate, { acceptPreviousEligibilityPolicy: true })
    ) {
      return { candidate, state: null, decision: null };
    }
    const decision = manualRepositoryExclusionDecision(
      state.repositoryStatus,
      state.candidate.repo,
      exclusions,
    );
    if (decision.effect === "ignored") {
      console.error(
        `[manual-exclusions] Repositoryeintrag ignoriert, Status ist nicht infrastructure-retry: ` +
          `${state.candidate.repo} (${state.repositoryStatus})`,
      );
    }
    return { candidate, state, decision };
  });
}

function effectiveRepositoryStatus(
  state: RepositoryPipelineState,
  decision: RepositoryExclusionDecision,
  exclusions: ManualExclusionOverlay,
): RepositoryPipelineStatus | typeof MANUALLY_EXCLUDED_STATUS {
  if (decision.effect === "excluded") return MANUALLY_EXCLUDED_STATUS;
  return state.repositoryStatus === "symbol-retry" &&
    !state.symbols.some(
      (symbol) => symbol.status === "retry" && !manualExclusionOf(symbol, exclusions),
    )
    ? "qualified"
    : state.repositoryStatus;
}

function writeQualificationSummary(
  dataRoot: string,
  generatedAt: string,
  resolved: ResolvedCandidate[],
  exclusions: ManualExclusionOverlay,
): QualificationSummaryEntry[] {
  const entries = resolved.map(({ candidate, state, decision }) => {
    const base = {
      repo: candidate.full_name,
      before: candidate.before,
      after: candidate.after,
      distance: candidate.distance,
    };
    if (!state || !decision) {
      return {
        ...base,
        preflight: null,
        validation: null,
        triageStatus: "pending-preflight",
        symbols: null,
      };
    }
    const repositoryStatus = effectiveRepositoryStatus(state, decision, exclusions);
    return {
      ...base,
      preflight: state.preflight,
      validation: state.validation,
      triageStatus: summaryTriageStatus(repositoryStatus),
      ...(decision.effect === "excluded" ? { manualExclusion: decision.entry } : {}),
      ...(state.carryOver ? { carryOver: state.carryOver } : {}),
      symbols:
        repositoryStatus === "qualified" || repositoryStatus === "symbol-retry"
          ? {
              generatedAt: state.generatedAt,
              total: state.symbols.length,
              affectedRunnable: state.symbols.filter(
                (symbol) => symbol.status !== "structural-excluded",
              ).length,
            }
          : null,
    };
  });
  writeJsonAtomic(path.join(dataRoot, "qualification-summary.json"), {
    schemaVersion: "version-qualification-summary-v1",
    generatedAt,
    counts: qualificationCounts(entries),
    entries,
  });
  return entries;
}

/** Trifft die manuelle Exklusionsentscheidung je Symbol genau einmal. */
function decideSymbols(
  symbolStates: PipelineSymbolState[],
  exclusions: ManualExclusionOverlay,
): DecidedSymbol[] {
  return symbolStates.map((symbol) => {
    const decision = manualExclusionDecision(
      symbol,
      symbol.poolEntry.repo,
      symbol.poolEntry.symbolId,
      exclusions,
    );
    if (decision.effect === "ignored") {
      console.error(
        `[manual-exclusions] Eintrag ignoriert, Symbol ist eligible: ` +
          `${symbol.poolEntry.repo} ${symbol.poolEntry.symbolId}`,
      );
    }
    return { symbol, exclusion: decision.effect === "excluded" ? decision.entry : null };
  });
}

function writeSymbolPool(dataRoot: string, generatedAt: string, decided: DecidedSymbol[]): void {
  const symbols = decided.map(({ symbol, exclusion }) => ({
    ...symbol.poolEntry,
    status: exclusion
      ? "excluded"
      : symbol.status === "eligible"
        ? "qualified"
        : symbol.status === "retry"
          ? "pending_eligibility"
          : "excluded",
    exclusionReasons: exclusion
      ? [manualExclusionReason(exclusion), ...symbol.exclusionReasons]
      : symbol.exclusionReasons,
  }));
  const byStatus = countBy(symbols, (entry) => entry.status);
  writeJsonAtomic(path.join(dataRoot, "symbol-pool.json"), {
    schemaVersion: SYMBOL_POOL_SCHEMA,
    generatedAt,
    counts: {
      total: symbols.length,
      excluded: byStatus.excluded ?? 0,
      pendingEligibility: byStatus.pending_eligibility ?? 0,
      qualified: byStatus.qualified ?? 0,
    },
    symbols,
  });
}

function writeEligibilitySummary(
  dataRoot: string,
  generatedAt: string,
  decided: DecidedSymbol[],
): void {
  const currentRules = staticGateRulesSha256();
  const entries = decided
    .filter(({ symbol }) => symbol.eligibility)
    .map(({ symbol, exclusion }) => ({
      repo: symbol.poolEntry.repo,
      symbolId: symbol.poolEntry.symbolId,
      ...symbol.eligibility,
      staticGatesCurrent: symbol.eligibility!.staticGates?.rulesSha256 === currentRules,
      ...(exclusion ? { status: MANUALLY_EXCLUDED_STATUS } : {}),
    }));
  const byStatus = countBy(entries, (entry) => String(entry.status));
  const staticGateReasons = (kind: "rejectReasons" | "flagReasons"): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const entry of entries) {
      for (const reason of entry.staticGates?.[kind] ?? [])
        counts[reason] = (counts[reason] ?? 0) + 1;
    }
    return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  };
  writeJsonAtomic(path.join(dataRoot, "eligibility-summary.json"), {
    schemaVersion: "version-eligibility-summary-v1",
    generatedAt,
    policy: ELIGIBILITY_POLICY,
    counts: {
      qualified: entries.length,
      eligible: byStatus.eligible ?? 0,
      excludedBaselinePassed: byStatus["excluded-baseline-passed"] ?? 0,
      excludedGoldCanaryFailed: byStatus["excluded-gold-canary-failed"] ?? 0,
      excludedStaticGate: byStatus["excluded-static-gate"] ?? 0,
      setupErrors: byStatus["setup-error"] ?? 0,
      manuallyExcluded: byStatus[MANUALLY_EXCLUDED_STATUS] ?? 0,
      missing: byStatus.missing ?? 0,
      staticGatesNotCurrent: entries.filter((entry) => !entry.staticGatesCurrent).length,
    },
    staticGateRejects: staticGateReasons("rejectReasons"),
    staticGateFlags: staticGateReasons("flagReasons"),
    entries,
  });
}

/** Erzeugt alle globalen Sichten ausschließlich aus den kanonischen Repositoryzuständen. */
export function derivePipelineViews(
  dataRoot: string,
  candidates: Candidate[],
): { openRepositories: number; openSymbols: number } {
  const exclusions = readManualExclusions(dataRoot);
  const generatedAt = new Date().toISOString();
  const resolved = resolveCandidates(dataRoot, candidates, exclusions);

  const qualificationEntries = writeQualificationSummary(
    dataRoot,
    generatedAt,
    resolved,
    exclusions,
  );
  const decided = decideSymbols(
    resolved.flatMap(({ state }) => state?.symbols ?? []),
    exclusions,
  );
  writeSymbolPool(dataRoot, generatedAt, decided);
  writeEligibilitySummary(dataRoot, generatedAt, decided);

  return {
    openRepositories: qualificationEntries.filter((entry) =>
      OPEN_TRIAGE_STATUSES.includes(entry.triageStatus),
    ).length,
    openSymbols: decided.filter(({ symbol, exclusion }) => symbol.status === "retry" && !exclusion)
      .length,
  };
}

export function newRepositoryState(
  candidate: Candidate,
  repositoryStatus: RepositoryPipelineStatus,
  preflight: PipelinePreflightView | null,
  validation: PipelineValidationView | null,
  symbols: PipelineSymbolState[],
): RepositoryPipelineState {
  return {
    schemaVersion: PIPELINE_STATE_SCHEMA,
    generatedAt: new Date().toISOString(),
    policy: {
      validation: VALIDATION_POLICY_VERSION,
      symbols: SYMBOL_POLICY_VERSION,
      eligibility: ELIGIBILITY_POLICY,
    },
    candidate: {
      repo: candidate.full_name,
      framework: candidate.framework,
      beforeSha: candidate.before.sha,
      afterSha: candidate.after.sha,
      packageRoot: candidate.packageRoot ?? ".",
      before: candidate.before,
      after: candidate.after,
      distance: candidate.distance,
    },
    repositoryStatus,
    preflight,
    validation,
    symbols,
  };
}
