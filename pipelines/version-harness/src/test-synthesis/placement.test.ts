import assert from "node:assert/strict";
import { test } from "vitest";
import {
  candidateTestPath,
  candidateHeader,
  withCandidateHeader,
  uniqueCandidateTestPath,
} from "./placement.js";

const provenance = {
  provider: "opencode-go",
  model: "deepseek-v4-flash",
  responseModel: "deepseek-v4-flash-20260801",
  promptSha256: "abc123",
  promptVersion: "version-test-synthesis-v1",
  samplingSeed: 20260824,
  temperature: 0.6,
  generatedAt: "2026-08-24T10:00:00.000Z",
};

test("Kandidatenpfad folgt dem Muster der Originaldatei", () => {
  assert.equal(candidateTestPath("src/Foo.test.ts"), "src/Foo.synth.test.ts");
  assert.equal(candidateTestPath("test/query.spec.ts"), "test/query.synth.spec.ts");
  assert.equal(
    candidateTestPath("shell/components/__tests__/AsyncButton.test.ts"),
    "shell/components/__tests__/AsyncButton.synth.test.ts",
  );
  assert.equal(candidateTestPath("tests/unit/index.spec.js"), "tests/unit/index.synth.spec.js");
  assert.equal(candidateTestPath("src/Foo.test.tsx"), "src/Foo.synth.test.tsx");
});

test("Testdateien ohne test/spec-Infix erhalten ein test-Suffix", () => {
  assert.equal(candidateTestPath("test/basic.ts"), "test/basic.synth.test.ts");
});

test("unbekannte Dateiendung wird abgewiesen", () => {
  assert.throws(() => candidateTestPath("test/basic.txt"), /Testdateiendung/);
});

test("Header trägt Generator, Prompt-SHA, Seed und Synthesehinweis", () => {
  const header = candidateHeader("src/Foo.synth.test.ts", provenance);
  assert.match(header, /^\/\*/);
  assert.match(header, /synthetisch erzeugt/);
  assert.match(header, /deepseek-v4-flash-20260801/);
  assert.match(header, /sha256=abc123/);
  assert.match(header, /Seed: 20260824/);
  assert.match(header, /2026-08-24T10:00:00\.000Z/);
});

test("vue-Testdateien erhalten HTML-Kommentarsyntax", () => {
  const header = candidateHeader("src/Foo.synth.test.vue", provenance);
  assert.match(header, /^<!--/);
  assert.match(header.trimEnd(), /-->$/);
});

test("Header wird dem Kandidatencode vorangestellt", () => {
  const file = withCandidateHeader("src/Foo.synth.test.ts", "\n\nit('a');\n", provenance);
  assert.ok(file.endsWith("it('a');\n"));
  assert.ok(file.includes(" */\nit('a');"));
});

test("uniqueCandidateTestPath setzt den Symbol-Fingerabdruck vor die Runner-Endung", () => {
  const base = candidateTestPath("src/components/Template/Template.test.tsx");
  assert.equal(base, "src/components/Template/Template.synth.test.tsx");
  const sidebar = uniqueCandidateTestPath(
    base,
    "S2:src/components/Template/Template.tsx#TemplateContentSidebar",
  );
  const container = uniqueCandidateTestPath(
    base,
    "S2:src/components/Template/Template.tsx#TemplateAppContainer",
  );
  assert.match(sidebar, /^src\/components\/Template\/Template\.synth-[0-9a-f]{12}\.test\.tsx$/);
  assert.notEqual(sidebar, container);
  assert.equal(
    sidebar,
    uniqueCandidateTestPath(base, "S2:src/components/Template/Template.tsx#TemplateContentSidebar"),
  );
  assert.throws(() => uniqueCandidateTestPath("src/a.test.ts", "S1:a.ts#a"), /Kein Kandidatenpfad/);
});
