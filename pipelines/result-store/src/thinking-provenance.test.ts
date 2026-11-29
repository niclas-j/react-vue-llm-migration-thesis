import { describe, expect, test } from "vitest";
import {
  annotateCall,
  buildAnnotation,
  summarizeDump,
  summarizeRun,
  type CallInput,
  type Recount,
} from "./thinking-provenance";

function call(dump: Record<string, any> | null, overrides: Partial<CallInput> = {}): CallInput {
  return {
    callIndex: 0,
    model: (dump?.request?.model as string | undefined) ?? null,
    finishReason: "stop",
    outputTokens: dump?.usage?.completion_tokens ?? null,
    providerReasoningTokens: dump?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
    callRecordEffort: null,
    requestId: dump?.requestId ?? null,
    runThinking: "enabled",
    dump: dump ? summarizeDump("d".repeat(64), dump) : null,
    ...overrides,
  };
}

function recount(values: Partial<Recount>): Recount {
  return {
    reasoningTokens: null,
    responseTokens: null,
    promptTokensByEffort: null,
    error: null,
    ...values,
  };
}

const vllmQwen36 = {
  status: "success",
  requestId: "chatcmpl-1",
  request: {
    model: "Qwen/Qwen3.6-35B-A3B:256k",
    messages: [{ role: "user", content: "x" }],
    max_tokens: 65536,
    chat_template_kwargs: { enable_thinking: true },
  },
  response: "a".repeat(400),
  reasoning: "b".repeat(4000),
  usage: { prompt_tokens: 100, completion_tokens: 1102, total_tokens: 1202 },
};

const vllmQwen38 = {
  ...vllmQwen36,
  request: { ...vllmQwen36.request, model: "Qwen/Qwen3.8-27B:256k" },
  usage: { prompt_tokens: 8563, completion_tokens: 1102, total_tokens: 9665 },
};

const openrouterGemma = {
  status: "success",
  requestId: "gen-1",
  request: {
    model: "google/gemma-4-26b-a4b-it",
    messages: [],
    reasoning: { enabled: true },
    provider: { sort: "price" },
  },
  response: "a".repeat(400),
  reasoning: "b".repeat(4000),
  usage: {
    prompt_tokens: 100,
    completion_tokens: 1102,
    completion_tokens_details: { reasoning_tokens: 908 },
  },
};

const zaiGlm = {
  status: "success",
  requestId: "glm-1",
  request: {
    model: "glm-5.3-flash",
    messages: [],
    thinking: { type: "enabled" },
    reasoning_effort: "low",
  },
  response: "a".repeat(400),
  reasoning: "b".repeat(4000),
  usage: {
    prompt_tokens: 100,
    completion_tokens: 1200,
    completion_tokens_details: { reasoning_tokens: 1000 },
  },
};

describe("thinking-provenance: Provider-Pfade", () => {
  test("vLLM-Qwen3.6 mit reasoning-Feld: Nachzählung, Template ohne Stufen", () => {
    const result = annotateCall(
      call(vllmQwen36),
      recount({ reasoningTokens: 1000, responseTokens: 100 }),
    );
    expect(result).toMatchObject({
      thinking: "on",
      effortEffective: "none-levels",
      effortEvidence: "template-without-levels",
      method: "tokenizer-recount",
      reasoningTokens: 1000,
      visibleTokens: 100,
      residualTokens: 2,
      providerReasoningTokens: null,
      sent: { chat_template_kwargs: { enable_thinking: true } },
      tokenizer: { key: "qwen3.6" },
      flags: [],
    });
    expect(result.reasoningShare).toBeCloseTo(1000 / 1100);
    expect(result.sent).not.toHaveProperty("messages");
  });

  test("vLLM-Qwen3.8 ohne Stufe: xhigh nur bei eindeutigem Prompt-Token-Treffer", () => {
    const proven = annotateCall(
      call(vllmQwen38),
      recount({
        reasoningTokens: 1000,
        responseTokens: 100,
        promptTokensByEffort: { xhigh: 8563, medium: 8525, low: 8551 },
      }),
    );
    expect(proven).toMatchObject({
      effortEffective: "xhigh",
      effortEvidence: "template-prompt-tokens",
      flags: [],
    });

    const mismatch = annotateCall(
      call(vllmQwen38),
      recount({
        reasoningTokens: 1000,
        responseTokens: 100,
        promptTokensByEffort: { xhigh: 8600, medium: 8563, low: 8551 },
      }),
    );
    expect(mismatch).toMatchObject({
      effortEffective: "xhigh",
      effortEvidence: "template-default",
      flags: ["template-effort-mismatch"],
    });
  });

  test("vLLM mit chat_template_kwargs.reasoning_effort: gesendeter Wert", () => {
    const dump = {
      ...vllmQwen38,
      request: {
        ...vllmQwen38.request,
        chat_template_kwargs: { enable_thinking: true, reasoning_effort: "medium" },
      },
    };
    const result = annotateCall(
      call(dump),
      recount({
        reasoningTokens: 1000,
        responseTokens: 100,
        promptTokensByEffort: { xhigh: 8601, medium: 8563, low: 8589 },
      }),
    );
    expect(result).toMatchObject({
      effortEffective: "medium",
      effortEvidence: "template-prompt-tokens",
    });
  });

  test("vLLM ohne Denktext: Gesamt minus sichtbar abzüglich Strukturtokens", () => {
    const { reasoning: _reasoning, ...dump } = vllmQwen36;
    const result = annotateCall(call(dump), recount({ responseTokens: 100 }));
    expect(result).toMatchObject({
      method: "total-minus-visible",
      reasoningTokens: 1000,
      visibleTokens: 100,
      flags: ["no-reasoning-text"],
    });
  });

  test("OpenRouter-Gemma: Nachzählung statt unterzählender Provider-Zahl", () => {
    const result = annotateCall(
      call(openrouterGemma),
      recount({ reasoningTokens: 1000, responseTokens: 100 }),
    );
    expect(result).toMatchObject({
      thinking: "on",
      effortEffective: "provider-default",
      effortEvidence: "request",
      method: "tokenizer-recount",
      reasoningTokens: 1000,
      visibleTokens: 100,
      providerReasoningTokens: 908,
      providerDeviation: -92,
      flags: ["provider-reasoning-unreliable"],
      sent: { reasoning: { enabled: true } },
    });
    expect(result.sent).not.toHaveProperty("provider");
  });

  test("Z.ai-GLM: gesendete Stufe, Provider-Zahl mit Nachzählung als Prüfwert", () => {
    const result = annotateCall(
      call(zaiGlm),
      recount({ reasoningTokens: 998, responseTokens: 199 }),
    );
    expect(result).toMatchObject({
      effortEffective: "low",
      effortEvidence: "request",
      method: "provider-reported",
      reasoningTokens: 1000,
      visibleTokens: 200,
      residualTokens: 0,
      recount: { reasoningTokens: 998, visibleTokens: 199 },
      providerDeviation: 2,
      tokenizer: { key: "glm5.3-flash" },
    });
  });

  test("Thinking aus: 0 Denk-Tokens, Stufe off", () => {
    const dump = {
      status: "success",
      requestId: "ds-1",
      request: { model: "deepseek-v4-flash", messages: [], thinking: { type: "disabled" } },
      response: "a".repeat(400),
      usage: { prompt_tokens: 10, completion_tokens: 300 },
    };
    const result = annotateCall(call(dump, { runThinking: "disabled" }), null);
    expect(result).toMatchObject({
      thinking: "off",
      effortEffective: "off",
      method: "thinking-off",
      reasoningTokens: 0,
      visibleTokens: 300,
      reasoningShare: 0,
    });
    const qwenOff = annotateCall(
      call({
        ...vllmQwen36,
        reasoning: undefined,
        request: { ...vllmQwen36.request, chat_template_kwargs: { enable_thinking: false } },
      }),
      recount({ responseTokens: 1100 }),
    );
    expect(qwenOff).toMatchObject({ effortEffective: "off", method: "thinking-off" });
  });

  test("DeepSeek ohne Denktext: Provider-Zahl; opencode-go ohne Felder: Provider-Default", () => {
    const deepseek = annotateCall(
      call({
        status: "success",
        requestId: "ds-2",
        request: {
          model: "deepseek-v4-flash",
          messages: [],
          thinking: { type: "enabled" },
          reasoning_effort: "high",
        },
        response: "a".repeat(400),
        usage: { completion_tokens: 900, completion_tokens_details: { reasoning_tokens: 600 } },
      }),
      null,
    );
    expect(deepseek).toMatchObject({
      effortEffective: "high",
      method: "provider-reported",
      reasoningTokens: 600,
      visibleTokens: 300,
    });
    const opencode = annotateCall(
      call({
        status: "success",
        requestId: "oc-1",
        request: { model: "deepseek-v4-flash", messages: [] },
        response: "a",
        usage: { completion_tokens: 900, completion_tokens_details: { reasoning_tokens: 600 } },
      }),
      null,
    );
    expect(opencode).toMatchObject({
      thinking: "unknown",
      effortEffective: "provider-default",
      method: "provider-reported",
    });
  });

  test("MiMo/ox-alpha: unplausible Provider-Zahl wird markiert, nicht geschätzt", () => {
    const base = {
      status: "success",
      requestId: "mimo-1",
      request: { model: "mimo-v2.5", messages: [] },
      response: "a".repeat(400),
      reasoning: "b".repeat(12000),
    };
    const zero = annotateCall(
      call({
        ...base,
        usage: { completion_tokens: 3000, completion_tokens_details: { reasoning_tokens: 0 } },
      }),
      null,
    );
    expect(zero).toMatchObject({
      method: "unavailable",
      reasoningTokens: null,
      visibleTokens: null,
      providerReasoningTokens: 0,
      flags: ["provider-implausible"],
    });
    const sparse = annotateCall(
      call({
        ...base,
        request: { model: "ox-alpha-free", messages: [] },
        usage: { completion_tokens: 3000, completion_tokens_details: { reasoning_tokens: 1000 } },
      }),
      null,
    );
    expect(sparse).toMatchObject({ method: "unavailable", flags: ["provider-implausible"] });
  });

  test("ohne Rohdump: Stufe aus dem Call-Record, Tokens nur mit Provider-Zahl", () => {
    const result = annotateCall(
      call(null, {
        model: "deepseek-v4-flash",
        outputTokens: 500,
        providerReasoningTokens: null,
        callRecordEffort: "high",
      }),
      null,
    );
    expect(result).toMatchObject({
      effortEffective: "high",
      effortEvidence: "call-record",
      method: "unavailable",
      dumpSha256: null,
      sent: null,
      flags: ["no-raw-dump"],
    });
  });
});

describe("thinking-provenance: Run-Summen und Identität", () => {
  test("summiert nur aufgeteilte Aufrufe und markiert Unvollständigkeit", () => {
    const known = annotateCall(
      call(vllmQwen36),
      recount({ reasoningTokens: 1000, responseTokens: 100 }),
    );
    const unknown = annotateCall(call(null, { outputTokens: 50, callIndex: 1 }), null);
    const lengthCall = { ...known, callIndex: 2, finishReason: "length" };
    const run = summarizeRun([known, unknown, lengthCall]);
    expect(run).toMatchObject({
      calls: 3,
      callsWithSplit: 2,
      complete: false,
      reasoningTokens: 2000,
      visibleTokens: 200,
      effortEffective: "mixed",
      methods: { "tokenizer-recount": 2, unavailable: 1 },
      lengthCalls: 1,
    });
    expect(summarizeRun([])).toMatchObject({
      calls: 0,
      complete: true,
      reasoningTokens: 0,
      effortEffective: null,
    });
  });

  test("provenanceId ist deterministisch und unabhängig vom Zeitstempel", () => {
    const calls = [
      annotateCall(call(vllmQwen36), recount({ reasoningTokens: 1000, responseTokens: 100 })),
    ];
    const first = buildAnnotation("a".repeat(64), calls, "2026-10-04T00:00:00.000Z");
    const second = buildAnnotation("a".repeat(64), calls, "2026-10-05T00:00:00.000Z");
    expect(first.provenanceId).toBe(second.provenanceId);
    expect(first.engine).toEqual({ name: "thinking-provenance", version: "1.0.0" });
    expect(first.input.rawDumpSha256).toEqual(["d".repeat(64)]);
  });
});
