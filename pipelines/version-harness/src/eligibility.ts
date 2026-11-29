import * as fs from "node:fs";
import * as path from "node:path";
import { hashFile, sha256Bytes, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { stableJson } from "../../experiment-core/src/matrix.js";
import {
  symbolFeaturesSha256,
  type SymbolFeatures,
} from "../../experiment-core/src/symbol-features.js";
import { repoSlug } from "./config.js";
import {
  ELIGIBILITY_POLICY_VERSION,
  PREVIOUS_ELIGIBILITY_POLICY_VERSION,
} from "./harness-policy.js";
import { resolveGitProvenance, type GitProvenance } from "./provenance.js";
import {
  TEST_TIMEOUT_MS_DEFAULT,
  detectTestPlan,
  materializeTree,
  packageVersion,
  resetMaterializedTree,
  runScoped,
  writeInto,
  type ScopedRun,
  type SymbolOut,
} from "./run.js";
import {
  STATIC_GATES_VERSION,
  staticGateRulesSha256,
  type StaticGateDirection,
} from "./static-gate-rules.js";
import {
  classifyBaselineRedKind,
  createStaticGateContext,
  evaluateStaticGates,
  firstRejectReason,
  unavailableStaticGates,
  type BaselineRedKind,
  type StaticGateCheck,
  type StaticGateContext,
  type StaticGateResult,
} from "./static-gates.js";

export const ELIGIBILITY_POLICY = ELIGIBILITY_POLICY_VERSION;
export const ELIGIBILITY_SCHEMA = "version-symbol-eligibility-v3";
export const LEGACY_ELIGIBILITY_SCHEMA = "version-symbol-eligibility-v2";
/** Policies whose gold and baseline runs a v7 artifact may carry over unchanged. */
const EXECUTION_EVIDENCE_POLICIES: readonly string[] = [
  ELIGIBILITY_POLICY_VERSION,
  PREVIOUS_ELIGIBILITY_POLICY_VERSION,
];

export interface EligibilityTask {
  framework: string;
  repo: string;
  symbolId: string;
}

export interface EligibilityInput {
  policy: string;
  afterTreeSha256: string;
  beforeFiles: Array<{ path: string; sha256: string }>;
  symbolDefinitionSha256: string;
  testPlan: ReturnType<typeof detectTestPlan>;
  nodeVersion: string;
  runnerPackageVersion: string | null;
  timeoutMs: number;
  /** Absent in v2 artifacts; part of fingerprint and compatibility identity from v7 on. */
  staticGatesVersion?: string;
  staticGateRulesSha256?: string;
  fingerprintSha256: string;
}

export interface EligibilityStaticGates {
  version: string;
  rulesSha256: string;
  outcome: StaticGateResult["outcome"];
  checks: StaticGateCheck[];
  trees: StaticGateResult["trees"];
}

type GateResult = ReturnType<typeof gateResult>;

export interface EligibilityArtifact {
  schemaVersion: typeof ELIGIBILITY_SCHEMA | typeof LEGACY_ELIGIBILITY_SCHEMA;
  generatedAt: string;
  task: EligibilityTask;
  status:
    | "eligible"
    | "excluded-baseline-passed"
    | "excluded-gold-canary-failed"
    | "excluded-static-gate"
    | "setup-error";
  eligibility: {
    eligible: boolean | null;
    reason:
      | "baseline-failed"
      | "baseline-passed"
      | "gold-canary-failed"
      | "setup-error"
      | `static-gate:${string}`;
    setupStage?: "static-gates" | "gold-canary" | "baseline";
  };
  input: EligibilityInput;
  provenance: {
    qualificationGitSha: string;
    qualificationGitDirty: boolean;
  };
  runtime: {
    runner: string;
    testFiles: string[];
    nodeVersion: string;
    runnerPackageVersion: string | null;
  };
  /** null when the static gates excluded the task or could not run. */
  goldCanary: GateResult | null;
  baseline: (GateResult & { redKind?: BaselineRedKind | null }) | null;
  /** Absent in v2 artifacts. */
  staticGates?: EligibilityStaticGates;
  /**
   * Status and decision a static-gate reject replaced. Present only while the reject overrides
   * terminal execution evidence; a later rules version that passes the task restores it.
   */
  priorEvaluation?: Pick<EligibilityArtifact, "status" | "eligibility">;
  features: SymbolFeatures;
  featureSha256: string;
}

export interface QualificationWorkspace {
  treeDir: string;
  initialized: boolean;
  dirtyFiles?: Set<string>;
  beforeInitialize?: () => void;
  beforeReset?: () => void;
  materializations?: number;
  resets?: number;
}

/**
 * Hash des materialisierbaren Zielbaums. Abhängigkeiten und Laufartefakte werden ausgelassen;
 * ihre relevanten Laufzeitwerte werden separat im Fingerprint gespeichert.
 */
export function hashQualificationTree(root: string): string {
  const entries: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name);
      const relativeFromRoot = path.relative(root, absolute).split(path.sep).join("/");
      if (
        entry.name === "node_modules" ||
        relativeFromRoot === ".git" ||
        relativeFromRoot === "runs" ||
        relativeFromRoot === "qualification-runs" ||
        entry.name === ".vh-report.json"
      )
        continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        entries.push(`${relativeFromRoot}\0${hashFile(absolute)}`);
      }
    }
  };
  walk(root);
  return sha256Bytes(entries.join("\n"));
}

function relevantSymbolDefinition(symbol: SymbolOut): Record<string, unknown> {
  return {
    id: symbol.id,
    packageRoot: symbol.packageRoot ?? ".",
    afterFiles: symbol.afterFiles,
    beforeFiles: symbol.beforeFiles,
    filePairs: symbol.filePairs,
    testFiles: symbol.testFiles,
    runnable: symbol.runnable,
    featureSha256: symbolFeaturesSha256(symbol.features),
  };
}

export function symbolDefinitionSha256(symbol: SymbolOut): string {
  return sha256Bytes(stableJson(relevantSymbolDefinition(symbol)));
}

function eligibilityFingerprintValue(input: Omit<EligibilityInput, "fingerprintSha256">): string {
  const { nodeVersion: _provenanceOnly, ...identity } = input;
  return sha256Bytes(stableJson(identity));
}

/**
 * Fachliche Vergleichsidentität über Policy- und Node-Grenzen. Beide Werte bleiben im Artefakt
 * dokumentiert, entscheiden nach der Nutzerentscheidung vom 2026-07-26 aber nicht darüber, ob
 * bereits erfolgreich ausgeführte Gates dieselben Symbol-/Testeingaben belegen.
 */
export function eligibilityCompatibilitySha256(input: EligibilityInput): string {
  const {
    policy: _policy,
    nodeVersion: _nodeVersion,
    fingerprintSha256: _fingerprint,
    ...identity
  } = input;
  return sha256Bytes(stableJson(identity));
}

export function eligibilityInputsCompatible(
  left: EligibilityInput,
  right: EligibilityInput,
): boolean {
  const withoutUnknownRunnerVersion = (input: EligibilityInput): EligibilityInput => ({
    ...input,
    runnerPackageVersion: null,
  });
  const stableInputs =
    eligibilityCompatibilitySha256(withoutUnknownRunnerVersion(left)) ===
    eligibilityCompatibilitySha256(withoutUnknownRunnerVersion(right));
  const knownRunnerVersionsMatch =
    left.runnerPackageVersion === null ||
    right.runnerPackageVersion === null ||
    left.runnerPackageVersion === right.runnerPackageVersion;
  return stableInputs && knownRunnerVersionsMatch;
}

export function buildEligibilityInput(options: {
  beforeDir: string;
  afterDir: string;
  symbol: SymbolOut;
  runnerFallback?: any;
  timeoutMs?: number;
  afterTreeSha256?: string;
}): EligibilityInput {
  const timeoutMs = options.timeoutMs ?? TEST_TIMEOUT_MS_DEFAULT;
  const packageRoot = options.symbol.packageRoot ?? ".";
  const testPlan = detectTestPlan(path.join(options.afterDir, packageRoot), options.runnerFallback);
  if (testPlan.runner === "unknown") {
    throw new Error("Kein strukturierter Test-Runner für Eligibility-Gate ermittelbar");
  }
  const beforeFiles = options.symbol.filePairs
    .filter((pair) => pair.before)
    .map((pair) => {
      const relative = pair.before!;
      const absolute = path.join(options.beforeDir, relative);
      if (!fs.existsSync(absolute)) throw new Error(`Vorher-Datei fehlt: ${absolute}`);
      return { path: relative, sha256: hashFile(absolute) };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  const core: Omit<EligibilityInput, "fingerprintSha256"> = {
    policy: ELIGIBILITY_POLICY,
    afterTreeSha256: options.afterTreeSha256 ?? hashQualificationTree(options.afterDir),
    beforeFiles,
    symbolDefinitionSha256: symbolDefinitionSha256(options.symbol),
    testPlan,
    nodeVersion: process.version,
    runnerPackageVersion: packageVersion(options.afterDir, testPlan.runner, packageRoot),
    timeoutMs,
    staticGatesVersion: STATIC_GATES_VERSION,
    staticGateRulesSha256: staticGateRulesSha256(),
  };
  return { ...core, fingerprintSha256: eligibilityFingerprintValue(core) };
}

export function eligibilityArtifactName(repo: string, symbolId: string): string {
  const readable = symbolId
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 56);
  return `${repoSlug(repo)}--${readable || "symbol"}--${sha256Bytes(`${repo}\0${symbolId}`).slice(0, 12)}.json`;
}

export function eligibilityArtifactPath(dataRoot: string, repo: string, symbolId: string): string {
  return path.join(dataRoot, "eligibility", eligibilityArtifactName(repo, symbolId));
}

/** Ein vollständig übersprungener Gold-Lauf meldet formal Erfolg, belegt aber keine Sensitivität. */
export function goldCanaryExecutedTests(run: Pick<ScopedRun, "ok" | "numPassed">): boolean {
  return run.ok && run.numPassed > 0;
}

export function gateResult(run: ScopedRun) {
  return {
    pass: run.ok,
    numTests: run.numTests,
    numPassed: run.numPassed,
    numFailed: run.numFailed,
    execError: run.execError,
    failureReason: run.execErrorKind ?? (run.ok ? null : "assertion-fail"),
    diagnostic: (run.collectionErrors.join("\n\n") || run.stderr).slice(0, 4000) || null,
    testExecution: run.telemetry,
  };
}

function withRedKind(result: GateResult): GateResult & { redKind: BaselineRedKind | null } {
  return { ...result, redKind: classifyBaselineRedKind(result) };
}

/** Der Gold-Lauf verlangt zusätzlich ausgeführte Tests; ein vakuoser Lauf belegt nichts. */
function goldGateResult(run: ScopedRun): ReturnType<typeof gateResult> {
  const base = gateResult(run);
  const pass = goldCanaryExecutedTests(run);
  return {
    ...base,
    pass,
    failureReason: run.ok && !pass ? "no-executed-tests" : base.failureReason,
  };
}

/** Gold-Fehlschläge, die gegen das Symbol und nicht gegen das Harness-Setup sprechen. */
const NON_SETUP_GOLD_FAILURES = [
  "pretest-failed",
  "test-selection-empty",
  "no-executed-tests",
] as const;

export function classifyGoldFailure(
  kind: ScopedRun["execErrorKind"] | "no-executed-tests",
): "setup-error" | "excluded-gold-canary-failed" {
  return !kind || (NON_SETUP_GOLD_FAILURES as readonly string[]).includes(kind)
    ? "excluded-gold-canary-failed"
    : "setup-error";
}

export function classifyEligibilityRuns(
  goldRun: Pick<ScopedRun, "ok" | "execError" | "execErrorKind" | "numPassed">,
  baselineRun: Pick<ScopedRun, "ok" | "execError" | "execErrorKind"> | null,
): EligibilityArtifact["status"] {
  if (!goldRun.ok) {
    return classifyGoldFailure(goldRun.execErrorKind);
  }
  if (!goldCanaryExecutedTests(goldRun)) return "excluded-gold-canary-failed";
  if (!baselineRun) throw new Error("Grüne Gold-Canary besitzt keinen Baseline-Lauf");
  if (
    baselineRun.execError &&
    !["collection", "pretest-failed"].includes(baselineRun.execErrorKind ?? "")
  )
    return "setup-error";
  return baselineRun.ok ? "excluded-baseline-passed" : "eligible";
}

export function readEligibilityArtifact(file: string): EligibilityArtifact | null {
  try {
    const artifact = JSON.parse(fs.readFileSync(file, "utf8"));
    return artifact?.schemaVersion === ELIGIBILITY_SCHEMA ||
      artifact?.schemaVersion === LEGACY_ELIGIBILITY_SCHEMA
      ? artifact
      : null;
  } catch {
    return null;
  }
}

export function staticGatesAreCurrent(
  staticGates: EligibilityStaticGates | undefined,
): staticGates is EligibilityStaticGates {
  return (
    staticGates?.version === STATIC_GATES_VERSION &&
    staticGates.rulesSha256 === staticGateRulesSha256()
  );
}

/**
 * Whether a freeze under `policy` may admit an eligible symbol with this artifact: under policy v7
 * only with static gates of the current rules that passed or flagged. Earlier policies predate the
 * static gates and admit every eligible artifact.
 */
export function freezeAdmitsArtifact(
  policy: string | undefined,
  artifact: Pick<EligibilityArtifact, "staticGates">,
): boolean {
  if (policy !== ELIGIBILITY_POLICY_VERSION) return true;
  return (
    staticGatesAreCurrent(artifact.staticGates) &&
    (artifact.staticGates.outcome === "pass" || artifact.staticGates.outcome === "flag")
  );
}

export function staticGateDirection(framework: string): StaticGateDirection {
  if (framework === "vue") return "vue-2-to-3";
  if (framework === "react") return "react-17-to-18";
  throw new Error(`Static gates kennen kein Framework ${JSON.stringify(framework)}`);
}

export function artifactStaticGates(result: StaticGateResult): EligibilityStaticGates {
  return {
    version: result.version,
    rulesSha256: result.rulesSha256,
    outcome: result.outcome,
    checks: result.checks,
    trees: result.trees,
  };
}

/** The gate fields are new in v7; carried-over execution evidence is compared without them. */
function withoutStaticGateInput(input: EligibilityInput): EligibilityInput {
  const { staticGatesVersion: _version, staticGateRulesSha256: _rules, ...rest } = input;
  return rest;
}

export function executionInputsCompatible(
  left: EligibilityInput,
  right: EligibilityInput,
): boolean {
  return eligibilityInputsCompatible(withoutStaticGateInput(left), withoutStaticGateInput(right));
}

/**
 * Compatibility of a stored artifact's input with a freshly built one. A v2 artifact (policy v6,
 * no static gates) is compared on its execution identity, so host runs on v6 corpora keep working;
 * from v3 on the static-gate rules hash is part of the identity.
 */
export function artifactInputsCompatible(
  artifactInput: EligibilityInput,
  expected: EligibilityInput,
): boolean {
  return artifactInput.staticGateRulesSha256 === undefined
    ? executionInputsCompatible(artifactInput, expected)
    : eligibilityInputsCompatible(artifactInput, expected);
}

function rulesHashNote(artifactRules: string | undefined, expectedRules?: string): string {
  return artifactRules !== undefined &&
    expectedRules !== undefined &&
    artifactRules !== expectedRules
    ? ` (static-gate rules ${artifactRules} in the artifact, ${expectedRules} current)`
    : "";
}

function baselineProvesSensitivity(
  baseline: EligibilityArtifact["baseline"],
): baseline is NonNullable<EligibilityArtifact["baseline"]> {
  return Boolean(
    baseline &&
    baseline.pass === false &&
    (baseline.execError === false ||
      ["collection", "pretest-failed"].includes(baseline.failureReason ?? "")),
  );
}

function artifactHasTerminalGateEvidence(artifact: EligibilityArtifact): boolean {
  if (artifact.status === "excluded-static-gate") {
    return (
      artifact.eligibility?.eligible === false &&
      staticGatesAreCurrent(artifact.staticGates) &&
      artifact.staticGates.outcome === "reject"
    );
  }
  if (!artifact.goldCanary || !artifact.eligibility) return false;
  if (artifact.goldCanary.pass === true && artifact.goldCanary.execError === false) {
    // Artefakte vor Policy v6 tragen vakuose Gold-Canaries (Suite komplett übersprungen) als
    // "pass"; sie gelten nicht als terminale Evidenz und werden neu bewertet.
    if (
      !goldCanaryExecutedTests({
        ok: artifact.goldCanary.pass === true,
        numPassed: artifact.goldCanary.numPassed ?? 0,
      })
    ) {
      return false;
    }
    if (artifact.status === "eligible") {
      return artifact.eligibility.eligible === true && baselineProvesSensitivity(artifact.baseline);
    }
    if (artifact.status === "excluded-baseline-passed") {
      return (
        artifact.eligibility.eligible === false &&
        artifact.baseline?.pass === true &&
        artifact.baseline.execError === false
      );
    }
    return false;
  }
  return (
    artifact.status === "excluded-gold-canary-failed" &&
    artifact.eligibility.eligible === null &&
    artifact.goldCanary.pass === false &&
    (artifact.goldCanary.execError === false ||
      (NON_SETUP_GOLD_FAILURES as readonly string[]).includes(
        artifact.goldCanary.failureReason ?? "",
      ))
  );
}

function staticGatesMatchStatus(artifact: EligibilityArtifact): boolean {
  if (!staticGatesAreCurrent(artifact.staticGates)) return false;
  const outcome = artifact.staticGates.outcome;
  return artifact.status === "excluded-static-gate"
    ? outcome === "reject"
    : outcome === "pass" || outcome === "flag";
}

/**
 * The artifact as it stood before a static-gate reject: the rejected artifact with its prior
 * status restored, the artifact itself when it was never rejected, or null when the reject
 * carries no execution evidence.
 */
export function restorableExecutionArtifact(
  artifact: EligibilityArtifact,
): EligibilityArtifact | null {
  if (artifact.status !== "excluded-static-gate") return artifact;
  if (!artifact.priorEvaluation || !artifact.goldCanary) return null;
  const { priorEvaluation, ...rest } = artifact;
  return { ...rest, status: priorEvaluation.status, eligibility: priorEvaluation.eligibility };
}

function withStaticGateReject(
  artifact: EligibilityArtifact,
  gates: StaticGateResult,
): EligibilityArtifact {
  return {
    ...artifact,
    status: "excluded-static-gate",
    eligibility: { eligible: false, reason: `static-gate:${firstRejectReason(gates)}` },
    priorEvaluation: { status: artifact.status, eligibility: artifact.eligibility },
  };
}

/** Complete reuse under v7: current static gates plus terminal execution or gate evidence. */
export function canReuseEligibilityArtifact(
  artifact: EligibilityArtifact | null,
  input: EligibilityInput,
  task: EligibilityTask,
): artifact is EligibilityArtifact {
  const sameCurrentPolicy = artifact?.input.policy === ELIGIBILITY_POLICY;
  const compatibleLegacySuccess =
    artifact?.status === "eligible" || artifact?.status === "excluded-baseline-passed";
  return (
    artifact?.task.repo === task.repo &&
    artifact.task.symbolId === task.symbolId &&
    artifact.schemaVersion === ELIGIBILITY_SCHEMA &&
    staticGatesMatchStatus(artifact) &&
    eligibilityInputsCompatible(artifact.input, input) &&
    artifactHasTerminalGateEvidence(artifact) &&
    (sameCurrentPolicy || compatibleLegacySuccess)
  );
}

/**
 * Gold and baseline runs of an earlier artifact stay valid when only the static gates are missing
 * or stale: the gates are recomputed and the execution evidence is carried over. A static-gate
 * reject that kept its prior evaluation counts with that prior evaluation.
 */
export function canReuseExecutionEvidence(
  stored: EligibilityArtifact | null,
  input: EligibilityInput,
  task: EligibilityTask,
): stored is EligibilityArtifact {
  const artifact = stored && restorableExecutionArtifact(stored);
  if (!artifact || artifact.status === "excluded-static-gate" || !artifact.goldCanary) return false;
  const compatibleLegacySuccess =
    artifact.status === "eligible" || artifact.status === "excluded-baseline-passed";
  return (
    artifact.task.repo === task.repo &&
    artifact.task.symbolId === task.symbolId &&
    executionInputsCompatible(artifact.input, input) &&
    artifactHasTerminalGateEvidence(artifact) &&
    (EXECUTION_EVIDENCE_POLICIES.includes(artifact.input.policy) || compatibleLegacySuccess)
  );
}

/** v3 artifact that carries reused execution evidence plus the current static gates. */
export function upgradeEligibilityArtifact(
  existing: EligibilityArtifact,
  input: EligibilityInput,
  staticGates: EligibilityStaticGates,
  generatedAt: string = new Date().toISOString(),
): EligibilityArtifact {
  return {
    ...existing,
    schemaVersion: ELIGIBILITY_SCHEMA,
    generatedAt,
    input,
    baseline: existing.baseline
      ? { ...existing.baseline, redKind: classifyBaselineRedKind(existing.baseline) }
      : null,
    staticGates,
  };
}

/** Input of a carried-over artifact: its execution identity plus the current policy and gates. */
export function upgradedEligibilityInput(input: EligibilityInput): EligibilityInput {
  const {
    fingerprintSha256: _fingerprint,
    staticGatesVersion: _version,
    staticGateRulesSha256: _rules,
    ...rest
  } = input;
  const core: Omit<EligibilityInput, "fingerprintSha256"> = {
    ...rest,
    policy: ELIGIBILITY_POLICY,
    staticGatesVersion: STATIC_GATES_VERSION,
    staticGateRulesSha256: staticGateRulesSha256(),
  };
  return { ...core, fingerprintSha256: eligibilityFingerprintValue(core) };
}

/**
 * Offline upgrade of a stored artifact (static-gates CLI): adds the static gates to terminal
 * execution evidence. Returns null when the gates cannot decide or the closure changed through G1,
 * because such tasks need a regular pipeline run.
 */
export function applyStaticGatesToArtifact(
  existing: EligibilityArtifact,
  gates: StaticGateResult,
  generatedAt: string = new Date().toISOString(),
): EligibilityArtifact | null {
  if (gates.outcome === "unavailable" || gates.closureChangedByG1) return null;
  const prior = restorableExecutionArtifact(existing);
  if (!prior || !prior.goldCanary || !artifactHasTerminalGateEvidence(prior)) return null;
  const upgraded = upgradeEligibilityArtifact(
    prior,
    upgradedEligibilityInput(prior.input),
    artifactStaticGates(gates),
    generatedAt,
  );
  return gates.outcome === "reject" ? withStaticGateReject(upgraded, gates) : upgraded;
}

let cachedStaticGateContext: { key: string; context: StaticGateContext } | null = null;

function staticGateContextFor(
  direction: StaticGateDirection,
  beforeDir: string,
  afterDir: string,
  packageRoot: string,
): StaticGateContext {
  const key = [direction, beforeDir, afterDir, packageRoot].join("\0");
  if (cachedStaticGateContext?.key !== key) {
    cachedStaticGateContext = {
      key,
      context: createStaticGateContext({ direction, beforeDir, afterDir, packageRoot }),
    };
  }
  return cachedStaticGateContext.context;
}

/** Static gates of one symbol inside the qualification work directory. */
export function computeStaticGates(options: {
  framework: string;
  beforeDir: string;
  afterDir: string;
  symbol: SymbolOut;
  context?: StaticGateContext;
}): StaticGateResult {
  if (!fs.existsSync(options.beforeDir) || !fs.existsSync(options.afterDir)) {
    return unavailableStaticGates("tree-missing");
  }
  let result: StaticGateResult;
  try {
    const context =
      options.context ??
      staticGateContextFor(
        staticGateDirection(options.framework),
        options.beforeDir,
        options.afterDir,
        options.symbol.packageRoot ?? ".",
      );
    result = evaluateStaticGates(options.symbol, context);
  } catch (error) {
    return unavailableStaticGates(error instanceof Error ? error.message : String(error));
  }
  // A closure that still contains test infrastructure was extracted before the G1 filter; its
  // execution evidence no longer matches the task definition, so the symbols need re-extraction.
  if (result.closureChangedByG1 && result.outcome !== "reject") {
    return {
      ...result,
      outcome: "unavailable",
      checks: [
        ...result.checks,
        {
          gate: "G1",
          result: "flag",
          reason: "closure-changed-by-g1",
          details: { files: result.removedByG1 },
        },
      ],
    };
  }
  return result;
}

function coverageFreeFeatures(symbol: SymbolOut, runner: string): SymbolFeatures {
  return {
    ...symbol.features,
    coverageStatementsPct: null,
    coverageBranchesPct: null,
    coverageStatus: ["jest", "vitest"].includes(runner) ? "unavailable" : "not-supported",
  };
}

export function goldCanaryCacheKey(
  input: EligibilityInput,
  testFiles: string[],
  packageRoot: string,
): string {
  return sha256Bytes(
    stableJson({
      afterTreeSha256: input.afterTreeSha256,
      testPlan: input.testPlan,
      testFiles: [...testFiles].sort(),
      packageRoot,
      runnerPackageVersion: input.runnerPackageVersion,
      timeoutMs: input.timeoutMs,
    }),
  );
}

export function evaluateEligibility(options: {
  repoRoot: string;
  workDir: string;
  dataRoot: string;
  task: EligibilityTask;
  symbol: SymbolOut;
  runnerFallback?: any;
  timeoutMs?: number;
  afterTreeSha256?: string;
  force?: boolean;
  qualificationGit?: GitProvenance;
  goldCache?: Map<string, ScopedRun>;
  workspace?: QualificationWorkspace;
  collectCoverage?: boolean;
  staticGateContext?: StaticGateContext;
}): EligibilityArtifact {
  const beforeDir = path.join(options.workDir, "before");
  const afterDir = path.join(options.workDir, "after");
  const input = buildEligibilityInput({
    beforeDir,
    afterDir,
    symbol: options.symbol,
    runnerFallback: options.runnerFallback,
    timeoutMs: options.timeoutMs,
    afterTreeSha256: options.afterTreeSha256,
  });
  const artifactPath = eligibilityArtifactPath(
    options.dataRoot,
    options.task.repo,
    options.task.symbolId,
  );
  const existing = readEligibilityArtifact(artifactPath);
  if (!options.force && canReuseEligibilityArtifact(existing, input, options.task)) return existing;

  const git = options.qualificationGit ?? resolveGitProvenance(options.repoRoot);
  const plan = input.testPlan;
  const gates = computeStaticGates({
    framework: options.task.framework,
    beforeDir,
    afterDir,
    symbol: options.symbol,
    context: options.staticGateContext,
  });
  const staticGates = artifactStaticGates(gates);
  if (
    gates.outcome === "reject" &&
    !options.force &&
    canReuseExecutionEvidence(existing, input, options.task)
  ) {
    const rejected = withStaticGateReject(
      upgradeEligibilityArtifact(restorableExecutionArtifact(existing)!, input, staticGates),
      gates,
    );
    writeJsonAtomic(artifactPath, rejected);
    return rejected;
  }
  if (gates.outcome === "reject" || gates.outcome === "unavailable") {
    const rejected = gates.outcome === "reject";
    const features = coverageFreeFeatures(options.symbol, plan.runner);
    const artifact: EligibilityArtifact = {
      schemaVersion: ELIGIBILITY_SCHEMA,
      generatedAt: new Date().toISOString(),
      task: options.task,
      status: rejected ? "excluded-static-gate" : "setup-error",
      eligibility: rejected
        ? { eligible: false, reason: `static-gate:${firstRejectReason(gates)}` }
        : { eligible: null, reason: "setup-error", setupStage: "static-gates" },
      input,
      provenance: { qualificationGitSha: git.sha, qualificationGitDirty: git.dirty },
      runtime: {
        runner: plan.runner,
        testFiles: options.symbol.testFiles,
        nodeVersion: process.version,
        runnerPackageVersion: input.runnerPackageVersion,
      },
      goldCanary: null,
      baseline: null,
      staticGates,
      features,
      featureSha256: symbolFeaturesSha256(features),
    };
    writeJsonAtomic(artifactPath, artifact);
    return artifact;
  }
  if (!options.force && canReuseExecutionEvidence(existing, input, options.task)) {
    const upgraded = upgradeEligibilityArtifact(
      restorableExecutionArtifact(existing)!,
      input,
      staticGates,
    );
    writeJsonAtomic(artifactPath, upgraded);
    return upgraded;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = path.join(
    options.workDir,
    "qualification-runs",
    `${eligibilityArtifactName(options.task.repo, options.task.symbolId).replace(/\.json$/, "")}__${stamp}`,
  );
  const treeDir = options.workspace?.treeDir ?? path.join(runDir, "tree");
  const packageRoot = options.symbol.packageRoot ?? ".";
  const goldKey = goldCanaryCacheKey(input, options.symbol.testFiles, packageRoot);
  // --force invalidiert persistierte Symbolartefakte, nicht den frischen Cache dieses Workers.
  const cachedGold = options.goldCache?.get(goldKey);
  let treeMaterialized = false;
  const ensureTree = (): void => {
    if (treeMaterialized) return;
    if (options.workspace?.initialized) {
      options.workspace.beforeReset?.();
      resetMaterializedTree(afterDir, treeDir, [...(options.workspace.dirtyFiles ?? [])]);
      options.workspace.dirtyFiles?.clear();
      options.workspace.resets = (options.workspace.resets ?? 0) + 1;
    } else {
      options.workspace?.beforeInitialize?.();
      materializeTree(afterDir, treeDir);
      if (options.workspace) {
        options.workspace.initialized = true;
        options.workspace.materializations = (options.workspace.materializations ?? 0) + 1;
      }
    }
    treeMaterialized = true;
  };
  if (!cachedGold) ensureTree();
  const goldRun =
    cachedGold ?? runScoped(treeDir, plan, options.symbol.testFiles, input.timeoutMs, packageRoot);
  if (!cachedGold) options.goldCache?.set(goldKey, goldRun);
  const goldExecutedTests = goldCanaryExecutedTests(goldRun);
  let baselineRun: ScopedRun | null = null;
  if (goldExecutedTests) {
    ensureTree();
    for (const pair of options.symbol.filePairs) {
      if (!pair.before) continue;
      const content = fs.readFileSync(path.join(beforeDir, pair.before), "utf8");
      if (!writeInto(treeDir, pair.after, content)) {
        throw new Error(`Unsicherer Zielpfad im Eligibility-Gate: ${pair.after}`);
      }
      options.workspace?.dirtyFiles?.add(pair.after);
    }
    baselineRun = runScoped(treeDir, plan, options.symbol.testFiles, input.timeoutMs, packageRoot);
  }

  const status = classifyEligibilityRuns(goldRun, baselineRun);
  // Coverage ist kein Eligibility-Gate. Standardmäßig bleibt sie deshalb in der schnellen
  // Corpus-Qualifikation aus und kann als deterministische Enrichment-Phase gezielt für
  // tatsächlich eligible Symbole erhoben werden.
  let coverage: ScopedRun["coverage"] = null;
  if (
    options.collectCoverage === true &&
    status === "eligible" &&
    ["jest", "vitest"].includes(plan.runner)
  ) {
    treeMaterialized = false;
    ensureTree();
    const coverageRun = runScoped(
      treeDir,
      plan,
      options.symbol.testFiles,
      input.timeoutMs,
      packageRoot,
      options.symbol.afterFiles,
    );
    coverage = coverageRun.coverage ?? null;
  }
  const features: SymbolFeatures = {
    ...options.symbol.features,
    coverageStatementsPct:
      coverage?.statementsPct == null ? null : Math.round(coverage.statementsPct * 10) / 10,
    coverageBranchesPct:
      coverage?.branchesPct == null ? null : Math.round(coverage.branchesPct * 10) / 10,
    coverageStatus:
      coverage?.statementsPct != null
        ? "measured"
        : ["jest", "vitest"].includes(plan.runner)
          ? "unavailable"
          : "not-supported",
  };
  const setupStage =
    status !== "setup-error" ? undefined : !goldExecutedTests ? "gold-canary" : "baseline";
  const artifact: EligibilityArtifact = {
    schemaVersion: ELIGIBILITY_SCHEMA,
    generatedAt: new Date().toISOString(),
    task: options.task,
    status,
    eligibility: {
      eligible: status === "setup-error" || !goldExecutedTests ? null : !baselineRun!.ok,
      reason:
        status === "setup-error"
          ? "setup-error"
          : !goldExecutedTests
            ? "gold-canary-failed"
            : baselineRun!.ok
              ? "baseline-passed"
              : "baseline-failed",
      ...(setupStage ? { setupStage } : {}),
    },
    input,
    provenance: {
      qualificationGitSha: git.sha,
      qualificationGitDirty: git.dirty,
    },
    runtime: {
      runner: plan.runner,
      testFiles: options.symbol.testFiles,
      nodeVersion: process.version,
      runnerPackageVersion: input.runnerPackageVersion,
    },
    goldCanary: goldGateResult(goldRun),
    baseline: baselineRun ? withRedKind(gateResult(baselineRun)) : null,
    staticGates,
    features,
    featureSha256: symbolFeaturesSha256(features),
  };
  writeJsonAtomic(artifactPath, artifact);

  // Abgeschlossene Gates sind vollständig im getrackten Artefakt dokumentiert. Nur bei einem
  // Infrastruktur-/Setupabbruch bleibt der Baum für die Diagnose erhalten.
  if (!options.workspace && status !== "setup-error") {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
  return artifact;
}

export function assertEligibleArtifact(options: {
  artifactPath: string;
  expectedSha256?: string;
  repo: string;
  symbolId: string;
  expectedInput?: EligibilityInput;
}): EligibilityArtifact {
  const artifact = readEligibilityArtifact(options.artifactPath);
  if (!artifact)
    throw new Error(`Eligibility-Artefakt fehlt oder ist ungültig: ${options.artifactPath}`);
  if (options.expectedSha256 && hashFile(options.artifactPath) !== options.expectedSha256) {
    throw new Error(`Eligibility-Artefakt weicht vom Korpus-Freeze ab: ${options.artifactPath}`);
  }
  if (artifact.task.repo !== options.repo || artifact.task.symbolId !== options.symbolId) {
    throw new Error(`Eligibility-Artefakt gehört zu einem anderen Task: ${options.artifactPath}`);
  }
  if (artifact.status !== "eligible" || artifact.eligibility.eligible !== true) {
    throw new Error(
      `Task ist nicht vorqualifiziert eligible: ${options.repo} :: ${options.symbolId}`,
    );
  }
  if (
    artifact.goldCanary?.pass !== true ||
    artifact.goldCanary.execError !== false ||
    !baselineProvesSensitivity(artifact.baseline)
  ) {
    throw new Error(
      `Eligibility-Artefakt belegt keine grüne Gold-Canary mit roter Baseline: ${options.repo} :: ${options.symbolId}`,
    );
  }
  // v2 artifacts (policy v6) predate the static gates and stay valid for host runs on v6 corpora.
  const legacy =
    artifact.schemaVersion === LEGACY_ELIGIBILITY_SCHEMA && artifact.staticGates === undefined;
  if (
    !legacy &&
    (!staticGatesAreCurrent(artifact.staticGates) ||
      !["pass", "flag"].includes(artifact.staticGates.outcome))
  ) {
    throw new Error(
      `Eligibility-Artefakt trägt keine aktuellen bestandenen Static Gates: ${options.repo} :: ${options.symbolId}` +
        rulesHashNote(artifact.staticGates?.rulesSha256 ?? "none", staticGateRulesSha256()),
    );
  }
  if (options.expectedInput && !artifactInputsCompatible(artifact.input, options.expectedInput)) {
    throw new Error(
      `Eligibility-Eingaben haben sich seit der Qualifikation geändert: ${options.repo} :: ${options.symbolId}` +
        rulesHashNote(
          artifact.input.staticGateRulesSha256,
          options.expectedInput.staticGateRulesSha256,
        ),
    );
  }
  return artifact;
}
