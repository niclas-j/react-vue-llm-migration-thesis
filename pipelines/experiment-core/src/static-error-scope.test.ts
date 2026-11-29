import assert from "node:assert/strict";
import { test } from "vitest";
import { scopeStaticErrors } from "./static-error-scope.js";

test("mehrere Dateien: nur die erste bleibt, der Rest wird gezählt", () => {
  const detail = [
    "> app@1.0.0 typecheck",
    "> vue-tsc --noEmit",
    "",
    "src/Foo.vue(3,10): error TS2307: Cannot find module './Bar'.",
    "src/Bar.tsx(9,1): error TS1005: ';' expected.",
    "src/Foo.vue(12,5): error TS2339: Property 'x' does not exist.",
    "src/Baz.ts(2,2): error TS2304: Cannot find name 'y'.",
  ].join("\n");
  assert.equal(
    scopeStaticErrors(detail),
    [
      "> app@1.0.0 typecheck",
      "> vue-tsc --noEmit",
      "",
      "src/Foo.vue(3,10): error TS2307: Cannot find module './Bar'.",
      "src/Foo.vue(12,5): error TS2339: Property 'x' does not exist.",
      "… weitere Fehler in 2 anderen Dateien unterdrückt.",
    ].join("\n"),
  );
});

test("Folgezeilen einer Diagnose gehören zu ihrer Datei", () => {
  const detail = [
    "src/Foo.vue(3,10): error TS2322: Type 'string' is not assignable.",
    "  Types of property 'a' are incompatible.",
    "src/Bar.tsx(9,1): error TS1005: ';' expected.",
    "  weitere Hinweise",
  ].join("\n");
  assert.equal(
    scopeStaticErrors(detail),
    [
      "src/Foo.vue(3,10): error TS2322: Type 'string' is not assignable.",
      "  Types of property 'a' are incompatible.",
      "… weitere Fehler in 1 anderen Dateien unterdrückt.",
    ].join("\n"),
  );
});

test("eine einzige betroffene Datei bleibt unverändert", () => {
  const detail = [
    "> app@1.0.0 typecheck",
    "src/Foo.vue(3,10): error TS2307: Cannot find module './Bar'.",
    "src/Foo.vue(12,5): error TS2339: Property 'x' does not exist.",
  ].join("\n");
  assert.equal(scopeStaticErrors(detail), detail);
});

test("Text ohne Dateizuordnung bleibt unverändert", () => {
  assert.equal(scopeStaticErrors(""), "");
  const detail = "Command failed with exit code 1\nnpm ERR! code ELIFECYCLE";
  assert.equal(scopeStaticErrors(detail), detail);
});
