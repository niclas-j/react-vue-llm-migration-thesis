import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { llmRunConfigArgs, llmRunConfigOf, loadMigrationConfig } from "./config.js";

const MISSING_CONFIG = path.join(os.tmpdir(), "harness-config-test-nicht-vorhanden.json");

const OPENROUTER_OVERRIDES = {
  provider: "openrouter",
  model: "z-ai/glm-5.3-flash",
  thinking: "enabled",
  maxOutputTokens: 65_536,
} as const;

test("reasoningMaxTokens wird als CLI-Flag weitergereicht", () => {
  const cfg = loadMigrationConfig(
    { ...OPENROUTER_OVERRIDES, reasoningMaxTokens: 8192 },
    MISSING_CONFIG,
  );
  assert.equal(cfg.reasoningMaxTokens, 8192);
  assert.ok(llmRunConfigArgs(cfg).includes("--reasoning-max-tokens=8192"));
});

test("ohne reasoningMaxTokens entsteht kein Flag und kein undefined-Wert", () => {
  const cfg = loadMigrationConfig({ ...OPENROUTER_OVERRIDES }, MISSING_CONFIG);
  assert.equal(cfg.reasoningMaxTokens, undefined);
  const args = llmRunConfigArgs(cfg);
  assert.ok(!args.some((arg) => arg.startsWith("--reasoning-max-tokens=")));
  assert.ok(!args.some((arg) => arg.endsWith("=undefined")));
  assert.ok(!("reasoningMaxTokens" in llmRunConfigOf(cfg)));
});

test("reasoningMaxTokens stammt auch aus der config.json und weicht Overrides", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-config-"));
  const configPath = path.join(dir, "config.json");
  try {
    fs.writeFileSync(
      configPath,
      JSON.stringify({ ...OPENROUTER_OVERRIDES, reasoningMaxTokens: 4096 }),
    );
    assert.equal(loadMigrationConfig({}, configPath).reasoningMaxTokens, 4096);
    assert.equal(
      loadMigrationConfig({ reasoningMaxTokens: 2048 }, configPath).reasoningMaxTokens,
      2048,
    );
    assert.equal(
      loadMigrationConfig({ reasoningMaxTokens: undefined }, configPath).reasoningMaxTokens,
      4096,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
