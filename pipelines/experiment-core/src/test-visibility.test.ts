import assert from "node:assert/strict";
import { test } from "vitest";
import { renderMigrationPromptTemplate } from "./migration-task.js";
import { enumValue } from "./schema.js";
import {
  FAILING_TEST_SOURCES_INTRO,
  TEST_SOURCE_BLOCK_CAP,
  TEST_VISIBILITIES,
  VISIBLE_TESTS_INTRO,
  renderTestSourceBlock,
} from "./test-visibility.js";

test("akzeptiert die vier Sichtbarkeitsstufen und lehnt alles andere verständlich ab", () => {
  for (const value of ["none", "on-failure", "always", "tests-only"]) {
    assert.equal(enumValue(value, TEST_VISIBILITIES, "harness.testVisibility"), value);
  }
  assert.throws(
    () => enumValue("sichtbar", TEST_VISIBILITIES, "harness.testVisibility"),
    /harness\.testVisibility ist ungültig/,
  );
});

test("rendert den Testblock mit Schutzhinweis und leer ohne Dateien", () => {
  assert.equal(renderTestSourceBlock(VISIBLE_TESTS_INTRO, []), "");
  assert.equal(
    renderTestSourceBlock(VISIBLE_TESTS_INTRO, [{ path: "test/a.test.ts", content: "expect(1)" }]),
    `${VISIBLE_TESTS_INTRO}\nDiese Dateien dürfen nicht verändert werden.\n\n` +
      "### test/a.test.ts\n```\nexpect(1)\n```\n\n",
  );
});

test("kürzt den Testquelltext am Gesamt-Cap und markiert die Kürzung", () => {
  const block = renderTestSourceBlock(FAILING_TEST_SOURCES_INTRO, [
    { path: "test/gross.test.ts", content: "a".repeat(TEST_SOURCE_BLOCK_CAP + 100) },
    { path: "test/klein.test.ts", content: "b".repeat(10) },
  ]);

  assert.equal(block.split("… (gekürzt)").length - 1, 2);
  assert.ok(block.includes(`### test/klein.test.ts\n\`\`\`\n\n… (gekürzt)\n\`\`\``));
  assert.ok(block.includes(`${"a".repeat(TEST_SOURCE_BLOCK_CAP)}\n… (gekürzt)`));
  assert.ok(!block.includes("a".repeat(TEST_SOURCE_BLOCK_CAP + 1)));
});

test("setzt die Testblöcke zuletzt ein, damit Mustaches im Testcode bleiben", () => {
  const rendered = renderMigrationPromptTemplate(
    "{{FAILURES}}\n{{CURRENT_FILES}}\n{{FAILING_TEST_SOURCES}}{{VISIBLE_TESTS_BLOCK}}",
    {
      failures: ["a: b"],
      currentFiles: "aktuell",
      failingTestSources: "quelle {{CURRENT_FILES}} <div>{{ titel }}</div>",
      visibleTests: "",
    },
  );

  assert.equal(rendered, "a: b\naktuell\nquelle {{CURRENT_FILES}} <div>{{ titel }}</div>");
});

test("lässt die neuen Platzhalter ohne Werte leer", () => {
  assert.equal(
    renderMigrationPromptTemplate("A{{FAILING_TEST_SOURCES}}B{{VISIBLE_TESTS_BLOCK}}C", {
      currentFiles: "",
    }),
    "ABC",
  );
});
