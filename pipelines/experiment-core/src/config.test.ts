import assert from "node:assert/strict";
import { test } from "vitest";
import {
  llmOptionsFromConfig,
  parseProviderRoutingFlag,
  resolveLlmRunConfig,
  type LlmRunConfig,
} from "./config.js";

const defaults: LlmRunConfig = {
  provider: "deepseek",
  model: "deepseek-v4-flash",
  temperature: 0,
  maxOutputTokens: 8192,
  thinking: "enabled",
  reasoningEffort: "high",
  budgetN: 10,
  budgetM: 3,
  requestTimeoutMs: 600_000,
  llmMaxAttempts: 4,
  llmBackoffBaseMs: 1500,
};

test("löst Overrides vor Datei und Defaults auf", () => {
  const config = resolveLlmRunConfig(
    defaults,
    { provider: "openrouter", model: "qwen/model:free", budgetN: 5 },
    { budgetN: 2 },
  );
  assert.equal(config.provider, "openrouter");
  assert.equal(config.model, "qwen/model:free");
  assert.equal(config.budgetN, 2);
});

test("lehnt den dynamischen OpenRouter-Free-Router ab", () => {
  assert.throws(
    () => resolveLlmRunConfig(defaults, { provider: "openrouter", model: "openrouter/free" }),
    /dynamischer Router nicht zulässig/,
  );
  assert.doesNotThrow(() =>
    resolveLlmRunConfig(defaults, { provider: "openrouter", model: "qwen/model:free" }),
  );
});

test("akzeptiert OpenCode Go mit direkter API-Modell-ID", () => {
  const config = resolveLlmRunConfig(defaults, {
    provider: "opencode-go",
    model: "deepseek-v4-flash",
  });
  assert.equal(config.provider, "opencode-go");
  assert.throws(
    () =>
      resolveLlmRunConfig(defaults, {
        provider: "opencode-go",
        model: "opencode-go/deepseek-v4-flash",
      }),
    /direkte Modell-ID/,
  );
});

test("akzeptiert die providerneutrale Reasoning-Effort-Skala", () => {
  for (const reasoningEffort of [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ] as const) {
    const config = resolveLlmRunConfig(defaults, {
      provider: "openrouter",
      model: "qwen/model:free",
      reasoningEffort,
    });
    assert.equal(config.reasoningEffort, reasoningEffort);
  }
  assert.throws(
    () => resolveLlmRunConfig(defaults, { reasoningEffort: "extreme" as never }),
    /reasoningEffort muss/,
  );
});

test("lehnt bei DeepSeek nicht abbildbare Effort-Stufen ab", () => {
  for (const reasoningEffort of ["none", "minimal"] as const) {
    assert.throws(
      () => resolveLlmRunConfig(defaults, { reasoningEffort }),
      /DeepSeek unterstützt reasoningEffort/,
    );
  }
});

test("providerRouting wird durchgereicht, aber nur für openrouter akzeptiert", () => {
  const routing = { sort: "throughput" as const };
  const config = resolveLlmRunConfig(
    defaults,
    { provider: "openrouter", model: "qwen/model:free" },
    { providerRouting: routing },
  );
  assert.deepEqual(config.providerRouting, routing);

  assert.throws(
    () => resolveLlmRunConfig(defaults, {}, { providerRouting: routing }),
    /providerRouting nur für openrouter/,
  );
});

test("sendSamplingWithThinking und reasoningMode nur für openrouter mit Thinking", () => {
  const file = {
    provider: "openrouter" as const,
    model: "google/gemma-4-31b-it",
    thinking: "enabled" as const,
  };
  const config = resolveLlmRunConfig(defaults, file, {
    sendSamplingWithThinking: true,
    reasoningMode: "enabled",
  });
  assert.equal(config.sendSamplingWithThinking, true);
  assert.equal(config.reasoningMode, "enabled");
  const optionen = llmOptionsFromConfig(config);
  assert.equal(optionen.sendSamplingWithThinking, true);
  assert.equal(optionen.reasoningMode, "enabled");

  assert.throws(
    () => resolveLlmRunConfig(defaults, {}, { sendSamplingWithThinking: true }),
    /sendSamplingWithThinking ist nur für provider=openrouter oder zai/,
  );
  assert.throws(
    () =>
      resolveLlmRunConfig(
        defaults,
        { ...file, thinking: "disabled" },
        { reasoningMode: "enabled" },
      ),
    /reasoningMode ist nur mit thinking=enabled/,
  );
  assert.throws(
    () =>
      resolveLlmRunConfig(defaults, file, { sendSamplingWithThinking: false as unknown as true }),
    /sendSamplingWithThinking muss true sein/,
  );
  assert.throws(
    () => resolveLlmRunConfig(defaults, file, { reasoningMode: "auto" as unknown as "enabled" }),
    /reasoningMode muss/,
  );
  assert.throws(
    () =>
      resolveLlmRunConfig(defaults, file, { reasoningMode: "enabled", reasoningMaxTokens: 4096 }),
    /schließen sich aus/,
  );
});

test("--provider-routing lehnt unbekannte Schlüssel und ungültiges JSON ab", () => {
  assert.deepEqual(parseProviderRoutingFlag('{"order":["deepinfra"],"allow_fallbacks":false}'), {
    order: ["deepinfra"],
    allow_fallbacks: false,
  });
  assert.throws(() => parseProviderRoutingFlag('{"sortiert":"price"}'), /kennt den Schlüssel/);
  assert.throws(() => parseProviderRoutingFlag('{"sort":"cheap"}'), /providerRouting.sort/);
  assert.throws(() => parseProviderRoutingFlag("{"), /kein gültiges JSON/);
});

test("provider zai wird akzeptiert, ein Reasoning-Budget aber abgelehnt", () => {
  const file = { provider: "zai" as const, model: "glm-5.3-flash" };
  const config = resolveLlmRunConfig(defaults, file, { reasoningEffort: "medium" });
  assert.equal(config.provider, "zai");
  assert.throws(
    () => resolveLlmRunConfig(defaults, file, { reasoningMaxTokens: 1024 }),
    /reasoningMaxTokens ist nur für provider=openrouter/,
  );
});

test("sendSamplingWithThinking für zai: nur mit Thinking und ohne topK/presencePenalty/samplingSeed", () => {
  const file = { provider: "zai" as const, model: "glm-5.3-flash", thinking: "enabled" as const };
  const ohne = resolveLlmRunConfig(defaults, file, { temperature: 0.6, topP: 0.95 });
  assert.equal("sendSamplingWithThinking" in ohne, false);
  assert.equal(llmOptionsFromConfig(ohne).sendSamplingWithThinking, undefined);

  const config = resolveLlmRunConfig(defaults, file, {
    sendSamplingWithThinking: true,
    temperature: 0.6,
    topP: 0.95,
    reasoningEffort: "max",
  });
  assert.equal(config.sendSamplingWithThinking, true);
  assert.equal(llmOptionsFromConfig(config).sendSamplingWithThinking, true);

  assert.throws(
    () =>
      resolveLlmRunConfig(
        defaults,
        { ...file, thinking: "disabled" },
        { sendSamplingWithThinking: true },
      ),
    /sendSamplingWithThinking ist nur mit thinking=enabled/,
  );
  for (const extra of [{ topK: 20 }, { presencePenalty: 1.5 }, { samplingSeed: 1 }])
    assert.throws(
      () => resolveLlmRunConfig(defaults, file, { sendSamplingWithThinking: true, ...extra }),
      /sendet für provider=zai nur temperature und topP/,
    );
  assert.throws(
    () => resolveLlmRunConfig(defaults, file, { reasoningMode: "enabled" }),
    /reasoningMode ist nur für provider=openrouter/,
  );
});

test("Retry-Härtung: optionale Felder werden geprüft und fehlen standardmäßig ganz", () => {
  const plain = resolveLlmRunConfig(defaults);
  for (const key of ["llmBackoffMaxMs", "llmRetryMaxWaitMs", "llmBackoffJitter"])
    assert.equal(key in plain, false);
  const options = llmOptionsFromConfig(plain);
  assert.equal(options.backoffMaxMs, undefined);
  assert.equal(options.retryMaxWaitMs, undefined);
  assert.equal(options.backoffJitter, undefined);

  const hardened = resolveLlmRunConfig(defaults, {
    llmBackoffMaxMs: 60_000,
    llmRetryMaxWaitMs: 3_600_000,
    llmBackoffJitter: "equal",
  });
  assert.deepEqual(
    {
      backoffMaxMs: llmOptionsFromConfig(hardened).backoffMaxMs,
      retryMaxWaitMs: llmOptionsFromConfig(hardened).retryMaxWaitMs,
      backoffJitter: llmOptionsFromConfig(hardened).backoffJitter,
    },
    { backoffMaxMs: 60_000, retryMaxWaitMs: 3_600_000, backoffJitter: "equal" },
  );
  assert.doesNotThrow(() => resolveLlmRunConfig(defaults, { llmBackoffJitter: "none" }));

  for (const [key, value] of [
    ["llmBackoffMaxMs", 0],
    ["llmBackoffMaxMs", 1.5],
    ["llmRetryMaxWaitMs", -1],
    ["llmRetryMaxWaitMs", "600000"],
  ] as const) {
    assert.throws(
      () => resolveLlmRunConfig(defaults, { [key]: value } as Partial<LlmRunConfig>),
      new RegExp(`${key} muss eine ganze Zahl >=1 sein`),
    );
  }
  assert.throws(
    () =>
      resolveLlmRunConfig(defaults, {
        llmBackoffJitter: "full",
      } as unknown as Partial<LlmRunConfig>),
    /llmBackoffJitter muss "none" oder "equal" sein/,
  );
});

test("chatTemplateReasoningEffort nur für openai-compatible mit Thinking und gültiger Stufe", () => {
  const file = {
    provider: "openai-compatible" as const,
    model: "Qwen/Qwen3.8-27B:256k",
    thinking: "enabled" as const,
    reasoningEffort: "low" as const,
  };
  const ohne = resolveLlmRunConfig(defaults, file);
  assert.equal("chatTemplateReasoningEffort" in ohne, false);
  assert.equal(llmOptionsFromConfig(ohne).chatTemplateReasoningEffort, undefined);

  for (const stufe of ["xhigh", "medium", "low"] as const) {
    const config = resolveLlmRunConfig(defaults, file, { chatTemplateReasoningEffort: stufe });
    assert.equal(config.chatTemplateReasoningEffort, stufe);
    assert.equal(config.reasoningEffort, "low");
    assert.equal(llmOptionsFromConfig(config).chatTemplateReasoningEffort, stufe);
  }

  for (const ungueltig of ["high", "max", "none", "minimal", ""])
    assert.throws(
      () =>
        resolveLlmRunConfig(defaults, file, {
          chatTemplateReasoningEffort: ungueltig as "low",
        }),
      /chatTemplateReasoningEffort muss "xhigh", "medium", "low" sein/,
    );
  assert.throws(
    () =>
      resolveLlmRunConfig(
        defaults,
        { ...file, thinking: "disabled" },
        { chatTemplateReasoningEffort: "medium" },
      ),
    /chatTemplateReasoningEffort ist nur mit thinking=enabled/,
  );
  for (const [provider, model] of [
    ["deepseek", "deepseek-v4-flash"],
    ["openrouter", "qwen/model:free"],
    ["zai", "glm-5.3-flash"],
  ] as const)
    assert.throws(
      () =>
        resolveLlmRunConfig(
          defaults,
          { provider, model },
          { chatTemplateReasoningEffort: "medium" },
        ),
      /chatTemplateReasoningEffort ist nur für provider=openai-compatible/,
    );
});
