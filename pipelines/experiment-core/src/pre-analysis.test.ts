import assert from "node:assert/strict";
import { test } from "vitest";
import { renderMigrationPromptTemplate } from "./migration-task.js";
import { enumValue } from "./schema.js";
import {
  PRE_ANALYSES,
  PRE_ANALYSIS_TEST_VISIBILITIES,
  resolveMigrationStrategy,
} from "./migration-strategy.js";
import {
  PRE_ANALYSIS_BLOCK_CAP,
  PRE_ANALYSIS_INTRO,
  PRE_ANALYSIS_REQUIREMENT,
  renderPreAnalysisBlock,
} from "./pre-analysis.js";

test("akzeptiert die drei Voranalyse-Arme und lehnt alles andere verständlich ab", () => {
  for (const value of ["off", "brief", "placebo"]) {
    assert.equal(enumValue(value, PRE_ANALYSES, "harness.preAnalysis"), value);
  }
  assert.throws(
    () => enumValue("plan", PRE_ANALYSES, "harness.preAnalysis"),
    /harness\.preAnalysis ist ungültig/,
  );
  assert.throws(
    () =>
      enumValue("on-failure", PRE_ANALYSIS_TEST_VISIBILITIES, "harness.preAnalysisTestVisibility"),
    /harness\.preAnalysisTestVisibility ist ungültig/,
  );
});

test("Voranalyse-Defaults und ihre Zulässigkeitsregeln", () => {
  const standard = resolveMigrationStrategy(undefined);
  assert.equal(standard.preAnalysis, "off");
  assert.equal(standard.preAnalysisTestVisibility, "none");

  const brief = resolveMigrationStrategy({
    preAnalysis: "brief",
    preAnalysisTestVisibility: "always",
  });
  assert.equal(brief.preAnalysis, "brief");
  assert.equal(brief.preAnalysisTestVisibility, "always");

  for (const preAnalysis of [undefined, "off", "placebo"]) {
    assert.throws(
      () =>
        resolveMigrationStrategy({
          ...(preAnalysis === undefined ? {} : { preAnalysis }),
          preAnalysisTestVisibility: "always",
        }),
      /harness\.preAnalysisTestVisibility ist nur bei harness\.preAnalysis=brief zulässig/,
    );
  }

  assert.throws(
    () =>
      resolveMigrationStrategy({
        preAnalysis: "brief",
        migrationStrategy: "staged",
        repairContext: "conversation",
        repairResponseFormat: "search-replace",
      }),
    /harness\.preAnalysis=brief is not available with harness\.migrationStrategy=staged/,
  );
});

test("rendert den Voranalyse-Block leer, normal und gekappt", () => {
  assert.equal(renderPreAnalysisBlock(""), "");
  assert.equal(
    renderPreAnalysisBlock("1. Blätter zuerst."),
    `${PRE_ANALYSIS_INTRO}\n1. Blätter zuerst.\n\n`,
  );

  const block = renderPreAnalysisBlock("p".repeat(PRE_ANALYSIS_BLOCK_CAP + 50));
  assert.ok(block.includes(`${"p".repeat(PRE_ANALYSIS_BLOCK_CAP)}\n… (gekürzt)`));
  assert.ok(!block.includes("p".repeat(PRE_ANALYSIS_BLOCK_CAP + 1)));
  assert.ok(block.endsWith("\n\n"));
});

test("die Anforderungstabelle verlangt den Platzhalter in beiden aktiven Armen", () => {
  assert.equal(PRE_ANALYSIS_REQUIREMENT.off, null);
  for (const mode of ["brief", "placebo"] as const) {
    assert.deepEqual(PRE_ANALYSIS_REQUIREMENT[mode], {
      field: "initial",
      placeholder: "PRE_ANALYSIS_BLOCK",
    });
  }
});

test("setzt den Voranalyse-Block spät ein, damit Mustaches im Modelltext bleiben", () => {
  assert.equal(
    renderMigrationPromptTemplate("A{{PRE_ANALYSIS_BLOCK}}B{{VISIBLE_TESTS_BLOCK}}C", {}),
    "ABC",
  );
  assert.equal(
    renderMigrationPromptTemplate("{{PRE_ANALYSIS_BLOCK}}{{VISIBLE_TESTS_BLOCK}}", {
      preAnalysis: "Plan mit <div>{{ titel }}</div> und {{CURRENT_FILES}}\n",
      visibleTests: "Tests",
    }),
    "Plan mit <div>{{ titel }}</div> und {{CURRENT_FILES}}\nTests",
  );
});
