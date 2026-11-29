import type { Candidate } from "./types.js";
import {
  PREFLIGHT_SYMBOL_POLICY_VERSION,
  SYMBOL_DOCUMENT_SCHEMA,
  SYMBOL_POLICY_VERSION,
} from "./symbol-policy.js";
import {
  LEGACY_VALIDATION_POLICY_VERSION,
  VALIDATION_POLICY_VERSION,
  VALIDATION_PROTOCOL,
  VALIDATION_SCHEMA_VERSION,
} from "./harness-policy.js";

const packageRootMatches = (candidate: Candidate, artifact: any): boolean =>
  (artifact?.packageRoot ?? ".") === (candidate.packageRoot ?? ".");

export function validationMatchesCandidate(candidate: Candidate, validation: any): boolean {
  return (
    validationUsesSupportedProtocol(validation) &&
    validation?.before?.sha === candidate.before.sha &&
    validation?.after?.sha === candidate.after.sha &&
    packageRootMatches(candidate, validation)
  );
}

export function validationUsesSupportedProtocol(validation: any): boolean {
  const currentProtocol =
    validation?.schemaVersion === VALIDATION_SCHEMA_VERSION &&
    validation?.policyVersion === VALIDATION_POLICY_VERSION &&
    validation?.protocol?.beforeBuilds === VALIDATION_PROTOCOL.beforeBuilds &&
    validation?.protocol?.beforeTests === VALIDATION_PROTOCOL.beforeTests &&
    validation?.protocol?.afterBuilds === VALIDATION_PROTOCOL.afterBuilds &&
    validation?.protocol?.afterTests === VALIDATION_PROTOCOL.afterTests;
  // Die Vorgängerpolicy unterscheidet sich ausschließlich in der Umgebungswahl. Ihr grüner Nachweis
  // bleibt damit gültig; ein roter Nachweis belegt dagegen nur die alte Umgebung und darf kein
  // Ausschlusscache sein — genau diese Paare sind unter der neuen Policy wieder offen.
  const greenLegacyProtocol =
    validation?.schemaVersion === VALIDATION_SCHEMA_VERSION &&
    validation?.policyVersion === LEGACY_VALIDATION_POLICY_VERSION &&
    validation?.pairStableGreen === true &&
    validation?.protocol?.beforeBuilds === VALIDATION_PROTOCOL.beforeBuilds &&
    validation?.protocol?.beforeTests === VALIDATION_PROTOCOL.beforeTests &&
    validation?.protocol?.afterBuilds === VALIDATION_PROTOCOL.afterBuilds &&
    validation?.protocol?.afterTests === VALIDATION_PROTOCOL.afterTests;
  // Grüne v14-Nachweise mit doppelten Volltests galten schon unter v15 als stärkere Evidenz; ein
  // Neulauf würde bei diesen Paaren nur Flakiness-Risiko ohne Erkenntnisgewinn einführen.
  const greenStrongerV14Protocol =
    validation?.schemaVersion === "version-validation-v2" &&
    validation?.policyVersion === "version-validation-policy-v14" &&
    validation?.pairStableGreen === true &&
    validation?.repetitionCount >= 2;
  return currentProtocol || greenLegacyProtocol || greenStrongerV14Protocol;
}

export function symbolsMatchCandidate(candidate: Candidate, symbols: any): boolean {
  return (
    symbols?.schemaVersion === SYMBOL_DOCUMENT_SCHEMA &&
    symbols?.policyVersion === SYMBOL_POLICY_VERSION &&
    symbols?.pair?.beforeSha === candidate.before.sha &&
    symbols?.pair?.afterSha === candidate.after.sha &&
    packageRootMatches(candidate, symbols)
  );
}

export function preflightMatchesCandidate(candidate: Candidate, preflight: any): boolean {
  return (
    preflight?.policyVersion === PREFLIGHT_SYMBOL_POLICY_VERSION &&
    preflight?.pair?.beforeSha === candidate.before.sha &&
    preflight?.pair?.afterSha === candidate.after.sha &&
    packageRootMatches(candidate, preflight)
  );
}
