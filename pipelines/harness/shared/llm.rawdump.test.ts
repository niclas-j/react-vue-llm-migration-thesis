/**
 * Netzfreier Unit-Test des LLM-Roh-Dumps (Protokoll 09, D2): writeLlmRaw legt pro Call eine
 * Datei `<rawDir>/llm/<seq 2-stellig>__<label>.json` mit vollständigem Prompt + Antwort/Fehler an.
 * Testet die reine Datei-Schreiblogik mit Fake-Call-Daten — kein API-Zugriff.
 * Ausführung: `npm test` (Vitest).
 */
import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildOpenAIClientOptions,
  buildChatCompletionRequest,
  classifyLengthLimit,
  effectiveReasoningEffort,
  effectiveTemperature,
  isRetryableLlmError,
  LLM_DEFAULTS,
  retryAfterMs,
  writeLlmRaw,
  type LlmRawRecord,
} from "./llm.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "llmraw-"));
}

test("erfolgreicher Call: Datei mit Prompt, Antwort und Usage", () => {
  const dir = tmpDir();
  const rec: LlmRawRecord = {
    label: "migration#1",
    attempts: 1,
    startedAt: "2026-07-13T10:00:00.000Z",
    finishedAt: "2026-07-13T10:00:05.000Z",
    system: "System-Prompt-Text",
    prompt: "User-Prompt-Text",
    response: "Modell-Rohantwort",
    error: null,
    finishReason: "stop",
    limitKind: null,
    usage: { inputTokens: 100, outputTokens: 42, totalTokens: 142 },
    requestId: "req-1",
    responseModel: "deepseek-v4-flash-20260715",
    systemFingerprint: "fp-1",
  };
  const fp = writeLlmRaw(dir, 1, rec);
  assert.equal(path.basename(fp), "01__migration#1.json");
  assert.ok(fs.existsSync(fp));
  const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
  assert.equal(parsed.label, "migration#1");
  assert.equal(parsed.attempts, 1);
  assert.equal(parsed.system, "System-Prompt-Text");
  assert.equal(parsed.prompt, "User-Prompt-Text");
  assert.equal(parsed.response, "Modell-Rohantwort");
  assert.equal(parsed.error, null);
  assert.equal(parsed.finishReason, "stop");
  assert.equal(parsed.limitKind, null);
  assert.equal(parsed.usage.totalTokens, 142);
  assert.equal(parsed.startedAt, "2026-07-13T10:00:00.000Z");
  assert.equal(parsed.requestId, "req-1");
  assert.equal(parsed.responseModel, "deepseek-v4-flash-20260715");
  assert.equal(parsed.systemFingerprint, "fp-1");
});

test("final gescheiterter Call: Fehler statt Antwort persistiert", () => {
  const dir = tmpDir();
  const rec: LlmRawRecord = {
    label: "portierung#3",
    attempts: 4,
    startedAt: "2026-07-13T10:00:00.000Z",
    finishedAt: "2026-07-13T10:01:00.000Z",
    system: "sys",
    prompt: "usr",
    response: null,
    error: "TimeoutError: request timed out",
    finishReason: null,
    limitKind: null,
    usage: null,
  };
  const fp = writeLlmRaw(dir, 3, rec);
  assert.equal(path.basename(fp), "03__portierung#3.json");
  const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
  assert.equal(parsed.response, null);
  assert.equal(parsed.error, "TimeoutError: request timed out");
  assert.equal(parsed.usage, null);
  assert.equal(parsed.attempts, 4);
});

test("laufende Nummer wird zweistellig aufgefüllt, llm-Unterordner angelegt", () => {
  const dir = tmpDir();
  const base: Omit<LlmRawRecord, "label"> = {
    attempts: 1,
    startedAt: "t0",
    finishedAt: "t1",
    system: "s",
    prompt: "p",
    response: "r",
    error: null,
    finishReason: "stop",
    limitKind: null,
    usage: null,
  };
  writeLlmRaw(dir, 1, { ...base, label: "a" });
  writeLlmRaw(dir, 12, { ...base, label: "b" });
  const files = fs.readdirSync(path.join(dir, "llm")).sort();
  assert.deepEqual(files, ["01__a.json", "12__b.json"]);
});

test("dateisystem-unsichere Zeichen im Label werden ersetzt", () => {
  const dir = tmpDir();
  const fp = writeLlmRaw(dir, 1, {
    label: "mig/step 2",
    attempts: 1,
    startedAt: "t0",
    finishedAt: "t1",
    system: "s",
    prompt: "p",
    response: "r",
    error: null,
    finishReason: "length",
    limitKind: "max-output-tokens",
    usage: null,
  });
  assert.equal(path.basename(fp), "01__mig_step_2.json");
});

test("Längenabbruch unterscheidet Output-Cap von unspezifischer Kontext-/Providergrenze", () => {
  assert.equal(classifyLengthLimit("stop", 65_536, 65_536), null);
  assert.equal(classifyLengthLimit("length", 65_536, 65_536), "max-output-tokens");
  assert.equal(classifyLengthLimit("length", 65_520, 65_536), "max-output-tokens");
  assert.equal(classifyLengthLimit("length", 12_000, 65_536), "context-window-or-provider-limit");
  assert.equal(classifyLengthLimit("length", null, 65_536), "context-window-or-provider-limit");
});

test("OpenAI-kompatibler Request überträgt die Qwen-Thinking-Steuerung", () => {
  const request = buildChatCompletionRequest("Qwen/Test", "sys", "prompt", {
    provider: "openai-compatible",
    temperature: 0,
    maxOutputTokens: 256,
    thinking: "disabled",
    reasoningEffort: "high",
  });
  assert.deepEqual(request.chat_template_kwargs, { enable_thinking: false });
  assert.equal(request.max_tokens, 256);
  assert.equal(request.thinking, undefined);
  assert.deepEqual(request.messages, [
    { role: "system", content: "sys" },
    { role: "user", content: "prompt" },
  ]);
});

test("DeepSeek-Request überträgt Thinking und Reasoning-Effort", () => {
  const request = buildChatCompletionRequest("deepseek-v4-flash", "sys", "prompt", {
    provider: "deepseek",
    temperature: 0,
    maxOutputTokens: 65_536,
    thinking: "enabled",
    reasoningEffort: "max",
  });
  assert.deepEqual(request.thinking, { type: "enabled" });
  assert.equal(request.reasoning_effort, "max");
  assert.equal(request.temperature, undefined);
  assert.equal(request.chat_template_kwargs, undefined);
  assert.equal(effectiveTemperature({ ...LLM_DEFAULTS, thinking: "enabled" }), null);
  assert.equal(effectiveReasoningEffort({ ...LLM_DEFAULTS, reasoningEffort: "max" }), "max");
  assert.equal(effectiveReasoningEffort({ ...LLM_DEFAULTS, reasoningEffort: "medium" }), "high");
  assert.equal(effectiveReasoningEffort({ ...LLM_DEFAULTS, reasoningEffort: "xhigh" }), "max");
});

test("OpenCode Go behauptet ohne dokumentiertes Mapping keinen effektiven Effort", () => {
  const options = {
    ...LLM_DEFAULTS,
    provider: "opencode-go" as const,
    reasoningEffort: "low" as const,
  };
  const request = buildChatCompletionRequest("deepseek-v4-flash", "sys", "prompt", options);
  assert.equal(request.reasoning_effort, undefined);
  assert.equal(request.reasoning, undefined);
  assert.equal(effectiveReasoningEffort(options), null);
});

test("DeepSeek non-thinking überträgt Temperatur ohne Reasoning-Effort", () => {
  const options = { ...LLM_DEFAULTS, thinking: "disabled" as const, temperature: 0 };
  const request = buildChatCompletionRequest("deepseek-v4-flash", "sys", "prompt", options);
  assert.deepEqual(request.thinking, { type: "disabled" });
  assert.equal(request.temperature, 0);
  assert.equal(request.reasoning_effort, undefined);
  assert.equal(effectiveTemperature(options), 0);
  assert.equal(effectiveReasoningEffort(options), null);
});

test("Retry-Klassifikation trennt Infrastruktur von terminalen Requests", () => {
  assert.equal(isRetryableLlmError({ status: 408 }), true);
  assert.equal(isRetryableLlmError({ status: 409 }), true);
  assert.equal(isRetryableLlmError({ status: 429 }), true);
  assert.equal(isRetryableLlmError({ status: 503 }), true);
  assert.equal(isRetryableLlmError({ status: 400, code: "insufficient_system_resource" }), true);
  assert.equal(isRetryableLlmError({ status: 400 }), false);
  assert.equal(isRetryableLlmError({ status: 401 }), false);

  const terminated: Error & { cause?: unknown } = new TypeError("terminated");
  terminated.cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  assert.equal(isRetryableLlmError(terminated), true);
  assert.equal(isRetryableLlmError({ cause: { cause: { code: "ETIMEDOUT" } } }), true);
  assert.equal(isRetryableLlmError({ error: { code: "insufficient_system_resource" } }), true);

  const cyclic: Record<string, unknown> = { status: 400 };
  cyclic.cause = cyclic;
  assert.equal(isRetryableLlmError(cyclic), false);

  assert.equal(retryAfterMs({ "retry-after": "2" }), 2000);
  assert.equal(
    retryAfterMs(
      { "retry-after": "Wed, 15 Jul 2026 12:00:03 GMT" },
      Date.parse("2026-07-15T12:00:00Z"),
    ),
    3000,
  );
});

test("OpenAI-Client deaktiviert SDK-Retries und übernimmt Timeout sowie Provider-Endpunkt", () => {
  const h200 = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "openai-compatible", requestTimeoutMs: 123_456 },
    { OPENAI_BASE_URL: "http://h200.test/v1", OPENAI_API_KEY: "test-token" },
  );
  assert.equal(h200.baseURL, "http://h200.test/v1");
  assert.equal(h200.apiKey, "test-token");
  assert.equal(h200.timeout, 123_456);
  assert.equal(h200.maxRetries, 0);

  const deepseek = buildOpenAIClientOptions(LLM_DEFAULTS, { DEEPSEEK_API_KEY: "test-token" });
  assert.equal(deepseek.baseURL, "https://api.deepseek.com");
  assert.equal(deepseek.maxRetries, 0);

  assert.throws(
    () => buildOpenAIClientOptions({ ...LLM_DEFAULTS, provider: "openai-compatible" }, {}),
    /OPENAI_API_KEY oder VLLM_MANAGER_TOKEN fehlt/,
  );
});
