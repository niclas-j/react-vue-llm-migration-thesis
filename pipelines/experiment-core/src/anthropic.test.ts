import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { test } from "vitest";
import { buildAnthropicRequest } from "./anthropic.js";
import { Logger } from "./io.js";
import {
  LLM_DEFAULTS,
  LlmProviderTerminalError,
  assertProviderEnvironment,
  canonicalProviderBaseUrl,
  createLlm,
  effectiveReasoningEffort,
  effectiveTemperature,
  validateProviderReasoningEffort,
  type LlmChatMessage,
  type LlmToolDefinition,
} from "./llm.js";

interface FakeMessage {
  content: Array<Record<string, unknown>>;
  stop_reason: string;
  usage?: Record<string, unknown>;
}

type FakeReply = FakeMessage | { status: number; body: unknown };

interface Captured {
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: any;
}

function sse(message: FakeMessage): string {
  const events: Array<Record<string, unknown>> = [
    {
      type: "message_start",
      message: {
        id: "msg_fake",
        type: "message",
        role: "assistant",
        model: "claude-served",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
  ];
  message.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push(
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
      );
    } else if (block.type === "thinking") {
      events.push(
        {
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: block.thinking },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: block.signature },
        },
      );
    } else {
      events.push(
        {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        },
      );
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push(
    {
      type: "message_delta",
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: message.usage ?? { input_tokens: 10, output_tokens: 5 },
    },
    { type: "message_stop" },
  );
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

async function withFakeAnthropic<T>(
  replies: FakeReply[],
  run: (env: Record<string, string>, captured: Captured[]) => Promise<T>,
): Promise<T> {
  const captured: Captured[] = [];
  const server: Server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      captured.push({ url: request.url, headers: request.headers, body: JSON.parse(raw) });
      const reply = replies.shift();
      assert(reply, "unexpected request");
      if ("status" in reply) {
        response.writeHead(reply.status, { "content-type": "application/json" });
        response.end(JSON.stringify(reply.body));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_fake" });
      response.end(sse(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    return await run(
      { ANTHROPIC_API_KEY: "fake-secret", ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` },
      captured,
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

const OPTIONS = { ...LLM_DEFAULTS, provider: "anthropic" as const, backoffBaseMs: 1 };

test("anthropic resolves its own credentials, endpoint and effective parameters", () => {
  assert.throws(() => assertProviderEnvironment(["anthropic"], {}), /ANTHROPIC_API_KEY/);
  assert.equal(canonicalProviderBaseUrl("anthropic"), "https://api.anthropic.com");
  assert.equal(effectiveTemperature(OPTIONS), null);
  assert.equal(effectiveTemperature({ ...OPTIONS, thinking: "disabled" }), null);
  assert.equal(effectiveReasoningEffort({ ...OPTIONS, reasoningEffort: "xhigh" }), "xhigh");
  assert.equal(effectiveReasoningEffort({ ...OPTIONS, thinking: "disabled" }), null);
  assert.throws(() => validateProviderReasoningEffort("anthropic", "minimal"), /Anthropic/);
});

test("anthropic request maps thinking to adaptive plus effort and never sends sampling", () => {
  const messages: LlmChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "prompt" },
  ];
  const enabled = buildAnthropicRequest("claude-opus-5-5", messages, {
    ...OPTIONS,
    reasoningEffort: "medium",
  });
  assert.equal(enabled.system, "sys");
  assert.deepEqual(enabled.messages, [{ role: "user", content: "prompt" }]);
  assert.equal(enabled.max_tokens, LLM_DEFAULTS.maxOutputTokens);
  assert.deepEqual(enabled.thinking, { type: "adaptive", display: "summarized" });
  assert.deepEqual(enabled.output_config, { effort: "medium" });
  assert.equal(enabled.temperature, undefined);
  assert.equal(enabled.cache_control, undefined);

  const disabled = buildAnthropicRequest("claude-opus-5", messages, {
    ...OPTIONS,
    thinking: "disabled",
  });
  assert.deepEqual(disabled.thinking, { type: "disabled" });
  assert.equal(disabled.output_config, undefined);
});

test("anthropic single-shot call streams and keeps usage, reasoning and request telemetry", async () => {
  await withFakeAnthropic(
    [
      {
        content: [
          { type: "thinking", thinking: "plan", signature: "sig" },
          { type: "text", text: "fertig" },
        ],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 3,
          cache_read_input_tokens: 7,
          output_tokens: 12,
          output_tokens_details: { thinking_tokens: 4 },
        },
      },
    ],
    async (env, captured) => {
      const llm = createLlm("claude-opus-5-5", new Logger(), OPTIONS, undefined, env);
      assert.equal(await llm("sys", "prompt", "anthropic-test"), "fertig");
      const [request] = captured;
      assert.equal(request.url, "/v1/messages");
      assert.equal(request.headers["x-api-key"], "fake-secret");
      assert.equal(request.headers.authorization, undefined);
      assert.equal(request.body.stream, true);
      assert.equal(request.body.model, "claude-opus-5-5");
      const call = llm.callLog[0];
      assert.equal(call.requestId, "req_fake");
      assert.equal(call.responseModel, "claude-served");
      assert.equal(call.streamed, true);
      assert.equal(call.finishReason, "stop");
      assert.equal(call.inputTokens, 20);
      assert.equal(call.cachedInputTokens, 7);
      assert.equal(call.outputTokens, 12);
      assert.equal(call.reasoningTokens, 4);
      assert.equal(call.visibleOutputTokens, 8);
      assert.equal(call.providerReasoningChars, 4);
      assert.equal(call.temperatureEffective, null);
      assert.equal(call.reasoningEffortEffective, "high");
    },
  );
});

test("anthropic tool turn replays its thinking block and bundles the tool results", async () => {
  const tools: LlmToolDefinition[] = [
    {
      type: "function",
      function: { name: "read_file", description: "reads", parameters: { type: "object" } },
    },
  ];
  await withFakeAnthropic(
    [
      {
        content: [
          { type: "thinking", thinking: "look first", signature: "sig-1" },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
          { type: "tool_use", id: "toolu_2", name: "read_file", input: { path: "b.ts" } },
        ],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" },
    ],
    async (env, captured) => {
      const llm = createLlm("claude-opus-5-5", new Logger(), OPTIONS, undefined, env);
      const messages: LlmChatMessage[] = [
        { role: "system", content: "sys" },
        { role: "user", content: "task" },
      ];
      const first = await llm.chat!(messages, tools, "turn-1");
      assert.equal(first.finishReason, "tool_calls");
      assert.deepEqual(
        first.toolCalls.map((call) => [call.id, call.function.arguments]),
        [
          ["toolu_1", '{"path":"a.ts"}'],
          ["toolu_2", '{"path":"b.ts"}'],
        ],
      );
      messages.push(
        { role: "assistant", content: null, tool_calls: first.toolCalls },
        { role: "tool", tool_call_id: "toolu_1", content: "A" },
        { role: "tool", tool_call_id: "toolu_2", content: "B" },
      );
      assert.equal((await llm.chat!(messages, tools, "turn-2")).content, "done");

      const body = captured[1].body;
      assert.deepEqual(body.cache_control, { type: "ephemeral" });
      assert.deepEqual(body.tools, [
        { name: "read_file", description: "reads", input_schema: { type: "object" } },
      ]);
      assert.equal(body.messages.length, 3);
      assert.deepEqual(
        body.messages[1].content.map((block: { type: string }) => block.type),
        ["thinking", "tool_use", "tool_use"],
      );
      assert.equal(body.messages[1].content[0].signature, "sig-1");
      assert.deepEqual(body.messages[2], {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "A" },
          { type: "tool_result", tool_use_id: "toolu_2", content: "B" },
        ],
      });
    },
  );
});

test("anthropic refusal ends the call as provider-terminal without a retry", async () => {
  await withFakeAnthropic([{ content: [], stop_reason: "refusal" }], async (env, captured) => {
    const llm = createLlm("claude-opus-5-5", new Logger(), OPTIONS, undefined, env);
    await assert.rejects(llm("sys", "prompt", "refusal"), LlmProviderTerminalError);
    assert.equal(captured.length, 1);
    assert.equal(llm.callLog[0].providerTerminal, true);
  });
});

test("anthropic overload is retried by the harness wrapper, a bad request is not", async () => {
  const overloaded = {
    status: 529,
    body: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
  };
  await withFakeAnthropic(
    [overloaded, { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }],
    async (env, captured) => {
      const llm = createLlm("claude-opus-5-5", new Logger(), OPTIONS, undefined, env);
      assert.equal(await llm("sys", "prompt", "overload"), "ok");
      assert.equal(captured.length, 2);
      assert.equal(llm.callLog[0].retries, 1);
    },
  );
  await withFakeAnthropic(
    [
      {
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "bad" } },
      },
    ],
    async (env, captured) => {
      const llm = createLlm("claude-opus-5-5", new Logger(), OPTIONS, undefined, env);
      await assert.rejects(llm("sys", "prompt", "bad-request"), /bad/);
      assert.equal(captured.length, 1);
      assert.equal(llm.failedCallLog[0].retryExhausted, "not-retryable");
    },
  );
});
