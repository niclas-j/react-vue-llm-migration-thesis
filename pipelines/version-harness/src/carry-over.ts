/**
 * Übertrag einer bestehenden Qualifikation über eine Symbolpolicy-Anhebung ohne Installation,
 * Build und Eligibility-Neulauf.
 *
 * Voraussetzung ist ein doppelter Gleichheitsnachweis auf dem kanonischen Symbol-Fingerprint:
 * (a) der neue Preflight gleicht dem Preflight, der unter der alten Policy galt, d. h. die
 * Codeänderung ist für dieses Repository im installationsfreien Pfad unsichtbar, und
 * (b) der neue Preflight gleicht der alten Voll-Extraktion, d. h. Installation und Build hatten
 * für dieses Repository keinen Einfluss auf die Symbole. Jeder Zweifel führt in den Vollpfad.
 */
import * as path from "node:path";
import { readJsonOrNull, sha256Bytes, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { stableJson } from "../../experiment-core/src/matrix.js";
import { preflightMatchesCandidate, validationMatchesCandidate } from "./artifact-cache.js";
import { ELIGIBILITY_POLICY } from "./eligibility.js";
import { VALIDATION_POLICY_VERSION } from "./harness-policy.js";
import type { ManualExclusionOverlay } from "./manual-exclusions.js";
import {
  PIPELINE_STATE_SCHEMA,
  symbolEvidenceIsCurrent,
  symbolFingerprint,
  type PipelineCarryOver,
  type RepositoryPipelineState,
} from "./pipeline-state.js";
import {
  PREFLIGHT_POLICY_BY_SYMBOL_POLICY,
  PREFLIGHT_SYMBOL_POLICY_VERSION,
  SYMBOL_DOCUMENT_SCHEMA,
  SYMBOL_POLICY_VERSION,
} from "./symbol-policy.js";
import type { Candidate } from "./types.js";

/**
 * Alle fachlichen Symbolfelder außer den deskriptiven `features`. Die Features hängen nur an
 * den hier bereits verglichenen Datei- und Testmengen; sie bleiben im übernommenen
 * symbols.json unverändert und damit an die bestehenden Eligibility-Artefakte gebunden.
 */
export const CARRY_OVER_SYMBOL_FIELDS = [
  "id",
  "stufe",
  "packageRoot",
  "afterFiles",
  "beforeFiles",
  "filePairs",
  "testFiles",
  "beforeTestFiles",
  "affected",
  "neu",
  "runnable",
  "directTestsBothSides",
  "matchUnambiguous",
  "strictTypeScript",
  "languageBefore",
  "languageAfter",
  "languageTransition",
  "languageClass",
  "exportsExpected",
] as const;

function canonicalFilePair(pair: any): Record<string, unknown> {
  return {
    after: pair?.after ?? null,
    before: pair?.before ?? null,
    matchMethod: pair?.matchMethod ?? null,
    ambiguous: pair?.ambiguous ?? null,
  };
}

function canonicalSymbol(symbol: any): Record<string, unknown> {
  const canonical: Record<string, unknown> = {};
  for (const field of CARRY_OVER_SYMBOL_FIELDS) {
    const value = symbol?.[field];
    canonical[field] =
      field === "filePairs" && Array.isArray(value)
        ? value.map(canonicalFilePair)
        : field === "packageRoot"
          ? (value ?? ".")
          : (value ?? null);
  }
  return canonical;
}

/**
 * Kanonische, id-sortierte Form eines Preflight- oder Voll-Symboldokuments. Arrays innerhalb
 * eines Symbols behalten ihre Reihenfolge, weil beforeFiles und filePairs index-gebunden sind.
 */
export function canonicalSymbolDocument(document: any): Record<string, unknown> {
  const symbols = (Array.isArray(document?.symbols) ? document.symbols : [])
    .map(canonicalSymbol)
    .sort((left: any, right: any) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return {
    framework: document?.framework ?? null,
    packageRoot: document?.packageRoot ?? ".",
    pair: {
      beforeSha: document?.pair?.beforeSha ?? null,
      afterSha: document?.pair?.afterSha ?? null,
    },
    symbols,
  };
}

export function preflightFingerprintSha256(document: any): string {
  return sha256Bytes(stableJson(canonicalSymbolDocument(document)));
}

/** true, wenn jeder Symbolpolicy-Schritt von `from` bis zur aktuellen Policy auch den Preflight anhob. */
export function carryOverPolicyPathVisible(
  fromSymbolPolicy: number,
  history: Readonly<Record<number, number>> = PREFLIGHT_POLICY_BY_SYMBOL_POLICY,
  toSymbolPolicy: number = SYMBOL_POLICY_VERSION,
): boolean {
  if (!Number.isInteger(fromSymbolPolicy) || fromSymbolPolicy >= toSymbolPolicy) return false;
  for (let step = fromSymbolPolicy + 1; step <= toSymbolPolicy; step++) {
    const previous = history[step - 1];
    const current = history[step];
    if (previous === undefined || current === undefined || current <= previous) return false;
  }
  return true;
}

export interface CarryOverContext {
  enabled: boolean;
  candidate: Candidate;
  state: RepositoryPipelineState | null;
  dataRoot: string;
  exclusions: ManualExclusionOverlay;
  /** validation.json des Arbeitsordners. */
  validation: any;
  /** symbols.json des Arbeitsordners (Voll-Extraktion unter der alten Policy). */
  oldSymbols: any;
  /** preflight-symbols.json des Arbeitsordners, gelesen bevor der neue Preflight es überschreibt. */
  oldPreflight: any;
  collectCoverage: boolean;
}

export type CarryOverPrecheck =
  | {
      eligible: true;
      fromSymbolPolicy: number;
      fromPreflightPolicy: number;
      oldPreflightSha256: string;
      oldSymbolsSha256: string;
    }
  | { eligible: false; reason: string };

const reject = (reason: string): CarryOverPrecheck => ({ eligible: false, reason });

/** Nur die Symbolpolicy darf den Zustand veralten lassen; alle übrigen Abgleichskriterien gelten. */
function staleOnlyBySymbolPolicy(state: RepositoryPipelineState, candidate: Candidate): boolean {
  return (
    state.schemaVersion === PIPELINE_STATE_SCHEMA &&
    state.policy.validation === VALIDATION_POLICY_VERSION &&
    state.policy.eligibility === ELIGIBILITY_POLICY &&
    Number(state.policy.symbols) < SYMBOL_POLICY_VERSION &&
    state.candidate.repo === candidate.full_name &&
    state.candidate.framework === candidate.framework &&
    state.candidate.beforeSha === candidate.before.sha &&
    state.candidate.afterSha === candidate.after.sha &&
    state.candidate.packageRoot === (candidate.packageRoot ?? ".")
  );
}

function coverageComplete(dataRoot: string, artifactPath: string): boolean {
  const artifact = readJsonOrNull<any>(path.join(dataRoot, artifactPath));
  if (!artifact) return false;
  const runner = artifact.input?.testPlan?.runner;
  if (!["jest", "vitest"].includes(runner)) return true;
  return artifact.features?.coverageStatus === "measured";
}

function symbolDocumentMatchesPair(document: any, candidate: Candidate): boolean {
  return (
    document?.pair?.beforeSha === candidate.before.sha &&
    document?.pair?.afterSha === candidate.after.sha &&
    (document?.packageRoot ?? ".") === (candidate.packageRoot ?? ".")
  );
}

/** Prüft alles, was sich ohne neuen Preflight entscheiden lässt. */
export function carryOverPrecheck(context: CarryOverContext): CarryOverPrecheck {
  const { candidate, state } = context;
  if (!context.enabled) return reject("deaktiviert");
  if (!state) return reject("kein-Pipelinezustand");
  if (!staleOnlyBySymbolPolicy(state, candidate)) {
    return reject("Zustand-nicht-ausschliesslich-durch-Symbolpolicy-veraltet");
  }
  const fromSymbolPolicy = Number(state.policy.symbols);
  if (!carryOverPolicyPathVisible(fromSymbolPolicy)) {
    return reject(`Policy-Schritt-${fromSymbolPolicy}-ohne-Preflight-Anhebung`);
  }
  const fromPreflightPolicy = PREFLIGHT_POLICY_BY_SYMBOL_POLICY[fromSymbolPolicy];
  if (state.repositoryStatus !== "qualified") {
    return reject(`Repositorystatus-${state.repositoryStatus}`);
  }
  if (state.lastProcessingError) return reject("Verarbeitungsfehler-gespeichert");
  if (
    !state.validation?.pairStableGreen ||
    state.validation.infrastructureFailure ||
    state.validation.technicalFailure
  ) {
    return reject("Validation-nicht-stabil-gruen");
  }
  const manualRepository = context.exclusions.repositories.has(candidate.full_name);
  const manualSymbol = [...context.exclusions.symbols.values()].some(
    (entry) => entry.repo === candidate.full_name,
  );
  if (manualRepository || manualSymbol) return reject("manuelle-Exklusion-vorhanden");
  for (const symbol of state.symbols) {
    if (symbol.status === "structural-excluded") continue;
    if (symbol.status !== "eligible" && symbol.status !== "sensitivity-excluded") {
      return reject(`Symbolstatus-${symbol.status}`);
    }
    if (!symbolEvidenceIsCurrent(symbol, context.dataRoot)) {
      return reject("Eligibility-Evidenz-nicht-aktuell");
    }
    if (
      context.collectCoverage &&
      symbol.status === "eligible" &&
      !coverageComplete(context.dataRoot, symbol.eligibility!.artifactPath)
    ) {
      return reject("Coverage-fehlt");
    }
  }
  if (
    !validationMatchesCandidate(candidate, context.validation) ||
    context.validation?.generatedAt !== state.validation.generatedAt
  ) {
    return reject("validation.json-nicht-an-Zustand-gebunden");
  }
  const oldSymbols = context.oldSymbols;
  if (
    oldSymbols?.schemaVersion !== SYMBOL_DOCUMENT_SCHEMA ||
    oldSymbols?.policyVersion !== fromSymbolPolicy ||
    !symbolDocumentMatchesPair(oldSymbols, candidate)
  ) {
    return reject("symbols.json-fehlt-oder-andere-Policy");
  }
  const stateFingerprints = new Map(
    state.symbols.map((symbol) => [
      symbol.poolEntry.symbolId,
      symbol.poolEntry.symbolFingerprintSha256,
    ]),
  );
  const documentSymbols: any[] = Array.isArray(oldSymbols.symbols) ? oldSymbols.symbols : [];
  if (
    documentSymbols.length !== state.symbols.length ||
    stateFingerprints.size !== state.symbols.length ||
    documentSymbols.some((symbol) => stateFingerprints.get(symbol.id) !== symbolFingerprint(symbol))
  ) {
    return reject("symbols.json-nicht-an-Zustand-gebunden");
  }
  let oldPreflightSha256: string | null = null;
  if (state.preflightFingerprint?.policyVersion === fromPreflightPolicy) {
    oldPreflightSha256 = state.preflightFingerprint.sha256;
  } else if (
    context.oldPreflight?.policyVersion === fromPreflightPolicy &&
    symbolDocumentMatchesPair(context.oldPreflight, candidate)
  ) {
    oldPreflightSha256 = preflightFingerprintSha256(context.oldPreflight);
  }
  if (!oldPreflightSha256) return reject(`kein-Preflight-der-Policy-${fromPreflightPolicy}`);
  return {
    eligible: true,
    fromSymbolPolicy,
    fromPreflightPolicy,
    oldPreflightSha256,
    oldSymbolsSha256: preflightFingerprintSha256(oldSymbols),
  };
}

export type CarryOverDecision =
  | { carry: true; carryOver: PipelineCarryOver }
  | { carry: false; reason: string };

/** Endgültige Entscheidung nach dem neuen, installationsfreien Preflight. */
export function carryOverDecision(
  precheck: CarryOverPrecheck,
  candidate: Candidate,
  newPreflight: any,
  previous?: PipelineCarryOver,
  at: string = new Date().toISOString(),
): CarryOverDecision {
  if (!precheck.eligible) return { carry: false, reason: precheck.reason };
  if (!preflightMatchesCandidate(candidate, newPreflight)) {
    return { carry: false, reason: "neuer-Preflight-fehlt" };
  }
  const preflightSha256 = preflightFingerprintSha256(newPreflight);
  if (preflightSha256 !== precheck.oldPreflightSha256) {
    return { carry: false, reason: "Preflight-verschieden" };
  }
  if (preflightSha256 !== precheck.oldSymbolsSha256) {
    return { carry: false, reason: "Voll-Extraktion-weicht-vom-Preflight-ab" };
  }
  return {
    carry: true,
    carryOver: {
      fromSymbolPolicy: precheck.fromSymbolPolicy,
      toSymbolPolicy: SYMBOL_POLICY_VERSION,
      fromPreflightPolicy: precheck.fromPreflightPolicy,
      toPreflightPolicy: PREFLIGHT_SYMBOL_POLICY_VERSION,
      reason: "preflight-identisch",
      preflightSha256,
      at,
      ...(previous ? { previous } : {}),
    },
  };
}

/** Übernimmt Symbole, Evidenz und Status; nur Policy, Preflight-Sicht und Provenienz sind neu. */
export function carriedOverState(
  state: RepositoryPipelineState,
  newPreflight: any,
  carryOver: PipelineCarryOver,
): RepositoryPipelineState {
  return {
    ...state,
    generatedAt: carryOver.at,
    policy: { ...state.policy, symbols: SYMBOL_POLICY_VERSION },
    preflight: {
      generatedAt: newPreflight.generatedAt,
      affectedRunnable: Number(newPreflight?.counts?.affectedRunnable ?? 0),
    },
    preflightFingerprint: {
      policyVersion: PREFLIGHT_SYMBOL_POLICY_VERSION,
      sha256: carryOver.preflightSha256,
    },
    carryOver,
  };
}

/**
 * Stempelt das unveränderte symbols.json auf die aktuelle Policy und dokumentiert den
 * Übertrag im Dokument selbst. Muss vor dem Pipelinezustand geschrieben werden: Bricht der
 * Lauf dazwischen ab, passt symbols.json nicht mehr zur alten Zustandspolicy und der nächste
 * Lauf nimmt den Vollpfad.
 */
export function restampSymbolsDocument(
  symbolsPath: string,
  oldSymbols: any,
  carryOver: PipelineCarryOver,
): void {
  writeJsonAtomic(symbolsPath, {
    ...oldSymbols,
    policyVersion: SYMBOL_POLICY_VERSION,
    carryOver,
  });
}
