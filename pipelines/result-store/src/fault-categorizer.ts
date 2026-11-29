import {
  boolean,
  digest,
  extractDeterministicEvidence,
  inferredStaticSubtype,
  observationIds,
  string,
  type DeterministicEvidenceProfile,
  type DiagnosticTag,
  type NormalizedObservation,
} from "./fault-evidence";
import {
  createParseCache,
  emittedEvents,
  modelAuthoredArtifacts,
  legacyReactRootCalls,
  parseArtifact,
  removedInstanceApiOccurrences,
  templateLegacySlotAttributes,
  templateRefValueAccess,
  templateRemovedInstanceProperties,
  thisInSetupOccurrences,
  unboundIdentifierOccurrences,
  type AstHit,
  type ParsedArtifact,
  type ParseCache,
} from "./ast-evidence";
import {
  TAXONOMY_VERSION,
  taxonomyRegistry,
  type ClassificationConfidence,
  type ClassificationStatus,
  type EvaluationValidity,
  type FaultQualifier,
  type ObservableOutcome,
  type RootCauseFamily,
  type StaticFailureSubtype,
} from "./fault-taxonomy";

export const CLASSIFICATION_SCHEMA_VERSION = "fault-classification-v3";
export const DIAGNOSIS_REQUEST_SCHEMA_VERSION = "fault-diagnosis-request-v3";
export const DETERMINISTIC_ENGINE_VERSION = "3.1.1";

export interface ClassificationArtifactText {
  sourcePath: string;
  role: "model" | "source" | "test";
  content: string;
  sourcePointer: string;
}

export interface RuleEvidence {
  ruleId: string;
  pointers: string[];
  observationIds?: string[];
  reason: string;
}

export interface ValidityFinding {
  code: EvaluationValidity;
  evidence: RuleEvidence[];
}

export interface OutcomeFinding {
  code: ObservableOutcome;
  stage: string;
  subtype?: StaticFailureSubtype;
  evidence: RuleEvidence[];
}

export interface DeterministicFault {
  faultId: string;
  family: RootCauseFamily;
  subtype?: string;
  qualifier: FaultQualifier;
  confidence: ClassificationConfidence;
  status: ClassificationStatus;
  evidence: RuleEvidence[];
  reason: string;
}

export interface FaultClassification {
  schemaVersion: typeof CLASSIFICATION_SCHEMA_VERSION;
  taxonomyVersion: typeof TAXONOMY_VERSION;
  classificationId: string;
  classifiedAt: string;
  engine: {
    kind: "deterministic";
    version: typeof DETERMINISTIC_ENGINE_VERSION;
  };
  input: {
    sourcePath: string;
    sha256: string;
    runSchemaVersion: string | null;
    repo: string | null;
    artifactId: string;
    direction: string | null;
  };
  validity: ValidityFinding;
  outcome: OutcomeFinding;
  evidence: DeterministicEvidenceProfile;
  faults: DeterministicFault[];
  limitations: string[];
  nextStages: {
    llmRootCause: {
      status: "AVAILABLE" | "NOT_APPLICABLE";
      reason: string;
      requestId?: string;
    };
  };
}

export interface DeferredDiagnosisRequest {
  schemaVersion: typeof DIAGNOSIS_REQUEST_SCHEMA_VERSION;
  taxonomyVersion: typeof TAXONOMY_VERSION;
  requestId: string;
  classificationId: string;
  input: {
    runResultSha256: string;
    artifactManifest: string | null;
  };
  migrationContext: {
    repo: string | null;
    artifactId: string;
    stufe: string | null;
    direction: string | null;
    sourceFramework: string | null;
    targetFramework: string | null;
    sourceVersion: string | null;
    targetVersion: string | null;
  };
  deterministicFindings: {
    validity: ValidityFinding;
    outcome: OutcomeFinding;
    faults: DeterministicFault[];
  };
  evidence: {
    profile: DeterministicEvidenceProfile;
  };
  allowedRootCauses: typeof taxonomyRegistry.rootCauses;
  expectedRevision: {
    requiredFields: string[];
    status: "PROVISIONAL";
  };
}

interface CategorizationSignals {
  pass: boolean;
  assertionReached: boolean;
  integrityViolation: boolean;
  baselineInvalid: boolean;
  flaky: boolean;
  providerTerminal: boolean;
  missingOutput: boolean;
  degenerationAbort: boolean;
  emptyExpectedModelFiles: EmptyExpectedModelFile[];
  malformedOutput: boolean;
  dependencyFailure: boolean;
  collectionFailure: boolean;
  timeout: boolean;
  runtimeFailure: boolean;
  staticSubtype?: StaticFailureSubtype;
  explicitValidity?: EvaluationValidity;
  combined: string;
  finalRound: Record<string, unknown> | null;
}

function lastRecord(value: unknown): Record<string, unknown> | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const last = value.at(-1);
  return last && typeof last === "object" ? (last as Record<string, unknown>) : null;
}

function matches(value: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

const legacyValidity: Record<string, EvaluationValidity> = {
  EV_VALID: "EVALUATION_VALID",
  EV_INVALID_BASELINE: "EVALUATION_INVALID_BASELINE",
  EV_INVALID_HARNESS: "EVALUATION_INVALID_HARNESS",
  EV_INVALID_ORACLE: "EVALUATION_INVALID_ORACLE",
  EV_INVALID_INFRASTRUCTURE: "EVALUATION_INVALID_INFRASTRUCTURE",
  EV_INVALID_FLAKY: "EVALUATION_INVALID_FLAKY",
  EV_UNDETERMINED: "EVALUATION_UNDETERMINED",
};

function normalizedValidity(value: unknown): EvaluationValidity | undefined {
  const code = string(value);
  if (!code) return undefined;
  if (taxonomyRegistry.validity.includes(code as EvaluationValidity)) {
    return code as EvaluationValidity;
  }
  return legacyValidity[code];
}

/** Reihenfolge ist die Priorität: die erste passende Regel bestimmt den Subtyp. */
const STATIC_SUBTYPE_RULES: Array<[StaticFailureSubtype, RegExp[]]> = [
  ["TYPECHECK", [/\btsc\b/, /\btypecheck\b/, /\btyppruefung\b/]],
  ["MODULE_RESOLUTION", [/\bmodule-resolution\b/, /\bcannot find module\b/]],
  ["TEMPLATE_JSX", [/\btemplate\b/, /\bjsx\b/]],
  ["PARSE", [/\bparse\b/, /\bsyntax\b/]],
  ["FRAMEWORK_COMPILER", [/\bframework-compiler\b/, /\bvue-compiler\b/]],
  ["BUNDLE", [/\bbuild-failed\b/, /\bbundle\b/, /\bbundler\b/]],
  ["CONFIGURATION", [/\bconfiguration\b/, /\bconfig-error\b/]],
];

const DEPENDENCY_PATTERNS = [
  /\bdependency\b/,
  /\bpeer-dependenc/,
  /\binstall(?:ation)?-error\b/,
  /\bpackage-resolution\b/,
  /\bnpm err! eresolve\b/,
];

interface RunTextSignals {
  finalRound: Record<string, unknown> | null;
  combined: string;
  explicitValidity?: EvaluationValidity;
  pass: boolean;
  explicitAssertionReached: boolean | null;
  assertionInText: boolean;
  integrityViolation: boolean;
  baselineInvalid: boolean;
  flaky: boolean;
  providerTerminalInText: boolean;
  degenerationAbort: boolean;
  emptyExpectedModelFiles: EmptyExpectedModelFile[];
  missingOutputInText: boolean;
  malformedOutput: boolean;
  dependencyFailureInText: boolean;
  collectionFailureInText: boolean;
  timeoutInText: boolean;
  runtimeFailureInText: boolean;
  staticSubtypeInText?: StaticFailureSubtype;
}

/** Teure Text- und Artefaktauswertung; hängt nicht vom Evidenzprofil ab und wird je Run einmal berechnet. */
function collectRunTextSignals(
  result: Record<string, any>,
  artifacts: ClassificationArtifactText[],
): RunTextSignals {
  const finalRound = lastRecord(result.rounds ?? result.budgetB?.rounds ?? result.budget?.rounds);
  const pieces = [
    result.triage,
    result.c5?.klasse,
    result.c5?.unterklasse,
    result.failure?.reason,
    result.outcome?.note,
    result.diagnostics?.lastErrorKind,
    finalRound?.errorKind,
    finalRound?.klasse,
  ]
    .map(string)
    .filter((value): value is string => Boolean(value));
  const combined = pieces.join("\n").toLowerCase();
  const explicitValidity = normalizedValidity(result.evaluationValidity?.code);
  const emptyExpectedModelFiles = findEmptyExpectedModelFiles(artifacts);
  const staticSubtypeInText = STATIC_SUBTYPE_RULES.find(([, patterns]) =>
    matches(combined, patterns),
  )?.[0];
  // Der Harness wertet den Degenerationsabbruch als Modell-Fail; sein Text nennt
  // max-output-tokens und darf deshalb nicht als Provider-Limit gelesen werden.
  const degenerationAbort =
    result.terminal?.outcome !== "not-evaluable" &&
    result.terminal?.outcome !== "pass" &&
    (result.terminal?.reason === "degeneration" ||
      result.failure?.reason === "degeneration" ||
      result.degeneration?.abort === true);
  return {
    finalRound,
    combined,
    explicitValidity,
    pass:
      boolean(result.outcome?.pass) ??
      (result.terminal?.outcome === "pass" || result.triage === "gruen"),
    explicitAssertionReached: boolean(result.outcome?.assertionPhaseReached),
    assertionInText:
      result.triage === "gruen" || result.triage === "assertion-fail" || /assertion/.test(combined),
    integrityViolation:
      result.hashRecheck?.match === false ||
      result.integrity?.match === false ||
      /integritaet|integrität|freeze-verletzt/.test(combined),
    baselineInvalid:
      result.baseline?.valid === false ||
      result.eligibility?.eligible === false ||
      /baseline-invalid|invalid-baseline|gold-canary-failed/.test(combined),
    flaky:
      explicitValidity === "EVALUATION_INVALID_FLAKY" ||
      matches(`${combined}\n${string(result.baseline?.warning) ?? ""}`, [
        /\bflaky\b/,
        /nichtdetermin/,
        /non[- ]?determin/,
      ]),
    providerTerminalInText:
      result.triage === "provider-terminal" ||
      result.terminal?.outcome === "not-evaluable" ||
      (!degenerationAbort &&
        matches(combined, [
          /provider-terminal/,
          /max-output-tokens/,
          /context-window-or-provider-limit/,
          /filesystem-write-error/,
          /memory-pressure/,
          /output-overflow/,
        ])),
    degenerationAbort,
    emptyExpectedModelFiles,
    missingOutputInText:
      emptyExpectedModelFiles.length > 0 ||
      matches(combined, [
        /\bmissing-output\b/,
        /\bfehlende module\b/,
        /\bunvollständige modellantwort\b/,
        /^missing$/m,
      ]),
    malformedOutput: matches(combined, [
      /\bmalformed-output\b/,
      /\bpatch-(?:invalid|unparseable)\b/,
      /\binvalid-output-structure\b/,
      /\binvalid-edit\b/,
    ]),
    dependencyFailureInText: matches(combined, DEPENDENCY_PATTERNS),
    collectionFailureInText: matches(combined, [
      /\bcollection\b/,
      /\btest-selection-empty\b/,
      /\btest-discovery\b/,
      /\blade-importfehler\b/,
    ]),
    timeoutInText: matches(combined, [/\btimeout\b/, /\bnon-termination\b/]),
    runtimeFailureInText: matches(combined, [
      /\brunner-process-error\b/,
      /\bprocess-signal\b/,
      /\bprocess-spawn-error\b/,
      /\bruntime\b/,
      /\bcrash\b/,
    ]),
    staticSubtypeInText,
  };
}

/** Vervollständigt die Textsignale um die vom Evidenzprofil abhängigen Anteile. */
function withEvidenceSignals(
  text: RunTextSignals,
  evidenceProfile: DeterministicEvidenceProfile,
): CategorizationSignals {
  const diagnosticCombined = evidenceProfile.observations
    .map((observation) => observation.message ?? observation.summary)
    .join("\n")
    .toLowerCase();
  return {
    pass: text.pass,
    assertionReached:
      text.explicitAssertionReached ??
      (text.assertionInText || evidenceProfile.rounds.assertionRounds > 0),
    integrityViolation: text.integrityViolation,
    baselineInvalid: text.baselineInvalid,
    flaky: text.flaky,
    providerTerminal:
      text.providerTerminalInText ||
      evidenceProfile.observations.some((observation) => observation.kind === "INFRASTRUCTURE"),
    missingOutput:
      text.degenerationAbort ||
      text.missingOutputInText ||
      (evidenceProfile.rounds.final?.missingFiles.length ?? 0) > 0,
    degenerationAbort: text.degenerationAbort,
    emptyExpectedModelFiles: text.emptyExpectedModelFiles,
    malformedOutput: text.malformedOutput,
    dependencyFailure:
      text.dependencyFailureInText || matches(diagnosticCombined, DEPENDENCY_PATTERNS),
    collectionFailure:
      text.collectionFailureInText ||
      evidenceProfile.execution.final?.errorKind === "collection" ||
      evidenceProfile.observations.some((observation) => observation.kind === "TEST_DISCOVERY"),
    timeout:
      text.timeoutInText ||
      evidenceProfile.execution.final?.timedOut === true ||
      evidenceProfile.observations.some((observation) => observation.kind === "TIMEOUT"),
    runtimeFailure:
      text.runtimeFailureInText ||
      evidenceProfile.observations.some((observation) => observation.kind === "RUNTIME"),
    // Ein konkretes Diagnostic ist präziser als der generische Runner-Fehlergrund.
    staticSubtype: inferredStaticSubtype(evidenceProfile) ?? text.staticSubtypeInText,
    explicitValidity: text.explicitValidity,
    combined: text.combined,
    finalRound: text.finalRound,
  };
}

function evidence(
  ruleId: string,
  pointers: string[],
  reason: string,
  referencedObservations: string[] = [],
): RuleEvidence {
  return {
    ruleId,
    pointers,
    ...(referencedObservations.length ? { observationIds: referencedObservations } : {}),
    reason,
  };
}

interface EmptyExpectedModelFile {
  model: ClassificationArtifactText;
  source: ClassificationArtifactText;
}

/** Aliasregeln der Testimporte: `@x` und `~/x` bezeichnen dieselbe Quelldatei wie `x`. */
function normalizeImportPath(importedPath: string): string {
  return importedPath.replace(/^@/, "").replace(/^~\//, "");
}

/**
 * Einzige Definition der Suffix-Pfadheuristik: ein Artefakt passt, wenn sein Quellpfad exakt
 * oder als Pfadsuffix übereinstimmt. Die Aufrufer entscheiden, ob sie Eindeutigkeit verlangen.
 */
function artifactsByPath(
  artifacts: ClassificationArtifactText[],
  role: string,
  sourcePath: string,
): ClassificationArtifactText[] {
  return artifacts.filter(
    (artifact) =>
      artifact.role === role &&
      (artifact.sourcePath === sourcePath || artifact.sourcePath.endsWith(`/${sourcePath}`)),
  );
}

/** Modellartefakt der im Test gemounteten Komponente; erster Treffer wie bisher. */
function mountedModelArtifact(
  importedPath: string,
  artifacts: ClassificationArtifactText[],
): ClassificationArtifactText | null {
  return artifactsByPath(artifacts, "model", normalizeImportPath(importedPath))[0] ?? null;
}

function matchingSourceArtifact(
  model: ClassificationArtifactText,
  artifacts: ClassificationArtifactText[],
): ClassificationArtifactText | null {
  // Hier ist Eindeutigkeit gefordert: ein mehrdeutiger Treffer gilt als nicht auflösbar.
  const candidates = artifactsByPath(artifacts, "source", model.sourcePath);
  return candidates.length === 1 ? candidates[0] : null;
}

function findEmptyExpectedModelFiles(
  artifacts: ClassificationArtifactText[],
): EmptyExpectedModelFile[] {
  return artifacts
    .filter((artifact) => artifact.role === "model" && artifact.content.trim() === "")
    .map((model) => ({
      model,
      source: matchingSourceArtifact(model, artifacts),
    }))
    .filter((candidate): candidate is EmptyExpectedModelFile =>
      Boolean(candidate.source?.content.trim()),
    );
}

function withArtifactFailureObservation(
  profile: DeterministicEvidenceProfile,
  signals: CategorizationSignals,
): DeterministicEvidenceProfile {
  if (
    profile.observations.some((observation) => observation.kind === "ARTIFACT") ||
    (!signals.missingOutput && !signals.malformedOutput)
  ) {
    return profile;
  }

  const emptyFiles = signals.emptyExpectedModelFiles;
  const missing = signals.missingOutput;
  const affectedPaths = emptyFiles.map(({ model }) => model.sourcePath).sort();
  const message = affectedPaths.length
    ? `Erwartete Modelldateien enthalten keinen Code: ${affectedPaths.join(", ")}`
    : signals.degenerationAbort
      ? "Die Modellantworten wurden wiederholt am Ausgabelimit abgeschnitten."
      : missing
        ? "Die erwartete Modellausgabe ist unvollständig."
        : "Die Modellausgabe ist strukturell nicht verarbeitbar.";
  const sourcePointers = emptyFiles.length
    ? [
        ...new Set(
          emptyFiles.flatMap(({ model, source }) => [model.sourcePointer, source.sourcePointer]),
        ),
      ].sort()
    : ["/failure/reason", "/failure/detail"];
  const identity = JSON.stringify({
    kind: "ARTIFACT",
    message,
    affectedPaths,
    sourcePointers,
  });
  const observation: NormalizedObservation = {
    observationId: `obs-artifact-${digest(identity, 12)}`,
    kind: "ARTIFACT",
    phase: "ARTIFACT",
    summary: message,
    message,
    sourcePointers,
    diagnostic: {
      tool: "model-output-validator",
      code: affectedPaths.length
        ? "empty-expected-output"
        : missing
          ? "missing-output"
          : "malformed-output",
      exception: null,
      tags: [missing ? "MISSING_OUTPUT" : "MALFORMED_OUTPUT"],
    },
    location:
      affectedPaths.length === 1
        ? {
            path: affectedPaths[0],
            origin: "MODEL",
            line: null,
            column: null,
          }
        : null,
    test: null,
  };
  return {
    ...profile,
    observations: [...profile.observations, observation].sort((left, right) =>
      left.observationId.localeCompare(right.observationId),
    ),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function emittedLiteral(content: string, event: string): boolean {
  const quoted = escapeRegExp(event);
  return new RegExp(`(?:\\$emit|\\bemit)\\(\\s*['\"]${quoted}['\"]`).test(content);
}

function declaresProp(content: string, prop: string): boolean {
  const name = escapeRegExp(prop);
  return (
    new RegExp(`\\bprops\\s*:\\s*\\{[\\s\\S]*?\\b${name}\\s*:`).test(content) ||
    new RegExp(`\\bprops\\s*:\\s*\\[[^\\]]*['\"]${name}['\"]`).test(content) ||
    new RegExp(
      `\\bdefineProps(?:<[^>]*\\b${name}\\??\\s*:|\\(\\s*\\{[\\s\\S]*?\\b${name}\\s*:)`,
    ).test(content)
  );
}

function importedMountedComponent(testContent: string): string[] {
  const imports = new Map<string, string>();
  for (const match of testContent.matchAll(
    /\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+['\"]([^'\"]+\.vue)['\"]/g,
  )) {
    imports.set(match[1], match[2]);
  }
  const mounted = new Set(
    [...testContent.matchAll(/\b(?:mount|shallowMount)\(\s*([A-Za-z_$][\w$]*)/g)].map(
      (match) => match[1],
    ),
  );
  return [...mounted]
    .map((identifier) => imports.get(identifier))
    .filter((value): value is string => Boolean(value));
}

interface VueVModelMismatch {
  expectedEvent: string;
  prop: string;
  alternativeEvents: string[];
  observation: NormalizedObservation;
  test: ClassificationArtifactText;
  model: ClassificationArtifactText;
}

function vueVModelMismatch(
  evidenceProfile: DeterministicEvidenceProfile,
  artifacts: ClassificationArtifactText[],
): VueVModelMismatch | null {
  const observations = evidenceProfile.observations.filter((observation) =>
    observation.diagnostic.tags.includes("MISSING_COMPONENT_EVENT"),
  );
  for (const observation of observations) {
    const expectedEvent = observation.diagnostic.code ?? "";
    const expected = /^update:([A-Za-z_$][\w$-]*)$/.exec(expectedEvent);
    if (!expected) continue;
    const prop = expected[1];
    const relevantTests = artifacts.filter(
      (artifact) =>
        artifact.role === "test" &&
        new RegExp(`wrapper\\.emitted\\(\\s*['\"]${escapeRegExp(expectedEvent)}['\"]`).test(
          artifact.content,
        ),
    );
    const candidates: Array<{
      test: ClassificationArtifactText;
      model: ClassificationArtifactText;
      alternativeEvents: string[];
    }> = [];
    for (const test of relevantTests) {
      for (const importedPath of importedMountedComponent(test.content)) {
        const model = mountedModelArtifact(importedPath, artifacts);
        if (
          !model ||
          !declaresProp(model.content, prop) ||
          emittedLiteral(model.content, expectedEvent)
        ) {
          continue;
        }
        const alternativeEvents = ["input", "update:modelValue"].filter((event) =>
          emittedLiteral(model.content, event),
        );
        if (alternativeEvents.length) candidates.push({ test, model, alternativeEvents });
      }
    }
    const unique = new Map(
      candidates.map((candidate) => [
        `${candidate.test.sourcePath}\0${candidate.model.sourcePath}`,
        candidate,
      ]),
    );
    if (unique.size !== 1) continue;
    const candidate = [...unique.values()][0];
    return { expectedEvent, prop, observation, ...candidate };
  }
  return null;
}

interface ReactEffectCleanupMismatch {
  observations: NormalizedObservation[];
  model: ClassificationArtifactText;
}

function targetsReact18(result: Record<string, any>): boolean {
  const targetFramework = string(
    result.objective?.target?.name ?? result.targetFramework ?? result.framework,
  );
  const targetVersion = string(result.objective?.target?.version ?? result.versions?.to);
  if (targetFramework && targetVersion) {
    return targetFramework.toLowerCase() === "react" && /^[^\d]*18(?:[^\d]|$)/.test(targetVersion);
  }
  return /->\s*react@[^\d]*18(?:[^\d]|$)/i.test(string(result.direction) ?? "");
}

function useEffectReturnsNull(content: string): boolean {
  const callbacks = /\buseEffect\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g;
  for (const match of content.matchAll(callbacks)) {
    const brace = (match.index ?? 0) + match[0].lastIndexOf("{");
    let depth = 0;
    for (let index = brace; index < content.length; index += 1) {
      if (content[index] === "{") depth += 1;
      if (content[index] === "}") depth -= 1;
      if (depth === 0) {
        const body = content.slice(brace + 1, index);
        if (/\breturn\s+null\s*;/.test(body)) return true;
        break;
      }
    }
  }
  return false;
}

function reactEffectCleanupMismatch(
  result: Record<string, any>,
  evidenceProfile: DeterministicEvidenceProfile,
  artifacts: ClassificationArtifactText[],
): ReactEffectCleanupMismatch | null {
  if (!targetsReact18(result)) return null;
  const assertions = evidenceProfile.observations.filter(
    (observation) => observation.kind === "ASSERTION",
  );
  if (
    assertions.length === 0 ||
    !assertions.every((observation) =>
      /\bdestroy is not a function\b/i.test(`${observation.message ?? ""}\n${observation.summary}`),
    )
  ) {
    return null;
  }
  const candidates = artifacts.filter(
    (artifact) => artifact.role === "model" && useEffectReturnsNull(artifact.content),
  );
  return candidates.length === 1 ? { observations: assertions, model: candidates[0] } : null;
}

// ---------------------------------------------------------------------------
// AST-gestützte Ursachenregeln (seit Engine 3.1.0)
// ---------------------------------------------------------------------------

function targetFrameworkName(result: Record<string, any>): string | null {
  return (
    string(
      result.objective?.target?.name ?? result.targetFramework ?? result.framework,
    )?.toLowerCase() ?? null
  );
}

function targetFrameworkVersion(result: Record<string, any>): string | null {
  return string(result.objective?.target?.version ?? result.versions?.to);
}

function targetsVue(result: Record<string, any>): boolean {
  const name = targetFrameworkName(result);
  if (name) return name === "vue";
  return /->\s*vue\b/i.test(string(result.direction) ?? "");
}

function targetsVue3(result: Record<string, any>): boolean {
  if (!targetsVue(result)) return false;
  const version = targetFrameworkVersion(result);
  if (version) return /^[^\d]*3(?:[^\d]|$)/.test(version);
  return /->\s*vue@?[^\d]*3(?:[^\d]|$)/i.test(string(result.direction) ?? "");
}

function linePointer(artifact: ClassificationArtifactText, line: number): string {
  return `${artifact.sourcePointer}#L${line}`;
}

function hitPointers(artifact: ClassificationArtifactText, hits: readonly AstHit[]): string[] {
  return [...new Set(hits.map((hit) => linePointer(artifact, hit.line)))].sort();
}

interface AstArtifactMatch {
  artifact: ClassificationArtifactText;
  hits: AstHit[];
}

function modelArtifacts(artifacts: ClassificationArtifactText[]): ClassificationArtifactText[] {
  return artifacts.filter((artifact) => artifact.role === "model");
}

function collectModelHits(
  artifacts: ClassificationArtifactText[],
  cache: ParseCache,
  analyze: (parsed: ParsedArtifact) => AstHit[],
): AstArtifactMatch[] {
  const matches: AstArtifactMatch[] = [];
  for (const artifact of modelArtifacts(artifacts)) {
    const parsed = parseArtifact(artifact, cache);
    if (!parsed) continue;
    const hits = analyze(parsed);
    if (hits.length) matches.push({ artifact, hits });
  }
  return matches;
}

function matchPointers(matches: readonly AstArtifactMatch[]): string[] {
  return [...new Set(matches.flatMap((match) => hitPointers(match.artifact, match.hits)))].sort();
}

function observationText(observation: NormalizedObservation): string {
  return `${observation.message ?? ""}\n${observation.summary}`;
}

/** R1: Der Test verlangt ein Event, das die Quelle emittiert und der Kandidat nicht mehr kennt. */
function emitsEvent(
  artifact: ClassificationArtifactText,
  cache: ParseCache,
  event: string,
): boolean {
  const parsed = parseArtifact(artifact, cache);
  if (parsed && emittedEvents(parsed).has(event)) return true;
  return emittedLiteral(artifact.content, event);
}

function referencesEmittedEvent(content: string, event: string): boolean {
  const quoted = escapeRegExp(event);
  const alternatives = [`emitted\\(\\s*['"]${quoted}['"]`];
  if (/^[A-Za-z_$][\w$]*$/.test(event)) {
    alternatives.push(`emitted\\(\\s*\\)\\s*!?\\s*\\.\\s*${quoted}\\b`);
  }
  return new RegExp(alternatives.join("|")).test(content);
}

interface VueEventNotEmitted {
  events: string[];
  observations: NormalizedObservation[];
  tests: ClassificationArtifactText[];
  sources: ClassificationArtifactText[];
  models: ClassificationArtifactText[];
}

function vueEventNotEmitted(
  result: Record<string, any>,
  evidenceProfile: DeterministicEvidenceProfile,
  artifacts: ClassificationArtifactText[],
  authored: ClassificationArtifactText[],
  cache: ParseCache,
  explained: ReadonlySet<string>,
): VueEventNotEmitted | null {
  if (!targetsVue(result)) return null;
  // Die Negativaussage prueft alle Modellartefakte; belegt wird sie nur an geschriebenen Dateien.
  const models = modelArtifacts(artifacts);
  const authoredModels = modelArtifacts(authored);
  if (!models.length || !authoredModels.length) return null;
  if (models.some((artifact) => !parseArtifact(artifact, cache))) return null;
  const events: string[] = [];
  const observations: NormalizedObservation[] = [];
  const tests = new Map<string, ClassificationArtifactText>();
  const sources = new Map<string, ClassificationArtifactText>();
  for (const observation of evidenceProfile.observations) {
    if (!observation.diagnostic.tags.includes("MISSING_COMPONENT_EVENT")) continue;
    if (explained.has(observation.observationId)) continue;
    const event = observation.diagnostic.code;
    if (!event) continue;
    const matchingTests = artifacts.filter(
      (artifact) => artifact.role === "test" && referencesEmittedEvent(artifact.content, event),
    );
    const matchingSources = artifacts.filter(
      (artifact) => artifact.role === "source" && emitsEvent(artifact, cache, event),
    );
    if (!matchingTests.length || !matchingSources.length) continue;
    if (models.some((artifact) => emitsEvent(artifact, cache, event))) continue;
    events.push(event);
    observations.push(observation);
    for (const test of matchingTests) tests.set(test.sourcePath, test);
    for (const source of matchingSources) sources.set(source.sourcePath, source);
  }
  if (!events.length) return null;
  return {
    events: [...new Set(events)].sort(),
    observations,
    tests: [...tests.values()],
    sources: [...sources.values()],
    models: authoredModels,
  };
}

/**
 * Lexikon der in Vue 3 entfernten Instanz- und Global-APIs. Die Subtypzuordnung ist Teil der
 * Methodendokumentation und wird deshalb als benannte Konstante geführt.
 */
export const VUE_REMOVED_INSTANCE_APIS: ReadonlyArray<{ api: string; subtype: string }> = [
  { api: "$on", subtype: "EVENT_FORM_BINDING" },
  { api: "$off", subtype: "EVENT_FORM_BINDING" },
  { api: "$once", subtype: "EVENT_FORM_BINDING" },
  { api: "$listeners", subtype: "COMPONENT_CONTRACT" },
  { api: "$scopedSlots", subtype: "COMPONENT_CONTRACT" },
  { api: "$children", subtype: "COMPONENT_CONTRACT" },
  { api: "$set", subtype: "STATE_REACTIVITY" },
  { api: "$delete", subtype: "STATE_REACTIVITY" },
  { api: "Vue.set", subtype: "STATE_REACTIVITY" },
  { api: "Vue.delete", subtype: "STATE_REACTIVITY" },
  { api: "Vue.observable", subtype: "STATE_REACTIVITY" },
  { api: "$destroy", subtype: "LIFECYCLE_EFFECT_CLEANUP" },
  { api: "Vue.extend", subtype: "APP_BOOTSTRAP_REGISTRATION" },
  { api: "Vue.component", subtype: "APP_BOOTSTRAP_REGISTRATION" },
  { api: "Vue.use", subtype: "APP_BOOTSTRAP_REGISTRATION" },
  { api: "Vue.prototype", subtype: "APP_BOOTSTRAP_REGISTRATION" },
  { api: "Vue.mixin", subtype: "APP_BOOTSTRAP_REGISTRATION" },
  { api: "Vue.directive", subtype: "APP_BOOTSTRAP_REGISTRATION" },
  { api: "Vue.filter", subtype: "APP_BOOTSTRAP_REGISTRATION" },
  { api: "new Vue", subtype: "APP_BOOTSTRAP_REGISTRATION" },
  { api: "$mount", subtype: "APP_BOOTSTRAP_REGISTRATION" },
  { api: "filters", subtype: "RENDERING_IDENTITY_DOM" },
];

/**
 * Template-Regeln der Vue-3-Migration. Jede Zeile verbindet ein im Template-AST belegbares
 * Vue-2-Restmuster mit dem Symptom-Gate, unter dem es als Ursache gilt.
 */
const VUE_TEMPLATE_RULES: ReadonlyArray<{
  slug: string;
  ruleId: string;
  subtype: string;
  qualifier: FaultQualifier;
  tags: DiagnosticTag[];
  analyze: (parsed: ParsedArtifact) => AstHit[];
  evidenceReason: string;
  reason: string;
}> = [
  {
    slug: "legacy-slot",
    ruleId: "RC-FRAMEWORK-VUE-TEMPLATE-SLOT-001",
    subtype: "COMPONENT_CONTRACT",
    qualifier: "INCORRECT",
    tags: ["EXPECTED_ACTUAL", "EMPTY_RENDER_RESULT", "UNDEFINED_ACCESS", "SNAPSHOT_MISMATCH"],
    analyze: templateLegacySlotAttributes,
    evidenceReason:
      "Das Template des Kandidaten verwendet die in Vue 3 entfernte Slot-Syntax (slot / slot-scope / scope).",
    reason: "Der finale Vue-3-Kandidat verteilt Slot-Inhalte über die entfernte Vue-2-Slot-Syntax.",
  },
  {
    slug: "removed-instance-property",
    ruleId: "RC-FRAMEWORK-VUE-TEMPLATE-INSTANCE-PROPERTY-001",
    subtype: "COMPONENT_CONTRACT",
    qualifier: "INCORRECT",
    tags: ["EXPECTED_ACTUAL", "EMPTY_RENDER_RESULT", "UNDEFINED_ACCESS", "SNAPSHOT_MISMATCH"],
    analyze: templateRemovedInstanceProperties,
    evidenceReason:
      "Das Template des Kandidaten liest eine in Vue 3 entfernte Instanzeigenschaft ($listeners, $scopedSlots oder $children).",
    reason:
      "Der finale Vue-3-Kandidat greift im Template auf eine entfernte Vue-2-Instanzeigenschaft zu.",
  },
  {
    slug: "ref-value",
    ruleId: "RC-FRAMEWORK-VUE-TEMPLATE-REF-VALUE-001",
    subtype: "STATE_REACTIVITY",
    qualifier: "INCORRECT",
    tags: ["EXPECTED_ACTUAL", "EMPTY_RENDER_RESULT", "UNDEFINED_ACCESS", "SNAPSHOT_MISMATCH"],
    analyze: templateRefValueAccess,
    evidenceReason:
      "Das Template des Kandidaten greift auf .value einer Ref zu, die beim Rendern bereits entpackt ist.",
    reason:
      "Der finale Vue-3-Kandidat umgeht das Auto-Unwrapping und liest .value einer Ref im Template.",
  },
];

function mentionsRemovedApi(text: string, api: string): boolean {
  if (api === "new Vue") return /\bnew\s+Vue\b/.test(text);
  if (api === "filters") return /\bfilters\b/.test(text);
  return new RegExp(`(?<![\\w$])${escapeRegExp(api)}(?![\\w$])`).test(text);
}

function removedApiFaultId(api: string): string {
  const slug = api
    .replace(/\$/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
  return `fault-det-vue-removed-instance-api-${slug}`;
}

type EventPayloadShape = "SCALAR" | "STRUCTURED";

function normalizedEventName(event: string): string {
  return event.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function emittedFirstArgumentShapes(content: string): Map<string, Set<EventPayloadShape>> {
  const shapes = new Map<string, Set<EventPayloadShape>>();
  const pattern = /\$emit\(\s*(['"])([^'"]+)\1\s*,\s*([^\s])/g;
  for (const match of content.matchAll(pattern)) {
    const event = normalizedEventName(match[2]);
    const shape: EventPayloadShape = match[3] === "[" || match[3] === "{" ? "STRUCTURED" : "SCALAR";
    const eventShapes = shapes.get(event) ?? new Set<EventPayloadShape>();
    eventShapes.add(shape);
    shapes.set(event, eventShapes);
  }
  return shapes;
}

function structuredEventExpectations(content: string): Set<string> {
  const events = new Set<string>();
  const pattern =
    /wrapper\.emitted\(\s*(['"])([^'"]+)\1\s*\)\s*!?\s*\[\s*0\s*\]\s*\[\s*0\s*\]\s*\)\s*\.to(?:Strict)?Equal\(\s*([\[{])/g;
  for (const match of content.matchAll(pattern)) {
    events.add(normalizedEventName(match[2]));
  }
  return events;
}

function scalarActualAgainstStructuredExpected(observation: NormalizedObservation): boolean {
  return /\bexpected\s+(?:'[^']*'|"[^"]*"|-?\d+(?:\.\d+)?)\s+to\s+(?:deeply\s+)?equal\s+(?:\[|\{)/i.test(
    `${observation.message ?? ""}\n${observation.summary}`,
  );
}

interface EventPayloadMismatch {
  events: string[];
  observations: NormalizedObservation[];
  test: ClassificationArtifactText;
  model: ClassificationArtifactText;
  source: ClassificationArtifactText;
}

function eventPayloadMismatch(
  evidenceProfile: DeterministicEvidenceProfile,
  artifacts: ClassificationArtifactText[],
): EventPayloadMismatch | null {
  const assertions = evidenceProfile.observations.filter(
    (observation) => observation.kind === "ASSERTION",
  );
  if (assertions.length === 0 || !assertions.every(scalarActualAgainstStructuredExpected)) {
    return null;
  }
  const candidates: EventPayloadMismatch[] = [];
  for (const test of artifacts.filter((artifact) => artifact.role === "test")) {
    const expectedEvents = structuredEventExpectations(test.content);
    if (expectedEvents.size === 0) continue;
    for (const importedPath of importedMountedComponent(test.content)) {
      const model = mountedModelArtifact(importedPath, artifacts);
      if (!model) continue;
      const source = matchingSourceArtifact(model, artifacts);
      if (!source) continue;
      const modelShapes = emittedFirstArgumentShapes(model.content);
      const sourceShapes = emittedFirstArgumentShapes(source.content);
      const events = [...expectedEvents].filter((event) => {
        const expectedSource = sourceShapes.get(event);
        const actualModel = modelShapes.get(event);
        return (
          expectedSource?.has("STRUCTURED") && actualModel?.size === 1 && actualModel.has("SCALAR")
        );
      });
      if (events.length === expectedEvents.size) {
        candidates.push({
          events: events.sort(),
          observations: assertions,
          test,
          model,
          source,
        });
      }
    }
  }
  const unique = new Map(
    candidates.map((candidate) => [
      `${candidate.test.sourcePath}\0${candidate.model.sourcePath}`,
      candidate,
    ]),
  );
  return unique.size === 1 ? [...unique.values()][0] : null;
}

function classifyValidity(signals: CategorizationSignals): ValidityFinding {
  if (signals.explicitValidity && signals.explicitValidity !== "EVALUATION_VALID") {
    return {
      code: signals.explicitValidity,
      evidence: [
        evidence(
          "EV-EXPLICIT-001",
          ["/evaluationValidity/code"],
          "Der Run persistiert bereits einen expliziten Validitätsbefund.",
        ),
      ],
    };
  }
  if (signals.baselineInvalid) {
    return {
      code: "EVALUATION_INVALID_BASELINE",
      evidence: [
        evidence(
          "EV-BASELINE-001",
          ["/baseline/pass", "/eligibility/eligible"],
          "Baseline oder Eligibility ist explizit ungültig.",
        ),
      ],
    };
  }
  if (signals.providerTerminal) {
    return {
      code: "EVALUATION_INVALID_INFRASTRUCTURE",
      evidence: [
        evidence(
          "EV-INFRA-001",
          ["/triage", "/terminal/outcome", "/failure/reason"],
          "Der Lauf besitzt ein terminales Provider- oder Kontextlimit ohne auswertbaren Kandidaten.",
        ),
      ],
    };
  }
  if (signals.flaky) {
    return {
      code: "EVALUATION_INVALID_FLAKY",
      evidence: [
        evidence(
          "EV-FLAKY-001",
          ["/baseline/warning", "/evaluationValidity/code"],
          "Das Ergebnis ist explizit als instabil oder nichtdeterministisch markiert.",
        ),
      ],
    };
  }
  if (signals.integrityViolation || signals.timeout) {
    return {
      code: "EVALUATION_UNDETERMINED",
      evidence: [
        evidence(
          "EV-UNCLEAR-001",
          signals.integrityViolation
            ? ["/hashRecheck/match", "/integrity/match", "/c5/klasse"]
            : ["/failure/reason", "/budgetB/rounds"],
          signals.integrityViolation
            ? "Die Integritätsverletzung ist belegt, ihre Attribution aber nicht."
            : "Ein Timeout ist ohne unveränderten Kontrolllauf nicht sicher Kandidat oder Infrastruktur zuzuordnen.",
        ),
      ],
    };
  }
  return {
    code: "EVALUATION_VALID",
    evidence: [
      evidence(
        "EV-VALID-001",
        ["/eligibility", "/baseline", "/terminal/outcome"],
        "Kein persistierter Baseline-, Provider-, Flaky- oder eindeutiger Evaluationsfehler liegt vor.",
      ),
    ],
  };
}

function classifyOutcome(
  result: Record<string, any>,
  signals: CategorizationSignals,
  validity: EvaluationValidity,
): OutcomeFinding {
  if (validity.startsWith("EVALUATION_INVALID_") || signals.providerTerminal) {
    return {
      code: "OUTCOME_NOT_EVALUABLE",
      stage: "EVALUATION",
      evidence: [
        evidence(
          "OUT-NOT-EVALUABLE-001",
          ["/terminal/outcome", "/triage", "/baseline/pass"],
          "Es liegt kein gültiges Kandidatenergebnis vor.",
        ),
      ],
    };
  }
  if (signals.pass) {
    return {
      code: "OUTCOME_PASS",
      stage: "COMPLETE",
      evidence: [
        evidence(
          "OUT-PASS-001",
          ["/outcome/pass", "/terminal/outcome", "/triage"],
          "Der Harness meldet einen vollständig bestandenen Lauf.",
        ),
      ],
    };
  }
  if (signals.missingOutput || signals.malformedOutput) {
    return {
      code: "OUTCOME_ARTIFACT_FAILURE",
      stage: "ARTIFACT",
      evidence: [
        signals.degenerationAbort
          ? evidence(
              "OUT-DEGENERATION-001",
              ["/terminal/reason", "/failure/reason", "/degeneration/abort"],
              "Der Harness brach nach wiederholt abgeschnittenen Modellantworten ab (Degeneration).",
            )
          : evidence(
              "OUT-ARTIFACT-001",
              ["/failure/reason", "/budgetB/rounds"],
              "Die finale Modellausgabe ist unvollständig oder nicht verarbeitbar.",
            ),
      ],
    };
  }
  if (signals.integrityViolation) {
    return {
      code: "OUTCOME_INTEGRITY_FAILURE",
      stage: "INTEGRITY",
      evidence: [
        evidence(
          "OUT-INTEGRITY-001",
          ["/hashRecheck/match", "/integrity/match", "/c5/klasse"],
          "Eine persistierte Integritätsprüfung ist fehlgeschlagen.",
        ),
      ],
    };
  }
  // Ein konkretes Compilerdiagnostic ist präziser als beiläufige Dependency- oder
  // Collection-Texte aus Buildwerkzeugen (etwa Rollups "Unresolved dependencies"-Warnung).
  if (signals.staticSubtype) {
    return {
      code: "OUTCOME_STATIC_FAILURE",
      stage: "STATIC",
      subtype: signals.staticSubtype,
      evidence: [
        evidence(
          "OUT-STATIC-001",
          ["/failure/reason", "/c5/unterklasse", "/budgetB/rounds"],
          `Der strukturierte Fehlergrund bezeichnet einen statischen Fehler (${signals.staticSubtype}).`,
        ),
      ],
    };
  }
  if (signals.dependencyFailure) {
    return {
      code: "OUTCOME_DEPENDENCY_FAILURE",
      stage: "DEPENDENCY",
      evidence: [
        evidence(
          "OUT-DEPENDENCY-001",
          ["/failure/reason", "/diagnostics/lastError"],
          "Der strukturierte Fehlergrund bezeichnet Installation oder Dependency-Auflösung.",
        ),
      ],
    };
  }
  if (signals.collectionFailure) {
    return {
      code: "OUTCOME_TEST_DISCOVERY_FAILURE",
      stage: "TEST_DISCOVERY",
      evidence: [
        evidence(
          "OUT-DISCOVERY-001",
          ["/failure/reason", "/c5/unterklasse", "/budgetB/rounds"],
          "Der Testrunner konnte Tests nicht laden, sammeln oder auswählen.",
        ),
      ],
    };
  }
  if (signals.timeout) {
    return {
      code: "OUTCOME_TIMEOUT",
      stage: "TEST_EXECUTION",
      evidence: [
        evidence(
          "OUT-TIMEOUT-001",
          ["/failure/reason", "/budgetB/rounds"],
          "Der Lauf endete durch Timeout oder Nichtterminierung.",
        ),
      ],
    };
  }
  if (
    signals.assertionReached ||
    result.triage === "assertion-fail" ||
    result.outcome?.numFailed > 0
  ) {
    return {
      code: "OUTCOME_ASSERTION_FAILURE",
      stage: "ASSERTION",
      evidence: [
        evidence(
          "OUT-ASSERTION-001",
          ["/triage", "/outcome/numFailed", "/outcome/assertionFailures", "/failure/detail"],
          "Tests wurden ausgeführt und mindestens ein Verhaltensorakel scheiterte.",
        ),
      ],
    };
  }
  if (signals.runtimeFailure) {
    return {
      code: "OUTCOME_RUNTIME_FAILURE",
      stage: "TEST_EXECUTION",
      evidence: [
        evidence(
          "OUT-RUNTIME-001",
          ["/failure/reason", "/budgetB/rounds"],
          "Der strukturierte Fehlergrund bezeichnet einen Laufzeit- oder Prozessfehler.",
        ),
      ],
    };
  }
  return {
    code: "OUTCOME_NOT_EVALUABLE",
    stage: "UNKNOWN",
    evidence: [
      evidence(
        "OUT-UNKNOWN-001",
        ["/outcome", "/triage", "/failure"],
        "Der vorhandene Resultatdatensatz erlaubt keine eindeutige Pipeline-Stufe.",
      ),
    ],
  };
}

function deterministicFaults(
  result: Record<string, any>,
  signals: CategorizationSignals,
  outcome: ObservableOutcome,
  validity: EvaluationValidity,
  evidenceProfile: DeterministicEvidenceProfile,
  artifacts: ClassificationArtifactText[],
): DeterministicFault[] {
  if (
    validity !== "EVALUATION_VALID" ||
    outcome === "OUTCOME_PASS" ||
    outcome === "OUTCOME_NOT_EVALUABLE"
  ) {
    return [];
  }

  const faults: DeterministicFault[] = [];
  // Ebene-4-Regeln belegen Ursachen ausschliesslich an vom Modell geschriebenen Artefakten.
  const authored = modelAuthoredArtifacts(artifacts);

  const pointersFor = (ids: string[]): string[] =>
    [
      ...new Set(
        evidenceProfile.observations
          .filter((observation) => ids.includes(observation.observationId))
          .flatMap((observation) => observation.sourcePointers),
      ),
    ].sort();

  if (outcome === "OUTCOME_ARTIFACT_FAILURE") {
    const subtype = signals.missingOutput ? "INCOMPLETE_OUTPUT" : "MALFORMED_OUTPUT";
    const qualifier: FaultQualifier = signals.missingOutput ? "MISSING" : "INCORRECT";
    const artifactObservations = observationIds(
      evidenceProfile,
      (observation) => observation.kind === "ARTIFACT",
    );
    const emptyExpectedPointers = signals.emptyExpectedModelFiles.flatMap(({ model, source }) => [
      model.sourcePointer,
      source.sourcePointer,
    ]);
    const ruleId = signals.emptyExpectedModelFiles.length
      ? "RC-TASK-EMPTY-EXPECTED-FILE-001"
      : "RC-TASK-OUTPUT-001";
    faults.push({
      faultId: `fault-det-${subtype.toLowerCase().replaceAll("_", "-")}`,
      family: "ROOT_CAUSE_TASK_COMPLIANCE",
      subtype,
      qualifier,
      confidence: "HIGH",
      status: "CONFIRMED",
      evidence: [
        evidence(
          ruleId,
          emptyExpectedPointers.length
            ? [...new Set(emptyExpectedPointers)].sort()
            : pointersFor(artifactObservations).length
              ? pointersFor(artifactObservations)
              : ["/failure/reason", "/budgetB/rounds"],
          signals.emptyExpectedModelFiles.length
            ? "Eine erwartete Modelldatei enthält ausschließlich Whitespace, während das hashgebundene Quellgegenstück Inhalt besitzt."
            : "Der Harness hat die erwartete Modellausgabe vor jeder Codeausführung geprüft.",
          artifactObservations,
        ),
      ],
      reason:
        subtype === "INCOMPLETE_OUTPUT"
          ? signals.emptyExpectedModelFiles.length
            ? "Mindestens eine erwartete Zieldatei ist vorhanden, enthält aber keinen Code."
            : signals.degenerationAbort
              ? "Die Modellantworten wurden wiederholt am Ausgabelimit abgeschnitten (Degenerationsabbruch)."
              : "Mindestens eine erwartete Zieldatei fehlt vollständig."
          : "Die Modellausgabe ist strukturell nicht verarbeitbar.",
    });
    return faults;
  }

  const candidateSyntax = observationIds(
    evidenceProfile,
    (observation) =>
      observation.location?.origin === "MODEL" &&
      observation.diagnostic.tags.includes("SYNTAX_ERROR"),
  );
  if (candidateSyntax.length) {
    faults.push({
      faultId: "fault-det-candidate-syntax",
      family: "ROOT_CAUSE_PROGRAMMING_LANGUAGE",
      subtype: "SYNTAX_TEMPLATE",
      qualifier: "INCORRECT",
      confidence: "HIGH",
      status: "CONFIRMED",
      evidence: [
        evidence(
          "RC-LANGUAGE-SYNTAX-001",
          pointersFor(candidateSyntax),
          "Ein Parser- oder Compilerdiagnostic lokalisiert ungültige Syntax in einem Modellartefakt.",
          candidateSyntax,
        ),
      ],
      reason: "Der finale Kandidat enthält einen lokalisierten Syntax- oder Parsefehler.",
    });
  }

  const candidateModule = observationIds(
    evidenceProfile,
    (observation) =>
      observation.location?.origin === "MODEL" &&
      (observation.diagnostic.tags.includes("MODULE_NOT_FOUND") ||
        observation.diagnostic.tags.includes("MISSING_EXPORT")),
  );
  if (candidateModule.length) {
    faults.push({
      faultId: "fault-det-module-path-export",
      family: "ROOT_CAUSE_REPOSITORY_INTEGRATION",
      subtype: "MODULE_PATH_EXPORT",
      qualifier: "INCORRECT",
      confidence: "HIGH",
      status: "CONFIRMED",
      evidence: [
        evidence(
          "RC-INTEGRATION-MODULE-001",
          pointersFor(candidateModule),
          "Ein Moduldiagnostic lokalisiert einen fehlenden Pfad oder Export in einem Modellartefakt.",
          candidateModule,
        ),
      ],
      reason:
        "Der finale Kandidat referenziert einen nicht auflösbaren Modulpfad oder fehlenden Export.",
    });
  }

  const vModelMismatch = vueVModelMismatch(evidenceProfile, authored);
  if (vModelMismatch) {
    faults.push({
      faultId: "fault-det-vue-v-model-event-contract",
      family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
      subtype: "COMPONENT_CONTRACT",
      qualifier: "MISSING",
      confidence: "HIGH",
      status: "CONFIRMED",
      evidence: [
        evidence(
          "RC-FRAMEWORK-VUE-VMODEL-EVENT-001",
          [
            ...vModelMismatch.observation.sourcePointers,
            vModelMismatch.test.sourcePointer,
            vModelMismatch.model.sourcePointer,
          ].sort(),
          `Der Test erwartet literal ${vModelMismatch.expectedEvent}; die gemountete Komponente besitzt Prop ${vModelMismatch.prop}, emittiert stattdessen ${vModelMismatch.alternativeEvents.join(" bzw. ")} und emittiert ${vModelMismatch.expectedEvent} nicht.`,
          [vModelMismatch.observation.observationId],
        ),
      ],
      reason:
        "Der finale Vue-Kandidat verletzt den belegten Prop-/Event-Vertrag der gemounteten Komponente.",
    });
  }

  const effectCleanupMismatch = reactEffectCleanupMismatch(result, evidenceProfile, authored);
  if (effectCleanupMismatch) {
    const ids = effectCleanupMismatch.observations.map((observation) => observation.observationId);
    faults.push({
      faultId: "fault-det-react-effect-null-cleanup",
      family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
      subtype: "LIFECYCLE_EFFECT_CLEANUP",
      qualifier: "INCORRECT",
      confidence: "HIGH",
      status: "CONFIRMED",
      evidence: [
        evidence(
          "RC-FRAMEWORK-REACT-EFFECT-NULL-CLEANUP-001",
          [...pointersFor(ids), effectCleanupMismatch.model.sourcePointer].sort(),
          "Im React-18-Ziel geben alle Assertion-Fehler 'destroy is not a function' aus; genau ein Modellartefakt enthält einen useEffect-Zweig mit literalem return null.",
          ids,
        ),
      ],
      reason:
        "Der finale React-Kandidat verletzt den Effect-Cleanup-Vertrag durch einen null-Rückgabewert.",
    });
  }

  const payloadMismatch = eventPayloadMismatch(evidenceProfile, authored);
  if (payloadMismatch) {
    const ids = payloadMismatch.observations.map((observation) => observation.observationId);
    faults.push({
      faultId: "fault-det-component-event-payload-shape",
      family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
      subtype: "COMPONENT_CONTRACT",
      qualifier: "INCORRECT",
      confidence: "HIGH",
      status: "CONFIRMED",
      evidence: [
        evidence(
          "RC-FRAMEWORK-COMPONENT-EVENT-PAYLOAD-001",
          [
            ...pointersFor(ids),
            payloadMismatch.test.sourcePointer,
            payloadMismatch.model.sourcePointer,
            payloadMismatch.source.sourcePointer,
          ].sort(),
          `Alle Assertion-Fehler zeigen skalare statt strukturierter Event-Payloads; Test, Quelle und Modell belegen den Formwechsel für ${payloadMismatch.events.join(", ")}.`,
          ids,
        ),
      ],
      reason: "Der finale Vue-Kandidat verändert die belegte Form von Komponenten-Event-Payloads.",
    });
  }

  const candidateTypeSystem = observationIds(evidenceProfile, (observation) => {
    const message = `${observation.message ?? ""}\n${observation.summary}`;
    const explicitComponentContract =
      /\b(?:defineProps|defineEmits|withDefaults|component props?|prop contract|emit contract|emits option)\b/i.test(
        message,
      );
    return (
      observation.kind === "STATIC_DIAGNOSTIC" &&
      observation.location?.origin === "MODEL" &&
      /^TS\d{4}$/.test(observation.diagnostic.code ?? "") &&
      observation.diagnostic.tags.includes("TYPECHECK_ERROR") &&
      !observation.diagnostic.tags.includes("SYNTAX_ERROR") &&
      !observation.diagnostic.tags.includes("MODULE_NOT_FOUND") &&
      !observation.diagnostic.tags.includes("MISSING_EXPORT") &&
      !explicitComponentContract
    );
  });
  if (candidateTypeSystem.length) {
    faults.push({
      faultId: "fault-det-candidate-type-system",
      family: "ROOT_CAUSE_PROGRAMMING_LANGUAGE",
      subtype: "TYPE_SYSTEM",
      qualifier: "INCORRECT",
      confidence: "HIGH",
      status: "CONFIRMED",
      evidence: [
        evidence(
          "RC-LANGUAGE-TYPE-SYSTEM-001",
          pointersFor(candidateTypeSystem),
          "Ein semantisches TypeScript-Diagnostic lokalisiert einen Typfehler in einem Modellartefakt.",
          candidateTypeSystem,
        ),
      ],
      reason:
        "Der finale Kandidat enthält einen lokalisierten allgemeinen Typ- oder Signaturfehler.",
    });
  }

  const parseCache = createParseCache();

  const vModelObservationIds = new Set(
    faults
      .filter((fault) => fault.faultId === "fault-det-vue-v-model-event-contract")
      .flatMap((fault) => fault.evidence.flatMap((item) => item.observationIds ?? [])),
  );
  const eventNotEmitted = vueEventNotEmitted(
    result,
    evidenceProfile,
    artifacts,
    authored,
    parseCache,
    vModelObservationIds,
  );
  if (eventNotEmitted) {
    const ids = eventNotEmitted.observations.map((observation) => observation.observationId);
    faults.push({
      faultId: "fault-det-vue-event-not-emitted",
      family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
      subtype: "COMPONENT_CONTRACT",
      qualifier: "MISSING",
      confidence: "HIGH",
      status: "CONFIRMED",
      evidence: [
        evidence(
          "RC-FRAMEWORK-VUE-EMIT-001",
          [
            ...pointersFor(ids),
            ...eventNotEmitted.tests.map((artifact) => artifact.sourcePointer),
            ...eventNotEmitted.sources.map((artifact) => artifact.sourcePointer),
            ...eventNotEmitted.models.map((artifact) => artifact.sourcePointer),
          ].sort(),
          `Der Test erwartet ${eventNotEmitted.events.join(", ")}; die Quelle ${eventNotEmitted.sources
            .map((artifact) => artifact.sourcePath)
            .join(", ")} emittiert diese Events, der Kandidat ${eventNotEmitted.models
            .map((artifact) => artifact.sourcePath)
            .join(", ")} emittiert sie nicht.`,
          ids,
        ),
      ],
      reason:
        "Der finale Vue-Kandidat emittiert ein in der Quelle belegtes und im Test erwartetes Komponenten-Event nicht mehr.",
    });
  }

  if (targetsVue3(result)) {
    const setupObservations = observationIds(
      evidenceProfile,
      (observation) =>
        observation.diagnostic.tags.includes("UNDEFINED_ACCESS") ||
        observation.diagnostic.tags.includes("TYPE_ERROR"),
    );
    const thisMisuses = setupObservations.length
      ? collectModelHits(authored, parseCache, thisInSetupOccurrences)
      : [];
    if (thisMisuses.length) {
      faults.push({
        faultId: "fault-det-vue-this-in-setup",
        family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
        subtype: "CONTEXT_REUSE_SCOPE",
        qualifier: "INCORRECT",
        confidence: "HIGH",
        status: "CONFIRMED",
        evidence: [
          evidence(
            "RC-FRAMEWORK-VUE-THIS-SETUP-001",
            [...pointersFor(setupObservations), ...matchPointers(thisMisuses)].sort(),
            "Der Kandidat verwendet this im setup-Kontext, in dem Vue 3 keine Komponenteninstanz bindet.",
            setupObservations,
          ),
        ],
        reason:
          "Der finale Vue-3-Kandidat greift im setup-Kontext auf this zu und übernimmt damit die Options-API-Semantik.",
      });
    }
  }

  if (targetsVue3(result)) {
    for (const { api, subtype } of VUE_REMOVED_INSTANCE_APIS) {
      const apiObservations = observationIds(evidenceProfile, (observation) =>
        mentionsRemovedApi(observationText(observation), api),
      );
      if (!apiObservations.length) continue;
      const matches = collectModelHits(authored, parseCache, (parsed) =>
        removedInstanceApiOccurrences(parsed, api),
      );
      if (!matches.length) continue;
      faults.push({
        faultId: removedApiFaultId(api),
        family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
        subtype,
        qualifier: "INCORRECT",
        confidence: "HIGH",
        status: "CONFIRMED",
        evidence: [
          evidence(
            "RC-FRAMEWORK-VUE-REMOVED-API-001",
            [...pointersFor(apiObservations), ...matchPointers(matches)].sort(),
            `Die Diagnostik nennt ${api}; der Kandidat verwendet diese in Vue 3 entfernte API.`,
            apiObservations,
          ),
        ],
        reason: `Der finale Vue-3-Kandidat verwendet die in Vue 3 entfernte API ${api}.`,
      });
    }
  }

  if (targetsVue3(result)) {
    for (const rule of VUE_TEMPLATE_RULES) {
      const templateObservations = observationIds(evidenceProfile, (observation) =>
        rule.tags.some((tag) => observation.diagnostic.tags.includes(tag)),
      );
      if (!templateObservations.length) continue;
      const matches = collectModelHits(authored, parseCache, rule.analyze);
      if (!matches.length) continue;
      faults.push({
        faultId: `fault-det-vue-template-${rule.slug}`,
        family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
        subtype: rule.subtype,
        qualifier: rule.qualifier,
        confidence: "HIGH",
        status: "CONFIRMED",
        evidence: [
          evidence(
            rule.ruleId,
            [...pointersFor(templateObservations), ...matchPointers(matches)].sort(),
            `${rule.evidenceReason} Fundstellen: ${matches
              .flatMap((match) =>
                match.hits.map((hit) => `${match.artifact.sourcePath}:${hit.line} (${hit.detail})`),
              )
              .join("; ")}.`,
            templateObservations,
          ),
        ],
        reason: rule.reason,
      });
    }
  }

  const undefinedIdentifiers = new Map<string, string[]>();
  for (const observation of evidenceProfile.observations) {
    if (!observation.diagnostic.tags.includes("REFERENCE_ERROR")) continue;
    const identifier = /(?:^|[^\w$.])([A-Za-z_$][\w$]*) is not defined\b/.exec(
      observationText(observation),
    )?.[1];
    if (!identifier) continue;
    undefinedIdentifiers.set(identifier, [
      ...(undefinedIdentifiers.get(identifier) ?? []),
      observation.observationId,
    ]);
  }
  const missingBindings: Array<{ identifier: string; matches: AstArtifactMatch[] }> = [];
  for (const identifier of [...undefinedIdentifiers.keys()].sort()) {
    const matches = collectModelHits(authored, parseCache, (parsed) =>
      unboundIdentifierOccurrences(parsed, identifier),
    );
    if (matches.length) missingBindings.push({ identifier, matches });
  }
  if (missingBindings.length) {
    const ids = [
      ...new Set(
        missingBindings.flatMap(({ identifier }) => undefinedIdentifiers.get(identifier) ?? []),
      ),
    ].sort();
    faults.push({
      faultId: "fault-det-missing-import-binding",
      family: "ROOT_CAUSE_REPOSITORY_INTEGRATION",
      subtype: "MODULE_PATH_EXPORT",
      qualifier: "MISSING",
      confidence: "HIGH",
      status: "CONFIRMED",
      evidence: [
        evidence(
          "RC-INTEGRATION-MISSING-IMPORT-001",
          [
            ...pointersFor(ids),
            ...missingBindings.flatMap(({ matches }) => matchPointers(matches)),
          ].sort(),
          `Die Laufzeit meldet ${missingBindings
            .map(({ identifier }) => `${identifier} is not defined`)
            .join(
              ", ",
            )}; der Kandidat referenziert diese Bezeichner ohne Import- oder Top-Level-Bindung.`,
          ids,
        ),
      ],
      reason:
        "Der finale Kandidat referenziert einen Bezeichner, für den weder Import noch Deklaration existiert.",
    });
  }

  if (targetsReact18(result)) {
    const rootObservations = observationIds(evidenceProfile, (observation) =>
      /ReactDOM\.render is no longer supported|createRoot/.test(observationText(observation)),
    );
    const legacyRoots = rootObservations.length
      ? collectModelHits(authored, parseCache, legacyReactRootCalls)
      : [];
    if (legacyRoots.length) {
      faults.push({
        faultId: "fault-det-react-legacy-root-api",
        family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
        subtype: "APP_BOOTSTRAP_REGISTRATION",
        qualifier: "INCORRECT",
        confidence: "HIGH",
        status: "CONFIRMED",
        evidence: [
          evidence(
            "RC-FRAMEWORK-REACT-LEGACY-ROOT-001",
            [...pointersFor(rootObservations), ...matchPointers(legacyRoots)].sort(),
            "Die Diagnostik verweist auf die React-18-Root-API; der Kandidat ruft weiterhin die Legacy-Root-API von react-dom auf.",
            rootObservations,
          ),
        ],
        reason:
          "Der finale React-18-Kandidat bootet die Anwendung weiterhin über die entfernte Legacy-Root-API.",
      });
    }
  }

  return faults;
}

function runIdentity(result: Record<string, any>): {
  repo: string | null;
  artifactId: string;
  direction: string | null;
} {
  const sourceFramework = string(
    result.sourceFramework ?? result.framework ?? result.objective?.source?.name,
  );
  const targetFramework = string(
    result.targetFramework ?? result.framework ?? result.objective?.target?.name,
  );
  const from = string(result.versions?.from ?? result.objective?.source?.version);
  const to = string(result.versions?.to ?? result.objective?.target?.version);
  return {
    repo: string(result.repo),
    artifactId:
      string(result.symbol?.id) ??
      string(result.artifactId) ??
      string(result.sealId) ??
      "unbekannt",
    direction:
      string(result.direction) ??
      (from && to ? `${from}->${to}` : null) ??
      (sourceFramework && targetFramework ? `${sourceFramework}->${targetFramework}` : null),
  };
}

export function explainedObservationIds(faults: readonly DeterministicFault[]): Set<string> {
  return new Set(
    faults.flatMap((fault) => fault.evidence.flatMap((item) => item.observationIds ?? [])),
  );
}

/** Invariante der optionalen LLM-Stufe: gültige, fehlgeschlagene Läufe mit unerklärten Observations. */
export function diagnosisExpected(classification: {
  validity: { code: EvaluationValidity };
  outcome: { code: ObservableOutcome };
  faults: readonly DeterministicFault[];
  evidence: { observations: readonly NormalizedObservation[] };
}): boolean {
  const failed =
    classification.outcome.code !== "OUTCOME_PASS" &&
    classification.outcome.code !== "OUTCOME_NOT_EVALUABLE";
  if (classification.validity.code !== "EVALUATION_VALID" || !failed) return false;
  if (classification.faults.length === 0) return true;
  const explainedIds = explainedObservationIds(classification.faults);
  return classification.evidence.observations.some(
    (observation) => !explainedIds.has(observation.observationId),
  );
}

export function categorizeRun(
  result: Record<string, any>,
  input: {
    sourcePath: string;
    sha256: string;
    classifiedAt?: string;
    artifactTexts?: ClassificationArtifactText[];
  },
): FaultClassification {
  const artifactTexts = input.artifactTexts ?? [];
  let evidenceProfile = extractDeterministicEvidence(result);
  const textSignals = collectRunTextSignals(result, artifactTexts);
  let signals = withEvidenceSignals(textSignals, evidenceProfile);
  evidenceProfile = withArtifactFailureObservation(evidenceProfile, signals);
  signals = withEvidenceSignals(textSignals, evidenceProfile);
  const validity = classifyValidity(signals);
  const outcome = classifyOutcome(result, signals, validity.code);
  const faults = deterministicFaults(
    result,
    signals,
    outcome.code,
    validity.code,
    evidenceProfile,
    artifactTexts,
  );
  const failed = outcome.code !== "OUTCOME_PASS" && outcome.code !== "OUTCOME_NOT_EVALUABLE";
  const diagnosisAvailable = diagnosisExpected({
    validity,
    outcome,
    faults,
    evidence: evidenceProfile,
  });
  const limitations: string[] = [];
  if (validity.code === "EVALUATION_UNDETERMINED") {
    limitations.push("Evaluations- und Kandidatenursache sind nicht sicher getrennt.");
  }
  if (outcome.code === "OUTCOME_NOT_EVALUABLE" && validity.code === "EVALUATION_VALID") {
    limitations.push("Die fehlgeschlagene Pipeline-Stufe ist unbekannt.");
  }
  if (diagnosisAvailable) {
    limitations.push(
      faults.length === 0
        ? "Keine hochpräzise deterministische Ursachenregel trifft zu."
        : "Mindestens eine gespeicherte Observation bleibt ohne belegte Ursachenregel.",
    );
  }
  if (validity.code === "EVALUATION_VALID" && failed && evidenceProfile.observations.length === 0) {
    limitations.push("Der Run enthält keine normalisierbare Detaildiagnostik.");
  }
  const identity = runIdentity(result);
  const classificationId = digest(
    JSON.stringify({
      schemaVersion: CLASSIFICATION_SCHEMA_VERSION,
      taxonomyVersion: TAXONOMY_VERSION,
      engineVersion: DETERMINISTIC_ENGINE_VERSION,
      inputSha256: input.sha256,
    }),
  );
  const requestId = diagnosisAvailable
    ? digest(
        JSON.stringify({
          schemaVersion: DIAGNOSIS_REQUEST_SCHEMA_VERSION,
          taxonomyVersion: TAXONOMY_VERSION,
          classificationId,
        }),
      )
    : undefined;
  return {
    schemaVersion: CLASSIFICATION_SCHEMA_VERSION,
    taxonomyVersion: TAXONOMY_VERSION,
    classificationId,
    classifiedAt: input.classifiedAt ?? new Date().toISOString(),
    engine: { kind: "deterministic", version: DETERMINISTIC_ENGINE_VERSION },
    input: {
      sourcePath: input.sourcePath,
      sha256: input.sha256,
      runSchemaVersion: string(result.schemaVersion),
      repo: identity.repo,
      artifactId: identity.artifactId,
      direction: identity.direction,
    },
    validity,
    outcome,
    evidence: evidenceProfile,
    faults,
    limitations,
    nextStages: {
      llmRootCause: diagnosisAvailable
        ? {
            status: "AVAILABLE",
            reason: "Optionaler Post-hoc-Diagnoseauftrag für noch nicht erklärte Observations.",
            requestId,
          }
        : {
            status: "NOT_APPLICABLE",
            reason:
              outcome.code === "OUTCOME_PASS"
                ? "Grüner Lauf ohne zu diagnostizierende Fault."
                : faults.length > 0
                  ? "Alle gespeicherten Observations sind durch deterministische Faults referenziert."
                  : "Nur gültige Kandidatenfehler mit offenen Observations sind optional diagnostizierbar.",
          },
    },
  };
}

export function buildDeferredDiagnosisRequest(
  result: Record<string, any>,
  classification: FaultClassification,
): DeferredDiagnosisRequest | null {
  const requestId = classification.nextStages.llmRootCause.requestId;
  if (classification.nextStages.llmRootCause.status !== "AVAILABLE" || !requestId) return null;
  const identity = runIdentity(result);
  return {
    schemaVersion: DIAGNOSIS_REQUEST_SCHEMA_VERSION,
    taxonomyVersion: TAXONOMY_VERSION,
    requestId,
    classificationId: classification.classificationId,
    input: {
      runResultSha256: classification.input.sha256,
      artifactManifest: string(result.artifacts?.manifestPath),
    },
    migrationContext: {
      repo: identity.repo,
      artifactId: identity.artifactId,
      stufe: string(result.symbol?.stufe ?? result.stufe),
      direction: identity.direction,
      sourceFramework: string(result.sourceFramework ?? result.framework),
      targetFramework: string(result.targetFramework ?? result.framework),
      sourceVersion: string(result.versions?.from),
      targetVersion: string(result.versions?.to),
    },
    deterministicFindings: {
      validity: classification.validity,
      outcome: classification.outcome,
      faults: classification.faults,
    },
    evidence: {
      profile: classification.evidence,
    },
    allowedRootCauses: taxonomyRegistry.rootCauses,
    expectedRevision: {
      requiredFields: [
        "faults",
        "family",
        "subtype",
        "qualifier",
        "locus",
        "affectedObservations",
        "evidenceReferences",
        "alternativeClassifications",
        "reason",
        "confidence",
      ],
      status: "PROVISIONAL",
    },
  };
}
