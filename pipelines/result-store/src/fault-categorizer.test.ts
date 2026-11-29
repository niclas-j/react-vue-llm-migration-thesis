import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { buildDeferredDiagnosisRequest, categorizeRun } from "./fault-categorizer";
import { categorizeRunFile } from "./fault-classification-store";
import { validateFaultClassification } from "./fault-classification-validator";
import {
  rootCauseSubtypeAllowed,
  taxonomyRegistry,
  validateTaxonomyRegistry,
} from "./fault-taxonomy";

const temporaryRoots: string[] = [];

function input() {
  return {
    sourcePath: "/tmp/run-result.json",
    sha256: "a".repeat(64),
    classifiedAt: "2026-07-28T00:00:00.000Z",
  };
}

function baseResult(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    schemaVersion: "version-run-result-v5",
    repo: "example/repository",
    symbol: {
      id: "S2:src/Example.vue#Example",
      stufe: "S2",
    },
    framework: "vue",
    versions: { from: "2", to: "3" },
    eligibility: { eligible: true },
    terminal: { outcome: "fail" },
    ...overrides,
  };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function rootCauseRuleIds(classification: ReturnType<typeof categorizeRun>): string[] {
  return classification.faults.flatMap((fault) => fault.evidence.map((item) => item.ruleId));
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("Taxonomie-Registry", () => {
  test("ist vollständig und verwendet sprechende Root-Cause-Codes", () => {
    expect(validateTaxonomyRegistry(taxonomyRegistry)).toBe(taxonomyRegistry);
    expect(taxonomyRegistry.rootCauses.ROOT_CAUSE_FRAMEWORK_SEMANTICS).toContain(
      "STATE_REACTIVITY",
    );
    expect(rootCauseSubtypeAllowed("ROOT_CAUSE_TASK_COMPLIANCE", "INCOMPLETE_OUTPUT")).toBe(true);
    expect(rootCauseSubtypeAllowed("ROOT_CAUSE_TASK_COMPLIANCE", "STATE_REACTIVITY")).toBe(false);
    expect(Object.keys(taxonomyRegistry.rootCauses).some((code) => /^C[1-5]$/.test(code))).toBe(
      false,
    );
  });
});

describe("Deterministischer Fault-Categorizer", () => {
  test("klassifiziert einen grünen Lauf ohne Diagnoseauftrag", () => {
    const classification = categorizeRun(
      baseResult({
        triage: "gruen",
        terminal: { outcome: "pass" },
        outcome: { pass: true, numPassed: 3, numFailed: 0 },
      }),
      input(),
    );
    expect(classification.validity.code).toBe("EVALUATION_VALID");
    expect(classification.outcome.code).toBe("OUTCOME_PASS");
    expect(classification.faults).toEqual([]);
    expect(classification.nextStages.llmRootCause.status).toBe("NOT_APPLICABLE");
  });

  test("speichert Assertion-Evidenz und bietet die optionale LLM-Stufe an", () => {
    const result = baseResult({
      triage: "assertion-fail",
      outcome: { pass: false, numPassed: 2, numFailed: 1 },
      failure: {
        reason: "assertion-fail",
        detail: "should emit input: expected 1, received 0",
      },
      budgetB: {
        rounds: [{ round: 3, klasse: "assertion", pass: false }],
      },
      config: { model: "deepseek-v4-flash" },
      experiment: { id: "nicht-an-diagnoser-geben" },
    });
    const classification = categorizeRun(result, input());
    const request = buildDeferredDiagnosisRequest(result, classification);
    expect(classification.validity.code).toBe("EVALUATION_VALID");
    expect(classification.outcome.code).toBe("OUTCOME_ASSERTION_FAILURE");
    expect(classification.faults).toEqual([]);
    expect(classification.evidence.observations[0]?.diagnostic.tags).toContain("EXPECTED_ACTUAL");
    expect(classification.nextStages.llmRootCause.status).toBe("AVAILABLE");
    expect(request?.evidence.profile.observations[0]?.message).toContain("expected 1");
    expect(JSON.stringify(request)).not.toContain("deepseek-v4-flash");
    expect(JSON.stringify(request)).not.toContain("nicht-an-diagnoser-geben");
  });

  test("bestätigt den engen Vue-v-model-Event-Vertragsbruch", () => {
    const result = baseResult({
      triage: "assertion-fail",
      outcome: { pass: false, numPassed: 2, numFailed: 1 },
      failure: { reason: "assertion-fail", detail: "Komponenten-Event fehlt." },
      tests: {
        plan: { runner: "jest", files: ["tests/Example.test.ts"] },
        executions: [
          {
            status: 1,
            stderr:
              "Received has value: undefined\n" +
              "> expect(wrapper.emitted('update:value')).toHaveLength(1)\n" +
              "at tests/Example.test.ts:12:45",
          },
        ],
      },
      artifacts: {
        files: [
          { sourcePath: "src/Example.vue", category: "model" },
          { sourcePath: "tests/Example.test.ts", category: "test" },
        ],
      },
    });
    const classification = categorizeRun(result, {
      ...input(),
      artifactTexts: [
        {
          sourcePath: "tests/Example.test.ts",
          role: "test",
          sourcePointer: "artifact:test:tests/Example.test.ts",
          content:
            "import Example from '@src/Example.vue';\n" +
            "const wrapper = mount(Example);\n" +
            "expect(wrapper.emitted('update:value')).toHaveLength(1);",
        },
        {
          sourcePath: "src/Example.vue",
          role: "model",
          sourcePointer: "artifact:model:src/Example.vue",
          content:
            "export default { props: { value: String }, methods: { update(value) { this.$emit('input', value); this.$emit('update:modelValue', value); } } };",
        },
      ],
    });

    expect(
      classification.evidence.observations.some((observation) =>
        observation.diagnostic.tags.includes("MISSING_COMPONENT_EVENT"),
      ),
    ).toBe(true);
    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
        subtype: "COMPONENT_CONTRACT",
        qualifier: "MISSING",
        confidence: "HIGH",
      },
    ]);
    expect(rootCauseRuleIds(classification)).toEqual(["RC-FRAMEWORK-VUE-VMODEL-EVENT-001"]);
  });

  test("erzwingt für ein generisches fehlendes Event keine semantische Root Cause", () => {
    const result = baseResult({
      triage: "assertion-fail",
      outcome: { pass: false, numPassed: 0, numFailed: 1 },
      failure: { reason: "assertion-fail", detail: "Komponenten-Event fehlt." },
      tests: {
        executions: [
          {
            status: 1,
            stderr:
              "Received: undefined\n" +
              "> expect(wrapper.emitted('save')).toBeTruthy()\n" +
              "at tests/Example.test.ts:9:21",
          },
        ],
      },
      artifacts: {
        files: [
          { sourcePath: "src/Example.vue", category: "model" },
          { sourcePath: "tests/Example.test.ts", category: "test" },
        ],
      },
    });
    const classification = categorizeRun(result, input());

    expect(
      classification.evidence.observations.some((observation) =>
        observation.diagnostic.tags.includes("MISSING_COMPONENT_EVENT"),
      ),
    ).toBe(true);
    expect(classification.faults).toEqual([]);
  });

  test("verwendet für das Event-Symptom nur die finale Testausführung", () => {
    const classification = categorizeRun(
      baseResult({
        triage: "assertion-fail",
        outcome: { pass: false, numPassed: 0, numFailed: 1 },
        failure: {
          reason: "assertion-fail",
          detail: "Finale Assertion ist falsch.",
        },
        tests: {
          executions: [
            {
              status: 1,
              stderr:
                "Received: undefined\n" + "> expect(wrapper.emitted('update:value')).toBeTruthy()",
            },
            { status: 1, stderr: "Expected: true\nReceived: false" },
          ],
        },
      }),
      input(),
    );

    expect(
      classification.evidence.observations.some((observation) =>
        observation.diagnostic.tags.includes("MISSING_COMPONENT_EVENT"),
      ),
    ).toBe(false);
    expect(classification.faults).toEqual([]);
  });

  test("erkennt eine erwartete, aber inhaltlich leere Modelldatei", () => {
    const classification = categorizeRun(
      baseResult({
        triage: "assertion-fail",
        outcome: { pass: false, numPassed: 1, numFailed: 2 },
        failure: { reason: "assertion-fail", detail: "Received: null" },
      }),
      {
        ...input(),
        artifactTexts: [
          {
            sourcePath: "src/Example.vue",
            role: "model",
            sourcePointer: "artifact:model:src/Example.vue",
            content: "\n",
          },
          {
            sourcePath: "sources/example/src/Example.vue",
            role: "source",
            sourcePointer: "artifact:source:src/Example.vue",
            content: "<template><div /></template>",
          },
        ],
      },
    );

    expect(classification.outcome.code).toBe("OUTCOME_ARTIFACT_FAILURE");
    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_TASK_COMPLIANCE",
        subtype: "INCOMPLETE_OUTPUT",
        qualifier: "MISSING",
        confidence: "HIGH",
      },
    ]);
    expect(rootCauseRuleIds(classification)).toEqual(["RC-TASK-EMPTY-EXPECTED-FILE-001"]);
  });

  test("wertet eine bereits leere Quelldatei nicht als unvollständige Modellausgabe", () => {
    const classification = categorizeRun(
      baseResult({
        triage: "assertion-fail",
        outcome: { pass: false, numPassed: 0, numFailed: 1 },
        failure: {
          reason: "assertion-fail",
          detail: "expected true, received false",
        },
      }),
      {
        ...input(),
        artifactTexts: [
          {
            sourcePath: "src/empty.ts",
            role: "model",
            sourcePointer: "artifact:model:src/empty.ts",
            content: "\n",
          },
          {
            sourcePath: "sources/example/src/empty.ts",
            role: "source",
            sourcePointer: "artifact:source:src/empty.ts",
            content: "\n",
          },
        ],
      },
    );

    expect(classification.outcome.code).toBe("OUTCOME_ASSERTION_FAILURE");
    expect(classification.faults).toEqual([]);
  });

  test("erkennt den React-18-Effect-Cleanup-Vertrag bei literalem return null", () => {
    const classification = categorizeRun(
      baseResult({
        objective: {
          source: { name: "react", version: "17.0.2" },
          target: { name: "react", version: "18.2.0" },
        },
        triage: "assertion-fail",
        outcome: {
          pass: false,
          numPassed: 4,
          numFailed: 2,
          assertionFailures: [
            "useCollection: TypeError: destroy is not a function",
            "useResource: TypeError: destroy is not a function",
          ],
        },
        failure: { reason: "assertion-fail" },
      }),
      {
        ...input(),
        artifactTexts: [
          {
            sourcePath: "src/hooks.ts",
            role: "model",
            sourcePointer: "artifact:model:src/hooks.ts",
            content:
              "export function useSocket(enabled) { useEffect(() => { if (!enabled) return null; return () => close(); }, [enabled]); }",
          },
        ],
      },
    );

    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
        subtype: "LIFECYCLE_EFFECT_CLEANUP",
        confidence: "HIGH",
      },
    ]);
    expect(rootCauseRuleIds(classification)).toEqual([
      "RC-FRAMEWORK-REACT-EFFECT-NULL-CLEANUP-001",
    ]);
  });

  test("erzwingt ohne literales return null keine React-Effect-Ursache", () => {
    const classification = categorizeRun(
      baseResult({
        objective: {
          source: { name: "react", version: "17.0.2" },
          target: { name: "react", version: "18.2.0" },
        },
        triage: "assertion-fail",
        outcome: {
          pass: false,
          numPassed: 0,
          numFailed: 1,
          assertionFailures: ["useResource: TypeError: destroy is not a function"],
        },
        failure: { reason: "assertion-fail" },
      }),
      {
        ...input(),
        artifactTexts: [
          {
            sourcePath: "src/hooks.ts",
            role: "model",
            sourcePointer: "artifact:model:src/hooks.ts",
            content:
              "export function useSocket(enabled) { useEffect(() => { if (!enabled) return undefined; return () => close(); }, [enabled]); }",
          },
        ],
      },
    );

    expect(classification.faults).toEqual([]);
  });

  test("wendet die React-18-Effect-Regel nicht auf ein React-19-Ziel an", () => {
    const classification = categorizeRun(
      baseResult({
        objective: {
          source: { name: "react", version: "18.2.0" },
          target: { name: "react", version: "19.0.0" },
        },
        triage: "assertion-fail",
        outcome: {
          pass: false,
          numPassed: 0,
          numFailed: 1,
          assertionFailures: ["useResource: TypeError: destroy is not a function"],
        },
        failure: { reason: "assertion-fail" },
      }),
      {
        ...input(),
        artifactTexts: [
          {
            sourcePath: "src/hooks.ts",
            role: "model",
            sourcePointer: "artifact:model:src/hooks.ts",
            content:
              "export function useSocket(enabled) { useEffect(() => { if (!enabled) return null; return () => close(); }, [enabled]); }",
          },
        ],
      },
    );

    expect(classification.faults).toEqual([]);
  });

  test("erkennt einen vollständig belegten Komponenten-Event-Payload-Formwechsel", () => {
    const result = baseResult({
      triage: "assertion-fail",
      outcome: {
        pass: false,
        numPassed: 1,
        numFailed: 2,
        assertionFailures: [
          "focuses: expected 'up' to deeply equal [ 'up', 'next' ]",
          "pages: expected 1 to deeply equal { incrementBy: 1, focusRefs: ['next'] }",
        ],
      },
      failure: { reason: "assertion-fail" },
    });
    const artifacts = [
      {
        sourcePath: "test/PickerHeader.spec.js",
        role: "test" as const,
        sourcePointer: "artifact:test:test/PickerHeader.spec.js",
        content:
          "import PickerHeader from '~/components/PickerHeader.vue';\n" +
          "const wrapper = shallowMount(PickerHeader);\n" +
          "expect(wrapper.emitted('setFocus')[0][0]).toEqual(['up', 'next']);\n" +
          "expect(wrapper.emitted('pageChange')[0][0]).toEqual({ incrementBy: 1, focusRefs: ['next'] });",
      },
      {
        sourcePath: "src/components/PickerHeader.vue",
        role: "model" as const,
        sourcePointer: "artifact:model:src/components/PickerHeader.vue",
        content:
          "export default { methods: { focus() { this.$emit('setFocus', 'up', ['next']); }, page() { this.$emit('pageChange', 1, ['next']); } } };",
      },
      {
        sourcePath: "sources/example/src/components/PickerHeader.vue",
        role: "source" as const,
        sourcePointer: "artifact:source:src/components/PickerHeader.vue",
        content:
          "export default { methods: { focus() { this.$emit('set-focus', ['up', 'next']); }, page() { this.$emit('page-change', { incrementBy: 1, focusRefs: ['next'] }); } } };",
      },
    ];
    const classification = categorizeRun(result, {
      ...input(),
      artifactTexts: artifacts,
    });

    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_FRAMEWORK_SEMANTICS",
        subtype: "COMPONENT_CONTRACT",
        qualifier: "INCORRECT",
        confidence: "HIGH",
      },
    ]);
    expect(rootCauseRuleIds(classification)).toEqual(["RC-FRAMEWORK-COMPONENT-EVENT-PAYLOAD-001"]);
  });

  test("lässt einen gemischten Event- und Renderingfehler unbestimmt", () => {
    const result = baseResult({
      triage: "assertion-fail",
      outcome: {
        pass: false,
        numPassed: 0,
        numFailed: 2,
        assertionFailures: [
          "focuses: expected 'up' to deeply equal [ 'up', 'next' ]",
          "renders: expected null to be truthy",
        ],
      },
      failure: { reason: "assertion-fail" },
    });
    const classification = categorizeRun(result, {
      ...input(),
      artifactTexts: [
        {
          sourcePath: "test/PickerHeader.spec.js",
          role: "test",
          sourcePointer: "artifact:test:test/PickerHeader.spec.js",
          content:
            "import PickerHeader from '~/components/PickerHeader.vue';\n" +
            "const wrapper = shallowMount(PickerHeader);\n" +
            "expect(wrapper.emitted('setFocus')[0][0]).toEqual(['up', 'next']);",
        },
        {
          sourcePath: "src/components/PickerHeader.vue",
          role: "model",
          sourcePointer: "artifact:model:src/components/PickerHeader.vue",
          content: "this.$emit('setFocus', 'up', ['next']);",
        },
        {
          sourcePath: "sources/example/src/components/PickerHeader.vue",
          role: "source",
          sourcePointer: "artifact:source:src/components/PickerHeader.vue",
          content: "this.$emit('set-focus', ['up', 'next']);",
        },
      ],
    });

    expect(classification.faults).toEqual([]);
  });

  test("lässt update:prop unbestimmt, wenn die gemountete Komponente das Event emittiert", () => {
    const result = baseResult({
      triage: "assertion-fail",
      outcome: { pass: false, numPassed: 0, numFailed: 2 },
      failure: {
        reason: "assertion-fail",
        detail: "Gemischte Assertion-Fehler.",
      },
      tests: {
        executions: [
          {
            status: 1,
            stderr:
              "Received: undefined\n" +
              "> expect(wrapper.emitted('update:value')).toBeTruthy()\n" +
              "at tests/DateInput.test.ts:20:21",
          },
        ],
      },
      artifacts: {
        files: [
          { sourcePath: "src/DateInput.vue", category: "model" },
          { sourcePath: "tests/DateInput.test.ts", category: "test" },
        ],
      },
    });
    const classification = categorizeRun(result, {
      ...input(),
      artifactTexts: [
        {
          sourcePath: "tests/DateInput.test.ts",
          role: "test",
          sourcePointer: "artifact:test:tests/DateInput.test.ts",
          content:
            "import DateInput from '@src/DateInput.vue';\n" +
            "const wrapper = mount(DateInput);\n" +
            "expect(wrapper.emitted('update:value')).toBeTruthy();",
        },
        {
          sourcePath: "src/DateInput.vue",
          role: "model",
          sourcePointer: "artifact:model:src/DateInput.vue",
          content:
            "export default { props: { value: String }, methods: { update(value) { this.$emit('input', value); this.$emit('update:value', value); } } };",
        },
      ],
    });

    expect(classification.faults).toEqual([]);
  });

  test("erkennt fehlende Ausgabedateien als sichere ROOT_CAUSE_TASK_COMPLIANCE-Fault", () => {
    const classification = categorizeRun(
      baseResult({
        triage: "ausfuehrungsfehler-terminal",
        outcome: { pass: false },
        failure: { reason: "missing-output" },
        budgetB: {
          rounds: [{ round: 1, klasse: "statisch", errorKind: "missing-output" }],
        },
      }),
      input(),
    );
    expect(classification.validity.code).toBe("EVALUATION_VALID");
    expect(classification.outcome.code).toBe("OUTCOME_ARTIFACT_FAILURE");
    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_TASK_COMPLIANCE",
        subtype: "INCOMPLETE_OUTPUT",
        qualifier: "MISSING",
        confidence: "HIGH",
        status: "CONFIRMED",
      },
    ]);
    expect(classification.evidence.observations).toMatchObject([
      {
        kind: "ARTIFACT",
        diagnostic: { tags: ["MISSING_OUTPUT"] },
      },
    ]);
    expect(classification.faults[0]?.evidence[0]?.observationIds).toEqual([
      classification.evidence.observations[0]?.observationId,
    ]);
    expect(validateFaultClassification(classification)).toBe(classification);
    expect(classification.nextStages.llmRootCause.status).toBe("NOT_APPLICABLE");
  });

  test("wertet einen Degenerationsabbruch als Modell-Fail statt als Infrastruktur", () => {
    const note = "Degenerationsabbruch nach 2× max-output-tokens insgesamt";
    const classification = categorizeRun(
      baseResult({
        terminal: { outcome: "fail", reason: "degeneration" },
        outcome: { pass: false, assertionPhaseReached: false, note },
        failure: { reason: "degeneration", detail: note },
        degeneration: { capsTotal: 2, capsInitial: 1, capsFolge: 1, abort: true },
        rounds: [
          { round: 1, klasse: "statisch", errorKind: "max-output-tokens", capKind: "initial" },
          { round: 2, klasse: "statisch", errorKind: "max-output-tokens", capKind: "folge" },
        ],
      }),
      input(),
    );
    expect(classification.validity.code).toBe("EVALUATION_VALID");
    expect(classification.outcome.code).toBe("OUTCOME_ARTIFACT_FAILURE");
    expect(classification.outcome.evidence[0]?.ruleId).toBe("OUT-DEGENERATION-001");
    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_TASK_COMPLIANCE",
        subtype: "INCOMPLETE_OUTPUT",
        qualifier: "MISSING",
      },
    ]);
    expect(classification.engine.version).toBe("3.1.1");
    expect(validateFaultClassification(classification)).toBe(classification);
  });

  test("wertet ein einzelnes Ausgabelimit ohne Degenerationsabbruch weiter als Infrastruktur", () => {
    const classification = categorizeRun(
      baseResult({
        terminal: { outcome: "fail", reason: "max-output-tokens" },
        outcome: { pass: false },
        failure: { reason: "max-output-tokens" },
      }),
      input(),
    );
    expect(classification.validity.code).toBe("EVALUATION_INVALID_INFRASTRUCTURE");
    expect(classification.outcome.code).toBe("OUTCOME_NOT_EVALUABLE");
  });

  test("erkennt eine strukturell ungültige Modellausgabe als sichere ROOT_CAUSE_TASK_COMPLIANCE-Fault", () => {
    const classification = categorizeRun(
      baseResult({
        triage: "ausfuehrungsfehler-terminal",
        outcome: { pass: false },
        failure: {
          reason: "malformed-output",
          detail: "Die zurückgegebene Patchstruktur konnte nicht geparst werden.",
        },
      }),
      input(),
    );
    expect(classification.outcome.code).toBe("OUTCOME_ARTIFACT_FAILURE");
    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_TASK_COMPLIANCE",
        subtype: "MALFORMED_OUTPUT",
        qualifier: "INCORRECT",
        confidence: "HIGH",
      },
    ]);
    expect(classification.evidence.observations[0]?.diagnostic.tags).toContain("MALFORMED_OUTPUT");
  });

  test("erkennt einen in einem Modellartefakt lokalisierten Parsefehler deterministisch", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        triage: "ausfuehrungsfehler-terminal",
        failure: {
          reason: "collection",
          detail:
            "shell/components/__tests__/Example.test.ts: Test suite failed to run\n\n" +
            "SyntaxError: /tmp/tree/shell/utils/string.js: Expecting Unicode escape sequence \\\\uXXXX. (302:20)",
        },
        budgetB: {
          rounds: [
            {
              round: 4,
              klasse: "statisch",
              errorKind: "collection",
              receivedFiles: ["shell/utils/string.js"],
              testExecutionIndex: 0,
            },
          ],
        },
        runtime: {
          testFiles: ["shell/components/__tests__/Example.test.ts"],
          testExecutions: [
            {
              round: 4,
              runner: "jest",
              status: 1,
              timedOut: false,
              reportPresent: true,
              reportParsed: true,
              numTests: 0,
              numPassed: 0,
              numFailed: 0,
              execErrorKind: "collection",
            },
          ],
        },
        artifacts: {
          manifestPath: "artifacts/manifest.json",
          manifestSha256: "b".repeat(64),
          files: [
            {
              sourcePath: "shell/utils/string.js",
              category: "model",
            },
            {
              sourcePath: "shell/components/__tests__/Example.test.ts",
              category: "test",
            },
          ],
        },
      }),
      input(),
    );
    expect(classification.outcome.code).toBe("OUTCOME_STATIC_FAILURE");
    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_PROGRAMMING_LANGUAGE",
        subtype: "SYNTAX_TEMPLATE",
        confidence: "HIGH",
      },
    ]);
    expect(classification.evidence.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          diagnostic: expect.objectContaining({
            tags: expect.arrayContaining(["SYNTAX_ERROR"]),
          }),
          location: {
            path: "shell/utils/string.js",
            origin: "MODEL",
            line: 302,
            column: 20,
          },
        }),
      ]),
    );
    expect(classification.evidence.rounds.final?.receivedFiles).toEqual(["shell/utils/string.js"]);
    expect(classification.evidence.execution.final?.runner).toBe("jest");
  });

  test("ordnet einen Vue-Template-Compilerfehler trotz Runner-Collection als statischen Fehler ein", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false, assertionPhaseReached: false },
        triage: "ausfuehrungsfehler-terminal",
        failure: {
          reason: "collection",
          detail:
            "shell/edit/__tests__/nodeDriver.test.ts: Test suite failed to run\n\n" +
            "[vue-jest] Error: Vue template compilation failed",
        },
        budgetB: {
          rounds: [{ round: 1, klasse: "statisch", errorKind: "collection" }],
        },
        runtime: {
          runner: "jest",
          testFiles: ["shell/edit/__tests__/nodeDriver.test.ts"],
          testExecutions: [
            {
              round: 1,
              runner: "jest",
              status: 1,
              reportPresent: true,
              reportParsed: true,
              numTests: 0,
              numPassed: 0,
              numFailed: 0,
              execErrorKind: "collection",
            },
          ],
        },
        artifacts: {
          files: [
            { sourcePath: "shell/components/Wizard.vue", category: "model" },
            {
              sourcePath: "shell/edit/__tests__/nodeDriver.test.ts",
              category: "test",
            },
          ],
        },
      }),
      input(),
    );

    expect(classification.outcome).toMatchObject({
      code: "OUTCOME_STATIC_FAILURE",
      subtype: "FRAMEWORK_COMPILER",
    });
  });

  test("speichert mehrere gleichzeitig belegte Faults ohne Primärrolle", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        failure: {
          reason: "tsc",
          detail:
            "src/broken.ts(3,7): error TS1005: ';' expected.\n" +
            "src/importer.ts(8,22): error TS2307: Cannot find module './missing'.",
        },
        artifacts: {
          files: [
            { sourcePath: "src/broken.ts", category: "model" },
            { sourcePath: "src/importer.ts", category: "model" },
          ],
        },
      }),
      input(),
    );

    expect(classification.faults).toHaveLength(2);
    expect(classification.faults.map((fault) => fault.family)).toEqual([
      "ROOT_CAUSE_PROGRAMMING_LANGUAGE",
      "ROOT_CAUSE_REPOSITORY_INTEGRATION",
    ]);
    expect(
      classification.faults.every(
        (fault) => !("role" in (fault as unknown as Record<string, unknown>)),
      ),
    ).toBe(true);
  });

  test("rechnet denselben Parsefehler in einem Testartefakt nicht dem Modell zu", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        failure: {
          reason: "collection",
          detail:
            "Test suite failed to run\n\n" +
            "SyntaxError: /tmp/tree/tests/Example.test.ts: Unexpected token. (12:4)",
        },
        artifacts: {
          files: [{ sourcePath: "tests/Example.test.ts", category: "test" }],
        },
      }),
      input(),
    );
    expect(classification.evidence.observations[0]?.location?.origin).toBe("TEST");
    expect(classification.faults).toEqual([]);
  });

  test("erkennt einen fehlenden Modulpfad in einem Modellartefakt", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        failure: {
          reason: "tsc",
          detail:
            "src/component.ts(8,22): error TS2307: Cannot find module './missing' or its corresponding type declarations.",
        },
        budgetB: {
          rounds: [{ round: 1, klasse: "statisch", errorKind: "tsc" }],
        },
        artifacts: {
          files: [{ sourcePath: "src/component.ts", category: "model" }],
        },
      }),
      input(),
    );
    expect(classification.outcome).toMatchObject({
      code: "OUTCOME_STATIC_FAILURE",
      subtype: "MODULE_RESOLUTION",
    });
    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_REPOSITORY_INTEGRATION",
        subtype: "MODULE_PATH_EXPORT",
        confidence: "HIGH",
      },
    ]);
  });

  test("priorisiert ein Modell-TypeScript-Diagnostic vor beiläufigen Dependency-Warnungen", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: {
          pass: false,
          assertionPhaseReached: true,
          numPassed: 3,
          numFailed: 0,
        },
        failure: {
          reason: "typecheck-failed",
          detail:
            "(!) Unresolved dependencies\n" +
            "vue (imported by src/pagination.ts)\n" +
            "src/pagination.ts(154,9): semantic error TS2769: No overload matches this call.",
        },
        artifacts: {
          files: [{ sourcePath: "src/pagination.ts", category: "model" }],
        },
      }),
      input(),
    );

    expect(classification.outcome).toMatchObject({
      code: "OUTCOME_STATIC_FAILURE",
      subtype: "TYPECHECK",
    });
    expect(classification.faults).toMatchObject([
      {
        family: "ROOT_CAUSE_PROGRAMMING_LANGUAGE",
        subtype: "TYPE_SYSTEM",
        confidence: "HIGH",
        evidence: [
          {
            ruleId: "RC-LANGUAGE-TYPE-SYSTEM-001",
          },
        ],
      },
    ]);
  });

  test("erkennt einen allgemeinen TypeScript-Typfehler im Modellartefakt", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        failure: {
          reason: "tsc",
          detail:
            "src/service.ts(24,7): error TS2322: Type 'ComputedRef<string>' is not assignable to type 'Ref<number>'.",
        },
        artifacts: {
          files: [{ sourcePath: "src/service.ts", category: "model" }],
        },
      }),
      input(),
    );

    expect(classification.faults[0]).toMatchObject({
      family: "ROOT_CAUSE_PROGRAMMING_LANGUAGE",
      subtype: "TYPE_SYSTEM",
      status: "CONFIRMED",
    });
  });

  test("rechnet einen TypeScript-Typfehler in einem Testartefakt nicht dem Modell zu", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        failure: {
          reason: "tsc",
          detail:
            "tests/service.test.ts(24,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        },
        artifacts: {
          files: [{ sourcePath: "tests/service.test.ts", category: "test" }],
        },
      }),
      input(),
    );

    expect(classification.outcome).toMatchObject({
      code: "OUTCOME_STATIC_FAILURE",
      subtype: "TYPECHECK",
    });
    expect(classification.faults).toEqual([]);
  });

  test("erzwingt bei explizitem Komponentenvertrag keine TYPE_SYSTEM-Ursache", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        failure: {
          reason: "tsc",
          detail:
            "src/Example.vue(12,3): error TS2322: defineProps component prop contract is incompatible.",
        },
        artifacts: {
          files: [{ sourcePath: "src/Example.vue", category: "model" }],
        },
      }),
      input(),
    );

    expect(classification.faults).toEqual([]);
  });

  test("lässt einen Typecheck ohne lokalisiertes Diagnostic unbestimmt", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        failure: { reason: "typecheck-failed", detail: "Typecheck failed." },
      }),
      input(),
    );

    expect(classification.outcome).toMatchObject({
      code: "OUTCOME_STATIC_FAILURE",
      subtype: "TYPECHECK",
    });
    expect(classification.faults).toEqual([]);
  });

  test("liest das migration-run-result-v1-Schema und priorisiert finales invalid-edit", () => {
    const classification = categorizeRun(
      baseResult({
        schemaVersion: "migration-run-result-v1",
        outcome: {
          pass: false,
          assertionPhaseReached: true,
          note: "Stagnationsabbruch nach wiederholtem invalid-edit",
        },
        failure: {
          reason: "stagnation",
          detail:
            "Stagnation nach wiederholtem invalid-edit: Wirkungsloser SEARCH/REPLACE-Edit: src/service.ts",
        },
        rounds: [
          {
            round: 1,
            klasse: "statisch",
            errorKind: "typecheck-failed",
            details: { receivedFiles: ["src/service.ts"] },
          },
          {
            round: 2,
            klasse: "statisch",
            errorKind: "invalid-edit",
            details: { receivedFiles: [] },
          },
        ],
        tests: {
          plan: { runner: "vitest", files: ["tests/service.test.ts"] },
          executions: [
            {
              round: 1,
              runner: "vitest",
              status: 0,
              timedOut: false,
              reportPresent: true,
              reportParsed: true,
              ok: true,
              numTests: 2,
              numPassed: 2,
              numFailed: 0,
            },
          ],
        },
      }),
      input(),
    );

    expect(classification.outcome.code).toBe("OUTCOME_ARTIFACT_FAILURE");
    expect(classification.faults[0]).toMatchObject({
      family: "ROOT_CAUSE_TASK_COMPLIANCE",
      subtype: "MALFORMED_OUTPUT",
    });
    expect(classification.evidence.rounds).toMatchObject({
      total: 2,
      final: { round: 2, errorKind: "invalid-edit" },
    });
    expect(classification.evidence.execution).toMatchObject({
      testFiles: ["tests/service.test.ts"],
      executions: 1,
      final: { runner: "vitest", numPassed: 2 },
    });
  });

  test("normalisiert einzeilige Vitest-Expected-Actual-Meldungen", () => {
    const classification = categorizeRun(
      baseResult({
        triage: "assertion-fail",
        outcome: {
          pass: false,
          numPassed: 0,
          numFailed: 2,
          assertionFailures: [
            "arrows left: expected 'up' to deeply equal [ 'up', 'next' ] // Object.is equality",
            "emits the date: expected undefined not to be undefined",
          ],
        },
        failure: { reason: "assertion-fail" },
      }),
      input(),
    );

    expect(classification.evidence.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          summary: "arrows left",
          diagnostic: expect.objectContaining({
            tags: expect.arrayContaining(["EXPECTED_ACTUAL"]),
          }),
          test: {
            name: "arrows left",
            actual: "'up'",
            expected: "[ 'up', 'next' ]",
          },
        }),
        expect.objectContaining({
          summary: "emits the date",
          test: {
            name: "emits the date",
            actual: "undefined",
            expected: "not to be undefined",
          },
        }),
      ]),
    );
  });

  test("bewahrt ein Eventpayload-Symptom ohne erzwungene Frameworkursache", () => {
    const classification = categorizeRun(
      baseResult({
        triage: "assertion-fail",
        outcome: { pass: false, numPassed: 2, numFailed: 1 },
        failure: {
          reason: "assertion-fail",
          detail:
            'should emit username: Error: expect(received).toStrictEqual(expected)\n\nExpected: "username1"\nReceived: "[object Event]"',
        },
      }),
      input(),
    );
    expect(classification.evidence.observations[0]?.diagnostic.tags).toEqual(
      expect.arrayContaining(["EVENT_OBJECT_VALUE", "EXPECTED_ACTUAL"]),
    );
    expect(classification.faults).toEqual([]);
  });

  test("übernimmt einen explizit persistierten Harnessbefund ohne LLM-Auftrag", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        evaluationValidity: { code: "EVALUATION_INVALID_HARNESS" },
        failure: { reason: "collection", detail: "Test suite failed to run" },
      }),
      input(),
    );
    expect(classification.validity.code).toBe("EVALUATION_INVALID_HARNESS");
    expect(classification.outcome.code).toBe("OUTCOME_NOT_EVALUABLE");
    expect(classification.faults).toEqual([]);
    expect(classification.nextStages.llmRootCause.status).toBe("NOT_APPLICABLE");
  });

  test("behandelt die erwartungsgemäß rote Transplantationsbaseline nicht als ungültig", () => {
    const classification = categorizeRun(
      baseResult({
        baseline: { ran: true, pass: false, execError: true },
        triage: "assertion-fail",
        outcome: { pass: false, numPassed: 1, numFailed: 1 },
        failure: {
          reason: "assertion-fail",
          detail: "should render: Error: expected true, received false",
        },
      }),
      input(),
    );
    expect(classification.validity.code).toBe("EVALUATION_VALID");
    expect(classification.outcome.code).toBe("OUTCOME_ASSERTION_FAILURE");
  });

  test.each([
    {
      name: "Typecheck",
      result: baseResult({
        outcome: { pass: false },
        failure: { reason: "tsc" },
        budgetB: { rounds: [{ errorKind: "tsc", klasse: "statisch" }] },
      }),
      validity: "EVALUATION_VALID",
      outcome: "OUTCOME_STATIC_FAILURE",
      subtype: "TYPECHECK",
      llm: "AVAILABLE",
    },
    {
      name: "Post-PASS-Build",
      result: baseResult({
        outcome: { pass: false },
        failure: { reason: "build-failed" },
        budgetB: {
          rounds: [{ errorKind: "build-failed", klasse: "statisch" }],
        },
      }),
      validity: "EVALUATION_VALID",
      outcome: "OUTCOME_STATIC_FAILURE",
      subtype: "BUNDLE",
      llm: "AVAILABLE",
    },
    {
      name: "Test-Collection",
      result: baseResult({
        outcome: { pass: false },
        failure: { reason: "collection" },
        budgetB: { rounds: [{ errorKind: "collection", klasse: "statisch" }] },
      }),
      validity: "EVALUATION_VALID",
      outcome: "OUTCOME_TEST_DISCOVERY_FAILURE",
      subtype: undefined,
      llm: "AVAILABLE",
    },
    {
      name: "Provider-Terminal",
      result: baseResult({
        triage: "provider-terminal",
        terminal: { outcome: "not-evaluable" },
        outcome: { pass: false },
        failure: { reason: "provider-terminal" },
      }),
      validity: "EVALUATION_INVALID_INFRASTRUCTURE",
      outcome: "OUTCOME_NOT_EVALUABLE",
      subtype: undefined,
      llm: "NOT_APPLICABLE",
    },
    {
      name: "Timeout",
      result: baseResult({
        outcome: { pass: false },
        failure: { reason: "test-timeout" },
        budgetB: {
          rounds: [{ errorKind: "test-timeout", klasse: "statisch" }],
        },
      }),
      validity: "EVALUATION_UNDETERMINED",
      outcome: "OUTCOME_TIMEOUT",
      subtype: undefined,
      llm: "NOT_APPLICABLE",
    },
  ])("klassifiziert $name konservativ", ({ result, validity, outcome, subtype, llm }) => {
    const classification = categorizeRun(result, input());
    expect(classification.validity.code).toBe(validity);
    expect(classification.outcome.code).toBe(outcome);
    expect(classification.outcome.subtype).toBe(subtype);
    expect(classification.nextStages.llmRootCause.status).toBe(llm);
  });

  test("schreibt Klassifikation und Diagnoseauftrag append-only und idempotent", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fault-categorizer-"));
    temporaryRoots.push(root);
    const resultFile = path.join(root, "run-result.json");
    writeJson(
      resultFile,
      baseResult({
        triage: "assertion-fail",
        outcome: { pass: false, numPassed: 0, numFailed: 1 },
        failure: {
          reason: "assertion-fail",
          detail: "expected true, received false",
        },
      }),
    );
    const first = categorizeRunFile(resultFile);
    const firstBytes = fs.readFileSync(first.classificationPath, "utf8");
    const second = categorizeRunFile(resultFile);
    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.classificationPath).toBe(first.classificationPath);
    expect(second.diagnosisRequestPath).toBe(first.diagnosisRequestPath);
    expect(fs.readFileSync(second.classificationPath, "utf8")).toBe(firstBytes);
    expect(first.diagnosisRequestPath).not.toBeNull();
  });

  test("Validator lehnt verwaiste Evidence-Referenzen ab", () => {
    const classification = categorizeRun(
      baseResult({
        outcome: { pass: false },
        failure: {
          reason: "tsc",
          detail:
            "src/service.ts(24,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        },
        artifacts: {
          files: [{ sourcePath: "src/service.ts", category: "model" }],
        },
      }),
      input(),
    );
    classification.evidence.observations = [];
    expect(() => validateFaultClassification(classification)).toThrow(
      /unbekannte Evidence-Referenz/,
    );
  });
});
