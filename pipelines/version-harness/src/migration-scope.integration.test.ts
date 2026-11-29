import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  buildVersionMigrationPrompts,
  loadVersionMigrationPromptTemplate,
} from "./migration-prompt.js";
import {
  transplantBeforeClosure,
  validateChangedFiles,
  writeFilesTransactionally,
} from "./output-files.js";

const promptTemplate = loadVersionMigrationPromptTemplate(
  path.resolve(
    import.meta.dirname,
    "../../experiment-configs/_archiv/version-migration-baseline-v1/prompt.json",
  ),
);

test("partielle Antwort migriert die Closure ohne Gold-Leak oder implizite Vollausgabe", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-scope-integration-"));
  const before = path.join(root, "before");
  const tree = path.join(root, "tree");
  fs.mkdirSync(path.join(before, "legacy"), { recursive: true });
  fs.mkdirSync(path.join(tree, "src"), { recursive: true });
  fs.mkdirSync(path.join(tree, "tests"), { recursive: true });
  fs.writeFileSync(path.join(before, "legacy/entry.ts"), "before-entry\n");
  fs.writeFileSync(path.join(before, "legacy/helper.ts"), "before-helper\n");
  fs.writeFileSync(path.join(tree, "src/entry.ts"), "GOLD-entry\n");
  fs.writeFileSync(path.join(tree, "src/helper.ts"), "GOLD-helper\n");
  fs.writeFileSync(path.join(tree, "tests/entry.test.ts"), "gold-test\n");

  try {
    const pairs = [
      { before: "legacy/entry.ts", after: "src/entry.ts" },
      { before: "legacy/helper.ts", after: "src/helper.ts" },
    ];
    const prompts = buildVersionMigrationPrompts(
      {
        framework: "vue",
        fromMajor: 2,
        toMajor: 3,
        dependency: "vue",
        entryFile: "src/entry.ts",
        entrySymbol: "entry",
        stage: "S1",
        dependencyDiff: [],
        sources: pairs.map((pair) => ({
          sourcePath: pair.before,
          targetPath: pair.after,
          content: fs.readFileSync(path.join(before, pair.before), "utf8"),
        })),
        allowedFiles: pairs.map((pair) => pair.after),
        expectedExports: ["entry"],
      },
      promptTemplate,
    );

    transplantBeforeClosure(before, tree, pairs);
    const response = validateChangedFiles(
      new Map([
        ["src/entry.ts", "model-entry\n"],
        ["tests/entry.test.ts", "model-test\n"],
      ]),
      pairs.map((pair) => pair.after),
    );
    writeFilesTransactionally(tree, response.accepted);

    assert.match(prompts.initialPrompt, /before-entry/);
    assert.match(prompts.initialPrompt, /before-helper/);
    assert.match(prompts.initialPrompt, /Nicht editierte Inhalte verbleiben/);
    assert.deepEqual(response.unexpected, ["tests/entry.test.ts"]);
    assert.equal(fs.readFileSync(path.join(tree, "src/entry.ts"), "utf8"), "model-entry\n");
    assert.equal(fs.readFileSync(path.join(tree, "src/helper.ts"), "utf8"), "before-helper\n");
    assert.equal(fs.readFileSync(path.join(tree, "tests/entry.test.ts"), "utf8"), "gold-test\n");
    assert.equal(fs.readFileSync(path.join(tree, "src/helper.ts"), "utf8").includes("GOLD"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("spätere Runde darf zusätzliche Closure-Dateien ergänzen, ohne frühere Änderungen zu verlieren", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-scope-rounds-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/a.ts"), "before-a");
  fs.writeFileSync(path.join(root, "src/b.ts"), "before-b");
  try {
    const allowed = ["src/a.ts", "src/b.ts"];
    writeFilesTransactionally(
      root,
      validateChangedFiles(new Map([["src/a.ts", "round-1-a"]]), allowed).accepted,
    );
    writeFilesTransactionally(
      root,
      validateChangedFiles(new Map([["src/b.ts", "round-2-b"]]), allowed).accepted,
    );
    assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "round-1-a");
    assert.equal(fs.readFileSync(path.join(root, "src/b.ts"), "utf8"), "round-2-b");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
