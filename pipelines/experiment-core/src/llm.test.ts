import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createServer } from "node:http";
import OpenAI from "openai";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  LLM_DEFAULTS,
  assertProviderEnvironment,
  buildChatCompletionRequest,
  buildOpenAIClientOptions,
  canonicalProviderBaseUrl,
  createLlm,
  effectiveReasoningEffort,
  effectiveReasoningEffortInEnvironment,
  effectiveTemperature,
  listProviderModels,
  isRetryableLlmError,
  modeOf,
  requestCompletion,
  resolveLlmEndpointOptions,
  resolveProviderBaseUrl,
  usageLimitResetMs,
  validateProviderModel,
} from "./llm.js";
import { Logger } from "./io.js";

test("OpenCode Go nutzt direkte Modell-ID und nur Standard-Chat-Completions-Felder", () => {
  const request = buildChatCompletionRequest("deepseek-v4-flash", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "opencode-go",
  });
  assert.equal(request.model, "deepseek-v4-flash");
  assert.equal(request.max_tokens, LLM_DEFAULTS.maxOutputTokens);
  assert.equal(request.temperature, LLM_DEFAULTS.temperature);
  assert.equal(request.thinking, undefined);
  assert.equal(request.reasoning_effort, undefined);
  assert.equal(request.reasoning, undefined);
  assert.equal(request.chat_template_kwargs, undefined);

  assert.doesNotThrow(() => validateProviderModel("opencode-go", "deepseek-v4-flash"));
  assert.throws(
    () => validateProviderModel("opencode-go", "opencode-go/deepseek-v4-flash"),
    /direkte Modell-ID/,
  );
});

test("OpenCode Zen bindet die direkte Free-Modell-ID an den separaten Zen-Endpunkt", () => {
  const request = buildChatCompletionRequest("deepseek-v4-flash-free", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "opencode-zen",
  });
  assert.equal(request.model, "deepseek-v4-flash-free");
  assert.equal(request.temperature, LLM_DEFAULTS.temperature);
  assert.equal(request.thinking, undefined);
  assert.equal(request.reasoning_effort, undefined);
  assert.equal(request.chat_template_kwargs, undefined);
  assert.doesNotThrow(() => validateProviderModel("opencode-zen", "deepseek-v4-flash-free"));
  assert.throws(
    () => validateProviderModel("opencode-zen", "opencode/deepseek-v4-flash-free"),
    /direkte Modell-ID/,
  );

  const dedicated = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "opencode-zen" },
    { OPENCODE_ZEN_API_KEY: "zen-secret" },
  );
  assert.equal(dedicated.apiKey, "zen-secret");
  assert.equal(dedicated.baseURL, "https://opencode.ai/zen/v1");
  assert.equal(canonicalProviderBaseUrl("opencode-zen"), "https://opencode.ai/zen/v1");

  const sharedAccountKey = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "opencode-zen" },
    { OPENCODE_GO_API_KEY: "shared-secret" },
  );
  assert.equal(sharedAccountKey.apiKey, "shared-secret");
});

test("OpenCode-Go-Client löst Key und Base-URL ohne Provider-Metadaten auf", () => {
  const defaults = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "opencode-go" },
    { OPENCODE_GO_API_KEY: "fake-secret" },
  );
  assert.equal(defaults.apiKey, "fake-secret");
  assert.equal(defaults.baseURL, "https://opencode.ai/zen/go/v1");
  assert.equal(defaults.defaultHeaders, undefined);
  assert.equal(defaults.maxRetries, 0);
  assert.equal(canonicalProviderBaseUrl("opencode-go"), "https://opencode.ai/zen/go/v1");
  assert.equal(canonicalProviderBaseUrl("openrouter"), "https://openrouter.ai/api/v1");
  assert.equal(canonicalProviderBaseUrl("openai-compatible"), null);

  const overridden = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "opencode-go", requestTimeoutMs: 1234 },
    {
      OPENCODE_GO_API_KEY: "fake-secret",
      OPENCODE_GO_BASE_URL: "https://example.invalid/custom/v1",
    },
  );
  assert.equal(overridden.baseURL, "https://example.invalid/custom/v1");
  assert.equal(overridden.timeout, 1234);
  assert.equal(
    resolveProviderBaseUrl("opencode-go", {
      OPENCODE_GO_BASE_URL: "https://example.invalid/custom/v1",
    }),
    "https://example.invalid/custom/v1",
  );
  for (const unsafeBaseUrl of [
    "https://user:secret@example.invalid/v1",
    "https://example.invalid/v1?token=secret",
    "https://example.invalid/v1#secret",
  ]) {
    assert.throws(
      () =>
        resolveProviderBaseUrl("opencode-go", {
          OPENCODE_GO_BASE_URL: unsafeBaseUrl,
        }),
      /Userinfo, Query oder Fragment/,
    );
    assert.throws(
      () =>
        buildOpenAIClientOptions(
          { ...LLM_DEFAULTS, provider: "opencode-go" },
          { OPENCODE_GO_API_KEY: "fake-secret", OPENCODE_GO_BASE_URL: unsafeBaseUrl },
        ),
      /Userinfo, Query oder Fragment/,
    );
  }
  assert.throws(
    () => buildOpenAIClientOptions({ ...LLM_DEFAULTS, provider: "opencode-go" }, {}),
    /OPENCODE_GO_API_KEY/,
  );
});

test("OpenCode-Go-Antwort nutzt SSE und behält Request-ID und Modelltelemetrie", async () => {
  let requestBody: Record<string, unknown> = {};
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      requestBody = JSON.parse(body);
      if (requestBody.stream === true) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "x-request-id": "fake-request-id",
        });
        response.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-fake",
            object: "chat.completion.chunk",
            created: 1,
            model: "deepseek-v4-flash-served",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "fer" },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        response.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-fake",
            object: "chat.completion.chunk",
            created: 1,
            model: "deepseek-v4-flash-served",
            choices: [
              {
                index: 0,
                delta: { content: "tig" },
                finish_reason: "stop",
              },
            ],
          })}\n\n`,
        );
        response.end("data: [DONE]\n\n");
        return;
      }
      response.writeHead(200, {
        "content-type": "application/json",
        "x-request-id": "fake-request-id",
      });
      response.end(
        JSON.stringify({
          id: "chatcmpl-fake",
          object: "chat.completion",
          created: 1,
          model: "deepseek-v4-flash-served",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "fertig" },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const llm = createLlm(
      "deepseek-v4-flash",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "opencode-go", maxAttempts: 1 },
      undefined,
      {
        OPENCODE_GO_API_KEY: "fake-secret",
        OPENCODE_GO_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
      },
    );

    assert.equal(await llm("sys", "prompt", "opencode-go-test"), "fertig");
    assert.equal(requestBody?.model, "deepseek-v4-flash");
    assert.equal(requestBody?.stream, true);
    assert.deepEqual(requestBody?.stream_options, { include_usage: true });
    assert.equal(requestBody?.thinking, undefined);
    assert.equal(requestBody?.reasoning, undefined);
    assert.equal(requestBody?.chat_template_kwargs, undefined);
    assert.equal(llm.callLog[0].requestId, "fake-request-id");
    assert.equal(llm.callLog[0].responseModel, "deepseek-v4-flash-served");
    assert.equal(llm.callLog[0].streamed, true);
    assert.equal(llm.callLog[0].inputTokens, null);
    assert.equal(llm.callLog[0].outputTokens, null);
    assert.deepEqual(llm.usage, {
      calls: 1,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      reasoningTokens: null,
      cachedInputTokens: 0,
      visibleOutputTokens: null,
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("OpenRouter nutzt ausschließlich den vereinheitlichten Reasoning-Parameter", () => {
  const enabled = buildChatCompletionRequest("qwen/model:free", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "openrouter",
    thinking: "enabled",
    reasoningEffort: "max",
  });
  assert.deepEqual(enabled.reasoning, { effort: "max" });
  assert.deepEqual(enabled.provider, {
    sort: "price",
    quantizations: ["fp8", "fp16", "bf16", "fp32"],
  });
  assert.equal(enabled.temperature, undefined);
  assert.equal(enabled.thinking, undefined);
  assert.equal(enabled.chat_template_kwargs, undefined);
  assert.equal(
    effectiveReasoningEffort({
      ...LLM_DEFAULTS,
      provider: "openrouter",
      reasoningEffort: "low",
    }),
    "low",
  );

  const disabled = buildChatCompletionRequest("qwen/model:free", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "openrouter",
    thinking: "disabled",
  });
  assert.deepEqual(disabled.reasoning, { effort: "none" });
  assert.equal(disabled.temperature, 0);
});

test("reasoningMaxTokens geht nur gesetzt als reasoning.max_tokens an OpenRouter", () => {
  const mit = buildChatCompletionRequest("z-ai/glm-5.3-flash:free", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "openrouter",
    thinking: "enabled",
    reasoningEffort: "high",
    maxOutputTokens: 32768,
    reasoningMaxTokens: 8192,
  });
  assert.deepEqual(mit.reasoning, { max_tokens: 8192 });
  assert.equal(mit.max_tokens, 32768);

  const ohne = buildChatCompletionRequest("z-ai/glm-5.3-flash:free", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "openrouter",
    thinking: "enabled",
    reasoningEffort: "high",
  });
  assert.deepEqual(ohne.reasoning, { effort: "high" });
  assert.equal("max_tokens" in (ohne.reasoning ?? {}), false);
});

test("OpenRouter-Client setzt Endpunkt, Key und Routing-Metadatenheader", () => {
  const options = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "openrouter" },
    { OPENROUTER_API_KEY: "secret" },
  );
  assert.equal(options.baseURL, "https://openrouter.ai/api/v1");
  assert.equal(options.apiKey, "secret");
  assert.equal(
    (options.defaultHeaders as Record<string, string>)["X-OpenRouter-Metadata"],
    "enabled",
  );
  assert.equal(options.maxRetries, 0);
});

test("OpenRouter-Modellliste enthält nur konkrete kostenlose Modelle", async () => {
  let requestedUrl = "";
  let authorization = "";
  const models = await listProviderModels("openrouter", {
    env: { OPENROUTER_API_KEY: "secret" },
    fetch: async (input, init) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(
        JSON.stringify({
          data: [
            { id: "paid/model" },
            { id: "zeta/model:free" },
            { id: "openrouter/free" },
            { id: "alpha/model:free" },
            { id: "alpha/model:free" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  assert.equal(new URL(requestedUrl).pathname, "/api/v1/models");
  assert.equal(new URL(requestedUrl).searchParams.get("output_modalities"), "text");
  assert.equal(new URL(requestedUrl).searchParams.get("max_price"), "0");
  assert.equal(authorization, "Bearer secret");
  assert.deepEqual(models, ["alpha/model:free", "zeta/model:free"]);
});

test("Providerprüfung verwendet getrennte Credential-Namen", () => {
  assert.throws(() => assertProviderEnvironment(["deepseek"], {}), /DEEPSEEK_API_KEY/);
  assert.throws(() => assertProviderEnvironment(["opencode-go"], {}), /OPENCODE_GO_API_KEY/);
  assert.throws(() => assertProviderEnvironment(["opencode-zen"], {}), /OPENCODE_ZEN_API_KEY/);
  assert.throws(
    () => assertProviderEnvironment(["openai-compatible"], {}),
    /OPENAI_BASE_URL\/OPENAI_API_KEY/,
  );
  assert.throws(() => assertProviderEnvironment(["openrouter"], {}), /OPENROUTER_API_KEY/);
  assert.doesNotThrow(() =>
    assertProviderEnvironment(["deepseek"], { DEEPSEEK_API_KEY: "secret" }),
  );
  assert.doesNotThrow(() =>
    assertProviderEnvironment(["opencode-go"], { OPENCODE_GO_API_KEY: "secret" }),
  );
  assert.doesNotThrow(() =>
    assertProviderEnvironment(["opencode-zen"], { OPENCODE_GO_API_KEY: "shared-secret" }),
  );
  assert.doesNotThrow(() =>
    assertProviderEnvironment(["openai-compatible"], {
      OPENAI_BASE_URL: "http://h200.test/v1",
      OPENAI_API_KEY: "secret",
    }),
  );
  assert.doesNotThrow(() =>
    assertProviderEnvironment(["openai-compatible"], {
      VLLM_MANAGER_URL: "http://manager.test",
      VLLM_MANAGER_TOKEN: "secret",
    }),
  );
  assert.throws(
    () =>
      assertProviderEnvironment(["openai-compatible"], {
        OPENAI_BASE_URL: "http://h200.test/v1",
        VLLM_MANAGER_TOKEN: "secret",
      }),
    /Vollständiges/,
  );
  assert.doesNotThrow(() =>
    assertProviderEnvironment(["openrouter"], { OPENROUTER_API_KEY: "secret" }),
  );
});

test("Z.ai sendet thinking und reasoning_effort nativ und nutzt eigene Credentials", () => {
  const enabled = buildChatCompletionRequest("glm-5.3-flash", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "zai",
    thinking: "enabled",
    reasoningEffort: "medium",
    temperature: 0.6,
  });
  assert.deepEqual(enabled.thinking, { type: "enabled" });
  assert.equal(enabled.reasoning_effort, "medium");
  assert.equal(enabled.temperature, undefined);
  assert.equal(enabled.reasoning, undefined);
  assert.equal(enabled.provider, undefined);
  assert.equal(
    effectiveReasoningEffort({ provider: "zai", thinking: "enabled", reasoningEffort: "medium" }),
    "medium",
  );

  const disabled = buildChatCompletionRequest("glm-5.3-flash", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "zai",
    thinking: "disabled",
    temperature: 0.6,
  });
  assert.deepEqual(disabled.thinking, { type: "disabled" });
  assert.equal(disabled.temperature, 0.6);
  assert.equal(disabled.reasoning_effort, undefined);

  assert.throws(() => assertProviderEnvironment(["zai"], {}), /ZAI_API_KEY/);
  const client = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "zai" },
    { ZAI_API_KEY: "k" },
  );
  assert.equal(client.baseURL, "https://api.z.ai/api/paas/v4");
  assert.equal(client.apiKey, "k");
});

test("DeepSeek und OpenAI-kompatible Endpunkte behalten ihre Request-Semantik", () => {
  const deepseek = buildChatCompletionRequest("deepseek-model", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "deepseek",
  });
  assert.deepEqual(deepseek.thinking, { type: "enabled" });
  assert.equal(deepseek.reasoning_effort, "high");
  assert.equal(deepseek.reasoning, undefined);
  assert.equal(deepseek.chat_template_kwargs, undefined);

  const compatible = buildChatCompletionRequest("qwen-model", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "openai-compatible",
  });
  assert.deepEqual(compatible.chat_template_kwargs, { enable_thinking: true });
  assert.equal(compatible.temperature, 0);
  assert.equal(compatible.thinking, undefined);
  assert.equal(compatible.reasoning, undefined);

  const deepseekClient = buildOpenAIClientOptions(LLM_DEFAULTS, {
    DEEPSEEK_API_KEY: "secret",
  });
  assert.equal(deepseekClient.baseURL, "https://api.deepseek.com");
  const compatibleClient = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "openai-compatible" },
    { OPENAI_BASE_URL: "http://h200.test/v1", OPENAI_API_KEY: "secret" },
  );
  assert.equal(compatibleClient.baseURL, "http://h200.test/v1");
  const managerClient = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "openai-compatible" },
    {
      VLLM_MANAGER_URL: "http://manager.test/",
      VLLM_MANAGER_TOKEN: "manager-secret",
    },
  );
  assert.equal(managerClient.baseURL, "http://manager.test/v1");
  assert.equal(managerClient.apiKey, "manager-secret");
});

test("effektive Parameter folgen der tatsächlich gesendeten Provider-Semantik", () => {
  const openrouter = { ...LLM_DEFAULTS, provider: "openrouter" as const };
  assert.equal(effectiveTemperature(openrouter), null);
  assert.equal(effectiveReasoningEffort(openrouter), "high");
  const deepseek = { ...LLM_DEFAULTS, provider: "deepseek" as const };
  assert.equal(effectiveTemperature(deepseek), null);
  assert.equal(effectiveReasoningEffort(deepseek), "high");
  const h200 = { ...LLM_DEFAULTS, provider: "openai-compatible" as const };
  assert.equal(effectiveTemperature(h200), 0);
  assert.equal(effectiveReasoningEffort(h200), null);
  const opencodeGo = { ...LLM_DEFAULTS, provider: "opencode-go" as const };
  assert.equal(effectiveTemperature(opencodeGo), 0);
  assert.equal(effectiveReasoningEffort(opencodeGo), null);
  const opencodeZen = { ...LLM_DEFAULTS, provider: "opencode-zen" as const };
  assert.equal(effectiveTemperature(opencodeZen), 0);
  assert.equal(effectiveReasoningEffort(opencodeZen), null);
});

test("abgerissene JSON-Antworten gelten als transienter Transportfehler", async () => {
  const { isRetryableLlmError } = await import("./llm.js");
  const truncated = new SyntaxError("Unexpected end of JSON input");
  assert.equal(isRetryableLlmError(truncated), true);
  assert.equal(isRetryableLlmError(new TypeError("terminated", { cause: truncated })), true);
  assert.equal(isRetryableLlmError(new SyntaxError("Unexpected token '<'")), false);
});

test("Stream-Timeout des vLLM-Managers gilt als transient, andere statuslose APIErrors nicht", () => {
  const managerTimeout = new OpenAI.APIError(undefined, "Stream timed out", undefined, undefined);
  assert.equal(managerTimeout.message, '"Stream timed out"');
  assert.equal(isRetryableLlmError(managerTimeout), true);
  assert.equal(isRetryableLlmError(new TypeError("terminated", { cause: managerTimeout })), true);
  assert.equal(
    isRetryableLlmError(
      new OpenAI.APIError(undefined, "context length exceeded", undefined, undefined),
    ),
    false,
  );
  assert.equal(isRetryableLlmError(new Error("Stream timed out")), false);
});

test("Stream-Timeout des Managers wird als derselbe Request wiederholt und ist budgetneutral", async () => {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      bodies.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (bodies.length === 1) {
        response.end(`data: ${JSON.stringify({ error: "Stream timed out" })}\n\n`);
        return;
      }
      const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-retry",
          object: "chat.completion.chunk",
          created: 1,
          model: "glm-5.3-flash",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`;
      response.write(chunk({ content: "fertig" }, "stop"));
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const llm = createLlm(
      "glm-5.3-flash",
      new Logger(),
      {
        ...LLM_DEFAULTS,
        provider: "zai",
        reasoningEffort: "low",
        maxAttempts: 3,
        backoffBaseMs: 1,
        backoffMaxMs: 1,
      },
      undefined,
      { ZAI_API_KEY: "fake-secret", ZAI_BASE_URL: `http://127.0.0.1:${address.port}/v1` },
    );
    assert.equal(await llm("sys", "prompt", "manager-timeout"), "fertig");
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1], bodies[0]);
    assert.equal(llm.usage.calls, 1);
    assert.equal(llm.callLog.length, 1);
    assert.equal(llm.callLog[0].retries, 1);
    assert.equal(llm.callLog[0].attemptLog[0].status, "retryable-error");
    assert.equal(llm.callLog[0].attemptLog[0].error, '"Stream timed out"');
    assert.equal(llm.failedCallLog.length, 0);
  } finally {
    server.close();
  }
});

const STREAM_ABORT_MESSAGE =
  "stream error: stream disconnected before completion: stream closed before response.completed";

test("Fehler-Event über abgerissenen Upstream-Stream gilt als transient", () => {
  const aborted = new OpenAI.APIError(
    undefined,
    { message: STREAM_ABORT_MESSAGE, type: "server_error" },
    undefined,
    undefined,
  );
  assert.equal(aborted.message, STREAM_ABORT_MESSAGE);
  assert.equal(isRetryableLlmError(aborted), true);
  assert.equal(
    isRetryableLlmError(
      new OpenAI.APIError(undefined, "stream closed by upstream", undefined, undefined),
    ),
    true,
  );
  assert.equal(isRetryableLlmError(new Error(STREAM_ABORT_MESSAGE)), false);
  assert.equal(
    isRetryableLlmError(
      new OpenAI.APIError(400, { message: STREAM_ABORT_MESSAGE }, undefined, undefined),
    ),
    false,
  );
});

async function withStreamAbortServer(
  failures: number,
  run: (baseUrl: string, bodies: string[]) => Promise<void>,
): Promise<void> {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      bodies.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-abort",
          object: "chat.completion.chunk",
          created: 1,
          model: "stream-model",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`;
      if (bodies.length <= failures) {
        response.write(chunk({ content: "halb" }, null));
        response.end(
          `data: ${JSON.stringify({ error: { message: STREAM_ABORT_MESSAGE, type: "server_error" } })}\n\n`,
        );
        return;
      }
      response.write(chunk({ content: "fertig" }, "stop"));
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    await run(`http://127.0.0.1:${address.port}/v1`, bodies);
  } finally {
    server.close();
  }
}

function streamAbortLlm(baseUrl: string) {
  return createLlm(
    "stream-model",
    new Logger(),
    {
      ...LLM_DEFAULTS,
      provider: "openai-compatible",
      maxAttempts: 3,
      backoffBaseMs: 1,
      backoffMaxMs: 1,
    },
    undefined,
    { OPENAI_API_KEY: "fake-secret", OPENAI_BASE_URL: baseUrl, OPENAI_STREAM: "1" },
  );
}

test("abgerissener Upstream-Stream wird als derselbe Request wiederholt", async () => {
  await withStreamAbortServer(1, async (baseUrl, bodies) => {
    const llm = streamAbortLlm(baseUrl);
    assert.equal(await llm("sys", "prompt", "stream-abort"), "fertig");
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1], bodies[0]);
    assert.equal(llm.callLog.length, 1);
    assert.equal(llm.callLog[0].retries, 1);
    assert.equal(llm.callLog[0].attemptLog[0].status, "retryable-error");
    assert.equal(llm.callLog[0].attemptLog[0].error, STREAM_ABORT_MESSAGE);
    assert.equal(llm.callLog[0].attemptLog[0].httpStatus, null);
    assert.equal(llm.failedCallLog.length, 0);
  });
});

test("dauerhaft abgerissener Upstream-Stream endet nach maxAttempts als erschöpfter transienter Fehler", async () => {
  await withStreamAbortServer(Number.POSITIVE_INFINITY, async (baseUrl, bodies) => {
    const llm = streamAbortLlm(baseUrl);
    await assert.rejects(llm("sys", "prompt", "stream-abort-dauerhaft"), (error: unknown) => {
      assert(error instanceof OpenAI.APIError);
      assert.equal(error.message, STREAM_ABORT_MESSAGE);
      assert.equal(isRetryableLlmError(error), true);
      return true;
    });
    assert.equal(bodies.length, 3);
    assert.equal(llm.callLog.length, 0);
    assert.equal(llm.failedCallLog.length, 1);
    assert.equal(llm.failedCallLog[0].retryExhausted, "max-attempts");
    assert.deepEqual(
      llm.failedCallLog[0].attemptLog.map((attempt) => attempt.status),
      ["retryable-error", "retryable-error", "retryable-error"],
    );
  });
});

test("Fehler-Body ohne choices wird status-basiert klassifiziert", async () => {
  const { assertCompletionHasChoices, isRetryableLlmError } = await import("./llm.js");
  assert.doesNotThrow(() => assertCompletionHasChoices({ choices: [{ message: {} }] }));

  const transient = (body: any) => {
    try {
      assertCompletionHasChoices(body);
      throw new Error("hätte werfen müssen");
    } catch (error) {
      return isRetryableLlmError(error);
    }
  };
  assert.equal(transient({ error: { message: "rate limited", code: 429 } }), true);
  assert.equal(transient({ error: { message: "upstream", code: 502 } }), true);
  assert.equal(transient({}), true);
  assert.equal(transient({ error: { message: "bad request", code: 400 } }), false);
});

test("Kontingent-429 wartet bis zum Reset statt Versuche zu verbrennen", () => {
  assert.equal(
    usageLimitResetMs("429 5-hour usage limit reached. Resets in 1hr 22min."),
    84 * 60_000,
  );
  assert.equal(usageLimitResetMs("usage limit reached. Resets in 45min"), 47 * 60_000);
  assert.equal(usageLimitResetMs("usage limit reached."), 30 * 60_000);
  assert.equal(usageLimitResetMs("usage limit reached. Resets in 9hr 59min"), 150 * 60_000);
  assert.equal(usageLimitResetMs("503 Service Unavailable"), null);
});

test("Streaming sammelt reasoning_content und persistiert es im Rohdump", async () => {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-reasoning",
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-v4-flash-served",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk({ role: "assistant", reasoning_content: "denk" }, null));
      response.write(chunk({ reasoning_content: "-weiter" }, null));
      response.write(chunk({ content: "" }, "length"));
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), "llm-reasoning-"));
  try {
    const llm = createLlm(
      "deepseek-v4-flash",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "opencode-go", maxAttempts: 1 },
      rawDir,
      {
        OPENCODE_GO_API_KEY: "fake-secret",
        OPENCODE_GO_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
      },
    );
    assert.equal(await llm("sys", "prompt", "reasoning-stream"), "");
    // TTFT muss am ersten Reasoning-Token hängen, nicht am (hier leeren) content.
    assert.notEqual(llm.callLog[0].timeToFirstTokenMs, null);
    const dumps = fs.readdirSync(path.join(rawDir, "llm"));
    assert.equal(dumps.length, 1);
    const parsed = JSON.parse(fs.readFileSync(path.join(rawDir, "llm", dumps[0]), "utf8"));
    assert.equal(parsed.reasoning, "denk-weiter");
    assert.equal(llm.callLog[0].providerReasoningChars, "denk-weiter".length);
    assert.equal(parsed.response, "");
    assert.equal(parsed.finishReason, "length");
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

/** Startet einen netzfreien OpenAI-kompatiblen Endpunkt, der genau einen Antworttext liefert. */
async function serveContent(content: string): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-inline",
          object: "chat.completion",
          created: 1,
          model: "qwen3.6-served",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

/** Netzfreier vLLM-Endpunkt, der je Request die nächste Antwort aus `replies` liefert. */
async function serveCompletions(
  replies: Array<{ message: Record<string, unknown>; usage: Record<string, unknown> }>,
): Promise<{ port: number; close(): Promise<void> }> {
  let index = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const reply = replies[Math.min(index++, replies.length - 1)];
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: `chatcmpl-${index}`,
          object: "chat.completion",
          created: 1,
          model: "qwen3.8-served",
          choices: [
            { index: 0, message: { role: "assistant", ...reply.message }, finish_reason: "stop" },
          ],
          usage: reply.usage,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

test("fehlende reasoning_tokens zählen weder als 0 noch als sichtbar; Länge des reasoning-Felds wird erfasst", async () => {
  const server = await serveCompletions([
    {
      message: { content: "Antwort", reasoning: "langes Denken" },
      usage: { prompt_tokens: 5, completion_tokens: 40, total_tokens: 45 },
    },
  ]);
  try {
    const llm = createLlm(
      "qwen3.8",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "openai-compatible", maxAttempts: 1 },
      undefined,
      { OPENAI_API_KEY: "fake-secret", OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
    );
    assert.equal(await llm("sys", "prompt", "vllm-reasoning"), "Antwort");
    const call = llm.callLog[0];
    assert.equal(call.outputTokens, 40);
    assert.equal(call.reasoningTokens, null);
    assert.equal(call.visibleOutputTokens, null);
    assert.equal(call.providerReasoningChars, "langes Denken".length);
    assert.equal(call.inlineReasoningChars, null);
    assert.equal(llm.usage.outputTokens, 40);
    assert.equal(llm.usage.reasoningTokens, null);
    assert.equal(llm.usage.visibleOutputTokens, null);
  } finally {
    await server.close();
  }
});

test("ohne Thinking gelten fehlende reasoning_tokens als 0 und die Completion als sichtbar", async () => {
  const server = await serveCompletions([
    {
      message: { content: "a" },
      usage: { prompt_tokens: 5, completion_tokens: 30, total_tokens: 35 },
    },
    {
      message: { content: "b" },
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    },
  ]);
  try {
    const llm = createLlm(
      "qwen3.8",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "openai-compatible", thinking: "disabled", maxAttempts: 1 },
      undefined,
      { OPENAI_API_KEY: "fake-secret", OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
    );
    await llm("sys", "prompt", "eins");
    await llm("sys", "prompt", "zwei");
    assert.equal(llm.callLog[0].reasoningTokens, 0);
    assert.equal(llm.callLog[0].visibleOutputTokens, 30);
    assert.equal(llm.callLog[1].visibleOutputTokens, 7);
    assert.equal(llm.usage.reasoningTokens, 0);
    assert.equal(llm.usage.visibleOutputTokens, 37);
  } finally {
    await server.close();
  }
});

test("gemeldete reasoning_tokens werden summiert; ein Call ohne Angabe macht die Summe null", async () => {
  const reported = {
    message: { content: "a" },
    usage: {
      prompt_tokens: 5,
      completion_tokens: 30,
      total_tokens: 35,
      completion_tokens_details: { reasoning_tokens: 20 },
    },
  };
  const server = await serveCompletions([
    reported,
    reported,
    {
      message: { content: "b" },
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    },
  ]);
  try {
    const llm = createLlm(
      "qwen3.8",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "openai-compatible", maxAttempts: 1 },
      undefined,
      { OPENAI_API_KEY: "fake-secret", OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
    );
    await llm("sys", "prompt", "eins");
    await llm("sys", "prompt", "zwei");
    assert.equal(llm.callLog[0].visibleOutputTokens, 10);
    assert.equal(llm.callLog[0].providerReasoningChars, null);
    assert.equal(llm.usage.reasoningTokens, 40);
    assert.equal(llm.usage.visibleOutputTokens, 20);
    await llm("sys", "prompt", "drei");
    assert.equal(llm.usage.outputTokens, 67);
    assert.equal(llm.usage.reasoningTokens, null);
    assert.equal(llm.usage.visibleOutputTokens, null);
  } finally {
    await server.close();
  }
});

test("Inline-Reasoning wird am ersten </think> abgetrennt, der Rohdump bleibt vollständig", async () => {
  const raw = "CoT-Text</think>\nAntwort";
  const server = await serveContent(raw);
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), "llm-inline-"));
  try {
    const llm = createLlm(
      "qwen3.6",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "openai-compatible", maxAttempts: 1 },
      rawDir,
      { OPENAI_API_KEY: "fake-secret", OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
    );
    assert.equal(await llm("sys", "prompt", "inline-think"), "Antwort");
    assert.equal(llm.callLog[0].inlineReasoningChars, "CoT-Text".length);
    const dumps = fs.readdirSync(path.join(rawDir, "llm"));
    assert.equal(dumps.length, 1);
    const parsed = JSON.parse(fs.readFileSync(path.join(rawDir, "llm", dumps[0]), "utf8"));
    assert.equal(parsed.response, raw);
  } finally {
    await server.close();
  }
});

test("Antwort ohne </think> bleibt unverändert", async () => {
  const server = await serveContent("nur Antwort");
  try {
    const llm = createLlm(
      "qwen3.6",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "openai-compatible", maxAttempts: 1 },
      undefined,
      { OPENAI_API_KEY: "fake-secret", OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
    );
    assert.equal(await llm("sys", "prompt", "kein-think"), "nur Antwort");
    assert.equal(llm.callLog[0].inlineReasoningChars, null);
  } finally {
    await server.close();
  }
});

/** Stream, der seine Chunks zeitgesteuert liefert und auf `controller.abort()` mit einem
 *  AbortError reagiert — genau das Verhalten des SDK-Streams. */
class FakeStream {
  readonly controller = new AbortController();

  constructor(
    private readonly script: Array<{ delayMs: number; chunk: unknown }>,
    private readonly hangAfter: boolean,
  ) {}

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    for (const step of this.script) {
      await this.wait(step.delayMs);
      yield step.chunk;
    }
    if (this.hangAfter) await this.wait(60_000);
  }

  private wait(ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("Stream abgebrochen"), { name: "AbortError" }));
      };
      const timer = setTimeout(() => {
        this.controller.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      this.controller.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

function streamChunk(delta: Record<string, unknown>, finishReason: string | null) {
  return {
    id: "chatcmpl-idle",
    object: "chat.completion.chunk",
    created: 1,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function fakeStreamingClient(stream: FakeStream) {
  return {
    chat: {
      completions: {
        create: () => ({
          withResponse: async () => ({
            data: stream,
            response: { headers: new Headers() },
            request_id: null,
          }),
        }),
      },
    },
  } as any;
}

test("Streaming bricht ab, wenn der Stream länger als idleTimeoutMs keine Daten liefert", async () => {
  const stream = new FakeStream(
    [{ delayMs: 0, chunk: streamChunk({ content: "fer" }, null) }],
    true,
  );
  await assert.rejects(
    () => requestCompletion(fakeStreamingClient(stream), {} as any, true, Date.now(), 50),
    (error: any) => {
      assert.equal(error.status, 502);
      assert.match(String(error.message), /ohne Daten/);
      return true;
    },
  );
});

test("Streaming läuft durch, solange die Chunkabstände unter idleTimeoutMs bleiben", async () => {
  const stream = new FakeStream(
    [
      { delayMs: 10, chunk: streamChunk({ content: "fer" }, null) },
      { delayMs: 10, chunk: streamChunk({ content: "ti" }, null) },
      { delayMs: 10, chunk: streamChunk({ content: "g" }, null) },
      { delayMs: 10, chunk: streamChunk({}, "stop") },
    ],
    false,
  );
  const response = await requestCompletion(
    fakeStreamingClient(stream),
    {} as any,
    true,
    Date.now(),
    50,
  );
  assert.equal(response.data.choices[0].message.content, "fertig");
  assert.equal(response.data.choices[0].finish_reason, "stop");
  assert.equal(response.streamed, true);
});

test("Sampling-Felder gehen nur gesetzt in den Request, top_k nur an vLLM", () => {
  const sampling = { topP: 0.95, topK: 20, presencePenalty: 0, samplingSeed: 20260821 } as const;

  const vllm = buildChatCompletionRequest("qwen-model", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "openai-compatible",
    ...sampling,
  });
  assert.equal(vllm.top_p, 0.95);
  assert.equal(vllm.top_k, 20);
  assert.equal(vllm.presence_penalty, 0);
  assert.equal(vllm.seed, 20260821);

  const opencode = buildChatCompletionRequest("deepseek-v4-flash", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "opencode-go",
    ...sampling,
  });
  assert.equal(opencode.top_p, 0.95);
  assert.equal(opencode.top_k, undefined);
  assert.equal(opencode.presence_penalty, 0);
  assert.equal(opencode.seed, 20260821);

  for (const provider of ["openai-compatible", "opencode-go", "deepseek", "openrouter"] as const) {
    const ohne = buildChatCompletionRequest("qwen-model", "sys", "prompt", {
      ...LLM_DEFAULTS,
      provider,
      thinking: "disabled",
    });
    for (const key of ["top_p", "top_k", "presence_penalty", "seed"] as const) {
      assert.equal(key in ohne, false, `${provider} sendet ${key} ohne Konfiguration`);
    }
  }
});

test("Thinking-Provider ohne temperature senden auch keine Sampling-Felder", () => {
  const sampling = { topP: 0.95, topK: 20, presencePenalty: 0, samplingSeed: 1 } as const;
  for (const provider of ["deepseek", "openrouter"] as const) {
    const request = buildChatCompletionRequest("deepseek-model", "sys", "prompt", {
      ...LLM_DEFAULTS,
      provider,
      thinking: "enabled",
      ...sampling,
    });
    assert.equal(request.temperature, undefined);
    for (const key of ["top_p", "top_k", "presence_penalty", "seed"] as const) {
      assert.equal(key in request, false, `${provider} sendet ${key} im Thinking-Modus`);
    }
  }
});

test("OpenRouter-Provider-Routing ersetzt gesetzt die Preissortierung und geht nur an OpenRouter", () => {
  const routing = { sort: "throughput" as const, order: ["deepinfra"] };
  const ohne = buildChatCompletionRequest("qwen/model:free", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "openrouter",
  });
  assert.deepEqual(ohne.provider, {
    sort: "price",
    quantizations: ["fp8", "fp16", "bf16", "fp32"],
  });

  for (const thinking of ["enabled", "disabled"] as const) {
    const request = buildChatCompletionRequest("qwen/model:free", "sys", "prompt", {
      ...LLM_DEFAULTS,
      provider: "openrouter",
      thinking,
      providerRouting: routing,
    });
    assert.deepEqual(request.provider, routing);
  }

  const deepseek = buildChatCompletionRequest("deepseek-model", "sys", "prompt", {
    ...LLM_DEFAULTS,
    provider: "deepseek",
    providerRouting: routing,
  });
  assert.equal(deepseek.provider, undefined);
});

test("OpenRouter-Opt-ins: Sampling und reasoning.enabled bei Thinking nur, wenn gesetzt", () => {
  const base = {
    ...LLM_DEFAULTS,
    provider: "openrouter" as const,
    thinking: "enabled" as const,
    temperature: 0.6,
    reasoningEffort: "low" as const,
    topP: 0.95,
  };
  const ohne = buildChatCompletionRequest("google/gemma-4-31b-it", "sys", "prompt", base);
  assert.equal("temperature" in ohne, false);
  assert.equal("top_p" in ohne, false);
  assert.deepEqual(ohne.reasoning, { effort: "low" });
  assert.equal(effectiveTemperature(base), null);
  assert.equal(effectiveReasoningEffort(base), "low");

  const mit = {
    ...base,
    sendSamplingWithThinking: true as const,
    reasoningMode: "enabled" as const,
  };
  const request = buildChatCompletionRequest("google/gemma-4-31b-it", "sys", "prompt", mit);
  assert.equal(request.temperature, 0.6);
  assert.equal(request.top_p, 0.95);
  assert.deepEqual(request.reasoning, { enabled: true });
  assert.equal(effectiveTemperature(mit), 0.6);
  assert.equal(effectiveReasoningEffort(mit), null);

  const nurSampling = buildChatCompletionRequest("google/gemma-4-31b-it", "sys", "prompt", {
    ...base,
    sendSamplingWithThinking: true,
  });
  assert.equal(nurSampling.temperature, 0.6);
  assert.deepEqual(nurSampling.reasoning, { effort: "low" });
});

test("Z.ai-Opt-in: temperature und top_p bei Thinking nur, wenn gesetzt; ohne Opt-in byteidentisch", () => {
  const base = {
    ...LLM_DEFAULTS,
    provider: "zai" as const,
    thinking: "enabled" as const,
    temperature: 0.6,
    reasoningEffort: "low" as const,
    maxOutputTokens: 65536,
    topP: 0.95,
  };
  const ohne = buildChatCompletionRequest("glm-5.3-flash", "sys", "prompt", base);
  assert.equal(
    JSON.stringify(ohne),
    JSON.stringify({
      model: "glm-5.3-flash",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "prompt" },
      ],
      max_tokens: 65536,
      thinking: { type: "enabled" },
      reasoning_effort: "low",
    }),
  );
  assert.equal(effectiveTemperature(base), null);

  const mit = { ...base, sendSamplingWithThinking: true as const, reasoningEffort: "max" as const };
  const request = buildChatCompletionRequest("glm-5.3-flash", "sys", "prompt", mit);
  assert.equal(request.temperature, 0.6);
  assert.equal(request.top_p, 0.95);
  assert.deepEqual(request.thinking, { type: "enabled" });
  assert.equal(request.reasoning_effort, "max");
  for (const key of ["top_k", "presence_penalty", "seed", "reasoning", "provider"])
    assert.equal(key in request, false);
  assert.equal(effectiveTemperature(mit), 0.6);
  assert.equal(effectiveReasoningEffort(mit), "max");

  const ohneTopP = buildChatCompletionRequest("glm-5.3-flash", "sys", "prompt", {
    ...mit,
    topP: undefined,
  });
  assert.equal(ohneTopP.temperature, 0.6);
  assert.equal("top_p" in ohneTopP, false);
});

/** Client, dessen Antwort nie eintrifft; er bricht ausschliesslich über das Abort-Signal ab. */
function neverRespondingClient() {
  return {
    chat: {
      completions: {
        create: (_request: unknown, options?: { signal?: AbortSignal }) => ({
          withResponse: () =>
            new Promise((_resolve, reject) => {
              options?.signal?.addEventListener("abort", () =>
                reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
              );
            }),
        }),
      },
    },
  } as any;
}

test("Wall-Clock-Deckel bricht einen nie endenden Request retrybar ab", async () => {
  for (const stream of [false, true]) {
    await assert.rejects(
      () => requestCompletion(neverRespondingClient(), {} as any, stream, Date.now(), 20),
      (error: any) => {
        assert.equal(error.status, 502);
        assert.match(String(error.message), /nach 0s Gesamtdauer abgebrochen/);
        assert.equal(isRetryableLlmError(error), true);
        return true;
      },
    );
  }
});

test("leere Antwort mit finish_reason=stop gilt als transienter Providerfehler", async () => {
  const server = await serveContent("   ");
  try {
    const llm = createLlm(
      "qwen3.6",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "openai-compatible", maxAttempts: 1 },
      undefined,
      { OPENAI_API_KEY: "fake-secret", OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
    );
    await assert.rejects(() => llm("sys", "prompt", "leer"), /enthält keinen Text/);
    assert.equal(llm.callLog.length, 0);
    assert.equal(llm.failedCallLog.length, 1);
    assert.equal(llm.failedCallLog[0].retryExhausted, "max-attempts");
    assert.equal(llm.usage.calls, 0);
  } finally {
    await server.close();
  }
});

test("modeOf erkennt versionierte Flash-Modelle als thinking, GLM bleibt unbekannt", () => {
  assert.equal(modeOf("deepseek-v4.1-flash"), "thinking");
  assert.equal(modeOf("deepseek-v4-flash"), "thinking");
  assert.equal(modeOf("deepseek-reasoner"), "thinking");
  assert.equal(modeOf("deepseek-chat"), "non-thinking");
  assert.equal(modeOf("z-ai/glm-5"), "unbekannt");
});

test("Z.ai-Antwort kommt per SSE, damit lange Reasoning-Antworten nicht am Gateway-Timeout enden", async () => {
  let requestBody: Record<string, unknown> = {};
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      requestBody = JSON.parse(body);
      const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-zai",
          object: "chat.completion.chunk",
          created: 1,
          model: "glm-5.3-flash",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk({ role: "assistant", reasoning_content: "denke" }, null));
      response.write(chunk({ content: "fertig" }, "stop"));
      response.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-zai",
          object: "chat.completion.chunk",
          created: 1,
          model: "glm-5.3-flash",
          choices: [],
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const llm = createLlm(
      "glm-5.3-flash",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "zai", reasoningEffort: "low", maxAttempts: 1 },
      undefined,
      { ZAI_API_KEY: "fake-secret", ZAI_BASE_URL: `http://127.0.0.1:${address.port}/v1` },
    );
    assert.equal(await llm("sys", "prompt", "zai-test"), "fertig");
    assert.equal(requestBody?.stream, true);
    assert.deepEqual(requestBody?.stream_options, { include_usage: true });
    assert.equal(llm.callLog[0].streamed, true);
    assert.equal(llm.callLog[0].outputTokens, 3);
  } finally {
    server.close();
  }
});

test("vLLM-Chat-Template: reasoning_effort nur mit Opt-in; ohne byteidentisch", () => {
  const base = {
    ...LLM_DEFAULTS,
    provider: "openai-compatible" as const,
    thinking: "enabled" as const,
    temperature: 0.6,
    reasoningEffort: "low" as const,
    maxOutputTokens: 65536,
    topP: 0.95,
    topK: 20,
    presencePenalty: 1.5,
  };
  const ohneJson = JSON.stringify({
    model: "Qwen/Qwen3.8-27B:256k",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "prompt" },
    ],
    max_tokens: 65536,
    temperature: 0.6,
    top_p: 0.95,
    top_k: 20,
    presence_penalty: 1.5,
    chat_template_kwargs: { enable_thinking: true },
  });
  const ohne = buildChatCompletionRequest("Qwen/Qwen3.8-27B:256k", "sys", "prompt", base);
  assert.equal(JSON.stringify(ohne), ohneJson);
  // Ohne Opt-in ging reasoningEffort für vLLM nie in den Request; die Provenienz bleibt null.
  assert.equal(effectiveReasoningEffort(base), null);

  for (const stufe of ["xhigh", "medium", "low"] as const) {
    const mit = { ...base, chatTemplateReasoningEffort: stufe };
    const request = buildChatCompletionRequest("Qwen/Qwen3.8-27B:256k", "sys", "prompt", mit);
    assert.equal(
      JSON.stringify(request),
      ohneJson.replace(
        '"chat_template_kwargs":{"enable_thinking":true}',
        `"chat_template_kwargs":{"enable_thinking":true,"reasoning_effort":"${stufe}"}`,
      ),
    );
    for (const key of ["reasoning_effort", "reasoning", "thinking"])
      assert.equal(key in request, false);
    assert.equal(effectiveReasoningEffort(mit), stufe);
    assert.equal(effectiveTemperature(mit), 0.6);
  }
});

test("openai-compatible: natives reasoning_effort nur mit OPENAI_NATIVE_REASONING_EFFORT=1", () => {
  const base = {
    ...LLM_DEFAULTS,
    provider: "openai-compatible" as const,
    thinking: "enabled" as const,
    temperature: 0.6,
    reasoningEffort: "medium" as const,
    maxOutputTokens: 65536,
    topP: 0.95,
    topK: 20,
    presencePenalty: 1.5,
  };
  const kopf = {
    model: "modell",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "prompt" },
    ],
    max_tokens: 65536,
    temperature: 0.6,
    top_p: 0.95,
    top_k: 20,
    presence_penalty: 1.5,
  };
  const build = (options: Parameters<typeof buildChatCompletionRequest>[3]) =>
    JSON.stringify(buildChatCompletionRequest("modell", "sys", "prompt", options));

  assert.equal(
    build(base),
    JSON.stringify({ ...kopf, chat_template_kwargs: { enable_thinking: true } }),
  );

  const nativ = { ...base, nativeReasoningEffort: true as const };
  assert.equal(build(nativ), JSON.stringify({ ...kopf, reasoning_effort: "medium" }));
  assert.equal(effectiveReasoningEffort(nativ), "medium");
  assert.equal(effectiveTemperature(nativ), 0.6);

  const aus = { ...nativ, thinking: "disabled" as const };
  assert.equal(build(aus), JSON.stringify(kopf));
  assert.equal(effectiveReasoningEffort(aus), null);

  assert.throws(
    () => build({ ...nativ, chatTemplateReasoningEffort: "low" }),
    /OPENAI_NATIVE_REASONING_EFFORT=1 und chatTemplateReasoningEffort schließen sich aus/,
  );

  // Andere Provider ignorieren das Feld vollständig.
  for (const provider of ["deepseek", "openrouter", "opencode-go", "zai"] as const) {
    const ohne = { ...base, provider };
    assert.equal(build({ ...ohne, nativeReasoningEffort: true }), build(ohne));
    assert.equal(
      effectiveReasoningEffort({ ...ohne, nativeReasoningEffort: true }),
      effectiveReasoningEffort(ohne),
    );
  }
});

test("createLlm liest OPENAI_NATIVE_REASONING_EFFORT nur für openai-compatible aus der Umgebung", () => {
  const endpunkt = { OPENAI_BASE_URL: "http://127.0.0.1:9/v1", OPENAI_API_KEY: "k" };
  const options = { provider: "openai-compatible" as const, thinking: "enabled" as const };
  const logger = new Logger();

  assert.equal(
    "nativeReasoningEffort" in createLlm("modell", logger, options, undefined, endpunkt).options,
    false,
  );
  for (const wert of ["0", "true", ""])
    assert.equal(
      createLlm("modell", logger, options, undefined, {
        ...endpunkt,
        OPENAI_NATIVE_REASONING_EFFORT: wert,
      }).options.nativeReasoningEffort,
      undefined,
    );

  const nativ = { ...endpunkt, OPENAI_NATIVE_REASONING_EFFORT: "1" };
  assert.equal(
    createLlm("modell", logger, options, undefined, nativ).options.nativeReasoningEffort,
    true,
  );
  assert.throws(
    () =>
      createLlm(
        "modell",
        logger,
        { ...options, chatTemplateReasoningEffort: "low" },
        undefined,
        nativ,
      ),
    /schließen sich aus/,
  );
  assert.equal(
    createLlm("deepseek-v4-flash", logger, { provider: "deepseek" }, undefined, {
      DEEPSEEK_API_KEY: "k",
      OPENAI_NATIVE_REASONING_EFFORT: "1",
    }).options.nativeReasoningEffort,
    undefined,
  );
});

test("Endpunkt-Eigenschaften kommen für Request und Provenienz aus derselben Umgebung", () => {
  const cfg = {
    provider: "openai-compatible" as const,
    thinking: "enabled" as const,
    reasoningEffort: "low" as const,
  };
  for (const env of [{}, { OPENAI_NATIVE_REASONING_EFFORT: "0" }, { OPENAI_STREAM: "true" }]) {
    assert.deepEqual(resolveLlmEndpointOptions("openai-compatible", env), {});
    assert.equal(effectiveReasoningEffortInEnvironment(cfg, env), effectiveReasoningEffort(cfg));
    assert.equal(effectiveReasoningEffortInEnvironment(cfg, env), null);
  }

  const nativ = { OPENAI_NATIVE_REASONING_EFFORT: "1", OPENAI_STREAM: "1" };
  assert.deepEqual(resolveLlmEndpointOptions("openai-compatible", nativ), {
    nativeReasoningEffort: true,
    streamResponse: true,
  });
  assert.equal(effectiveReasoningEffortInEnvironment(cfg, nativ), "low");
  assert.equal(
    effectiveReasoningEffortInEnvironment({ ...cfg, thinking: "disabled" }, nativ),
    null,
  );
  assert.equal(
    effectiveReasoningEffortInEnvironment({ ...cfg, chatTemplateReasoningEffort: "medium" }, {}),
    "medium",
  );

  for (const provider of ["deepseek", "openrouter", "opencode-go", "zai"] as const) {
    assert.deepEqual(resolveLlmEndpointOptions(provider, nativ), {});
    assert.equal(
      effectiveReasoningEffortInEnvironment({ ...cfg, provider }, nativ),
      effectiveReasoningEffort({ ...cfg, provider }),
    );
  }
});

type SseSchritt = Record<string, unknown> | "abbruch";

/** OpenAI-kompatibler Testendpunkt: JSON ohne `stream`, sonst je Request die nächste SSE-Folge. */
async function serveOpenAiCompatible(folgen: SseSchritt[][]): Promise<{
  env: Record<string, string>;
  bodies: string[];
  close(): Promise<void>;
}> {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      bodies.push(body);
      if (JSON.parse(body).stream !== true) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: "chatcmpl-json",
            object: "chat.completion",
            created: 1,
            model: "modell-served",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "fertig" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const schritt of folgen.shift() ?? []) {
        if (schritt === "abbruch") {
          response.destroy();
          return;
        }
        response.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-sse",
            object: "chat.completion.chunk",
            created: 1,
            model: "modell-served",
            ...schritt,
          })}\n\n`,
        );
      }
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    env: { OPENAI_API_KEY: "fake-secret", OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1` },
    bodies,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

const sseDelta = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});
const SSE_USAGE = {
  prompt_tokens: 7,
  completion_tokens: 12,
  total_tokens: 19,
  completion_tokens_details: { reasoning_tokens: 9 },
};
const STREAM_OPTIONS = {
  ...LLM_DEFAULTS,
  provider: "openai-compatible" as const,
  thinking: "enabled" as const,
  reasoningEffort: "low" as const,
  backoffBaseMs: 1,
};

function readSingleDump(rawDir: string): Record<string, any> {
  const dumps = fs.readdirSync(path.join(rawDir, "llm"));
  assert.equal(dumps.length, 1);
  return JSON.parse(fs.readFileSync(path.join(rawDir, "llm", dumps[0]), "utf8"));
}

test("OPENAI_STREAM=1 streamt openai-compatible; ohne die Variable bleibt der Request byteidentisch", async () => {
  const endpunkt = await serveOpenAiCompatible([
    [
      sseDelta({ role: "assistant", reasoning_content: "den" }),
      sseDelta({ reasoning_content: "ke" }),
      sseDelta({ content: "fer" }),
      sseDelta({ content: "tig" }, "stop"),
      { choices: [], usage: SSE_USAGE },
    ],
  ]);
  const ohneDir = fs.mkdtempSync(path.join(os.tmpdir(), "llm-openai-json-"));
  const mitDir = fs.mkdtempSync(path.join(os.tmpdir(), "llm-openai-sse-"));
  try {
    const ohne = createLlm("modell", new Logger(), STREAM_OPTIONS, ohneDir, endpunkt.env);
    assert.equal("streamResponse" in ohne.options, false);
    assert.equal(await ohne("sys", "prompt", "json"), "fertig");
    assert.equal(ohne.callLog[0].streamed, false);
    assert.equal(
      endpunkt.bodies[0],
      JSON.stringify(buildChatCompletionRequest("modell", "sys", "prompt", ohne.options)),
    );
    for (const wert of ["0", "true", ""])
      assert.equal(
        createLlm("modell", new Logger(), STREAM_OPTIONS, undefined, {
          ...endpunkt.env,
          OPENAI_STREAM: wert,
        }).options.streamResponse,
        undefined,
      );

    const mit = createLlm("modell", new Logger(), STREAM_OPTIONS, mitDir, {
      ...endpunkt.env,
      OPENAI_STREAM: "1",
    });
    assert.equal(mit.options.streamResponse, true);
    assert.equal(await mit("sys", "prompt", "sse"), "fertig");
    const { stream, stream_options, ...rest } = JSON.parse(endpunkt.bodies[1]);
    assert.equal(stream, true);
    assert.deepEqual(stream_options, { include_usage: true });
    assert.deepEqual(rest, JSON.parse(endpunkt.bodies[0]));
    assert.equal(mit.callLog[0].streamed, true);
    assert.equal(mit.callLog[0].finishReason, "stop");
    assert.equal(mit.callLog[0].inputTokens, 7);
    assert.equal(mit.callLog[0].outputTokens, 12);
    assert.equal(mit.callLog[0].providerReasoningChars, "denke".length);

    const jsonDump = readSingleDump(ohneDir);
    const sseDump = readSingleDump(mitDir);
    assert.equal(sseDump.response, "fertig");
    assert.equal(sseDump.reasoning, "denke");
    assert.equal(sseDump.finishReason, "stop");
    assert.deepEqual(sseDump.usage, SSE_USAGE);
    assert.equal(sseDump.streamed, true);
    assert.deepEqual(sseDump.request, jsonDump.request);
  } finally {
    await endpunkt.close();
  }
});

test("OPENAI_STREAM=1: leerer content bleibt eine gültige Antwort mit finish_reason und usage", async () => {
  const endpunkt = await serveOpenAiCompatible([
    [
      sseDelta({ role: "assistant", reasoning_content: "nur denken" }),
      sseDelta({ content: "" }, "length"),
      { choices: [], usage: SSE_USAGE },
    ],
  ]);
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), "llm-openai-sse-leer-"));
  try {
    const llm = createLlm("modell", new Logger(), { ...STREAM_OPTIONS, maxAttempts: 1 }, rawDir, {
      ...endpunkt.env,
      OPENAI_STREAM: "1",
    });
    assert.equal(await llm("sys", "prompt", "sse-leer"), "");
    const dump = readSingleDump(rawDir);
    assert.equal(dump.response, "");
    assert.equal(dump.reasoning, "nur denken");
    assert.equal(dump.finishReason, "length");
    assert.deepEqual(dump.usage, SSE_USAGE);
  } finally {
    await endpunkt.close();
  }
});

test("OPENAI_STREAM=1: Abbruch mitten im Stream ist transient und wird wiederholt", async () => {
  const endpunkt = await serveOpenAiCompatible([
    [sseDelta({ role: "assistant", content: "halb" }), "abbruch"],
    [sseDelta({ role: "assistant", content: "ganz" }, "stop"), { choices: [], usage: SSE_USAGE }],
    [sseDelta({ role: "assistant", content: "halb" }), "abbruch"],
  ]);
  const env = { ...endpunkt.env, OPENAI_STREAM: "1" };
  try {
    const llm = createLlm(
      "modell",
      new Logger(),
      { ...STREAM_OPTIONS, maxAttempts: 2 },
      undefined,
      env,
    );
    assert.equal(await llm("sys", "prompt", "sse-abbruch"), "ganz");
    assert.equal(llm.callLog[0].attempts, 2);
    assert.equal(llm.callLog[0].streamed, true);
    assert.equal(endpunkt.bodies.length, 2);

    const einmal = createLlm(
      "modell",
      new Logger(),
      { ...STREAM_OPTIONS, maxAttempts: 1 },
      undefined,
      env,
    );
    await assert.rejects(() => einmal("sys", "prompt", "sse-abbruch-terminal"));
    assert.equal(einmal.failedCallLog.length, 1);
  } finally {
    await endpunkt.close();
  }
});

test("Agentenmodus: Tool-Calls aus dem Stream, cached_tokens und prompt_cache_key-Rückfall", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      bodies.push(parsed);
      if (parsed.prompt_cache_key !== undefined) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ error: { message: "Unrecognized request argument: prompt_cache_key" } }),
        );
        return;
      }
      const usage = {
        prompt_tokens: 100,
        completion_tokens: 5,
        total_tokens: 105,
        prompt_tokens_details: { cached_tokens: 80 },
      };
      const toolCall = (index: number, extra: Record<string, unknown>) => ({
        index: 0,
        delta: { tool_calls: [{ index, ...extra }] },
        finish_reason: null,
      });
      const chunk = (choices: unknown[], withUsage = false) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-tool",
          object: "chat.completion.chunk",
          created: 1,
          model: "m",
          choices,
          ...(withUsage ? { usage } : {}),
        })}\n\n`;
      if (parsed.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]));
        response.write(
          chunk([
            toolCall(0, {
              id: "call_a",
              type: "function",
              function: { name: "read_file", arguments: '{"pa' },
            }),
          ]),
        );
        response.write(chunk([toolCall(0, { function: { arguments: 'th":"a.ts"}' } })]));
        response.write(chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]));
        response.write(chunk([], true));
        response.end("data: [DONE]\n\n");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-tool",
          object: "chat.completion",
          created: 1,
          model: "m",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_a",
                    type: "function",
                    function: { name: "read_file", arguments: '{"path":"a.ts"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const llm = createLlm(
      "m",
      new Logger(),
      { ...LLM_DEFAULTS, provider: "openai-compatible", maxAttempts: 1 },
      undefined,
      { OPENAI_API_KEY: "fake", OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1` },
    );
    assert.ok(llm.chat);
    const messages = [
      { role: "system" as const, content: "S" },
      { role: "user" as const, content: "I" },
    ];
    const tools = [
      {
        type: "function" as const,
        function: { name: "read_file", description: "d", parameters: { type: "object" } },
      },
    ];
    const first = await llm.chat(messages, tools, "agent#1", { promptCacheKey: "schluessel" });
    assert.deepEqual(first.toolCalls, [
      {
        id: "call_a",
        type: "function",
        function: { name: "read_file", arguments: '{"path":"a.ts"}' },
      },
    ]);
    assert.equal(first.content, "");
    assert.equal(first.finishReason, "tool_calls");
    await llm.chat(messages, tools, "agent#2", { promptCacheKey: "schluessel" });
    assert.deepEqual(
      bodies.map((body) => body.prompt_cache_key),
      ["schluessel", undefined, undefined],
    );
    assert.equal(bodies[1]!.tool_choice, "auto");
    assert.deepEqual(bodies[1]!.messages, messages);
    assert.deepEqual(bodies[1]!.tools, tools);
    assert.equal(llm.usage.calls, 2);
    assert.equal(llm.usage.cachedInputTokens, 160);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
