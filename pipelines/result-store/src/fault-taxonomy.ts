import registryJson from "../taxonomy/error-taxonomy.v2.json";

export const TAXONOMY_VERSION = "2.0";
export const TAXONOMY_SCHEMA_VERSION = "error-taxonomy-registry-v2";

export type EvaluationValidity =
  | "EVALUATION_VALID"
  | "EVALUATION_INVALID_BASELINE"
  | "EVALUATION_INVALID_HARNESS"
  | "EVALUATION_INVALID_ORACLE"
  | "EVALUATION_INVALID_INFRASTRUCTURE"
  | "EVALUATION_INVALID_FLAKY"
  | "EVALUATION_UNDETERMINED";

export type ObservableOutcome =
  | "OUTCOME_PASS"
  | "OUTCOME_ARTIFACT_FAILURE"
  | "OUTCOME_INTEGRITY_FAILURE"
  | "OUTCOME_DEPENDENCY_FAILURE"
  | "OUTCOME_STATIC_FAILURE"
  | "OUTCOME_TEST_DISCOVERY_FAILURE"
  | "OUTCOME_RUNTIME_FAILURE"
  | "OUTCOME_TIMEOUT"
  | "OUTCOME_ASSERTION_FAILURE"
  | "OUTCOME_NONFUNCTIONAL_FAILURE"
  | "OUTCOME_NOT_EVALUABLE";

export type StaticFailureSubtype =
  | "PARSE"
  | "TEMPLATE_JSX"
  | "TYPECHECK"
  | "MODULE_RESOLUTION"
  | "FRAMEWORK_COMPILER"
  | "BUNDLE"
  | "CONFIGURATION";

export type RootCauseFamily =
  | "ROOT_CAUSE_TASK_COMPLIANCE"
  | "ROOT_CAUSE_REPOSITORY_INTEGRATION"
  | "ROOT_CAUSE_PROGRAMMING_LANGUAGE"
  | "ROOT_CAUSE_FRAMEWORK_SEMANTICS"
  | "ROOT_CAUSE_APPLICATION_LOGIC"
  | "ROOT_CAUSE_ECOSYSTEM_LIMITATION";

export type FaultQualifier = "MISSING" | "INCORRECT" | "EXTRANEOUS";
export type ClassificationConfidence = "HIGH" | "MEDIUM" | "LOW";
export type ClassificationStatus =
  | "PROVISIONAL"
  | "VALIDATED"
  | "CONFIRMED"
  | "REVISED"
  | "UNDETERMINED";

export interface TaxonomyRegistry {
  schemaVersion: string;
  taxonomyVersion: string;
  validity: EvaluationValidity[];
  outcomes: ObservableOutcome[];
  staticSubtypes: StaticFailureSubtype[];
  rootCauses: Record<RootCauseFamily, string[]>;
  qualifiers: FaultQualifier[];
  migrationMechanisms: string[];
  lifecycle: string[];
  confidence: ClassificationConfidence[];
  classificationStatus: ClassificationStatus[];
}

const expectedValidity: EvaluationValidity[] = [
  "EVALUATION_VALID",
  "EVALUATION_INVALID_BASELINE",
  "EVALUATION_INVALID_HARNESS",
  "EVALUATION_INVALID_ORACLE",
  "EVALUATION_INVALID_INFRASTRUCTURE",
  "EVALUATION_INVALID_FLAKY",
  "EVALUATION_UNDETERMINED",
];

const expectedOutcomes: ObservableOutcome[] = [
  "OUTCOME_PASS",
  "OUTCOME_ARTIFACT_FAILURE",
  "OUTCOME_INTEGRITY_FAILURE",
  "OUTCOME_DEPENDENCY_FAILURE",
  "OUTCOME_STATIC_FAILURE",
  "OUTCOME_TEST_DISCOVERY_FAILURE",
  "OUTCOME_RUNTIME_FAILURE",
  "OUTCOME_TIMEOUT",
  "OUTCOME_ASSERTION_FAILURE",
  "OUTCOME_NONFUNCTIONAL_FAILURE",
  "OUTCOME_NOT_EVALUABLE",
];

const expectedFamilies: RootCauseFamily[] = [
  "ROOT_CAUSE_TASK_COMPLIANCE",
  "ROOT_CAUSE_REPOSITORY_INTEGRATION",
  "ROOT_CAUSE_PROGRAMMING_LANGUAGE",
  "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
  "ROOT_CAUSE_APPLICATION_LOGIC",
  "ROOT_CAUSE_ECOSYSTEM_LIMITATION",
];

function sameValues(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    [...actual].sort().every((value, index) => value === [...expected].sort()[index])
  );
}

export function validateTaxonomyRegistry(value: unknown): TaxonomyRegistry {
  if (!value || typeof value !== "object") {
    throw new Error("Taxonomie-Registry ist kein Objekt.");
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== TAXONOMY_SCHEMA_VERSION) {
    throw new Error(`Unbekannte Taxonomie-Schemaversion: ${String(candidate.schemaVersion)}`);
  }
  if (candidate.taxonomyVersion !== TAXONOMY_VERSION) {
    throw new Error(`Unbekannte Taxonomieversion: ${String(candidate.taxonomyVersion)}`);
  }
  if (!Array.isArray(candidate.validity) || !sameValues(candidate.validity, expectedValidity)) {
    throw new Error("Evaluationsregistry ist unvollständig oder enthält unbekannte Codes.");
  }
  if (!Array.isArray(candidate.outcomes) || !sameValues(candidate.outcomes, expectedOutcomes)) {
    throw new Error("Outcome-Registry ist unvollständig oder enthält unbekannte Codes.");
  }
  if (!candidate.rootCauses || typeof candidate.rootCauses !== "object") {
    throw new Error("Root-Cause-Registry fehlt.");
  }
  const rootCauses = candidate.rootCauses as Record<string, unknown>;
  if (!sameValues(Object.keys(rootCauses), expectedFamilies)) {
    throw new Error("Root-Cause-Registry ist unvollständig oder enthält unbekannte Familien.");
  }
  for (const family of expectedFamilies) {
    if (!Array.isArray(rootCauses[family]) || rootCauses[family].length === 0) {
      throw new Error(`Root-Cause-Familie ${family} besitzt keine Subtypen.`);
    }
  }
  return value as TaxonomyRegistry;
}

export const taxonomyRegistry = validateTaxonomyRegistry(registryJson);

export function rootCauseSubtypeAllowed(family: RootCauseFamily, subtype: string): boolean {
  return taxonomyRegistry.rootCauses[family].includes(subtype);
}
