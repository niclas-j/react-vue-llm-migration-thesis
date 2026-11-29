import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  experimentIdentity,
  loadExperimentConfigFile,
  loadMigrationPromptProfile,
} from "../../experiment-core/src/experiment-config.js";
import { parseMigrationTask, sha256 } from "../../experiment-core/src/index.js";
import { writeFrameworkSeal } from "../../commands/fixtures/framework-seal.js";
import { agentEnvironmentBlock } from "./migration-task-runner.js";
import { compileFrameworkTask, sharedResponseFactors } from "./task-compilers.js";

/** Goldwerte vom Stand vor dem Agentenmodus (origin/main e251dc44): Ein bestehendes
 *  Einzelschuss-Experiment muss Identität und kompilierte task.json bytegleich behalten. */
const EXPERIMENT = "framework130x2v43s65x2-gpt61sol-edits-onfail-01";
const GOLD = {
  configSha256: "f58555d54ca06796704ed73a1288c6f3c539ececb184bb5e626df9ee225b2902",
  identity: "d5eba3b17205c4199c5b5482693aa7d1719f118500579456eeb22e0a364e761f",
  tasks: {
    "react->vue": "ab6e4499e9771890219cb1fa042bbe5c3b5edc85d35cc6d4182d38daeed79d2a",
    "vue->react": "91cc47a968b4280ff91788d4aac680985f9771b686062b38b25460b3ddd5d469",
  } as Record<string, string>,
};

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("bestehendes Einzelschuss-Experiment bleibt gegenüber dem Stand vor tool-loop bytegleich", () => {
  const configPath = path.resolve(
    import.meta.dirname,
    "../../experiments",
    EXPERIMENT,
    "experiment.json",
  );
  const profile = loadExperimentConfigFile(configPath);
  const observed: Record<string, unknown> = {
    configSha256: profile.configSha256,
    identity: sha256(JSON.stringify(experimentIdentity(profile))),
    tasks: {} as Record<string, string>,
  };
  for (const direction of ["react->vue", "vue->react"] as const) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "single-shot-gold-"));
    roots.push(root);
    const seal = writeFrameworkSeal({
      sealedRoot: path.join(root, "sealed"),
      sealId: `acme__card__${direction === "react->vue" ? "react-to-vue" : "vue-to-react"}`,
      direction,
      repository: "acme__card",
    });
    const bundleRoot = path.join(root, "bundle");
    const strategy = profile as unknown as Parameters<typeof sharedResponseFactors>[0];
    const task = compileFrameworkTask({
      sealedDir: seal.sealedDir,
      bundleRoot,
      promptTemplate: profile.promptProfile as never,
      migrationStrategy: profile.migrationStrategy,
      stagedMaxStages: profile.stagedMaxStages,
      importExtensionRewrite: profile.importExtensionRewrite,
      ...sharedResponseFactors(strategy),
      jsxExtensionRename: profile.jsxExtensionRename,
      helperFiles: profile.helperFiles,
      repairResponseFormat: profile.repairResponseFormat,
      preAnalysis: profile.preAnalysis,
      preAnalysisTestVisibility: profile.preAnalysisTestVisibility,
      testVisibility: profile.testVisibility,
      solverMode: profile.solverMode,
      agentToolOutputMaxChars: profile.agentToolOutputMaxChars,
    } as Parameters<typeof compileFrameworkTask>[0]);
    const bytes = fs
      .readFileSync(path.join(bundleRoot, task.taskPath), "utf8")
      .replaceAll(root, "<root>");
    (observed.tasks as Record<string, string>)[direction] = sha256(bytes);
  }
  expect(observed).toEqual(GOLD);
});

/** Goldwerte vom Stand vor harness.agentCheckBudget (origin/main 750d2327): das Agentenexperiment
 *  im Default `turns` behält Identität, task.json und Umgebungsblock bytegleich. */
const AGENT_EXPERIMENT = "framework130x2v44s65x2-gpt61sol-agent-01";
const AGENT_GOLD = {
  configSha256: "8986e1fbb9bd16d8078f8a8b583eaf10dc45fcb71ded7ab57660439ca261efce",
  identity: "942b75f8b0afc54f9ff57b339352f01ae4b04e6f129df845420c7a4cb178de77",
  tasks: {
    "react->vue": "f1fe64d66841c921a4a56a14c53e4f8b243f7e127fa658d4cbb457b7543daf72",
    "vue->react": "e3e3713fa1afeb30818c7d84f28c231371357e8af0ed427a9b92ae3a17e87553",
  } as Record<string, string>,
  environmentBlocks: {
    "react->vue": "9cc512b81ad536a46348bf5dc1eb279c81233bb2d412bdcf7b02e599d7eea9d5",
    "vue->react": "1302848cf711de2cd8dac91136e504a4eceaf8ef6b528b4982411054d75f2afd",
  } as Record<string, string>,
};

test("Agentenexperiment im Default agentCheckBudget=turns bleibt bytegleich", () => {
  const configPath = path.resolve(
    import.meta.dirname,
    "../../experiments",
    AGENT_EXPERIMENT,
    "experiment.json",
  );
  const profile = loadExperimentConfigFile(configPath);
  const observed = {
    configSha256: profile.configSha256,
    identity: sha256(JSON.stringify(experimentIdentity(profile))),
    tasks: {} as Record<string, string>,
    environmentBlocks: {} as Record<string, string>,
  };
  for (const direction of ["react->vue", "vue->react"] as const) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-gold-"));
    roots.push(root);
    const seal = writeFrameworkSeal({
      sealedRoot: path.join(root, "sealed"),
      sealId: `acme__card__${direction === "react->vue" ? "react-to-vue" : "vue-to-react"}`,
      direction,
      repository: "acme__card",
    });
    const bundleRoot = path.join(root, "bundle");
    const strategy = profile as unknown as Parameters<typeof sharedResponseFactors>[0];
    const task = compileFrameworkTask({
      sealedDir: seal.sealedDir,
      bundleRoot,
      promptTemplate: profile.promptProfile as never,
      migrationStrategy: profile.migrationStrategy,
      stagedMaxStages: profile.stagedMaxStages,
      importExtensionRewrite: profile.importExtensionRewrite,
      ...sharedResponseFactors(strategy),
      jsxExtensionRename: profile.jsxExtensionRename,
      helperFiles: profile.helperFiles,
      repairResponseFormat: profile.repairResponseFormat,
      preAnalysis: profile.preAnalysis,
      preAnalysisTestVisibility: profile.preAnalysisTestVisibility,
      testVisibility: profile.testVisibility,
      solverMode: profile.solverMode,
      agentToolOutputMaxChars: profile.agentToolOutputMaxChars,
      agentCheckBudget: profile.agentCheckBudget,
      agentMaxTurns: profile.agentMaxTurns,
    } as Parameters<typeof compileFrameworkTask>[0]);
    const bytes = fs
      .readFileSync(path.join(bundleRoot, task.taskPath), "utf8")
      .replaceAll(root, "<root>");
    observed.tasks[direction] = sha256(bytes);
    observed.environmentBlocks[direction] = sha256(
      agentEnvironmentBlock(
        parseMigrationTask(JSON.parse(bytes)),
        profile.tuning.budgetN,
        profile.tuning.budgetM,
      ),
    );
  }
  expect(observed).toEqual(AGENT_GOLD);
});

test("agentFinishGuard: off leaves task and environment block unchanged, on adds field and one sentence", () => {
  const profile = loadExperimentConfigFile(
    path.resolve(import.meta.dirname, "../../experiments", AGENT_EXPERIMENT, "experiment.json"),
  );
  const compile = (agentFinishGuard?: "off" | "on") => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-finish-guard-"));
    roots.push(root);
    const seal = writeFrameworkSeal({
      sealedRoot: path.join(root, "sealed"),
      sealId: "acme__card__react-to-vue",
      direction: "react->vue",
      repository: "acme__card",
    });
    const bundleRoot = path.join(root, "bundle");
    const strategy = profile as unknown as Parameters<typeof sharedResponseFactors>[0];
    const task = compileFrameworkTask({
      sealedDir: seal.sealedDir,
      bundleRoot,
      promptTemplate: profile.promptProfile as never,
      migrationStrategy: profile.migrationStrategy,
      stagedMaxStages: profile.stagedMaxStages,
      importExtensionRewrite: profile.importExtensionRewrite,
      ...sharedResponseFactors(strategy),
      jsxExtensionRename: profile.jsxExtensionRename,
      helperFiles: profile.helperFiles,
      repairResponseFormat: profile.repairResponseFormat,
      preAnalysis: profile.preAnalysis,
      preAnalysisTestVisibility: profile.preAnalysisTestVisibility,
      testVisibility: profile.testVisibility,
      solverMode: profile.solverMode,
      agentToolOutputMaxChars: profile.agentToolOutputMaxChars,
      agentCheckBudget: "rounds",
      agentMaxTurns: 50,
      ...(agentFinishGuard === undefined ? {} : { agentFinishGuard }),
    } as Parameters<typeof compileFrameworkTask>[0]);
    const bytes = fs
      .readFileSync(path.join(bundleRoot, task.taskPath), "utf8")
      .replaceAll(root, "<root>");
    const parsed = parseMigrationTask(JSON.parse(bytes));
    return { bytes, parsed, block: agentEnvironmentBlock(parsed, 12, 6) };
  };
  const absent = compile();
  const off = compile("off");
  const on = compile("on");
  expect(off.bytes).toBe(absent.bytes);
  expect(off.block).toBe(absent.block);
  expect("agentFinishGuard" in absent.parsed.response).toBe(false);
  expect(on.parsed.response.agentFinishGuard).toBe("on");
  expect(JSON.parse(on.bytes).response).toEqual({
    ...JSON.parse(absent.bytes).response,
    agentFinishGuard: "on",
  });
  const sentence =
    " Der Lauf endet von selbst, sobald Typecheck und alle Bewertungstests auf demselben Stand grün sind; finish wird vorher nur angenommen, wenn keine Prüfrunde oder kein Testlauf mehr übrig ist.";
  expect(on.block).toBe(
    absent.block.replace("dann rufe finish auf.\n", `dann rufe finish auf.${sentence}\n`),
  );
  expect(on.block).not.toBe(absent.block);
});

test("agentFinishTool: on leaves task and environment block unchanged, off adds the field and needs a profile without finish", () => {
  const profile = loadExperimentConfigFile(
    path.resolve(import.meta.dirname, "../../experiments", AGENT_EXPERIMENT, "experiment.json"),
  );
  const v3 = loadMigrationPromptProfile(
    path.resolve(
      import.meta.dirname,
      "../../harness/migration/prompts/framework-agent-tool-loop-v3.json",
    ),
  );
  const compile = (
    agentFinishTool?: "on" | "off",
    promptTemplate: unknown = profile.promptProfile,
  ) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-finish-tool-"));
    roots.push(root);
    const seal = writeFrameworkSeal({
      sealedRoot: path.join(root, "sealed"),
      sealId: "acme__card__react-to-vue",
      direction: "react->vue",
      repository: "acme__card",
    });
    const bundleRoot = path.join(root, "bundle");
    const strategy = profile as unknown as Parameters<typeof sharedResponseFactors>[0];
    const task = compileFrameworkTask({
      sealedDir: seal.sealedDir,
      bundleRoot,
      promptTemplate: promptTemplate as never,
      migrationStrategy: profile.migrationStrategy,
      stagedMaxStages: profile.stagedMaxStages,
      importExtensionRewrite: profile.importExtensionRewrite,
      ...sharedResponseFactors(strategy),
      jsxExtensionRename: profile.jsxExtensionRename,
      helperFiles: profile.helperFiles,
      repairResponseFormat: profile.repairResponseFormat,
      preAnalysis: profile.preAnalysis,
      preAnalysisTestVisibility: profile.preAnalysisTestVisibility,
      testVisibility: profile.testVisibility,
      solverMode: profile.solverMode,
      agentToolOutputMaxChars: profile.agentToolOutputMaxChars,
      agentCheckBudget: "rounds",
      agentMaxTurns: 50,
      ...(agentFinishTool === undefined ? {} : { agentFinishTool }),
    } as Parameters<typeof compileFrameworkTask>[0]);
    const bytes = fs
      .readFileSync(path.join(bundleRoot, task.taskPath), "utf8")
      .replaceAll(root, "<root>");
    const parsed = parseMigrationTask(JSON.parse(bytes));
    return { bytes, parsed, block: agentEnvironmentBlock(parsed, 12, 6) };
  };
  const absent = compile();
  const on = compile("on");
  expect(on.bytes).toBe(absent.bytes);
  expect(on.block).toBe(absent.block);
  expect("agentFinishTool" in absent.parsed.response).toBe(false);

  expect(() => compile("off")).toThrow(
    /agentFinishTool=off needs a prompt profile without the word finish \(field system\); use framework-agent-tool-loop-v3/,
  );
  const off = compile("off", v3);
  expect(JSON.parse(off.bytes).response).toEqual({
    ...JSON.parse(absent.bytes).response,
    agentFinishTool: "off",
  });
  expect(off.parsed.prompt.system).not.toMatch(/\bfinish\b/);
  expect(off.parsed.prompt.initial).not.toMatch(/\bfinish\b/);
  expect(off.block).not.toMatch(/finish/);
  expect(off.block).toBe(
    absent.block
      .replace("run_typecheck, run_tests, finish.", "run_typecheck, run_tests.")
      .replace(
        "Nach der letzten Prüfrunde sind keine Änderungen mehr möglich; den aktuellen Stand kannst du weiter prüfen, dann rufe finish auf.",
        "Der Lauf endet von selbst, sobald Typecheck und alle Bewertungstests auf demselben Stand grün sind, oder wenn die Prüfrunden oder die Testläufe verbraucht sind.",
      )
      .replace(
        "Nach finish (oder wenn das Budget verbraucht ist) bewertet der Harness den Arbeitsbaum mit dem Typecheck und allen Bewertungstests.",
        "Am Ende bewertet der Harness den Arbeitsbaum mit dem Typecheck und allen Bewertungstests.",
      ),
  );

  const testStates = (variant: typeof absent) =>
    agentEnvironmentBlock(
      { ...variant.parsed, response: { ...variant.parsed.response, agentTestBudget: "states" } },
      12,
      6,
    );
  const statesBudget = (block: string) =>
    block
      .replace(
        "höchstens 12 Prüfrunden, 6 Testläufe (run_tests) und 50 Modell-Turns.",
        "höchstens 12 Prüfrunden und 50 Modell-Turns.",
      )
      .replace(
        "run_tests verbraucht zusätzlich je Aufruf einen Testlauf.",
        "run_tests ohne Filter wiederholt auf einem unveränderten Stand das letzte Ergebnis, ohne erneut zu laufen. Zusätzlich stehen 6 gefilterte Testläufe (run_tests mit filter) zur Verfügung; danach bleiben ungefilterte Testläufe möglich.",
      );
  expect(testStates(absent)).toBe(statesBudget(absent.block));
  expect(testStates(absent)).not.toBe(absent.block);
  expect(testStates(off)).toBe(
    statesBudget(off.block).replace(
      "oder wenn die Prüfrunden oder die Testläufe verbraucht sind.",
      "oder wenn die Prüfrunden verbraucht sind.",
    ),
  );
  expect(testStates(off)).toMatch(/oder wenn die Prüfrunden verbraucht sind\./);
});
