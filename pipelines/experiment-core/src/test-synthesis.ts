import { sha256Bytes } from "./fs.js";
import { stripFences } from "./io.js";
import type { Llm } from "./llm.js";

export const TEST_SYNTHESIS_METHOD = "testgen-llm-coverup-adaptation" as const;
export const TEST_SYNTHESIS_PROMPT_VERSION = "test-synthesis-v6" as const;
export const TEST_SYNTHESIS_MANIFEST_SCHEMA = "test-synthesis-manifest-v1" as const;
export const TEST_COVERAGE_PROFILE_SCHEMA = "test-coverage-profile-v1" as const;

export type TestOrigin = "original" | "synthesized";
export type TestSide = "source" | "target";
export type TestTransformation = "none" | "identity" | "version-adapted" | "framework-ported";
export type TestVisibility = "visible" | "hidden";
export type TestSuiteKind = "og" | "syn" | "all";
export type CoverageMetricKind = "statements" | "branches" | "functions" | "lines";

/** Kennung eines Coverage-Punkts: `<datei>::<marker><id>`. */
const METRIC_MARKER: Record<CoverageMetricKind, string> = {
  statements: "::s:",
  branches: "::b:",
  functions: "::f:",
  lines: "::l:",
};

export interface SourceRange {
  file: string;
  startLine?: number;
  endLine?: number;
  name?: string;
}

export interface CoverageMetric {
  covered: number;
  total: number;
  percentage: number | null;
}

export interface CoverageMetrics {
  statements: CoverageMetric;
  branches: CoverageMetric;
  functions: CoverageMetric;
  lines: CoverageMetric;
}

export interface CoveragePoint {
  id: string;
  metric: CoverageMetricKind;
  file: string;
  line: number;
  hits: number;
}

export interface CoverageProfile {
  schemaVersion: typeof TEST_COVERAGE_PROFILE_SCHEMA;
  benchmarkId: string;
  symbolId: string;
  side: TestSide;
  suite: TestSuiteKind;
  scope: "files" | "symbol";
  range: SourceRange | null;
  metrics: CoverageMetrics;
  coveredPointIds: string[];
  allPointIds: string[];
  /** Quellkartierte Punkte für menschen- und LLM-lesbare Coverage-Ziele. */
  points?: CoveragePoint[];
}

export interface CoverageDelta {
  statements: number;
  branches: number;
  functions: number;
  lines: number;
  newlyCoveredPointIds: string[];
}

export interface IstanbulLocation {
  start: { line: number; column?: number };
  end: { line: number; column?: number };
}

export interface IstanbulFileCoverage {
  path?: string;
  statementMap?: Record<string, IstanbulLocation>;
  s?: Record<string, number>;
  fnMap?: Record<
    string,
    {
      name?: string;
      decl?: IstanbulLocation;
      loc?: IstanbulLocation;
    }
  >;
  f?: Record<string, number>;
  branchMap?: Record<
    string,
    {
      type?: string;
      loc?: IstanbulLocation;
      locations?: IstanbulLocation[];
    }
  >;
  b?: Record<string, number[]>;
}

export type IstanbulCoverageReport = Record<string, IstanbulFileCoverage>;

export interface TestSynthesisConfig {
  method: typeof TEST_SYNTHESIS_METHOD;
  promptVersion: typeof TEST_SYNTHESIS_PROMPT_VERSION;
  visibility: TestVisibility;
  maxCandidates: number;
  maxRepairsPerCandidate: number;
  stabilityRuns: number;
  requireStatementOrBranchGain: boolean;
}

export const TEST_SYNTHESIS_DEFAULTS: TestSynthesisConfig = {
  method: TEST_SYNTHESIS_METHOD,
  promptVersion: TEST_SYNTHESIS_PROMPT_VERSION,
  visibility: "visible",
  maxCandidates: 5,
  maxRepairsPerCandidate: 2,
  stabilityRuns: 5,
  requireStatementOrBranchGain: true,
};

export interface CandidateStaticValidation {
  ok: boolean;
  testCount: number;
  assertionCount: number;
  reasons: string[];
}

export interface CandidateExecution {
  build: boolean;
  pass: boolean;
  diagnostic?: string;
  coverage?: CoverageProfile | null;
}

export interface CandidateValidation {
  initial: CandidateExecution;
  stablePasses: number;
  stableRuns: number;
}

export interface TestSynthesisAttempt {
  candidate: number;
  repair: number;
  staticValidation: CandidateStaticValidation;
  execution?: CandidateExecution;
  coverageDelta?: CoverageDelta;
  disposition:
    | "static-rejected"
    | "duplicate-rejected"
    | "build-rejected"
    | "reference-rejected"
    | "unstable-rejected"
    | "no-coverage-gain"
    | "accepted";
  diagnostic?: string;
  codeSha256: string;
}

export interface AcceptedSynthesizedTest {
  code: string;
  codeSha256: string;
  candidate: number;
  repair: number;
  validation: CandidateValidation;
  coverage: CoverageProfile;
  coverageDelta: CoverageDelta;
}

export interface SynthesisFunnel {
  generated: number;
  staticallyValid: number;
  buildable: number;
  referencePassing: number;
  stable: number;
  coverageIncreasing: number;
  accepted: number;
}

export interface SynthesisResult {
  accepted: AcceptedSynthesizedTest | null;
  attempts: TestSynthesisAttempt[];
  funnel: SynthesisFunnel;
}

export interface SynthesisPromptInput {
  benchmarkId: string;
  symbolId: string;
  focalProductionPath?: string;
  focalProductionCode: string;
  existingTests: string;
  publicContext?: string;
  uncoveredTargets: string[];
}

export interface SynthesisValidationAdapter {
  /**
   * `candidate` führt OG + Kandidat aus und erhebt Coverage. `stability` führt den neuen Test
   * isoliert aus. Der Adapter darf den Kandidatencode nur in einem flüchtigen Arbeitsbaum ablegen.
   */
  validate(
    code: string,
    phase: "candidate" | "stability",
    runIndex: number,
  ): Promise<CandidateExecution>;
}

export interface SynthesisOptions {
  llm: Llm;
  input: SynthesisPromptInput;
  baselineCoverage: CoverageProfile;
  adapter: SynthesisValidationAdapter;
  config?: Partial<TestSynthesisConfig>;
}

export interface TestArtifactRecord {
  testId: string;
  lineageId: string;
  benchmarkId: string;
  origin: TestOrigin;
  side: TestSide;
  transformation: TestTransformation;
  parentTestId: string | null;
  focalSymbolId: string;
  /** Pfad im jeweiligen Referenz-/Migrationsbaum; `artifact` bleibt der Pfad im Freeze-Artefakt. */
  executionPath?: string;
  artifact: string;
  testSha256: string;
  visibilityToMigration: TestVisibility;
  generator?: {
    method: typeof TEST_SYNTHESIS_METHOD;
    model: string;
    promptVersion: typeof TEST_SYNTHESIS_PROMPT_VERSION;
    temperature: number;
    candidate: number;
    repair: number;
  };
  validation?: {
    build: boolean;
    assertive: boolean;
    referencePass: boolean | null;
    stableRuns: number;
    stablePasses: number;
    coverageIncreasing: boolean | null;
  };
  coverageDelta?: CoverageDelta;
}

export interface TestSynthesisManifest {
  schemaVersion: typeof TEST_SYNTHESIS_MANIFEST_SCHEMA;
  benchmark: "version-upgrade" | "framework-migration";
  benchmarkId: string;
  focalSymbolId: string;
  generatedAt: string;
  config: TestSynthesisConfig;
  records: TestArtifactRecord[];
  coverageProfiles: CoverageProfile[];
  attempts: TestSynthesisAttempt[];
  funnel: SynthesisFunnel;
}

function normalizedPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

function reportFileName(key: string, data: IstanbulFileCoverage, root?: string): string {
  const candidate = data.path ?? key;
  if (!root) return normalizedPath(candidate);
  const normalizedRoot = normalizedPath(root).replace(/\/+$/, "");
  const normalizedCandidate = normalizedPath(candidate);
  return normalizedCandidate.startsWith(normalizedRoot + "/")
    ? normalizedCandidate.slice(normalizedRoot.length + 1)
    : normalizedCandidate;
}

function inRange(file: string, line: number, range?: SourceRange): boolean {
  if (!range) return true;
  if (normalizedPath(file) !== normalizedPath(range.file)) return false;
  if (range.startLine !== undefined && line < range.startLine) return false;
  if (range.endLine !== undefined && line > range.endLine) return false;
  return true;
}

function metric(points: CoveragePoint[], kind: CoverageMetricKind): CoverageMetric {
  const selected = points.filter((point) => point.metric === kind);
  const covered = selected.filter((point) => point.hits > 0).length;
  return {
    covered,
    total: selected.length,
    percentage: selected.length ? (100 * covered) / selected.length : null,
  };
}

/** Istanbul-Zähler deterministisch auf Datei- oder Symbolbereiche abbilden. */
export function profileIstanbulCoverage(options: {
  report: IstanbulCoverageReport;
  benchmarkId: string;
  symbolId: string;
  side: TestSide;
  suite: TestSuiteKind;
  root?: string;
  files?: string[];
  range?: SourceRange;
}): CoverageProfile {
  const allowedFiles = options.files?.length ? new Set(options.files.map(normalizedPath)) : null;
  const points: CoveragePoint[] = [];

  for (const [key, data] of Object.entries(options.report).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const reportedFile = reportFileName(key, data, options.root);
    const matchedAllowedFile = allowedFiles
      ? [...allowedFiles].find(
          (allowed) =>
            normalizedPath(reportedFile) === allowed ||
            normalizedPath(reportedFile).endsWith(`/${allowed}`),
        )
      : undefined;
    if (allowedFiles && !matchedAllowedFile) continue;
    const file = matchedAllowedFile ?? reportedFile;
    const add = (metricKind: CoverageMetricKind, id: string, line: number, hits: number): void => {
      if (!inRange(file, line, options.range)) return;
      points.push({
        id: `${normalizedPath(file)}::${id}`,
        metric: metricKind,
        file: normalizedPath(file),
        line,
        hits,
      });
    };

    for (const [id, location] of Object.entries(data.statementMap ?? {})) {
      add("statements", `s:${id}`, location.start.line, Number(data.s?.[id] ?? 0));
    }
    for (const [id, info] of Object.entries(data.fnMap ?? {})) {
      const location = info.decl ?? info.loc;
      if (location) add("functions", `f:${id}`, location.start.line, Number(data.f?.[id] ?? 0));
    }
    for (const [id, info] of Object.entries(data.branchMap ?? {})) {
      const hits = data.b?.[id] ?? [];
      const locations = info.locations?.length ? info.locations : info.loc ? [info.loc] : [];
      for (let arm = 0; arm < hits.length; arm++) {
        const location = locations[arm] ?? locations[0];
        if (location)
          add("branches", `b:${id}:${arm}`, location.start.line, Number(hits[arm] ?? 0));
      }
    }

    const lineHits = new Map<number, number>();
    for (const [id, location] of Object.entries(data.statementMap ?? {})) {
      const line = location.start.line;
      lineHits.set(line, Math.max(lineHits.get(line) ?? 0, Number(data.s?.[id] ?? 0)));
    }
    for (const [line, hits] of lineHits) add("lines", `l:${line}`, line, hits);
  }

  points.sort((left, right) => left.id.localeCompare(right.id));
  return {
    schemaVersion: TEST_COVERAGE_PROFILE_SCHEMA,
    benchmarkId: options.benchmarkId,
    symbolId: options.symbolId,
    side: options.side,
    suite: options.suite,
    scope: options.range ? "symbol" : "files",
    range: options.range ?? null,
    metrics: {
      statements: metric(points, "statements"),
      branches: metric(points, "branches"),
      functions: metric(points, "functions"),
      lines: metric(points, "lines"),
    },
    coveredPointIds: points.filter((point) => point.hits > 0).map((point) => point.id),
    allPointIds: points.map((point) => point.id),
    points,
  };
}

export function coverageDelta(
  baseline: CoverageProfile,
  candidate: CoverageProfile,
): CoverageDelta {
  const before = new Set(baseline.coveredPointIds);
  const newIds = candidate.coveredPointIds.filter((id) => !before.has(id)).sort();
  const count = (kind: CoverageMetricKind): number =>
    newIds.filter((id) => id.includes(METRIC_MARKER[kind])).length;
  return {
    statements: count("statements"),
    branches: count("branches"),
    functions: count("functions"),
    lines: count("lines"),
    newlyCoveredPointIds: newIds,
  };
}

export function coverageTargets(profile: CoverageProfile, limit = 30): string[] {
  const covered = new Set(profile.coveredPointIds);
  if (profile.points?.length) {
    const grouped = new Map<string, CoveragePoint[]>();
    for (const point of profile.points
      .filter(
        (point) =>
          point.hits <= 0 && (point.metric === "statements" || point.metric === "branches"),
      )
      .sort(
        (left, right) =>
          left.file.localeCompare(right.file) ||
          left.line - right.line ||
          left.metric.localeCompare(right.metric) ||
          left.id.localeCompare(right.id),
      )) {
      const key = `${point.file}:${point.line}`;
      grouped.set(key, [...(grouped.get(key) ?? []), point]);
    }
    return [...grouped.entries()].slice(0, limit).map(([location, points]) => {
      const statements = points.filter((point) => point.metric === "statements").length;
      const branches = points.filter((point) => point.metric === "branches").length;
      const kinds = [
        statements ? `${statements} statement${statements === 1 ? "" : "s"}` : "",
        branches ? `${branches} branch arm${branches === 1 ? "" : "s"}` : "",
      ].filter(Boolean);
      return `${location} — uncovered ${kinds.join(" and ")} (${points.map((point) => point.id).join(", ")})`;
    });
  }
  return profile.allPointIds
    .filter(
      (id) =>
        !covered.has(id) &&
        (id.includes(METRIC_MARKER.statements) || id.includes(METRIC_MARKER.branches)),
    )
    .sort()
    .slice(0, limit);
}

export function codeSha256(code: string): string {
  return sha256Bytes(code.replace(/\r\n/g, "\n").trimEnd() + "\n");
}

export function synthesizedTestPath(originalTestPath: string, ordinal = 1): string {
  const suffix = String(ordinal).padStart(3, "0");
  const match = originalTestPath.match(/^(.*?)(\.(?:test|spec))(\.[mc]?[jt]sx?)$/);
  if (match) return `${match[1]}.ma-synth-${suffix}${match[2]}${match[3]}`;
  const extension = originalTestPath.match(/(\.[mc]?[jt]sx?)$/)?.[1] ?? ".ts";
  return `${originalTestPath.slice(0, -extension.length)}.ma-synth-${suffix}.test${extension}`;
}

function balancedCall(
  code: string,
  openParen: number,
): { argument: string; closeParen: number } | null {
  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  for (let index = openParen; index < code.length; index++) {
    const char = code[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")" && --depth === 0) {
      return { argument: code.slice(openParen + 1, index), closeParen: index };
    }
  }
  return null;
}

/**
 * Versionadapter dürfen Selektoren/Actual-Ausdrücke technisch anpassen, aber weder Matcher noch
 * Erwartungsargumente verändern. Der Fingerprint bildet genau diesen Orakelteil ab.
 */
export function oracleFingerprint(code: string): string[] {
  const out: string[] = [];
  for (const expectCall of code.matchAll(/\bexpect\s*\(/g)) {
    const actualOpen = expectCall.index! + expectCall[0].lastIndexOf("(");
    const actual = balancedCall(code, actualOpen);
    if (!actual) continue;
    const tail = code.slice(actual.closeParen + 1);
    const matcher = tail.match(/^\s*\.\s*(not\s*\.\s*)?(to[A-Z]\w*)\s*\(/);
    if (!matcher) continue;
    const openParen = actual.closeParen + 1 + matcher.index! + matcher[0].lastIndexOf("(");
    const expected = balancedCall(code, openParen);
    if (!expected) continue;
    out.push(
      `${matcher[1] ? "not." : ""}${matcher[2]}(${expected.argument.replace(/\s+/g, " ").trim()})`,
    );
  }
  return out.sort();
}

/**
 * Zusätzlicher Drift-Guard für Versionsadapter: Importquellen dürfen sich ändern, beobachtbare
 * Eingaben, Testnamen, Selektoren und sonstige Literalwerte im Testkörper nicht.
 */
export function behaviorLiteralFingerprint(code: string): string[] {
  const withoutImports = code
    .replace(/\bimport\s+[\s\S]*?\s+from\s+(['"`])[\s\S]*?\1\s*;?/g, "")
    .replace(/\bimport\s+(['"`])[\s\S]*?\1\s*;?/g, "");
  const literals: string[] = [];
  for (const match of withoutImports.matchAll(/(['"`])(?:\\.|(?!\1)[\s\S])*?\1/g)) {
    literals.push(match[0].replace(/\s+/g, " "));
  }
  for (const match of withoutImports.matchAll(/(?<![\w.])(?:0|[1-9]\d*)(?:\.\d+)?(?![\w.])/g)) {
    literals.push(match[0]);
  }
  return literals.sort();
}

const FORBIDDEN: Array<[RegExp, string]> = [
  [/\b(?:it|test|describe)\s*\.\s*(?:only|skip)\b/, ".only/.skip ist unzulässig"],
  [/\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(/, "echter Netzwerkzugriff ist unzulässig"],
  [/\bMath\.random\s*\(/, "unkontrollierter Zufall ist unzulässig"],
  [/\bDate\.now\s*\(|\bnew\s+Date\s*\(/, "unkontrollierte Systemzeit ist unzulässig"],
  [/\btoMatch(?:Inline)?Snapshot\s*\(/, "Snapshot-Assertions sind ausgeschlossen"],
];

/** Schnelles Vor-Gate; die eigentliche Gültigkeit entscheidet weiterhin der echte Projektrunner. */
export function validateSynthesizedTestCode(code: string): CandidateStaticValidation {
  const reasons: string[] = [];
  const testCount = (code.match(/\b(?:it|test)\s*\(/g) ?? []).length;
  const assertionCount = (code.match(/\bexpect\s*\(/g) ?? []).length;
  if (testCount !== 1) reasons.push(`genau ein Test erwartet, gefunden: ${testCount}`);
  if (assertionCount < 1) reasons.push("keine explizite expect-Assertion");
  if (
    /\bexpect\s*\(\s*([A-Za-z_$][\w$]*|true|false|null|undefined|-?\d+(?:\.\d+)?|(["'`])[^"'`]*\2)\s*\)\s*\.\s*to(?:Be|Equal|StrictEqual)\s*\(\s*\1\s*\)/.test(
      code,
    )
  ) {
    reasons.push("selbstvergleichende triviale Assertion");
  }
  for (const [pattern, reason] of FORBIDDEN) if (pattern.test(code)) reasons.push(reason);
  const matcherNames = oracleFingerprint(code).map((fingerprint) =>
    fingerprint.slice(0, fingerprint.indexOf("(")),
  );
  if (assertionCount > 0 && matcherNames.length === 0) {
    reasons.push("keine auswertbare Matcher-Assertion");
  }
  const weakMatchers = new Set([
    "toBeDefined",
    "toBeTruthy",
    "toBeFalsy",
    "not.toThrow",
    "toMatchSnapshot",
    "toMatchInlineSnapshot",
  ]);
  if (
    assertionCount > 0 &&
    matcherNames.length > 0 &&
    matcherNames.every((name) => weakMatchers.has(name))
  ) {
    reasons.push("nur triviale oder snapshotbasierte Assertions");
  }
  return { ok: reasons.length === 0, testCount, assertionCount, reasons };
}

export function buildSynthesisPrompt(input: SynthesisPromptInput): {
  systemPrompt: string;
  initialPrompt: string;
} {
  const numberedProductionCode = input.focalProductionCode
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line, index) => `${String(index + 1).padStart(4, " ")} | ${line}`)
    .join("\n");
  const systemPrompt =
    "You extend an existing JavaScript/TypeScript test suite. Return one complete, standalone test file " +
    "containing exactly one it(...) or test(...) declaration. Do not copy any existing test into the output. " +
    "Never modify production code or existing tests.";
  const initialPrompt =
    `Benchmark case: ${input.benchmarkId}\nFocal symbol: ${input.symbolId}\n\n` +
    `Focal production artifact${input.focalProductionPath ? ` (${input.focalProductionPath})` : ""}; ` +
    `the left column contains source line numbers for matching coverage targets:\n` +
    `\`\`\`\n${numberedProductionCode}\n\`\`\`\n\n` +
    `Existing relevant tests:\n\`\`\`\n${input.existingTests}\n\`\`\`\n\n` +
    (input.publicContext
      ? `Public types, props, events, and available test utilities:\n${input.publicContext}\n\n`
      : "") +
    `Currently uncovered instrumentation targets:\n${input.uncoveredTargets.map((target) => `- ${target}`).join("\n") || "- none reported"}\n\n` +
    `Generate exactly one additional test that exercises at least one uncovered behavior. ` +
    `The returned file must contain exactly one test declaration; imports and one describe wrapper are allowed, ` +
    `but do not repeat any existing test.\n` +
    `Requirements:\n` +
    `1. Follow the style and libraries used by the existing tests.\n` +
    `2. Test observable behavior through the public interface.\n` +
    `3. Include at least one explicit, non-trivial assertion.\n` +
    `4. Do not modify or mock the focal production artifact.\n` +
    `5. Do not use real network access, uncontrolled time, randomness, .only, or .skip.\n` +
    `6. Do not copy an existing snapshot test or use snapshot-only assertions.\n` +
    `7. Use only selectors, roles, test IDs, and observable values evidenced by the provided ` +
    `production code or existing tests; never invent DOM attributes or component contracts.\n` +
    `8. Match the behavior you exercise to the numbered source line of an uncovered target before ` +
    `choosing the interaction. Respect native DOM accessibility semantics exactly: for example, an ` +
    `onClick handler does not give a div the role "button" unless the source explicitly assigns that role.\n` +
    `9. Choose one smallest directly reachable uncovered behavior; covering one target is sufficient. ` +
    `Do not add interactions merely to touch additional targets. Select elements only by rendered native ` +
    `semantics or exact text/attributes evidenced in JSX. Never query generated classes or styles, React ` +
    `prop names, or event-handler attributes because they are not rendered DOM contracts.\n` +
    `10. Assertions must specifically demonstrate the selected uncovered behavior. You may spy on or ` +
    `replace an evidenced external host API such as a window method, but never mock the focal production artifact.\n` +
    `11. Return only the complete additional test file with exactly one it(...) or test(...).`;
  return { systemPrompt, initialPrompt };
}

export function buildSynthesisRepairPrompt(options: {
  code: string;
  diagnostic: string;
  uncoveredTargets: string[];
}): string {
  return (
    `The additional test did not pass validation.\n\n` +
    `Test:\n\`\`\`\n${options.code}\n\`\`\`\n\n` +
    `Validation result:\n\`\`\`\n${options.diagnostic.slice(0, 6000)}\n\`\`\`\n\n` +
    `Remaining uncovered targets:\n${options.uncoveredTargets.map((target) => `- ${target}`).join("\n")}\n\n` +
    `Repair only this new test. The returned file must contain exactly one it(...) or test(...) declaration ` +
    `and must not copy an existing test. Do not modify production code, existing tests, expected behavior, ` +
    `or weaken assertions. Do not invent selectors, test IDs, roles, DOM attributes, or component contracts ` +
    `that are not evidenced by the provided source or existing tests. Respect native DOM accessibility ` +
    `semantics exactly; an event handler alone does not create an implicit ARIA role. Never query generated ` +
    `classes/styles, React prop names, or event-handler attributes. If the diagnostic shows that a selector ` +
    `or interaction is unavailable, discard that approach and choose another evidenced route to one uncovered ` +
    `target. Return only the complete repaired test file.`
  );
}

function buildNextCandidatePrompt(
  initialPrompt: string,
  failures: Array<{ code: string; diagnostic: string; disposition: string }>,
): string {
  if (!failures.length) return initialPrompt;
  const history = failures
    .map(
      (failure, index) =>
        `Previous candidate ${index + 1} (${failure.disposition}):\n` +
        `\`\`\`\n${failure.code.slice(0, 5000)}\n\`\`\`\n` +
        `Final validation result:\n\`\`\`\n${failure.diagnostic.slice(0, 1500)}\n\`\`\``,
    )
    .join("\n\n");
  return (
    `${initialPrompt}\n\n---\n\n${history}\n\n` +
    `Generate a substantively different candidate. Do not repeat a previous test. Choose a different ` +
    `evidenced interaction route or another uncovered target, while preserving all requirements above.`
  );
}

function cleanModelTest(output: string): string {
  return stripFences(output).trim() + "\n";
}

function funnel(attempts: TestSynthesisAttempt[]): SynthesisFunnel {
  return {
    generated: attempts.length,
    staticallyValid: attempts.filter((attempt) => attempt.staticValidation.ok).length,
    buildable: attempts.filter((attempt) => attempt.execution?.build).length,
    referencePassing: attempts.filter((attempt) => attempt.execution?.pass).length,
    stable: attempts.filter((attempt) =>
      ["no-coverage-gain", "accepted"].includes(attempt.disposition),
    ).length,
    coverageIncreasing: attempts.filter((attempt) => attempt.disposition === "accepted").length,
    accepted: attempts.some((attempt) => attempt.disposition === "accepted") ? 1 : 0,
  };
}

export function resolveTestSynthesisConfig(
  overrides: Partial<TestSynthesisConfig> = {},
): TestSynthesisConfig {
  const definedOverrides = Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined),
  ) as Partial<TestSynthesisConfig>;
  const config = { ...TEST_SYNTHESIS_DEFAULTS, ...definedOverrides };
  for (const [key, value] of [
    ["maxCandidates", config.maxCandidates],
    ["maxRepairsPerCandidate", config.maxRepairsPerCandidate],
    ["stabilityRuns", config.stabilityRuns],
  ] as const) {
    if (!Number.isInteger(value) || value < (key === "maxRepairsPerCandidate" ? 0 : 1)) {
      throw new Error(`${key} muss eine ganze Zahl im gültigen Bereich sein`);
    }
  }
  if (!["visible", "hidden"].includes(config.visibility)) {
    throw new Error(`Unbekannte Test-Sichtbarkeit: ${config.visibility}`);
  }
  return config;
}

/**
 * Methodischer Kern nach dem TestGen-LLM-/CoverUp-Muster:
 * ein Kandidat pro Call, begrenzte Reparatur, Source-Referenz-Pass, fünf isolierte
 * Stabilitätsläufe und inkrementeller Statement-/Branch-Gewinn.
 */
export async function synthesizeAdditionalTest(
  options: SynthesisOptions,
): Promise<SynthesisResult> {
  const config = resolveTestSynthesisConfig(options.config);
  const prompts = buildSynthesisPrompt(options.input);
  const attempts: TestSynthesisAttempt[] = [];
  const seenCodeSha256 = new Set<string>();
  const generatedCode = new Map<string, string>();
  const candidateFailures: Array<{ code: string; diagnostic: string; disposition: string }> = [];
  const remainingTargets = coverageTargets(options.baselineCoverage);
  const repairPrompt = (code: string, diagnostic: string): string =>
    `${prompts.initialPrompt}\n\n---\n\n` +
    buildSynthesisRepairPrompt({
      code,
      diagnostic,
      uncoveredTargets: remainingTargets,
    });

  interface CandidateOutcome {
    disposition: TestSynthesisAttempt["disposition"];
    diagnostic?: string;
    execution?: CandidateExecution;
    coverageDelta?: ReturnType<typeof coverageDelta>;
    stablePasses?: number;
  }

  /**
   * Prüft einen Kandidaten der Reihe nach durch alle Tore. Die Reparaturpolitik entscheidet
   * einmal zentral in der Schleife darüber, ob nach einer Ablehnung weitergemacht wird.
   */
  const evaluateCandidate = async (
    code: string,
    hash: string,
    staticValidation: ReturnType<typeof validateSynthesizedTestCode>,
  ): Promise<CandidateOutcome> => {
    if (seenCodeSha256.has(hash)) {
      return {
        disposition: "duplicate-rejected",
        diagnostic:
          "Byte-identischer Kandidat wurde bereits geprüft; eine andere belegte Route ist erforderlich.",
      };
    }
    seenCodeSha256.add(hash);
    generatedCode.set(hash, code);
    if (!staticValidation.ok) {
      return { disposition: "static-rejected", diagnostic: staticValidation.reasons.join("; ") };
    }

    const execution = await options.adapter.validate(code, "candidate", 0);
    if (!execution.build || !execution.pass || !execution.coverage) {
      return {
        disposition: !execution.build ? "build-rejected" : "reference-rejected",
        diagnostic:
          execution.diagnostic ??
          (!execution.build
            ? "Der neue Test ist nicht baubar."
            : "Die Source-Referenz besteht OG + neuen Test nicht."),
        execution,
      };
    }

    let stablePasses = 0;
    let stabilityDiagnostic = "";
    for (let run = 1; run <= config.stabilityRuns; run++) {
      const stable = await options.adapter.validate(code, "stability", run);
      if (!stable.build || !stable.pass) {
        stabilityDiagnostic = stable.diagnostic ?? `Stabilitätslauf ${run} fehlgeschlagen`;
        break;
      }
      stablePasses++;
    }
    if (stablePasses !== config.stabilityRuns) {
      return { disposition: "unstable-rejected", diagnostic: stabilityDiagnostic, execution };
    }

    const delta = coverageDelta(options.baselineCoverage, execution.coverage);
    const gain = config.requireStatementOrBranchGain
      ? delta.statements > 0 || delta.branches > 0
      : delta.newlyCoveredPointIds.length > 0;
    if (!gain) {
      return {
        disposition: "no-coverage-gain",
        diagnostic: "Kein neues Statement und kein neuer Branch-Arm im fokalen Scope.",
        execution,
        coverageDelta: delta,
      };
    }
    return { disposition: "accepted", execution, coverageDelta: delta, stablePasses };
  };

  for (let candidate = 1; candidate <= config.maxCandidates; candidate++) {
    let prompt = buildNextCandidatePrompt(prompts.initialPrompt, candidateFailures);
    for (let repair = 0; repair <= config.maxRepairsPerCandidate; repair++) {
      const output = await options.llm(
        prompts.systemPrompt,
        prompt,
        `testsynth#${candidate}.${repair}`,
      );
      const code = cleanModelTest(output);
      const staticValidation = validateSynthesizedTestCode(code);
      const hash = codeSha256(code);
      const outcome = await evaluateCandidate(code, hash, staticValidation);
      attempts.push({
        candidate,
        repair,
        staticValidation,
        codeSha256: hash,
        ...(outcome.execution ? { execution: outcome.execution } : {}),
        ...(outcome.coverageDelta ? { coverageDelta: outcome.coverageDelta } : {}),
        disposition: outcome.disposition,
        ...(outcome.diagnostic === undefined ? {} : { diagnostic: outcome.diagnostic }),
      });

      if (outcome.disposition === "accepted") {
        return {
          accepted: {
            code,
            codeSha256: hash,
            candidate,
            repair,
            validation: {
              initial: outcome.execution!,
              stablePasses: outcome.stablePasses!,
              stableRuns: config.stabilityRuns,
            },
            coverage: outcome.execution!.coverage!,
            coverageDelta: outcome.coverageDelta!,
          },
          attempts,
          funnel: funnel(attempts),
        };
      }
      if (repair < config.maxRepairsPerCandidate) {
        prompt = repairPrompt(code, outcome.diagnostic ?? outcome.disposition);
        continue;
      }
      break;
    }
    const finalAttempt = [...attempts].reverse().find((attempt) => attempt.candidate === candidate);
    if (finalAttempt) {
      candidateFailures.push({
        code: generatedCode.get(finalAttempt.codeSha256) ?? "",
        diagnostic: finalAttempt.diagnostic ?? finalAttempt.disposition,
        disposition: finalAttempt.disposition,
      });
    }
  }
  return { accepted: null, attempts, funnel: funnel(attempts) };
}

export function testsVisibleInPrompt(
  records: TestArtifactRecord[],
  side: TestSide = "source",
): TestArtifactRecord[] {
  return records.filter(
    (record) => record.side === side && record.visibilityToMigration === "visible",
  );
}

export function groupTestArtifacts(
  records: TestArtifactRecord[],
  side: TestSide,
): Record<TestSuiteKind, string[]> {
  const selected = records.filter((record) => record.side === side);
  const og = selected
    .filter((record) => record.origin === "original")
    .map((record) => record.artifact)
    .sort();
  const syn = selected
    .filter((record) => record.origin === "synthesized")
    .map((record) => record.artifact)
    .sort();
  return { og, syn, all: [...og, ...syn].sort() };
}
