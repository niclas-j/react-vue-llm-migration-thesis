import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  MIGRATION_PLAN_SCHEMA,
  MIGRATION_TASK_SCHEMA,
  loadMigrationPlan,
  parseMigrationPlan,
  parseMigrationTask,
} from "./migration-task.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function task(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: MIGRATION_TASK_SCHEMA,
    taskId: "repo__unit",
    stage: "S2",
    objective: {
      source: { name: "vue", version: "2" },
      target: { name: "vue", version: "3" },
    },
    entry: {
      sourcePath: "sources/repo__unit/src/Unit.vue",
      targetPath: "src/Unit.vue",
      symbol: "Unit",
    },
    workspace: {
      layerPath: "workspaces/repo-after",
      dependencyKey: "repo-after",
      packageRoot: ".",
      initialization: [
        {
          sourcePath: "sources/repo__unit/src/Unit.vue",
          targetPath: "src/Unit.vue",
        },
      ],
    },
    sourceFiles: [
      {
        path: "sources/repo__unit/src/Unit.vue",
        targetPath: "src/Unit.vue",
        role: "entry",
      },
    ],
    allowedFiles: ["src/Unit.vue"],
    response: {
      format: "search-replace",
      allowFullFileFallback: true,
      allowAdditionalStyleFiles: false,
      importRewrite: null,
    },
    prompt: {
      system: "System",
      initial: "Initial",
      retryStatic: "Fehler: {{ERROR}}\n{{CURRENT_FILES}}",
      retryAssertion: "Tests: {{FAILURES}}\n{{CURRENT_FILES}}",
    },
    tests: {
      runner: "vitest",
      files: ["src/Unit.test.ts"],
      timeoutMs: 10_000,
      packageRoot: ".",
      plan: { runner: "vitest" },
      preScripts: [],
      postPass: true,
    },
    qualification: {
      kind: "eligibility",
      artifactPath: "qualification/repo__unit.json",
      artifactSha256: "a".repeat(64),
      protectedFiles: [
        {
          path: "src/Unit.test.ts",
          sha256: "b".repeat(64),
          normalization: "bytes",
        },
      ],
    },
    provenance: { repo: "owner/repo" },
    ...overrides,
  };
}

function plan(taskPath = "tasks/repo__unit/task.json"): Record<string, unknown> {
  return {
    schemaVersion: MIGRATION_PLAN_SCHEMA,
    matrixId: "matrix-local",
    createdAt: "2026-07-29T12:00:00.000Z",
    execution: {
      repetitions: 1,
      concurrency: 1,
      ordering: "task-major-rotating",
      seed: "matrix-local",
    },
    tasks: [{ taskPath }],
    cells: [
      {
        id: "default",
        experimentId: "experiment-local",
        title: "Lokaler Test",
        description: "Validiert den universellen Task-Vertrag.",
        tags: ["lokal"],
        promptPrefix: null,
        configuration: {
          provider: "openai-compatible",
          model: "mock/model",
          temperature: 0,
          maxOutputTokens: 1024,
          thinking: "disabled",
          reasoningEffort: "high",
          budgetN: 2,
          budgetM: 1,
          requestTimeoutMs: 10_000,
          llmMaxAttempts: 1,
          llmBackoffBaseMs: 0,
        },
      },
    ],
    provenance: {},
  };
}

test("Framework- und Versionsrichtung werden ausschließlich als Objective-Daten modelliert", () => {
  const version = parseMigrationTask(task());
  const framework = parseMigrationTask(
    task({
      objective: {
        source: { name: "vue", version: null },
        target: { name: "react", version: null },
      },
      response: {
        format: "full-files",
        allowFullFileFallback: false,
        allowAdditionalStyleFiles: true,
        importRewrite: null,
      },
      qualification: {
        kind: "freeze",
        artifactPath: "qualification/repo__unit.json",
        artifactSha256: "a".repeat(64),
        protectedFiles: [
          {
            path: "src/Unit.test.ts",
            sha256: "b".repeat(64),
            normalization: "text",
          },
        ],
      },
    }),
  );

  assert.equal(version.objective.source.name, "vue");
  assert.equal(version.objective.target.version, "3");
  assert.equal(framework.objective.target.name, "react");
  assert.equal(framework.response.format, "full-files");
  assert.equal("kind" in framework.objective, false);
});

test("Retry-Templates müssen die gemeinsamen Platzhalter besitzen", () => {
  assert.throws(
    () =>
      parseMigrationTask(
        task({
          prompt: {
            system: "System",
            initial: "Initial",
            retryStatic: "ohne Fehler",
            retryAssertion: "{{FAILURES}} {{CURRENT_FILES}}",
          },
        }),
      ),
    /retryStatic/,
  );
});

test("Plan validiert Zellen, Ausführung und Taskreferenzen gemeinsam", () => {
  const parsed = parseMigrationPlan(plan());
  assert.equal(parsed.execution.concurrency, 1);
  assert.equal(parsed.cells[0].configuration.provider, "openai-compatible");

  const opencodePlan = plan() as any;
  opencodePlan.cells[0].configuration.provider = "opencode-go";
  opencodePlan.cells[0].configuration.model = "deepseek-v4-flash";
  assert.equal(parseMigrationPlan(opencodePlan).cells[0].configuration.provider, "opencode-go");
});

test("execution.stopOnFailure ist optional und boolesch", () => {
  assert.equal(parseMigrationPlan(plan()).execution.stopOnFailure, undefined);

  const stopping = plan() as any;
  stopping.execution.stopOnFailure = false;
  assert.equal(parseMigrationPlan(stopping).execution.stopOnFailure, false);

  const invalid = plan() as any;
  invalid.execution.stopOnFailure = "nein";
  assert.throws(() => parseMigrationPlan(invalid), /execution.stopOnFailure muss boolesch sein/);
});

test("Plan lädt universelle Tasks und deren referenzierte Layer", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "migration-plan-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "tasks", "repo__unit"), { recursive: true });
  fs.mkdirSync(path.join(root, "workspaces", "repo-after"), { recursive: true });
  fs.mkdirSync(path.join(root, "sources", "repo__unit", "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "qualification"), { recursive: true });
  fs.writeFileSync(path.join(root, "sources", "repo__unit", "src", "Unit.vue"), "export {};\n");
  fs.writeFileSync(path.join(root, "qualification", "repo__unit.json"), "{}\n");
  fs.writeFileSync(
    path.join(root, "tasks", "repo__unit", "task.json"),
    `${JSON.stringify(task(), null, 2)}\n`,
  );
  fs.writeFileSync(path.join(root, "migration-plan.json"), `${JSON.stringify(plan(), null, 2)}\n`);

  const loaded = loadMigrationPlan(root, "migration-plan.json");
  assert.equal(loaded.tasks[0].manifest.taskId, "repo__unit");
});

test("Sampling-Felder der Zelle sind optional und überleben den Plan-Roundtrip", () => {
  const ohne = parseMigrationPlan(plan()).cells[0].configuration;
  assert.equal("topP" in ohne, false);
  assert.equal("samplingSeed" in ohne, false);

  const mit = plan() as any;
  Object.assign(mit.cells[0].configuration, {
    topP: 0.95,
    topK: 20,
    presencePenalty: 0,
    samplingSeed: 20260821,
  });
  const parsed = parseMigrationPlan(mit).cells[0].configuration;
  assert.equal(parsed.topP, 0.95);
  assert.equal(parsed.topK, 20);
  assert.equal(parsed.presencePenalty, 0);
  assert.equal(parsed.samplingSeed, 20260821);

  const ungueltig = plan() as any;
  ungueltig.cells[0].configuration.topK = 0;
  assert.throws(() => parseMigrationPlan(ungueltig), /topK muss eine ganze Zahl >=1 sein/);
});

test("postPassWorkspace, closureImportContext und snapshotFeedback sind additiv und enum-geprüft", () => {
  const responseBasis = {
    format: "search-replace",
    allowFullFileFallback: true,
    allowAdditionalStyleFiles: false,
    importRewrite: null,
  };
  const faelle = [
    { key: "postPassWorkspace", standard: "shared", gesetzt: "fresh" },
    { key: "closureImportContext", standard: "off", gesetzt: "on" },
    { key: "closureImportContext", standard: "off", gesetzt: "missing-exports" },
    { key: "snapshotFeedback", standard: "message", gesetzt: "diff" },
  ] as const;

  for (const { key, standard, gesetzt } of faelle) {
    const response = parseMigrationTask(task()).response as Record<string, unknown>;
    assert.equal(key in response, false);
    assert.equal(
      key in
        (parseMigrationTask(task({ response: { ...responseBasis, [key]: standard } }))
          .response as Record<string, unknown>),
      false,
    );
    assert.equal(
      (
        parseMigrationTask(task({ response: { ...responseBasis, [key]: gesetzt } }))
          .response as Record<string, unknown>
      )[key],
      gesetzt,
    );
    assert.throws(
      () => parseMigrationTask(task({ response: { ...responseBasis, [key]: "vollstaendig" } })),
      new RegExp(`response\\.${key} ist ungültig`),
    );
  }
});

test("Voranalyse-Felder sind additiv und werden gegen ihre Enums geprüft", () => {
  const standard = parseMigrationTask(task());
  assert.equal("preAnalysis" in standard.response, false);
  assert.equal("preAnalysisTestVisibility" in standard.response, false);
  assert.equal("preAnalysisSystem" in standard.prompt, false);

  const brief = parseMigrationTask(
    task({
      response: {
        format: "search-replace",
        allowFullFileFallback: true,
        allowAdditionalStyleFiles: false,
        importRewrite: null,
        preAnalysis: "brief",
        preAnalysisTestVisibility: "always",
      },
      prompt: {
        system: "System",
        initial: "Initial {{PRE_ANALYSIS_BLOCK}}",
        retryStatic: "Fehler: {{ERROR}}\n{{CURRENT_FILES}}",
        retryAssertion: "Tests: {{FAILURES}}\n{{CURRENT_FILES}}",
        preAnalysisSystem: "Planer",
        preAnalysisInstruction: "Schreibe einen Plan",
      },
    }),
  );
  assert.equal(brief.response.preAnalysis, "brief");
  assert.equal(brief.response.preAnalysisTestVisibility, "always");
  assert.equal(brief.prompt.preAnalysisSystem, "Planer");
  assert.equal(brief.prompt.preAnalysisInstruction, "Schreibe einen Plan");

  // Defaults bleiben aus dem Manifest heraus, damit bestehende task.json byteidentisch bleiben.
  const aus = parseMigrationTask(
    task({
      response: {
        format: "search-replace",
        allowFullFileFallback: true,
        allowAdditionalStyleFiles: false,
        importRewrite: null,
        preAnalysis: "off",
        preAnalysisTestVisibility: "none",
      },
    }),
  );
  assert.equal("preAnalysis" in aus.response, false);
  assert.equal("preAnalysisTestVisibility" in aus.response, false);

  for (const [feld, wert] of [
    ["preAnalysis", "plan"],
    ["preAnalysisTestVisibility", "on-failure"],
  ] as const) {
    assert.throws(
      () =>
        parseMigrationTask(
          task({
            response: {
              format: "search-replace",
              allowFullFileFallback: true,
              allowAdditionalStyleFiles: false,
              importRewrite: null,
              [feld]: wert,
            },
          }),
        ),
      new RegExp(`response\\.${feld} ist ungültig`),
    );
  }
});

test("solverMode=tool-loop ist additiv, verlangt keine Retry-Templates und füllt den Ausgabedeckel", () => {
  const standard = parseMigrationTask(task());
  assert.equal("solverMode" in standard.response, false);
  assert.equal("agentToolOutputMaxChars" in standard.response, false);

  const base = task();
  const toolLoop = parseMigrationTask({
    ...base,
    response: { ...(base.response as object), solverMode: "tool-loop" },
    prompt: { system: "System", initial: "Initial" },
  });
  assert.equal(toolLoop.response.solverMode, "tool-loop");
  assert.equal(toolLoop.response.agentToolOutputMaxChars, 20_000);
  assert.equal(toolLoop.prompt.retryStatic, "");
  assert.equal(toolLoop.prompt.retryAssertion, "");

  assert.throws(
    () =>
      parseMigrationTask({
        ...base,
        response: { ...(base.response as object), agentToolOutputMaxChars: 100 },
      }),
    /agentToolOutputMaxChars/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...base,
        response: { ...(base.response as object), solverMode: "agent" },
      }),
    /solverMode/,
  );
});

test("agentCheckBudget=rounds ist additiv und verlangt agentMaxTurns", () => {
  const base = task();
  const toolLoop = (extra: Record<string, unknown>) =>
    parseMigrationTask({
      ...base,
      response: { ...(base.response as object), solverMode: "tool-loop", ...extra },
      prompt: { system: "System", initial: "Initial" },
    });
  const turns = toolLoop({});
  assert.equal("agentCheckBudget" in turns.response, false);
  assert.equal("agentMaxTurns" in turns.response, false);
  const rounds = toolLoop({ agentCheckBudget: "rounds", agentMaxTurns: 40 });
  assert.equal(rounds.response.agentCheckBudget, "rounds");
  assert.equal(rounds.response.agentMaxTurns, 40);
  assert.throws(() => toolLoop({ agentCheckBudget: "rounds" }), /agentMaxTurns/);
  assert.throws(() => toolLoop({ agentMaxTurns: 40 }), /agentMaxTurns/);
  assert.throws(() => toolLoop({ agentCheckBudget: "calls" }), /agentCheckBudget ist ungültig/);
  assert.throws(
    () =>
      parseMigrationTask({
        ...base,
        response: { ...(base.response as object), agentCheckBudget: "rounds", agentMaxTurns: 40 },
      }),
    /agentCheckBudget setzt solverMode=tool-loop voraus/,
  );
});

test("agentFinishGuard=on is additive and requires tool-loop with agentCheckBudget=rounds", () => {
  const base = task();
  const toolLoop = (extra: Record<string, unknown>) =>
    parseMigrationTask({
      ...base,
      response: { ...(base.response as object), solverMode: "tool-loop", ...extra },
      prompt: { system: "System", initial: "Initial" },
    });
  const rounds = { agentCheckBudget: "rounds", agentMaxTurns: 40 };
  assert.equal("agentFinishGuard" in toolLoop(rounds).response, false);
  assert.equal(
    "agentFinishGuard" in toolLoop({ ...rounds, agentFinishGuard: "off" }).response,
    false,
  );
  assert.equal(toolLoop({ ...rounds, agentFinishGuard: "on" }).response.agentFinishGuard, "on");
  assert.throws(
    () => toolLoop({ agentFinishGuard: "on" }),
    /agentFinishGuard=on setzt solverMode=tool-loop und agentCheckBudget=rounds voraus/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...base,
        response: { ...(base.response as object), agentFinishGuard: "on" },
      }),
    /agentFinishGuard=on setzt solverMode=tool-loop und agentCheckBudget=rounds voraus/,
  );
  assert.throws(
    () => toolLoop({ ...rounds, agentFinishGuard: "an" }),
    /agentFinishGuard ist ungültig/,
  );
});

test("agentFinishTool=off is additive and requires tool-loop with agentCheckBudget=rounds and no finish guard", () => {
  const base = task();
  const toolLoop = (extra: Record<string, unknown>) =>
    parseMigrationTask({
      ...base,
      response: { ...(base.response as object), solverMode: "tool-loop", ...extra },
      prompt: { system: "System", initial: "Initial" },
    });
  const rounds = { agentCheckBudget: "rounds", agentMaxTurns: 40 };
  assert.equal("agentFinishTool" in toolLoop(rounds).response, false);
  assert.equal("agentFinishTool" in toolLoop({ ...rounds, agentFinishTool: "on" }).response, false);
  assert.equal(toolLoop({ ...rounds, agentFinishTool: "off" }).response.agentFinishTool, "off");
  assert.throws(
    () => toolLoop({ agentFinishTool: "off" }),
    /agentFinishTool=off setzt solverMode=tool-loop und agentCheckBudget=rounds voraus/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...base,
        response: { ...(base.response as object), agentFinishTool: "off" },
      }),
    /agentFinishTool=off setzt solverMode=tool-loop und agentCheckBudget=rounds voraus/,
  );
  assert.throws(
    () => toolLoop({ ...rounds, agentFinishGuard: "on", agentFinishTool: "off" }),
    /agentFinishTool=off ist nicht zusammen mit agentFinishGuard=on zulässig/,
  );
  assert.throws(
    () => toolLoop({ ...rounds, agentFinishTool: "aus" }),
    /agentFinishTool ist ungültig/,
  );
});

test("agentTestBudget=states and agentMissingOutputHint=always are additive and require tool-loop", () => {
  const base = task();
  const toolLoop = (extra: Record<string, unknown>) =>
    parseMigrationTask({
      ...base,
      response: { ...(base.response as object), solverMode: "tool-loop", ...extra },
      prompt: { system: "System", initial: "Initial" },
    });
  const rounds = { agentCheckBudget: "rounds", agentMaxTurns: 40 };
  const defaults = toolLoop({
    ...rounds,
    agentTestBudget: "runs",
    agentMissingOutputHint: "green",
  }).response;
  assert.equal("agentTestBudget" in defaults, false);
  assert.equal("agentMissingOutputHint" in defaults, false);
  assert.deepEqual(defaults, toolLoop(rounds).response);
  assert.equal(
    toolLoop({ ...rounds, agentTestBudget: "states" }).response.agentTestBudget,
    "states",
  );
  assert.equal(
    toolLoop({ agentMissingOutputHint: "always" }).response.agentMissingOutputHint,
    "always",
  );
  assert.throws(
    () => toolLoop({ agentTestBudget: "states" }),
    /agentTestBudget=states setzt solverMode=tool-loop und agentCheckBudget=rounds voraus/,
  );
  assert.throws(
    () =>
      parseMigrationTask({
        ...base,
        response: { ...(base.response as object), agentMissingOutputHint: "always" },
      }),
    /agentMissingOutputHint=always setzt solverMode=tool-loop voraus/,
  );
  assert.throws(
    () => toolLoop({ ...rounds, agentTestBudget: "aus" }),
    /agentTestBudget ist ungültig/,
  );
  assert.throws(
    () => toolLoop({ agentMissingOutputHint: "immer" }),
    /agentMissingOutputHint ist ungültig/,
  );
});
