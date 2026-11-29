import { createHash } from "node:crypto";
import type { StaticFailureSubtype } from "./fault-taxonomy";

export const EVIDENCE_SCHEMA_VERSION = "deterministic-evidence-v1";

export type ObservationKind =
  | "ARTIFACT"
  | "STATIC_DIAGNOSTIC"
  | "TEST_DISCOVERY"
  | "RUNTIME"
  | "TIMEOUT"
  | "ASSERTION"
  | "INTEGRITY"
  | "INFRASTRUCTURE"
  | "UNKNOWN";

export type DiagnosticTag =
  | "MISSING_OUTPUT"
  | "MALFORMED_OUTPUT"
  | "SYNTAX_ERROR"
  | "TYPECHECK_ERROR"
  | "MODULE_NOT_FOUND"
  | "MISSING_EXPORT"
  | "TYPE_ERROR"
  | "REFERENCE_ERROR"
  | "UNDEFINED_ACCESS"
  | "EXPECTED_ACTUAL"
  | "MISSING_COMPONENT_EVENT"
  | "SNAPSHOT_MISMATCH"
  | "EVENT_OBJECT_VALUE"
  | "EMPTY_RENDER_RESULT"
  | "PROCESS_FAILURE"
  | "TIMEOUT";

export type ArtifactOrigin = "MODEL" | "SOURCE" | "TEST" | "UNKNOWN";

export interface DiagnosticLocation {
  path: string;
  origin: ArtifactOrigin;
  line: number | null;
  column: number | null;
}

export interface NormalizedObservation {
  observationId: string;
  kind: ObservationKind;
  phase: string;
  summary: string;
  message: string | null;
  sourcePointers: string[];
  diagnostic: {
    tool: string | null;
    code: string | null;
    exception: string | null;
    tags: DiagnosticTag[];
  };
  location: DiagnosticLocation | null;
  test: {
    name: string | null;
    expected: string | null;
    actual: string | null;
  } | null;
}

export interface ArtifactScope {
  manifestPath: string | null;
  manifestSha256: string | null;
  modelFiles: string[];
  sourceFiles: string[];
  testFiles: string[];
}

export interface RoundEvidenceSummary {
  total: number;
  staticRounds: number;
  assertionRounds: number;
  errorKinds: Record<string, number>;
  final: {
    index: number;
    round: number | null;
    class: string | null;
    errorKind: string | null;
    pass: boolean | null;
    receivedFiles: string[];
    missingFiles: string[];
    testExecutionIndex: number | null;
  } | null;
}

export interface ExecutionEvidenceSummary {
  testFiles: string[];
  executions: number;
  final: {
    index: number;
    round: number | null;
    runner: string | null;
    status: number | null;
    signal: string | null;
    timedOut: boolean;
    durationMs: number | null;
    reportPresent: boolean | null;
    reportParsed: boolean | null;
    ok: boolean | null;
    numTests: number | null;
    numPassed: number | null;
    numFailed: number | null;
    errorKind: string | null;
  } | null;
}

export interface DeterministicEvidenceProfile {
  schemaVersion: typeof EVIDENCE_SCHEMA_VERSION;
  artifactScope: ArtifactScope;
  rounds: RoundEvidenceSummary;
  execution: ExecutionEvidenceSummary;
  observations: NormalizedObservation[];
}

interface ArtifactEntry {
  sourcePath: string;
  origin: ArtifactOrigin;
}

export function string(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function boolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && !!item))]
    .map((item) => item.trim())
    .filter(Boolean)
    .sort();
}

function recordArray(value: unknown): Record<string, any>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Record<string, any> => Boolean(item) && typeof item === "object",
  );
}

function compactMessage(value: string, limit = 4_000): string {
  const normalized = value.replace(/\x1b\[[0-9;]*m/g, "").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized;
}

export function digest(value: string, length?: number): string {
  const hex = createHash("sha256").update(value, "utf8").digest("hex");
  return length === undefined ? hex : hex.slice(0, length);
}

function artifactEntries(result: Record<string, any>): ArtifactEntry[] {
  const files = recordArray(result.artifacts?.files);
  return files
    .map((file): ArtifactEntry | null => {
      const sourcePath = string(file.sourcePath);
      if (!sourcePath) return null;
      const origin: ArtifactOrigin =
        file.category === "model"
          ? "MODEL"
          : file.category === "source"
            ? "SOURCE"
            : file.category === "test"
              ? "TEST"
              : "UNKNOWN";
      return { sourcePath, origin };
    })
    .filter((entry): entry is ArtifactEntry => Boolean(entry))
    .sort((left, right) => right.sourcePath.length - left.sourcePath.length);
}

function artifactScope(result: Record<string, any>, entries: ArtifactEntry[]): ArtifactScope {
  const paths = (origin: ArtifactOrigin): string[] =>
    [
      ...new Set(
        entries.filter((entry) => entry.origin === origin).map((entry) => entry.sourcePath),
      ),
    ].sort();
  return {
    manifestPath: string(result.artifacts?.manifestPath),
    manifestSha256: string(result.artifacts?.manifestSha256),
    modelFiles: paths("MODEL"),
    sourceFiles: paths("SOURCE"),
    testFiles: paths("TEST"),
  };
}

function matchArtifactPath(rawPath: string, entries: ArtifactEntry[]): DiagnosticLocation {
  const normalized = rawPath.replaceAll("\\", "/").replace(/^["'`]|["'`]$/g, "");
  const matching = entries.find(
    (entry) =>
      normalized === entry.sourcePath ||
      normalized.endsWith(`/${entry.sourcePath}`) ||
      normalized.endsWith(entry.sourcePath),
  );
  return {
    path: matching?.sourcePath ?? normalized,
    origin: matching?.origin ?? "UNKNOWN",
    line: null,
    column: null,
  };
}

function locateDiagnostic(message: string, entries: ArtifactEntry[]): DiagnosticLocation | null {
  const normalizedMessage = message.replaceAll("\\", "/");
  const locatedArtifact = entries
    .map((entry) => ({
      entry,
      offset: normalizedMessage.lastIndexOf(entry.sourcePath),
    }))
    .filter((candidate) => candidate.offset >= 0)
    .sort((left, right) => right.offset - left.offset)[0];
  if (locatedArtifact) {
    const { entry: artifact, offset } = locatedArtifact;
    const suffix = normalizedMessage.slice(offset + artifact.sourcePath.length);
    const coordinates =
      suffix.match(/^\((\d+),(\d+)\)/) ??
      suffix.match(/^:(\d+):(\d+)/) ??
      suffix.match(/[\s\S]{0,500}?\((\d+):(\d+)\)/);
    return {
      path: artifact.sourcePath,
      origin: artifact.origin,
      line: coordinates ? Number(coordinates[1]) : null,
      column: coordinates ? Number(coordinates[2]) : null,
    };
  }

  const generic =
    message.match(
      /((?:[A-Za-z]:)?[^ \n"'`]*\/[^ \n"'`]+\.(?:ts|tsx|js|jsx|vue))(?::(\d+):(\d+)|\((\d+),(\d+)\))?/,
    ) ?? message.match(/([\w./-]+\.(?:ts|tsx|js|jsx|vue))\((\d+),(\d+)\)/);
  if (!generic) return null;
  const location = matchArtifactPath(generic[1], entries);
  location.line = Number(generic[2] ?? generic[4]) || null;
  location.column = Number(generic[3] ?? generic[5]) || null;
  return location;
}

const NOT_DEFINED = /(?:^|[^\w$.])([A-Za-z_$][\w$]*) is not defined\b/;
const NOT_A_FUNCTION = /(?:^|[^\w$.])([\w$.]*[\w$]) is not a function\b/;

/** Der Bezeichner aus "X is not defined" bzw. "x.y is not a function" wird als Diagnosecode geführt. */
function unresolvedIdentifier(message: string): string | null {
  return message.match(NOT_DEFINED)?.[1] ?? message.match(NOT_A_FUNCTION)?.[1] ?? null;
}

function tsCode(message: string): string | null {
  return message.match(/\berror\s+(TS\d{4}):/i)?.[1]?.toUpperCase() ?? null;
}

function exceptionName(message: string): string | null {
  return (
    message.match(
      /\b(TypeError|ReferenceError|SyntaxError|AssertionError|RangeError|EvalError|Error):/,
    )?.[1] ?? null
  );
}

function diagnosticTags(message: string, code: string | null): DiagnosticTag[] {
  const tags = new Set<DiagnosticTag>();
  const numericCode = Number(code?.slice(2));
  if (code) tags.add("TYPECHECK_ERROR");
  if (
    (numericCode >= 1_000 && numericCode < 2_000) ||
    /\bSyntaxError\b|unexpected token|failed to parse|expecting unicode escape|unterminated/i.test(
      message,
    )
  ) {
    tags.add("SYNTAX_ERROR");
  }
  if (
    code === "TS2307" ||
    code === "TS2792" ||
    /cannot find module|module not found|could not resolve/i.test(message)
  ) {
    tags.add("MODULE_NOT_FOUND");
  }
  if (
    ["TS2305", "TS2459", "TS2614"].includes(code ?? "") ||
    /has no exported member|is not exported from|does not provide an export named/i.test(message)
  ) {
    tags.add("MISSING_EXPORT");
  }
  if (/\bTypeError\b/.test(message) || NOT_A_FUNCTION.test(message)) tags.add("TYPE_ERROR");
  if (/\bReferenceError\b/.test(message) || NOT_DEFINED.test(message)) {
    tags.add("REFERENCE_ERROR");
  }
  if (/cannot read propert(?:y|ies) of (?:undefined|null)/i.test(message)) {
    tags.add("UNDEFINED_ACCESS");
  }
  if (
    /expected[\s\S]{0,2000}received|toStrictEqual|toEqual\(|\bexpected\b[\s\S]{0,2000}\b(?:to|not to)\b/i.test(
      message,
    )
  ) {
    tags.add("EXPECTED_ACTUAL");
  }
  if (/snapshot[\s\S]{0,100}(?:mismatch|mismatched|different)/i.test(message)) {
    tags.add("SNAPSHOT_MISMATCH");
  }
  if (/\[object Event\]/.test(message)) tags.add("EVENT_OBJECT_VALUE");
  if (
    /empty DOMWrapper|received:\s*(?:null|undefined)|received (?:array|value):\s*\[\]/i.test(
      message,
    )
  ) {
    tags.add("EMPTY_RENDER_RESULT");
  }
  if (/\btimeout\b|timed out|non-termination/i.test(message)) tags.add("TIMEOUT");
  return [...tags].sort();
}

function inferTool(result: Record<string, any>, message: string): string | null {
  const runner = string(
    result.tests?.plan?.runner ?? result.runtime?.testPlan?.runner ?? result.runtime?.runner,
  );
  if (/\berror TS\d{4}:/i.test(message)) return "typescript";
  if (/jest|test suite failed to run/i.test(message)) return "jest";
  if (/vitest|assertionerror/i.test(message)) return runner ?? "vitest";
  if (/mocha/i.test(message)) return "mocha";
  return runner;
}

function expectedActual(message: string): {
  expected: string | null;
  actual: string | null;
} {
  let expected = message.match(/(?:^|\n)\s*Expected(?:\s+length)?:\s*([^\n]+)/i)?.[1] ?? null;
  let actual =
    message.match(/(?:^|\n)\s*(?:Received|Actual)(?:\s+length|\s+has value)?:\s*([^\n]+)/i)?.[1] ??
    null;
  if (!expected || !actual) {
    const oneLine = message.match(
      /\bexpected\s+(.+?)\s+(not\s+to\s+be|to\s+(?:deeply\s+)?equal|to\s+be)\s+(.+?)(?:\s+\/\/[^\n]*)?(?:\n|$)/i,
    );
    if (oneLine) {
      actual ??= oneLine[1];
      expected ??= `${oneLine[2]} ${oneLine[3]}`.replace(/^to\s+(?:deeply\s+)?equal\s+/i, "");
    }
  }
  return {
    expected: expected ? compactMessage(expected, 500) : null,
    actual: actual ? compactMessage(actual, 500) : null,
  };
}

function assertionCases(message: string): Array<{ name: string | null; message: string }> {
  const header =
    /(?:^|\n{2,})([^\s\n][^\n]{0,299}?):\s+((?:(?:TypeError|ReferenceError|SyntaxError|AssertionError|Error):|expected\b))/gi;
  const matches = [...message.matchAll(header)];
  if (matches.length === 0) return [{ name: null, message }];
  const cases = matches.map((match, index) => {
    const contentStart = (match.index ?? 0) + match[0].lastIndexOf(match[2]);
    const contentEnd = matches[index + 1]?.index ?? message.length;
    return {
      name: compactMessage(match[1], 300),
      message: message.slice(contentStart, contentEnd),
    };
  });
  const unique = new Map<string, { name: string | null; message: string }>();
  for (const item of cases) {
    const normalized = compactMessage(item.message);
    unique.set(`${item.name ?? ""}\0${normalized}`, {
      ...item,
      message: normalized,
    });
  }
  return [...unique.values()];
}

function roundsSummary(result: Record<string, any>): RoundEvidenceSummary {
  const rounds = recordArray(result.rounds ?? result.budgetB?.rounds ?? result.budget?.rounds);
  const errorKinds: Record<string, number> = {};
  for (const round of rounds) {
    const errorKind = string(round.errorKind);
    if (errorKind) errorKinds[errorKind] = (errorKinds[errorKind] ?? 0) + 1;
  }
  const final = rounds.at(-1);
  return {
    total: rounds.length,
    staticRounds: rounds.filter((round) => round.klasse === "statisch").length,
    assertionRounds: rounds.filter((round) => round.klasse === "assertion").length,
    errorKinds: Object.fromEntries(
      Object.entries(errorKinds).sort(([left], [right]) => left.localeCompare(right)),
    ),
    final: final
      ? {
          index: rounds.length - 1,
          round: number(final.round),
          class: string(final.klasse),
          errorKind: string(final.errorKind),
          pass: boolean(final.pass),
          receivedFiles: stringArray(final.receivedFiles ?? final.details?.receivedFiles),
          missingFiles: stringArray(final.missingFiles ?? final.details?.missingFiles),
          testExecutionIndex: number(final.testExecutionIndex ?? final.details?.testExecutionIndex),
        }
      : null,
  };
}

function executionSummary(
  result: Record<string, any>,
  rounds: RoundEvidenceSummary,
): ExecutionEvidenceSummary {
  const executions = recordArray(result.tests?.executions ?? result.runtime?.testExecutions);
  const selectedIndex =
    rounds.final?.testExecutionIndex !== null &&
    rounds.final?.testExecutionIndex !== undefined &&
    executions[rounds.final.testExecutionIndex]
      ? rounds.final.testExecutionIndex
      : executions.length - 1;
  const final = executions[selectedIndex];
  return {
    testFiles: stringArray(result.tests?.plan?.files ?? result.runtime?.testFiles),
    executions: executions.length,
    final: final
      ? {
          index: selectedIndex,
          round: number(final.round),
          runner: string(final.runner),
          status: number(final.status),
          signal: string(final.signal),
          timedOut: boolean(final.timedOut) ?? false,
          durationMs: number(final.durationMs),
          reportPresent: boolean(final.reportPresent),
          reportParsed: boolean(final.reportParsed),
          ok: boolean(final.ok),
          numTests: number(final.numTests),
          numPassed: number(final.numPassed),
          numFailed: number(final.numFailed),
          errorKind: string(final.execErrorKind),
        }
      : null,
  };
}

function observationKind(result: Record<string, any>, message: string): ObservationKind {
  const reason = string(result.failure?.reason)?.toLowerCase() ?? "";
  if (result.integrity?.match === false || result.hashRecheck?.match === false) return "INTEGRITY";
  if (result.triage === "provider-terminal" || result.terminal?.outcome === "not-evaluable") {
    return "INFRASTRUCTURE";
  }
  if (/timeout|non-termination/.test(reason) || /\btimeout\b/i.test(message)) return "TIMEOUT";
  // Ein konkretes Compilerdiagnostic bleibt auch dann statisch, wenn die Tests in einer
  // früheren Phase bereits erreicht wurden und erst der nachgelagerte Typecheck scheitert.
  if (
    /\berror TS\d{4}:|\bSyntaxError\b|unexpected token|failed to parse|cannot find module|vue-jest|vue\s+template\s+compilation\s+failed/i.test(
      message,
    )
  ) {
    return "STATIC_DIAGNOSTIC";
  }
  if (
    result.triage === "assertion-fail" ||
    result.outcome?.assertionPhaseReached === true ||
    Number(result.outcome?.numFailed ?? 0) > 0
  ) {
    return "ASSERTION";
  }
  if (
    reason === "collection" ||
    /test suite failed to run|test discovery|test collection/i.test(message)
  ) {
    return "TEST_DISCOVERY";
  }
  if (/runtime|runner-process-error|process-signal|crash/.test(reason)) return "RUNTIME";
  return "UNKNOWN";
}

function addObservation(
  target: Map<string, NormalizedObservation>,
  observation: Omit<NormalizedObservation, "observationId">,
): void {
  const identity = JSON.stringify({
    kind: observation.kind,
    message: observation.message,
    location: observation.location,
    test: observation.test,
  });
  const observationId = `obs-${observation.kind.toLowerCase().replaceAll("_", "-")}-${digest(identity, 12)}`;
  if (!target.has(observationId)) target.set(observationId, { observationId, ...observation });
}

function diagnosticObservation(
  result: Record<string, any>,
  entries: ArtifactEntry[],
  message: string,
  sourcePointers: string[],
  testName: string | null,
  forcedLocation?: DiagnosticLocation,
  forcedCode?: string,
): Omit<NormalizedObservation, "observationId"> {
  const compact = compactMessage(message);
  const toolCode = forcedCode ?? tsCode(compact);
  const code = toolCode ?? unresolvedIdentifier(compact);
  const kind = observationKind(result, compact);
  const values = expectedActual(compact);
  const tags = diagnosticTags(compact, toolCode);
  return {
    kind,
    phase:
      kind === "ASSERTION"
        ? "ASSERTION"
        : kind === "TEST_DISCOVERY"
          ? "TEST_DISCOVERY"
          : kind === "STATIC_DIAGNOSTIC"
            ? "STATIC"
            : kind,
    summary:
      testName ??
      (toolCode ? `${toolCode}: ${compact.split("\n").at(-1)}` : compact.split("\n")[0] || kind),
    message: compact,
    sourcePointers,
    diagnostic: {
      tool: inferTool(result, compact),
      code,
      exception: exceptionName(compact),
      tags,
    },
    location: forcedLocation ?? locateDiagnostic(compact, entries),
    test:
      kind === "ASSERTION"
        ? {
            name: testName,
            expected: values.expected,
            actual: values.actual,
          }
        : null,
  };
}

function extractTypeScriptDiagnostics(
  result: Record<string, any>,
  entries: ArtifactEntry[],
  message: string,
  sourcePointers: string[],
  target: Map<string, NormalizedObservation>,
): number {
  const pattern =
    /(?:^|\n)\s*([^\n(]+?\.(?:ts|tsx|js|jsx|vue))\((\d+),(\d+)\):\s+error\s+(TS\d{4}):\s+([^\n]+)/g;
  let count = 0;
  for (const match of message.matchAll(pattern)) {
    const location = matchArtifactPath(match[1].trim(), entries);
    location.line = Number(match[2]);
    location.column = Number(match[3]);
    addObservation(
      target,
      diagnosticObservation(
        result,
        entries,
        `${match[1].trim()}(${match[2]},${match[3]}): error ${match[4]}: ${match[5]}`,
        sourcePointers,
        null,
        location,
        match[4],
      ),
    );
    count += 1;
  }
  return count;
}

function extractMissingComponentEvents(
  result: Record<string, any>,
  entries: ArtifactEntry[],
  target: Map<string, NormalizedObservation>,
  executionIndex: number | null,
): void {
  const executions = recordArray(result.tests?.executions ?? result.runtime?.testExecutions);
  if (executionIndex === null || !executions[executionIndex]) return;
  const execution = executions[executionIndex];
  const stderr = string(execution.stderr);
  if (!stderr) return;
  const message = stderr.replace(/\x1b\[[0-9;]*m/g, "");
  const seen = new Set<string>();
  const eventPattern = /wrapper\.emitted\(\s*(['"`])([^'"`]+)\1\s*\)/g;
  for (const match of message.matchAll(eventPattern)) {
    const event = match[2];
    const offset = match.index ?? 0;
    const context = message.slice(Math.max(0, offset - 1_000), offset + match[0].length + 500);
    if (
      !/(?:Received(?: has value)?:\s*undefined|Cannot read propert(?:y|ies) of undefined)/i.test(
        context,
      )
    ) {
      continue;
    }
    if (seen.has(event)) continue;
    seen.add(event);
    const location = locateDiagnostic(context, entries);
    addObservation(target, {
      kind: "ASSERTION",
      phase: "ASSERTION",
      summary: `Erwartetes Komponenten-Event "${event}" wurde nicht beobachtet.`,
      message: `wrapper.emitted("${event}") ergab undefined.`,
      sourcePointers: [`/tests/executions/${executionIndex}/stderr`],
      diagnostic: {
        tool: inferTool(result, message),
        code: event,
        exception: null,
        tags: ["EXPECTED_ACTUAL", "MISSING_COMPONENT_EVENT"],
      },
      location: location?.origin === "TEST" ? location : null,
      test: {
        name: null,
        expected: `emittiertes Event "${event}"`,
        actual: "undefined",
      },
    });
  }
}

export function extractDeterministicEvidence(
  result: Record<string, any>,
): DeterministicEvidenceProfile {
  const entries = artifactEntries(result);
  const rounds = roundsSummary(result);
  const execution = executionSummary(result, rounds);
  const observations = new Map<string, NormalizedObservation>();
  const finalRound = rounds.final;
  const failureReason = string(result.failure?.reason)?.toLowerCase() ?? "";

  extractMissingComponentEvents(result, entries, observations, execution.final?.index ?? null);

  if (finalRound?.missingFiles.length) {
    const message = `Fehlende erwartete Dateien: ${finalRound.missingFiles.join(", ")}`;
    addObservation(observations, {
      kind: "ARTIFACT",
      phase: "ARTIFACT",
      summary: message,
      message,
      sourcePointers: [`/budgetB/rounds/${finalRound.index}/missingFiles`],
      diagnostic: {
        tool: "model-output-validator",
        code: "missing-output",
        exception: null,
        tags: ["MISSING_OUTPUT"],
      },
      location: null,
      test: null,
    });
  } else if (
    /\bmissing-output\b|\bunvollständige modellantwort\b|keine erwartete zieldatei/i.test(
      `${failureReason}\n${string(result.failure?.detail) ?? ""}`,
    )
  ) {
    const message =
      string(result.failure?.detail) ?? "Die erwartete Modellausgabe ist unvollständig.";
    addObservation(observations, {
      kind: "ARTIFACT",
      phase: "ARTIFACT",
      summary: compactMessage(message.split("\n")[0], 500),
      message: compactMessage(message),
      sourcePointers: ["/failure/reason", "/failure/detail"],
      diagnostic: {
        tool: "model-output-validator",
        code: "missing-output",
        exception: null,
        tags: ["MISSING_OUTPUT"],
      },
      location: null,
      test: null,
    });
  } else if (
    /\bmalformed-output\b|\bpatch-(?:invalid|unparseable)\b|\binvalid-output-structure\b|\binvalid-edit\b/.test(
      `${failureReason}\n${string(result.failure?.detail)?.toLowerCase() ?? ""}`,
    )
  ) {
    const message = string(result.failure?.detail) ?? "Die Modellausgabe ist nicht verarbeitbar.";
    addObservation(observations, {
      kind: "ARTIFACT",
      phase: "ARTIFACT",
      summary: compactMessage(message.split("\n")[0], 500),
      message: compactMessage(message),
      sourcePointers: ["/failure/reason", "/failure/detail"],
      diagnostic: {
        tool: "model-output-validator",
        code: failureReason,
        exception: null,
        tags: ["MALFORMED_OUTPUT"],
      },
      location: null,
      test: null,
    });
  }

  const assertionFailures = Array.isArray(result.outcome?.assertionFailures)
    ? result.outcome.assertionFailures.filter(
        (value: unknown): value is string => typeof value === "string" && !!value.trim(),
      )
    : [];
  if (assertionFailures.length) {
    for (const [index, failure] of assertionFailures.entries()) {
      for (const item of assertionCases(failure)) {
        addObservation(
          observations,
          diagnosticObservation(
            result,
            entries,
            item.message,
            [`/outcome/assertionFailures/${index}`],
            item.name,
          ),
        );
      }
    }
  } else if (![...observations.values()].some((observation) => observation.kind === "ARTIFACT")) {
    const detail =
      string(result.failure?.detail) ??
      string(result.diagnostics?.lastError) ??
      string(result.outcome?.note);
    if (detail) {
      const pointers = result.failure?.detail
        ? ["/failure/detail"]
        : result.diagnostics?.lastError
          ? ["/diagnostics/lastError"]
          : ["/outcome/note"];
      const parsedTypeScript = extractTypeScriptDiagnostics(
        result,
        entries,
        detail,
        pointers,
        observations,
      );
      if (observationKind(result, detail) === "ASSERTION" && parsedTypeScript === 0) {
        for (const item of assertionCases(detail)) {
          addObservation(
            observations,
            diagnosticObservation(result, entries, item.message, pointers, item.name),
          );
        }
      } else if (parsedTypeScript === 0) {
        addObservation(
          observations,
          diagnosticObservation(result, entries, detail, pointers, null),
        );
      }
    }
  }

  if (
    execution.final &&
    (execution.final.timedOut ||
      execution.final.errorKind ||
      (execution.final.status !== null && execution.final.status !== 0)) &&
    observations.size === 0
  ) {
    const errorKind =
      execution.final.errorKind ?? (execution.final.timedOut ? "test-timeout" : null);
    const message = errorKind
      ? `Testprozess fehlgeschlagen: ${errorKind}`
      : `Testprozess endete mit Status ${execution.final.status}.`;
    addObservation(observations, {
      kind: execution.final.timedOut ? "TIMEOUT" : "RUNTIME",
      phase: "TEST_EXECUTION",
      summary: message,
      message,
      sourcePointers: [`/runtime/testExecutions/${execution.final.index}`],
      diagnostic: {
        tool: execution.final.runner,
        code: errorKind,
        exception: null,
        tags: execution.final.timedOut ? ["TIMEOUT", "PROCESS_FAILURE"] : ["PROCESS_FAILURE"],
      },
      location: null,
      test: null,
    });
  }

  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    artifactScope: artifactScope(result, entries),
    rounds,
    execution,
    observations: [...observations.values()].sort((left, right) =>
      left.observationId.localeCompare(right.observationId),
    ),
  };
}

export function inferredStaticSubtype(
  evidence: DeterministicEvidenceProfile,
): StaticFailureSubtype | undefined {
  const messages = evidence.observations
    .map((observation) => `${observation.message ?? ""}\n${observation.summary}`)
    .join("\n");
  if (
    /vue-jest|vue\s+template\s+compilation\s+failed|vue\s+compiler|framework[- ]compiler/i.test(
      messages,
    )
  ) {
    return "FRAMEWORK_COMPILER";
  }
  const tags = new Set(evidence.observations.flatMap((observation) => observation.diagnostic.tags));
  if (tags.has("MODULE_NOT_FOUND") || tags.has("MISSING_EXPORT")) return "MODULE_RESOLUTION";
  if (tags.has("SYNTAX_ERROR")) return "PARSE";
  if (tags.has("TYPECHECK_ERROR")) return "TYPECHECK";
  return undefined;
}

export function observationIds(
  evidence: DeterministicEvidenceProfile,
  predicate: (observation: NormalizedObservation) => boolean,
): string[] {
  return evidence.observations
    .filter(predicate)
    .map((observation) => observation.observationId)
    .sort();
}
