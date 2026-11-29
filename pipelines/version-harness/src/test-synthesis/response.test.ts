import assert from "node:assert/strict";
import { test } from "vitest";
import { SynthesisResponseError, parseCandidateTestFile } from "./response.js";

test("Codeblock mit Sprachkennung wird extrahiert", () => {
  const code = parseCandidateTestFile(
    "Hier ist die Datei:\n```ts\nit('a', () => {});\n```\nFertig.",
  );
  assert.equal(code, "it('a', () => {});\n");
});

test("mehrere Codeblöcke: der längste gilt als Kandidatendatei", () => {
  const code = parseCandidateTestFile(
    "```\nimport x\n```\nund\n```ts\nit('a', () => {});\nit('b', () => {});\n```",
  );
  assert.equal(code, "it('a', () => {});\nit('b', () => {});\n");
});

test("Antwort ohne Codeblock schlägt kontrolliert fehl", () => {
  assert.throws(
    () => parseCandidateTestFile("Ich kann das leider nicht."),
    (error: unknown) => error instanceof SynthesisResponseError && error.kind === "no-code-block",
  );
});

test("nicht geschlossener Codeblock zählt nicht als Codeblock", () => {
  assert.throws(
    () => parseCandidateTestFile("```ts\nit('a', () => {});"),
    (error: unknown) => error instanceof SynthesisResponseError && error.kind === "no-code-block",
  );
});

test("leerer Codeblock schlägt kontrolliert fehl", () => {
  assert.throws(
    () => parseCandidateTestFile("```ts\n\n```"),
    (error: unknown) =>
      error instanceof SynthesisResponseError && error.kind === "empty-code-block",
  );
});

test("CRLF wird normalisiert und die Datei endet mit genau einem Zeilenumbruch", () => {
  assert.equal(parseCandidateTestFile("```\r\nit('a');\r\n\r\n```"), "it('a');\n");
});
