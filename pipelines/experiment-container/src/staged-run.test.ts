import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { MIGRATION_PLAN_SCHEMA, vllmStartupFailures } from "../../experiment-core/src/index.js";
import { startMockVllmManager } from "./mock-vllm-manager.js";
import { STAGED_CONVERSATION_TRANSCRIPT_SCHEMA } from "./migration-task-runner.js";
import { executeMigrationRun } from "./run-support.js";
import { compileFrameworkTask } from "./task-compilers.js";

const roots: string[] = [];
/** A run sets `process.env.TMPDIR` to a directory below its work root for the whole process. */
const TEMPORARY_BASE = os.tmpdir();

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vllmStartupFailures.reset();
});

function temporary(name: string): string {
  const root = fs.mkdtempSync(path.join(TEMPORARY_BASE, `${name}-`));
  roots.push(root);
  return root;
}

function write(root: string, relative: string, content: string, mode?: number): string {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, mode === undefined ? {} : { mode });
  return target;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const PROFILE = JSON.parse(
  fs.readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../harness/migration/prompts/framework-baseline-vis-retry-repair-edits-gespraech-v2-gestuft.json",
    ),
    "utf8",
  ),
) as Record<string, string>;
const { stagedInitial: STAGED_INITIAL, ...PROMPT_TEMPLATE } = PROFILE;
const ADVISOR_PROFILE = JSON.parse(
  fs.readFileSync(
    path.resolve(
      import.meta.dirname,
      "../../harness/migration/prompts/framework-baseline-vis-retry-repair-edits-gespraech-v2-advisor.json",
    ),
    "utf8",
  ),
) as Record<string, string>;
const ADVISOR_MODEL = "mock/Advisor-Test";

const SOURCES = {
  base: 'import { ref } from "vue";\nexport const base = () => ref("BASE_SOURCE");\n',
  mid: 'import { computed } from "vue";\nimport { base } from "./base";\nexport const mid = () => computed(() => [base(), "MID_SOURCE"]);\n',
  other: 'import { ref } from "vue";\nexport const other = () => ref("OTHER_SOURCE");\n',
  entry:
    'import { ref } from "vue";\nimport { mid } from "./mid";\nimport { other } from "./other";\n' +
    'export const useCounter = () => ref([mid(), other(), "ENTRY_SOURCE"]);\n',
};
const BASE_TEST =
  'import { base } from "../../src/base";\nexport const baseContract = [base, "BASE_TEST"];\n';
const ENTRY_TEST =
  'import { useCounter } from "../../src/useCounter";\nexport const entryContract = [useCounter, "ENTRY_TEST"];\n';

/** Prints tsc-style diagnostics from markers in the working tree, like a typecheck would. */
const FAKE_TYPECHECK = `const fs = require("node:fs");
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const lines = [];
if (read("src/base.ts").includes("BASE_BROKEN")) {
  lines.push("src/base.ts(1,1): error TS2322: base is broken.");
}
if (read("src/mid.ts").includes("NEEDS_WIDE_BASE") && !read("src/base.ts").includes("WIDE_BASE")) {
  lines.push("src/mid.ts(2,1): error TS2345: mid needs the wide base.");
}
if (!read("src/useCounter.ts").includes("ENTRY_TARGET")) {
  lines.push("tests/unit/useCounter.spec.tsx(1,28): error TS2305: Module has no exported member 'useCounter'.");
}
if (lines.length) console.log(lines.join("\\n"));
process.exit(lines.length ? 1 : 0);
`;

const FAKE_VITEST = `#!/usr/bin/env node
const fs = require("node:fs");
const report = process.argv.find((arg) => arg.startsWith("--outputFile=")).slice("--outputFile=".length);
const pass = fs.readFileSync("src/useCounter.ts", "utf8").includes("ENTRY_PASS");
fs.appendFileSync("vitest-calls.log", "run\\n");
fs.writeFileSync(
  report,
  JSON.stringify({
    numTotalTests: 1,
    numPassedTests: pass ? 1 : 0,
    numFailedTests: pass ? 0 : 1,
    success: pass,
    testResults: [
      {
        name: "tests/unit/useCounter.spec.tsx",
        status: pass ? "passed" : "failed",
        assertionResults: [
          {
            fullName: "entry passes",
            title: "entry passes",
            status: pass ? "passed" : "failed",
            failureMessages: pass ? [] : ["expected ENTRY_PASS"],
          },
        ],
      },
    ],
  }),
);
process.exit(pass ? 0 : 1);
`;

function seal(options: { chain: boolean }): string {
  const root = temporary("staged-seal");
  write(
    root,
    "meta.json",
    `${JSON.stringify({
      artifactId: "acme__counter__useCounter",
      sourceFramework: "vue",
      targetFramework: "react",
      direction: "vue-to-react",
      stufe: "S1",
      aliases: [{ prefix: "@/", target: "src" }],
      provenance: { repo: "acme/counter", repoCommit: "a".repeat(40) },
      features: {},
    })}\n`,
  );
  write(root, "entry.json", '{"file":"src/useCounter.ts","symbol":"useCounter"}\n');
  if (options.chain) {
    write(root, "closure/src/base.ts", SOURCES.base);
    write(root, "closure/src/mid.ts", SOURCES.mid);
    write(root, "closure/src/other.ts", SOURCES.other);
    write(root, "closure/src/useCounter.ts", SOURCES.entry);
  } else {
    write(
      root,
      "closure/src/useCounter.ts",
      'import { ref } from "vue";\nexport const useCounter = () => ref("ENTRY_SOURCE");\n',
    );
  }
  write(root, "tests/tests/unit/useCounter.spec.ts", ENTRY_TEST);
  write(
    root,
    "target_scaffold/package.json",
    '{"scripts":{"typecheck":"node typecheck.cjs","test":"vitest run"},"dependencies":{},"devDependencies":{}}\n',
  );
  write(root, "target_scaffold/typecheck.cjs", FAKE_TYPECHECK);
  write(
    root,
    "target_scaffold/package-lock.json",
    '{"name":"fixture","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture"}}}\n',
  );
  const frozen: Record<string, string> = {};
  write(root, "target_scaffold/tests/unit/useCounter.spec.tsx", ENTRY_TEST);
  frozen["tests/unit/useCounter.spec.tsx"] = sha256(ENTRY_TEST);
  if (options.chain) {
    write(root, "tests/tests/unit/base.spec.ts", BASE_TEST);
    write(root, "target_scaffold/tests/unit/base.spec.tsx", BASE_TEST);
    frozen["tests/unit/base.spec.tsx"] = sha256(BASE_TEST);
  }
  write(
    root,
    "freeze.json",
    `${JSON.stringify({
      sealId: "acme__counter__useCounter__vue-to-react",
      sealedAt: "2026-07-29T12:00:00.000Z",
      testsFrozenHashes: frozen,
      gateResults: { c2: { ok: true }, c3: { ok: true } },
    })}\n`,
  );
  return root;
}

const file = (rel: string, ...markers: string[]) =>
  `// === FILE: ${rel} ===\nexport const marker = ${JSON.stringify(markers)};\n`;
const edit = (rel: string, search: string, replace: string) =>
  `// === EDIT: ${rel} ===\n<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE\n`;

type Message = { role: string; content: string };

async function run(options: {
  answers: string[];
  strategy: "staged" | "single-pass";
  chain?: boolean;
  budgetN?: number;
  advisor?: { trigger?: number; carryTemplates?: boolean; finishReasons?: Array<string | null> };
}) {
  const bundle = temporary("staged-bundle");
  const output = temporary("staged-result");
  const work = temporary("staged-work");
  const dependencies = temporary("staged-dependencies");
  const compiled = compileFrameworkTask({
    sealedDir: seal({ chain: options.chain ?? true }),
    bundleRoot: bundle,
    promptTemplate: (options.advisor ? ADVISOR_PROFILE : PROMPT_TEMPLATE) as never,
    repairResponseFormat: "search-replace",
    repairContext: "conversation",
    editErrorFeedback: "detailed",
    installedPackages: "prompt",
    typecheckScope: "solution-linked",
    workspaceFidelity: "on",
    testVisibility: "always",
    ...(options.strategy === "staged"
      ? { migrationStrategy: "staged", stagedMaxStages: 4, stagedInitialTemplate: STAGED_INITIAL }
      : {}),
    ...(options.advisor && !options.advisor.carryTemplates
      ? {
          advisorModel: ADVISOR_MODEL,
          ...(options.advisor.trigger === undefined
            ? {}
            : { advisorTrigger: options.advisor.trigger }),
        }
      : {}),
  });
  const task = JSON.parse(fs.readFileSync(path.join(bundle, compiled.taskPath), "utf8"));
  write(
    dependencies,
    path.join(task.workspace.dependencyKey, "tree", "node_modules", ".bin", "vitest"),
    FAKE_VITEST,
    0o755,
  );
  write(
    bundle,
    "migration-plan.json",
    `${JSON.stringify({
      schemaVersion: MIGRATION_PLAN_SCHEMA,
      matrixId: "staged-test",
      createdAt: "2026-07-29T12:00:00.000Z",
      execution: { repetitions: 1, concurrency: 1, ordering: "task-major-rotating", seed: "test" },
      tasks: [{ taskPath: compiled.taskPath }],
      cells: [
        {
          id: "default",
          experimentId: "staged-test",
          title: "Test",
          description: "Staged migration run",
          tags: [],
          promptPrefix: null,
          configuration: {
            provider: "openai-compatible",
            model: "mock/Qwen-Test",
            temperature: 0,
            maxOutputTokens: 100,
            thinking: "disabled",
            reasoningEffort: "high",
            budgetN: options.budgetN ?? 6,
            budgetM: 3,
            requestTimeoutMs: 1000,
            llmMaxAttempts: 1,
            llmBackoffBaseMs: 0,
            testVisibility: "always",
          },
        },
      ],
      provenance: { datasetId: "dataset-test-v1", corpusSha256: "c".repeat(64) },
    })}\n`,
  );
  const manager = await startMockVllmManager({
    chatContents: options.answers,
    models: ["mock/Qwen-Test", ADVISOR_MODEL],
    ...(options.advisor?.finishReasons ? { chatFinishReasons: options.advisor.finishReasons } : {}),
  });
  try {
    await executeMigrationRun({
      bundleRoot: bundle,
      planPath: "migration-plan.json",
      outputRoot: output,
      workRoot: work,
      mode: "run",
      env: {
        HARNESS_GIT_SHA: "e".repeat(40),
        MIGRATION_DEPENDENCY_ROOT: dependencies,
        OPENAI_BASE_URL: `${manager.url}/v1`,
        OPENAI_API_KEY: manager.token,
      },
      lease: null,
    });
    const runDir = path.join(output, "runs", "staged-test", "r1", task.taskId);
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "run-result.json"), "utf8"));
    const requests = manager.chatRequests.map((request) => ({
      model: (request as any).model as string,
      messages: (request as any).messages as Message[],
      cacheKey: (request as any).prompt_cache_key as string | undefined,
    }));
    return { task, result, requests, runDir };
  } finally {
    await manager.close();
  }
}

const CLEAN_ANSWERS = [
  file("src/base.ts", "BASE_TARGET") + file("src/other.ts", "OTHER_TARGET"),
  file("src/mid.ts", "MID_TARGET"),
  file("src/useCounter.ts", "ENTRY_TARGET", "ENTRY_PASS"),
];
const EDIT_FORMAT = PROFILE.conversationEditFormat;
const occurrences = (text: string, part: string) => text.split(part).length - 1;
const stageSummary = (result: any, field: string) =>
  result.staging.stages.map((stage: Record<string, unknown>) => stage[field]);

test("three clean stages: one conversation each, context by import relation, tests after the last", async () => {
  const { task, result, requests, runDir } = await run({
    strategy: "staged",
    answers: CLEAN_ANSWERS,
  });

  assert.equal(result.outcome.pass, true);
  assert.deepEqual(result.budget, { usedN: 3, usedM: 1, nSaturated: false, mSaturated: false });
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.deepEqual(
      request.messages.map((message) => message.role),
      ["system", "user"],
    );
  }
  assert.equal(new Set(requests.map((request) => request.cacheKey)).size, 3);
  const [first, second, third] = requests.map((request) => request.messages[1].content);

  for (const shown of ["BASE_SOURCE", "OTHER_SOURCE", "MID_SOURCE", "ENTRY_SOURCE", "BASE_TEST"]) {
    assert.ok(first.includes(shown), shown);
  }
  assert.equal(first.includes("ENTRY_TEST"), false);
  assert.ok(first.includes("Du bearbeitest Stufe 1 von 3."));
  assert.ok(first.includes("Stufe 2: src/mid.ts"));

  for (const shown of ["BASE_TARGET", "MID_SOURCE", "ENTRY_SOURCE"]) {
    assert.ok(second.includes(shown), shown);
  }
  for (const hidden of ["BASE_SOURCE", "OTHER_SOURCE", "OTHER_TARGET", "BASE_TEST", "ENTRY_TEST"]) {
    assert.equal(second.includes(hidden), false, hidden);
  }

  for (const shown of [
    "BASE_TARGET",
    "MID_TARGET",
    "OTHER_TARGET",
    "ENTRY_SOURCE",
    "BASE_TEST",
    "ENTRY_TEST",
  ]) {
    assert.ok(third.includes(shown), shown);
  }
  for (const hidden of ["BASE_SOURCE", "MID_SOURCE", "OTHER_SOURCE"]) {
    assert.equal(third.includes(hidden), false, hidden);
  }

  assert.deepEqual(
    result.rounds.map((round: any) => [round.round, round.stage, round.stageAdvance ?? false]),
    [
      [1, 1, true],
      [2, 2, true],
      [3, 3, false],
    ],
  );
  assert.deepEqual(result.staging.strategy, "staged");
  assert.equal(result.staging.maxStages, 4);
  assert.deepEqual(stageSummary(result, "files"), [
    ["src/base.ts", "src/other.ts"],
    ["src/mid.ts"],
    ["src/useCounter.ts"],
  ]);
  assert.deepEqual(stageSummary(result, "firstRound"), [1, 2, 3]);
  assert.deepEqual(stageSummary(result, "lastRound"), [1, 2, 3]);
  assert.deepEqual(stageSummary(result, "llmCalls"), [1, 1, 1]);
  assert.deepEqual(stageSummary(result, "staticClean"), [true, true, true]);
  assert.deepEqual(stageSummary(result, "revisedEarlierFiles"), [[], [], []]);
  assert.deepEqual(stageSummary(result, "shownMigratedFiles"), [
    [],
    ["src/base.ts"],
    ["src/base.ts", "src/mid.ts", "src/other.ts"],
  ]);
  assert.deepEqual(stageSummary(result, "shownUserFiles"), [
    ["src/mid.ts", "src/useCounter.ts"],
    ["src/useCounter.ts"],
    [],
  ]);
  assert.deepEqual(stageSummary(result, "shownTestFiles"), [
    ["tests/unit/base.spec.tsx"],
    [],
    task.tests.files,
  ]);
  assert.deepEqual(
    stageSummary(result, "inputChars"),
    requests.map(
      (request) => request.messages[0].content.length + request.messages[1].content.length,
    ),
  );

  const transcript = JSON.parse(
    fs.readFileSync(path.join(runDir, "artifacts", "conversation-transcript.json"), "utf8"),
  );
  assert.equal(transcript.schemaVersion, STAGED_CONVERSATION_TRANSCRIPT_SCHEMA);
  assert.deepEqual(
    transcript.stages.map((stage: any) => [
      stage.index,
      stage.messages.map((message: Message) => message.role),
    ]),
    [1, 2, 3].map((index) => [index, ["system", "user", "assistant"]]),
  );
  for (const round of [1, 2, 3]) {
    assert.equal(
      fs.readFileSync(path.join(runDir, "artifacts", "rounds", `${round}`, "response.txt"), "utf8"),
      CLEAN_ANSWERS[round - 1],
    );
  }
  // The test file imports the entry, which no earlier stage delivers: its diagnostic is logged
  // and does not hold the stage back.
  assert.ok(
    fs
      .readFileSync(path.join(runDir, "run-log.txt"), "utf8")
      .includes(
        "Stufe 1/3 · typecheck: 0 diagnostic(s) in delivered files, 1 elsewhere ignored (tests/unit/useCounter.spec.tsx)",
      ),
  );
});

test("a stage repairs a shown dependency, a migrated file it was not shown stays closed", async () => {
  const { result, requests, runDir } = await run({
    strategy: "staged",
    budgetN: 10,
    answers: [
      file("src/base.ts", "BASE_TARGET", "BASE_BROKEN") + file("src/other.ts", "OTHER_TARGET"),
      edit("src/other.ts", '"OTHER_TARGET"', '"OTHER_TARGET","OTHER_TOUCHED"'),
      edit("src/base.ts", '"BASE_BROKEN"', '"BASE_FIXED"'),
      file("src/mid.ts", "MID_TARGET", "NEEDS_WIDE_BASE"),
      edit("src/other.ts", '"OTHER_TOUCHED"', '"OTHER_CHANGED"'),
      edit("src/base.ts", '"BASE_FIXED"', '"WIDE_BASE"'),
      file("src/useCounter.ts", "ENTRY_TARGET", "ENTRY_PASS"),
    ],
  });

  assert.equal(result.outcome.pass, true);
  assert.deepEqual(
    result.rounds.map((round: any) => [round.stage, round.errorKind ?? null]),
    [
      [1, "typecheck-failed"],
      [1, "typecheck-failed"],
      [1, null],
      [2, "typecheck-failed"],
      [2, "missing-output"],
      [2, null],
      [3, null],
    ],
  );
  assert.deepEqual(stageSummary(result, "firstRound"), [1, 4, 7]);
  assert.deepEqual(stageSummary(result, "lastRound"), [3, 6, 7]);
  assert.deepEqual(stageSummary(result, "llmCalls"), [3, 3, 1]);
  assert.deepEqual(stageSummary(result, "revisedEarlierFiles"), [[], ["src/base.ts"], []]);

  // Every stage opens a conversation of its own: the requests grow within a stage only.
  assert.deepEqual(
    requests.map((request) => request.messages.length),
    [2, 4, 6, 2, 4, 6, 2],
  );
  assert.deepEqual(
    requests.map((request) => request.cacheKey),
    [0, 0, 0, 3, 3, 3, 6].map((index) => requests[index].cacheKey),
  );
  const conversation = (request: (typeof requests)[number]) =>
    request.messages.map((message) => message.content).join("\n");
  assert.equal(occurrences(conversation(requests[2]), EDIT_FORMAT), 1);
  assert.ok(requests[1].messages[3].content.startsWith(EDIT_FORMAT));
  assert.equal(occurrences(conversation(requests[5]), EDIT_FORMAT), 1);
  assert.ok(requests[4].messages[3].content.startsWith(EDIT_FORMAT));
  assert.equal(conversation(requests[5]).includes("base is broken"), false);

  const staticFeedback = requests[4].messages[3].content;
  assert.ok(staticFeedback.includes("src/mid.ts(2,1): error TS2345: mid needs the wide base."));
  const rejected = requests[5].messages[5].content;
  assert.ok(rejected.includes("Unerwartet: src/other.ts"));
  assert.ok(rejected.includes("nicht unter den erlaubten Zieldateien"));
  assert.deepEqual(result.rounds[4].details.unexpectedFiles, ["src/other.ts"]);
  const code = (rel: string) =>
    fs.readFileSync(path.join(runDir, "artifacts", "code", "result", rel), "utf8");
  assert.ok(code("src/other.ts").includes("OTHER_TOUCHED"));
  assert.ok(code("src/base.ts").includes("WIDE_BASE"));
  assert.deepEqual(
    result.repairConversation.feedbacks.map((feedback: any) => [
      feedback.afterRound,
      feedback.stage,
      feedback.editFormat ?? false,
    ]),
    [
      [1, 1, true],
      [2, 1, false],
      [4, 2, true],
      [5, 2, false],
    ],
  );
});

test("a missing stage file is a missing output of that stage", async () => {
  const { result, requests } = await run({
    strategy: "staged",
    answers: [file("src/base.ts", "BASE_TARGET"), ...CLEAN_ANSWERS],
  });

  assert.equal(result.outcome.pass, true);
  assert.deepEqual(
    result.rounds.map((round: any) => [round.stage, round.errorKind ?? null]),
    [
      [1, "missing-output"],
      [1, null],
      [2, null],
      [3, null],
    ],
  );
  assert.ok(
    requests[1].messages[3].content.includes(
      "Modellantwort lässt erwartete Dateien aus: src/other.ts",
    ),
  );
  assert.deepEqual(stageSummary(result, "llmCalls"), [2, 1, 1]);
});

test("a one-stage task runs like single-pass and still reports its plan", async () => {
  const answers = [
    file("src/useCounter.ts", "ENTRY_TARGET"),
    edit("src/useCounter.ts", '"ENTRY_TARGET"', '"ENTRY_TARGET","ENTRY_PASS"'),
  ];
  const staged = await run({ strategy: "staged", chain: false, answers });
  const singlePass = await run({ strategy: "single-pass", chain: false, answers });

  assert.equal(staged.result.outcome.pass, true);
  assert.deepEqual(staged.requests, singlePass.requests);
  assert.equal(staged.requests.length, 2);
  const { staging, taskId: _taskId, ...task } = staged.task;
  const { taskId: _singleTaskId, ...singleTask } = singlePass.task;
  assert.deepEqual(task, singleTask);
  assert.deepEqual(staging.stages, [
    {
      index: 1,
      sourceFiles: ["src/useCounter.ts"],
      files: ["src/useCounter.ts"],
      migratedFiles: [],
      userFiles: [],
    },
  ]);
  const artifact = (runDir: string, rel: string) =>
    fs.readFileSync(path.join(runDir, "artifacts", rel), "utf8");
  for (const rel of ["conversation-transcript.json", "rounds/1/response.txt"]) {
    assert.equal(artifact(staged.runDir, rel), artifact(singlePass.runDir, rel), rel);
  }
  assert.deepEqual(staged.result.rounds, singlePass.result.rounds);
  assert.equal("staging" in singlePass.result, false);
  assert.deepEqual(stageSummary(staged.result, "index"), [1]);
  assert.deepEqual(stageSummary(staged.result, "llmCalls"), [2]);
  assert.deepEqual(stageSummary(staged.result, "firstRound"), [1]);
  assert.deepEqual(stageSummary(staged.result, "lastRound"), [2]);
});

test("the call budget is one pot: calls of stage 1 are missing in stage 2, no test run follows", async () => {
  const spent = await run({
    strategy: "staged",
    budgetN: 3,
    answers: [
      file("src/base.ts", "BASE_TARGET", "BASE_BROKEN") + file("src/other.ts", "OTHER_TARGET"),
      edit("src/base.ts", '"BASE_BROKEN"', '"BASE_FIXED"'),
      file("src/mid.ts", "MID_TARGET", "NEEDS_WIDE_BASE"),
      edit("src/base.ts", '"BASE_FIXED"', '"WIDE_BASE"'),
    ],
  });
  assert.equal(spent.requests.length, 3);
  assert.deepEqual(spent.result.budget, {
    usedN: 3,
    usedM: 0,
    nSaturated: true,
    mSaturated: false,
  });
  assert.equal(spent.result.outcome.pass, false);
  assert.equal(spent.result.outcome.assertionPhaseReached, false);
  // As in single-pass, the run ends with the static error of its last round.
  assert.equal(spent.result.terminal.reason, "typecheck-failed");
  assert.deepEqual(stageSummary(spent.result, "llmCalls"), [2, 1, 0]);
  assert.deepEqual(stageSummary(spent.result, "staticClean"), [true, false, false]);
  assert.deepEqual(stageSummary(spent.result, "firstRound"), [1, 3, null]);
  assert.deepEqual(stageSummary(spent.result, "inputChars").at(-1), 0);

  const cleanButSpent = await run({ strategy: "staged", budgetN: 2, answers: CLEAN_ANSWERS });
  assert.equal(cleanButSpent.requests.length, 2);
  assert.equal(cleanButSpent.result.budget.usedM, 0);
  assert.equal(cleanButSpent.result.terminal.reason, "budget-exhausted");
  assert.deepEqual(stageSummary(cleanButSpent.result, "staticClean"), [true, true, false]);
  assert.deepEqual(stageSummary(cleanButSpent.result, "llmCalls"), [1, 1, 0]);
});

const STUCK_ANSWERS = [
  file("src/useCounter.ts", "ENTRY_TARGET"),
  edit("src/useCounter.ts", '"ENTRY_TARGET"', '"ENTRY_TARGET","SECOND"'),
  "Die Ursache liegt in useCounter: ADVISOR_DIAGNOSIS.",
  edit("src/useCounter.ts", '"SECOND"', '"SECOND","ENTRY_PASS"'),
];
const rawDumps = (runDir: string, ...segments: string[]) => {
  const dir = path.join(runDir, "raw", ...segments);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
};

test("advisor: after the trigger-th identical test result the second model is asked once and its diagnosis precedes the feedback", async () => {
  const { task, result, requests, runDir } = await run({
    strategy: "single-pass",
    chain: false,
    answers: STUCK_ANSWERS,
    advisor: { trigger: 2 },
  });

  assert.equal(task.response.advisorModel, ADVISOR_MODEL);
  assert.equal(task.response.advisorTrigger, 2);
  assert.deepEqual(
    requests.map((request) => request.model),
    ["mock/Qwen-Test", "mock/Qwen-Test", ADVISOR_MODEL, "mock/Qwen-Test"],
  );
  assert.equal(result.outcome.pass, true);
  // Three worker rounds and the advisor call; the advisor runs no test and is no round.
  assert.deepEqual(result.budget, { usedN: 4, usedM: 3, nSaturated: false, mSaturated: true });
  assert.equal(result.rounds.length, 3);

  const advisor = requests[2];
  assert.deepEqual(
    advisor.messages.map((message) => message.role),
    ["system", "user"],
  );
  assert.equal(advisor.cacheKey, undefined);
  assert.equal(advisor.messages[0].content, task.prompt.advisorSystem);
  assert.doesNotMatch(advisor.messages[0].content, /\{\{/);
  const request = advisor.messages[1].content;
  assert.doesNotMatch(request, /\{\{[A-Z_]+\}\}/);
  assert.match(request, /seit 2 Prüfungen in Folge dasselbe Ergebnis/);
  assert.match(request, /expected ENTRY_PASS/);
  assert.match(request, /ENTRY_SOURCE/);
  assert.match(request, /ENTRY_TEST/);
  // Current state of the target file and the worker's two answers, oldest first.
  assert.match(request, /"ENTRY_TARGET","SECOND"\]/);
  const first = request.indexOf(`### Antwort 1\n${STUCK_ANSWERS[0]}`);
  const second = request.indexOf(`### Antwort 2\n${STUCK_ANSWERS[1]}`);
  assert.ok(first >= 0 && second > first);
  assert.equal(request.includes("### Antwort 3"), false);

  const feedback = requests[3].messages.at(-1)!;
  assert.equal(feedback.role, "user");
  const handover = ADVISOR_PROFILE.advisorHandover.replace("{{ADVICE}}", STUCK_ANSWERS[2]);
  assert.ok(feedback.content.startsWith(handover));
  assert.match(feedback.content.slice(handover.length), /expected ENTRY_PASS/);
  // The worker's conversation holds the advisor's diagnosis only inside that feedback.
  assert.deepEqual(
    requests[3].messages.map((message) => message.role),
    ["system", "user", "assistant", "user", "assistant", "user"],
  );
  assert.equal(occurrences(JSON.stringify(requests[3].messages), "ADVISOR_DIAGNOSIS"), 1);

  assert.deepEqual(result.advisor.calls, [
    {
      afterRound: 2,
      kind: "tests",
      streak: 2,
      adviceChars: STUCK_ANSWERS[2].length,
      truncated: false,
    },
  ]);
  assert.equal(result.advisor.model, ADVISOR_MODEL);
  assert.equal(result.advisor.trigger, 2);
  assert.equal(result.advisor.llm.usage.calls, 1);
  assert.equal(result.advisor.llm.calls.length, 1);
  assert.equal(result.llm.usage.calls, 3);
  assert.equal(result.llm.calls.length, 3);
  assert.equal(rawDumps(runDir, "llm").length, 3);
  assert.equal(rawDumps(runDir, "advisor", "llm").length, 1);
});

test("advisor: a terminal provider answer costs the call and the run continues without advice", async () => {
  const { result, requests } = await run({
    strategy: "single-pass",
    chain: false,
    answers: STUCK_ANSWERS,
    advisor: { trigger: 2, finishReasons: [null, null, "content_filter"] },
  });

  assert.equal(requests[2].model, ADVISOR_MODEL);
  assert.equal(requests.length, 4);
  const feedback = requests[3].messages.at(-1)!.content;
  assert.equal(feedback.includes("ADVISOR_DIAGNOSIS"), false);
  assert.equal(feedback.includes("zweiter Entwickler"), false);
  assert.match(feedback, /expected ENTRY_PASS/);
  assert.equal(result.outcome.pass, true);
  assert.deepEqual(result.budget, { usedN: 4, usedM: 3, nSaturated: false, mSaturated: true });
  assert.equal(result.advisor.calls.length, 1);
  const [call] = result.advisor.calls;
  assert.equal(typeof call.error, "string");
  assert.deepEqual(
    { ...call, error: undefined },
    { afterRound: 2, kind: "tests", streak: 2, adviceChars: 0, truncated: false, error: undefined },
  );
});

test("advisor: without the option task and run are the same with and without the templates in the profile", async () => {
  const answers = [
    file("src/useCounter.ts", "ENTRY_TARGET"),
    edit("src/useCounter.ts", '"ENTRY_TARGET"', '"ENTRY_TARGET","SECOND"'),
    edit("src/useCounter.ts", '"SECOND"', '"SECOND","ENTRY_PASS"'),
  ];
  const plain = await run({ strategy: "single-pass", chain: false, answers });
  const carrying = await run({
    strategy: "single-pass",
    chain: false,
    answers,
    advisor: { carryTemplates: true },
  });

  assert.deepEqual(carrying.task, plain.task);
  assert.equal("advisorModel" in plain.task.response, false);
  assert.equal("advisorSystem" in plain.task.prompt, false);
  assert.deepEqual(carrying.requests, plain.requests);
  assert.equal(plain.requests.length, 3);
  assert.equal("advisor" in plain.result, false);
  assert.deepEqual(carrying.result.rounds, plain.result.rounds);
  assert.deepEqual(rawDumps(plain.runDir, "advisor", "llm"), []);
  assert.equal(fs.existsSync(path.join(plain.runDir, "raw", "advisor")), false);
});

test("advisor: the task compiler rejects the option outside the plain conversation", () => {
  const base = {
    sealedDir: seal({ chain: false }),
    bundleRoot: temporary("advisor-bundle"),
    promptTemplate: ADVISOR_PROFILE as never,
    repairResponseFormat: "search-replace",
    editErrorFeedback: "detailed",
    installedPackages: "prompt",
    typecheckScope: "solution-linked",
    workspaceFidelity: "on",
    testVisibility: "always",
  } as const;
  assert.throws(
    () => compileFrameworkTask({ ...base, repairContext: "conversation", advisorTrigger: 3 }),
    /advisorTrigger requires advisorModel/,
  );
  assert.throws(
    () =>
      compileFrameworkTask({
        ...base,
        repairContext: "conversation",
        promptTemplate: PROMPT_TEMPLATE as never,
        advisorModel: ADVISOR_MODEL,
      }),
    /advisorModel requires the prompt field advisorSystem/,
  );
  assert.throws(
    () =>
      compileFrameworkTask({
        ...base,
        repairContext: "conversation",
        promptTemplate: { ...ADVISOR_PROFILE, stagedInitial: STAGED_INITIAL } as never,
        migrationStrategy: "staged",
        stagedMaxStages: 4,
        stagedInitialTemplate: STAGED_INITIAL,
        advisorModel: ADVISOR_MODEL,
      }),
    /advisorModel requires repairContext=conversation without migrationStrategy=staged/,
  );
});
