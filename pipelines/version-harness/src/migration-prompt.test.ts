import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "vitest";
import {
  buildAssertionRetryPrompt,
  buildExecutionRetryPrompt,
  buildVersionMigrationPrompts,
  loadVersionMigrationPromptTemplate,
  parseVersionSymbolIdentity,
} from "./migration-prompt.js";

const template = loadVersionMigrationPromptTemplate(
  path.resolve(
    import.meta.dirname,
    "../../experiment-configs/_archiv/version-migration-baseline-v1/prompt.json",
  ),
);

function options() {
  return {
    framework: "vue",
    fromMajor: 2,
    toMajor: 3,
    dependency: "vue",
    entryFile: "src/useThing.ts",
    entrySymbol: "useThing",
    stage: "S1",
    dependencyDiff: ["vue: ^2.7.0 -> ^3.5.0"],
    sources: [
      {
        targetPath: "src/useThing.ts",
        sourcePath: "legacy/useThing.ts",
        content:
          'import { ref } from "@vue/composition-api";\nexport const useThing = () => ref(1);\n',
      },
      {
        targetPath: "src/helper.ts",
        sourcePath: "legacy/helper.ts",
        content: "export const helper = 1;\n",
      },
    ],
    allowedFiles: ["src/useThing.ts", "src/helper.ts"],
    expectedExports: ["useThing"],
  };
}

test("liest Stufe, Entry-Pfad und Symbol aus der eingefrorenen Symbol-ID", () => {
  assert.deepEqual(
    parseVersionSymbolIdentity(
      "S2:shell/edit/provisioning.cattle.io.cluster/tabs/Advanced.vue#Advanced",
    ),
    {
      stage: "S2",
      entryFile: "shell/edit/provisioning.cattle.io.cluster/tabs/Advanced.vue",
      entrySymbol: "Advanced",
    },
  );
  assert.throws(() => parseVersionSymbolIdentity("kaputt"), /Ungültige Symbol-ID/);
});

test("behält die vollständige Closure im Prompt, verlangt aber nur kompakte Edits", () => {
  const prompt = buildVersionMigrationPrompts(options(), template);
  assert.match(prompt.initialPrompt, /vollständige First-Party-Closure/);
  assert.match(prompt.initialPrompt, /src\/useThing\.ts/);
  assert.match(prompt.initialPrompt, /src\/helper\.ts/);
  assert.match(prompt.initialPrompt, /Nicht editierte Inhalte verbleiben/);
  assert.match(prompt.systemPrompt, /ausschließlich kompakte SEARCH\/REPLACE-Edits/);
  assert.match(prompt.systemPrompt, /Gib mindestens einen Edit/);
  assert.doesNotMatch(prompt.systemPrompt, /Gib JEDE Zieldatei/);
});

test("markiert und sortiert die Entry-Datei vor der restlichen Closure", () => {
  const prompt = buildVersionMigrationPrompts(options(), template);
  assert.match(prompt.initialPrompt, /Task-Stufe: S1/);
  assert.match(prompt.initialPrompt, /Entry-Datei: src\/useThing\.ts/);
  assert.match(prompt.initialPrompt, /Entry-Symbol: useThing/);
  assert.ok(
    prompt.initialPrompt.indexOf("### ENTRY: src/useThing.ts") <
      prompt.initialPrompt.indexOf("### CLOSURE: src/helper.ts"),
  );
});

test("wiederholt identische Before-/After-Pfade nicht und dokumentiert Umbenennungen", () => {
  const input = options();
  input.sources[1] = {
    targetPath: "src/helper.ts",
    sourcePath: "src/helper.ts",
    content: "export const helper = 1;\n",
  };
  const prompt = buildVersionMigrationPrompts(input, template);
  assert.doesNotMatch(prompt.initialPrompt, /Before-Quellpfad: src\/helper\.ts/);
  assert.match(
    prompt.initialPrompt,
    /### ENTRY: src\/useThing\.ts \(Before-Quellpfad: legacy\/useThing\.ts\)/,
  );
  assert.doesNotMatch(prompt.initialPrompt, /Zulässige Edit-Ziele:\n/);
  assert.match(prompt.initialPrompt, /als ENTRY oder CLOSURE aufgeführten Pfade/);
});

test("setzt Quellcode mit Dollar-Ersetzungsmustern bytegetreu in die Vorlage ein", () => {
  const input = options();
  input.sources[0].content = "if (path.startsWith('$')) return '$&';\n";
  const prompt = buildVersionMigrationPrompts(input, template);
  assert.match(prompt.initialPrompt, /path\.startsWith\('\$'\)/);
  assert.match(prompt.initialPrompt, /return '\$&'/);
});

test("dokumentiert Dependency-Diff und Entry-Exporte", () => {
  const prompt = buildVersionMigrationPrompts(options(), template);
  assert.match(prompt.initialPrompt, /vue: \^2\.7\.0 -> \^3\.5\.0/);
  assert.match(prompt.initialPrompt, /Erwartete Export-Namen der Entry-Datei: useThing/);
  assert.match(prompt.initialPrompt, /verborgenen Tests/);
  assert.doesNotMatch(prompt.initialPrompt, /test\(|describe\(/);
});

test("verwendet ohne Dependency-Diff das Major-Ziel", () => {
  const input = options();
  input.dependencyDiff = [];
  input.expectedExports = [];
  const prompt = buildVersionMigrationPrompts(input, template);
  assert.match(prompt.initialPrompt, /Ziel: vue von Major 2 auf 3 anheben/);
  assert.doesNotMatch(prompt.initialPrompt, /Erwartete Export-Namen/);
});

test("zeigt ausschließlich explizit freigegebene synthetische Before-Tests", () => {
  const input: ReturnType<typeof options> & {
    visibleSynthesizedTests?: Array<{ path: string; content: string }>;
  } = options();
  input.visibleSynthesizedTests = [
    {
      path: "tests/useThing.ma-synth-001.test.ts",
      content: 'test("zusätzlicher Fall", () => expect(useThing()).toBe(2));',
    },
  ];
  const visible = buildVersionMigrationPrompts(input, template);
  assert.match(visible.initialPrompt, /synthetische Before-Tests/);
  assert.match(visible.initialPrompt, /zusätzlicher Fall/);

  delete input.visibleSynthesizedTests;
  const hidden = buildVersionMigrationPrompts(input, template);
  assert.doesNotMatch(hidden.initialPrompt, /zusätzlicher Fall/);
});

test("verweigert unvollständige, zusätzliche und doppelte Scope-Definitionen", () => {
  const missing = options();
  missing.sources = missing.sources.slice(0, 1);
  assert.throws(
    () => buildVersionMigrationPrompts(missing, template),
    /Quelldateien fehlen: src\/helper/,
  );

  const unexpected = options();
  unexpected.sources.push({
    targetPath: "tests/thing.test.ts",
    sourcePath: "tests/thing.test.ts",
    content: "test",
  });
  assert.throws(
    () => buildVersionMigrationPrompts(unexpected, template),
    /Unerwartete Quelldateien: tests\/thing\.test\.ts/,
  );

  const duplicate = options();
  duplicate.allowedFiles.push("src/helper.ts");
  assert.throws(
    () => buildVersionMigrationPrompts(duplicate, template),
    /allowedFiles enthält Duplikate/,
  );

  const entryOutside = options();
  entryOutside.entryFile = "src/not-in-closure.ts";
  assert.throws(
    () => buildVersionMigrationPrompts(entryOutside, template),
    /Entry-Datei liegt nicht in der Closure/,
  );
});

test("Execution-Retry verlangt nur eine geänderte erlaubte Datei", () => {
  const prompt = buildExecutionRetryPrompt(
    {
      error: "TypeError: kaputt",
      currentFiles: "// === FILE: src/useThing.ts ===\n```ts\nalt\n```",
    },
    template.retryStatic,
  );
  assert.match(prompt, /TypeError: kaputt/);
  assert.match(prompt, /Aktueller Stand der Closure/);
  assert.match(prompt, /mindestens einen kompakten SEARCH\/REPLACE-Edit/);
  assert.match(prompt, /im aktuellen Closure-Stand aufgeführten Pfade/);
  assert.doesNotMatch(prompt, /ALLE erwarteten Zieldateien/);
});

test("Assertion-Retry behält Testdiagnose und erlaubten Scope getrennt", () => {
  const prompt = buildAssertionRetryPrompt(
    {
      failures: ["soll 2 sein, war 1"],
      currentFiles: "// === FILE: src/useThing.ts ===\n```ts\nalt\n```",
    },
    template.retryAssertion,
  );
  assert.match(prompt, /soll 2 sein, war 1/);
  assert.match(prompt, /öffentliche API/);
  assert.match(prompt, /Zulässig sind ausschließlich die im aktuellen Closure-Stand/);
  assert.doesNotMatch(prompt, /ALLE erwarteten Zieldateien/);
});

const conversationProfile = loadVersionMigrationPromptTemplate(
  path.resolve(
    import.meta.dirname,
    "../../harness/migration/prompts/version-baseline-vis-repair-edits-gespraech.json",
  ),
);

test("without context files the prompt is byte-identical to the template without the read-only block", () => {
  const before = {
    ...conversationProfile,
    initial: conversationProfile.initial.replace("{{READONLY_FILES_BLOCK}}", ""),
  };
  assert.notEqual(before.initial, conversationProfile.initial);
  const current = buildVersionMigrationPrompts(options(), conversationProfile);
  const golden = buildVersionMigrationPrompts(options(), before);
  assert.equal(current.initialPrompt, golden.initialPrompt);
  assert.equal(current.systemPrompt, golden.systemPrompt);
  assert.equal(
    buildVersionMigrationPrompts({ ...options(), contextFiles: [] }, conversationProfile)
      .initialPrompt,
    golden.initialPrompt,
  );
});

test("context files render read-only after the sources and need the placeholder", () => {
  const contextFiles = [{ path: "src/theme.ts", content: "export const theme = 'after';\n" }];
  const prompt = buildVersionMigrationPrompts(
    { ...options(), contextFiles },
    conversationProfile,
  ).initialPrompt;
  const block =
    "Weitere Projektdateien im Stand nach dem Upgrade (schreibgeschützt, nur zur Orientierung; gib sie NICHT aus und editiere sie nicht):\n" +
    "### KONTEXT: src/theme.ts\n```\nexport const theme = 'after';\n\n```\n\n";
  assert.ok(prompt.includes(`\`\`\`\n\n${block}Erhalte alle CSS-Klassennamen`));
  assert.ok(prompt.indexOf("### CLOSURE: src/helper.ts") < prompt.indexOf("### KONTEXT:"));

  assert.throws(
    () => buildVersionMigrationPrompts({ ...options(), contextFiles }, template),
    /lacks \{\{READONLY_FILES_BLOCK\}\}/,
  );
  assert.throws(
    () =>
      buildVersionMigrationPrompts(
        { ...options(), contextFiles: [{ path: "src/helper.ts", content: "" }] },
        conversationProfile,
      ),
    /contextFiles overlap allowedFiles: src\/helper\.ts/,
  );
});
