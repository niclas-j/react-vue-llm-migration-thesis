import assert from "node:assert/strict";
import { test } from "vitest";
import { ASSERTION_FAILURE_SUMMARY, ERROR_SUMMARIES, errorSummary } from "./error-summary.js";
import { renderMigrationPromptTemplate } from "./migration-task.js";

test("every static error kind has a complete German sentence", () => {
  assert.deepEqual(Object.keys(ERROR_SUMMARIES).sort(), [
    "build-failed",
    "collection",
    "filesystem-write-error",
    "invalid-edit",
    "memory-pressure",
    "missing-output",
    "output-overflow",
    "post-pass-failed",
    "pretest-failed",
    "process-signal",
    "process-spawn-error",
    "report-error",
    "runner-process-error",
    "test-selection-empty",
    "test-timeout",
    "thread-exhaustion",
    "typecheck-failed",
  ]);
  for (const [kind, sentence] of Object.entries(ERROR_SUMMARIES)) {
    assert.equal(errorSummary(kind), sentence);
    assert.match(sentence, /^[A-ZÄÖÜ].*\.$/s, kind);
    assert.equal(sentence.includes(kind), false, kind);
  }
  assert.equal(
    errorSummary("invalid-edit"),
    "Mindestens ein SEARCH/REPLACE-Edit deiner letzten Antwort ließ sich nicht anwenden.",
  );
  assert.equal(
    errorSummary("typecheck-failed"),
    "Die migrierten Module bestehen die Typprüfung nicht.",
  );
  assert.equal(errorSummary("collection"), "Die Tests können die migrierten Module nicht laden.");
  assert.equal(
    ASSERTION_FAILURE_SUMMARY,
    "Die migrierten Module sind ausführbar, aber Tests schlagen fehl.",
  );
});

test("unknown and missing kinds fall back to a neutral sentence", () => {
  assert.equal(
    errorSummary("brand-new-kind"),
    "Die Prüfung der migrierten Module ist fehlgeschlagen (brand-new-kind).",
  );
  assert.equal(errorSummary(undefined), "Die Prüfung der migrierten Module ist fehlgeschlagen.");
  // Keys of Object.prototype are not error kinds.
  assert.equal(
    errorSummary("toString"),
    "Die Prüfung der migrierten Module ist fehlgeschlagen (toString).",
  );
});

test("{{ERROR_SUMMARY}} renders next to an unchanged {{ERROR_KIND}}", () => {
  const template = "{{ERROR_SUMMARY}}|{{ERROR_KIND}}|{{ERROR}}";
  assert.equal(
    renderMigrationPromptTemplate(template, { errorKind: "build-failed", error: "boom" }),
    "Der Build mit den migrierten Modulen schlägt fehl.|build-failed|boom",
  );
  assert.equal(
    renderMigrationPromptTemplate("Die migrierten Module {{ERROR_KIND}}.", {
      errorKind: "invalid-edit",
    }),
    "Die migrierten Module invalid-edit.",
  );
});

test("{{INSTALLED_PACKAGES_BLOCK}} renders the given block and is empty without one", () => {
  const template = "A\n\n{{INSTALLED_PACKAGES_BLOCK}}B";
  assert.equal(renderMigrationPromptTemplate(template, {}), "A\n\nB");
  assert.equal(
    renderMigrationPromptTemplate(template, { installedPackages: "Pakete\n- vue 3.4.0\n\n" }),
    "A\n\nPakete\n- vue 3.4.0\n\nB",
  );
});
