import assert from "node:assert/strict";
import { test } from "vitest";
import {
  TEST_SYNTHESIS_PROMPT_VERSION,
  buildSynthesisPrompt,
  type SynthesisPromptInput,
} from "./prompt.js";

function input(overrides: Partial<SynthesisPromptInput> = {}): SynthesisPromptInput {
  return {
    framework: "vue",
    symbolId: "S1:src/index.ts#useThing",
    entryFile: "src/index.ts",
    entrySymbol: "useThing",
    runner: "vitest",
    candidatePath: "test/query.synth.spec.ts",
    requestedTests: 6,
    sources: [{ path: "src/index.ts", content: "export function useThing() {}" }],
    existingTests: [{ path: "test/query.spec.ts", content: "it('x', () => {})" }],
    ...overrides,
  };
}

test("Prompt enthält Quellcode, Referenztests und die geforderte Testanzahl", () => {
  const prompt = buildSynthesisPrompt(input());
  assert.match(prompt.userPrompt, /export function useThing/);
  assert.match(prompt.userPrompt, /test\/query\.spec\.ts/);
  assert.match(prompt.userPrompt, /Schreibe 6 zusätzliche Tests/);
  assert.match(prompt.userPrompt, /EINEM einzigen Codeblock/);
  assert.equal(prompt.promptVersion, TEST_SYNTHESIS_PROMPT_VERSION);
});

test("Prompt untersagt it.each, Snapshots und verschachtelte describe-Blöcke", () => {
  const prompt = buildSynthesisPrompt(input());
  assert.match(prompt.userPrompt, /genau ein `describe`-Block/);
  assert.match(prompt.userPrompt, /in sich abgeschlossen/);
  assert.match(prompt.userPrompt, /eindeutige Testtitel/);
  assert.match(prompt.userPrompt, /kein `it\.each`/);
  assert.match(prompt.userPrompt, /toMatchSnapshot/);
  assert.equal(TEST_SYNTHESIS_PROMPT_VERSION, "version-test-synthesis-v2");
});

test("Prompt-SHA ist über wiederholte Aufrufe stabil", () => {
  assert.equal(
    buildSynthesisPrompt(input()).promptSha256,
    buildSynthesisPrompt(input()).promptSha256,
  );
});

test("Prompt-SHA reagiert auf veränderte Eingaben", () => {
  const base = buildSynthesisPrompt(input()).promptSha256;
  assert.notEqual(base, buildSynthesisPrompt(input({ requestedTests: 7 })).promptSha256);
  assert.notEqual(
    base,
    buildSynthesisPrompt(input({ sources: [{ path: "src/index.ts", content: "// anders" }] }))
      .promptSha256,
  );
});
