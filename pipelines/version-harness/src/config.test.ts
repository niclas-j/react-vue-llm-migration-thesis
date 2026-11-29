import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { loadConfig } from "./config.js";

function configFile(value: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "version-config-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

test("verwendet 64k, Thinking und höchstens drei Provider-Versuche", () => {
  const cfg = loadConfig({}, configFile({}));
  assert.equal(cfg.maxOutputTokens, 65_536);
  assert.equal(cfg.thinking, "enabled");
  assert.equal(cfg.reasoningEffort, "high");
  assert.equal(cfg.llmMaxAttempts, 3);
});

test("CLI-Overrides für Output und Thinking werden aufgelöst", () => {
  const cfg = loadConfig(
    { maxOutputTokens: 128_000, thinking: "disabled", reasoningEffort: "max" },
    configFile({ maxOutputTokens: 32_000 }),
  );
  assert.equal(cfg.maxOutputTokens, 128_000);
  assert.equal(cfg.thinking, "disabled");
  assert.equal(cfg.reasoningEffort, "max");
});

test("Grenzen, Thinking und die allgemeine Effort-Skala werden validiert", () => {
  assert.throws(() => loadConfig({}, configFile({ maxOutputTokens: 0 })), /ganze Zahl >=1/);
  assert.throws(() => loadConfig({}, configFile({ thinking: "adaptive" })), /thinking muss/);
  assert.equal(loadConfig({}, configFile({ reasoningEffort: "low" })).reasoningEffort, "low");
  assert.throws(
    () => loadConfig({}, configFile({ reasoningEffort: "extreme" })),
    /reasoningEffort muss/,
  );
  assert.throws(() => loadConfig({}, configFile({ temperature: -1 })), /temperature muss/);
  assert.throws(() => loadConfig({}, configFile({ budgetN: 0 })), /budgetN muss/);
  assert.throws(() => loadConfig({}, configFile({ llmMaxAttempts: 1.5 })), /llmMaxAttempts muss/);
  assert.throws(
    () => loadConfig({}, configFile({ llmBackoffBaseMs: -1 })),
    /llmBackoffBaseMs muss/,
  );
});
