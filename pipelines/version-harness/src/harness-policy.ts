/** Methodisch relevante, pro Experiment unveränderliche Ausführungsregeln. */
/** v16: Umgebungswahl (pnpm-Major, Node-Major, kein Host-Node-Fallback) statt Install-Erfolgsheuristik. */
export const VALIDATION_POLICY_VERSION = "version-validation-policy-v16";
export const LEGACY_VALIDATION_POLICY_VERSION = "version-validation-policy-v15";
export const VALIDATION_SCHEMA_VERSION = "version-validation-v3";
/** [DECISION/setup] Große Monorepo-Vollsuiten erhalten 30 Minuten; übrige Schritte bleiben bei 10. */
export const VALIDATION_FULL_TEST_TIMEOUT_MS = 30 * 60_000;
export const VALIDATION_COMMAND_TIMEOUT_MS = 10 * 60_000;
/**
 * [DECISION/setup] Workspace-/Monorepo-Builds bauen vor dem Zielpaket dessen Geschwisterpakete und
 * erreichten reproduzierbar die Zehnminutengrenze; sie erhalten dasselbe Budget wie die Vollsuite.
 */
export const VALIDATION_WORKSPACE_BUILD_TIMEOUT_MS = 30 * 60_000;
/** [DECISION/setup] Höchstzahl zusätzlicher, jeweils älterer LTS-Versuche nach einem Engine-Fehler. */
export const HISTORICAL_NODE_RETRY_LIMIT = 2;
export const VALIDATION_PROTOCOL = Object.freeze({
  beforeBuilds: 1,
  beforeTests: 1,
  afterBuilds: 1,
  afterTests: 2,
});
/** v6: Gold-Canary verlangt ≥ 1 ausgeführten, bestandenen Test (kein vakuoser Pass). */
export const PREVIOUS_ELIGIBILITY_POLICY_VERSION = "corpus-gold-pass-baseline-must-fail-v6";
/** v7: model-free static gates run before gold (decisions/version-eligibility-v7.md). */
export const ELIGIBILITY_POLICY_VERSION = "corpus-gold-pass-baseline-must-fail-static-gates-v7";

export const HARNESS_POLICY = Object.freeze({
  eligibilityPolicy: ELIGIBILITY_POLICY_VERSION,
  eligibilityGatePhase: "corpus-qualification",
  runtimeGateExecution: false,
  requireCompleteOutput: false,
  closureInitialization: "before-transplant-v1",
  outputContract: "search-replace-or-changed-file-v1",
  promptContextPolicy: "full-closure-entry-first-hidden-tests-v1",
  postPassValidationPolicy: "scoped-test-then-native-typecheck-build-v1",
  testPlanPolicy: "native-script",
  testFailureTaxonomy: "test-process-v4",
  validationPolicy: VALIDATION_POLICY_VERSION,
});
