import { describe, expect, it } from "vitest";
import { LLM_DEFAULTS, type Llm } from "./llm.js";
import {
  coverageDelta,
  coverageTargets,
  behaviorLiteralFingerprint,
  buildSynthesisPrompt,
  groupTestArtifacts,
  oracleFingerprint,
  profileIstanbulCoverage,
  resolveTestSynthesisConfig,
  synthesizeAdditionalTest,
  synthesizedTestPath,
  validateSynthesizedTestCode,
  type TestArtifactRecord,
} from "./test-synthesis.js";

describe("Test-Synthese-Kern", () => {
  it("bildet Istanbul-Zähler auf einen Symbolbereich und exakte Deltas ab", () => {
    const baseReport = {
      "/repo/src/toggle.ts": {
        statementMap: {
          "0": { start: { line: 2 }, end: { line: 2 } },
          "1": { start: { line: 5 }, end: { line: 5 } },
        },
        s: { "0": 1, "1": 0 },
        fnMap: { "0": { decl: { start: { line: 1 }, end: { line: 6 } } } },
        f: { "0": 1 },
        branchMap: {
          "0": {
            locations: [
              { start: { line: 5 }, end: { line: 5 } },
              { start: { line: 5 }, end: { line: 5 } },
            ],
          },
        },
        b: { "0": [1, 0] },
      },
    };
    const baseline = profileIstanbulCoverage({
      report: baseReport,
      benchmarkId: "case",
      symbolId: "toggle",
      side: "source",
      suite: "og",
      root: "/repo",
      range: { file: "src/toggle.ts", startLine: 1, endLine: 6 },
    });
    const candidate = profileIstanbulCoverage({
      report: {
        ...baseReport,
        "/repo/src/toggle.ts": {
          ...baseReport["/repo/src/toggle.ts"],
          s: { "0": 1, "1": 1 },
          b: { "0": [1, 1] },
        },
      },
      benchmarkId: "case",
      symbolId: "toggle",
      side: "source",
      suite: "all",
      root: "/repo",
      range: { file: "src/toggle.ts", startLine: 1, endLine: 6 },
    });

    expect(baseline.metrics.statements).toEqual({ covered: 1, total: 2, percentage: 50 });
    expect(coverageDelta(baseline, candidate)).toMatchObject({
      statements: 1,
      branches: 1,
      functions: 0,
      lines: 1,
    });
    expect(coverageTargets(baseline)).toEqual([
      "src/toggle.ts:5 — uncovered 1 statement and 1 branch arm (src/toggle.ts::b:0:1, src/toggle.ts::s:1)",
    ]);
  });

  it("weist triviale, mehrere und gefährliche Tests zurück", () => {
    expect(
      validateSynthesizedTestCode(`test("x", () => expect(value).toBeDefined());`),
    ).toMatchObject({ ok: false, testCount: 1, assertionCount: 1 });
    expect(validateSynthesizedTestCode(`test("x", () => expect(true).toBe(true));`).ok).toBe(false);
    expect(
      validateSynthesizedTestCode(
        `test("a", () => expect(a).toBe(1)); test("b", () => expect(b).toBe(2));`,
      ).ok,
    ).toBe(false);
    expect(
      validateSynthesizedTestCode(`test.only("x", () => expect(fetch("/")).toBe("x"));`).ok,
    ).toBe(false);
    expect(
      validateSynthesizedTestCode(`test("x", () => expect(button.textContent).toBe("Save"));`).ok,
    ).toBe(true);
  });

  it("erzeugt eine eigene Synth-Datei und gruppiert nach Herkunft", () => {
    expect(synthesizedTestPath("src/foo.test.tsx")).toBe("src/foo.ma-synth-001.test.tsx");
    const record = (artifact: string, origin: "original" | "synthesized"): TestArtifactRecord => ({
      testId: artifact,
      lineageId: artifact,
      benchmarkId: "case",
      origin,
      side: "source",
      transformation: "none",
      parentTestId: null,
      focalSymbolId: "symbol",
      artifact,
      testSha256: "hash",
      visibilityToMigration: "visible",
    });
    expect(
      groupTestArtifacts(
        [record("tests/og.test.ts", "original"), record("tests/syn.test.ts", "synthesized")],
        "source",
      ),
    ).toEqual({
      og: ["tests/og.test.ts"],
      syn: ["tests/syn.test.ts"],
      all: ["tests/og.test.ts", "tests/syn.test.ts"],
    });
  });

  it("validiert die methodischen Budgetparameter", () => {
    expect(resolveTestSynthesisConfig()).toMatchObject({
      visibility: "visible",
      maxCandidates: 5,
      maxRepairsPerCandidate: 2,
      stabilityRuns: 5,
    });
    expect(() => resolveTestSynthesisConfig({ stabilityRuns: 0 })).toThrow();
  });

  it("fordert eine Datei mit genau einem neuen Test an", () => {
    const prompts = buildSynthesisPrompt({
      benchmarkId: "case",
      symbolId: "S1:file.ts#symbol",
      focalProductionPath: "file.ts",
      focalProductionCode: "const first = 1;\nexport const value = first;",
      existingTests: 'test("existing", () => expect(value).toBe(1));',
      uncoveredTargets: ["file.ts:2 — uncovered statement (file.ts::s:0)"],
    });
    expect(prompts.systemPrompt).toContain("exactly one it(...) or test(...) declaration");
    expect(prompts.initialPrompt).toContain("do not repeat any existing test");
    expect(prompts.initialPrompt).toContain("never invent DOM attributes");
    expect(prompts.initialPrompt).toContain("   2 | export const value = first;");
    expect(prompts.initialPrompt).toContain("an onClick handler does not give a div");
    expect(prompts.initialPrompt).toContain("Never query generated classes or styles");
    expect(prompts.initialPrompt).toContain("covering one target is sufficient");
  });

  it("führt identische Kandidaten nicht erneut aus und gibt Endfeedback weiter", async () => {
    const prompts: string[] = [];
    const code = `test("route", () => expect(value).toBe(1));`;
    const llm = Object.assign(
      async (_system: string, prompt: string) => {
        prompts.push(prompt);
        return code;
      },
      {
        modelId: "fake",
        options: LLM_DEFAULTS,
        callLog: [],
        failedCallLog: [],
        usage: {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          visibleOutputTokens: 0,
        },
        setRawDir() {},
      },
    ) as Llm;
    const baseline = profileIstanbulCoverage({
      report: {
        "/repo/file.ts": {
          statementMap: { "0": { start: { line: 1 }, end: { line: 1 } } },
          s: { "0": 0 },
        },
      },
      benchmarkId: "case",
      symbolId: "symbol",
      side: "source",
      suite: "og",
      root: "/repo",
      range: { file: "file.ts", startLine: 1, endLine: 1 },
    });
    let validations = 0;
    const result = await synthesizeAdditionalTest({
      llm,
      input: {
        benchmarkId: "case",
        symbolId: "symbol",
        focalProductionPath: "file.ts",
        focalProductionCode: "export const value = 1;",
        existingTests: "",
        uncoveredTargets: coverageTargets(baseline),
      },
      baselineCoverage: baseline,
      adapter: {
        async validate() {
          validations++;
          return { build: false, pass: false, diagnostic: "unknown API" };
        },
      },
      config: { maxCandidates: 2, maxRepairsPerCandidate: 0 },
    });

    expect(validations).toBe(1);
    expect(result.accepted).toBeNull();
    expect(result.attempts.map((attempt) => attempt.disposition)).toEqual([
      "build-rejected",
      "duplicate-rejected",
    ]);
    expect(prompts[1]).toContain("Previous candidate 1 (build-rejected)");
    expect(prompts[1]).toContain("Generate a substantively different candidate");
  });

  it("fingerprintet Matcher und Sollwerte unabhängig vom Actual-Ausdruck", () => {
    expect(
      oracleFingerprint(`expect(wrapper.text()).toBe("save"); expect(cb).not.toHaveBeenCalled();`),
    ).toEqual(["not.toHaveBeenCalled()", 'toBe("save")']);
    expect(oracleFingerprint(`expect(screen.getByText("x")).toBe("save");`)).toEqual([
      'toBe("save")',
    ]);
  });

  it("ignoriert Importquellen, hält aber Eingabe- und Erwartungsliterale fest", () => {
    const before =
      'import { render } from "old-test-api";\ntest("typing", () => { type("hello"); expect(value).toBe(2); });';
    const importOnly =
      'import { render } from "new-test-api";\ntest("typing", () => { type("hello"); expect(value).toBe(2); });';
    const drift =
      'import { render } from "new-test-api";\ntest("typing", () => { type("bye"); expect(value).toBe(2); });';
    expect(behaviorLiteralFingerprint(importOnly)).toEqual(behaviorLiteralFingerprint(before));
    expect(behaviorLiteralFingerprint(drift)).not.toEqual(behaviorLiteralFingerprint(before));
  });
});
