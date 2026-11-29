import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import type { ChatCompletion } from "openai/resources/chat/completions";

import type {
  CompletionTransportResponse,
  LlmChatMessage,
  LlmToolDefinition,
  ResolvedLlmOptions,
} from "./llm.js";

export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";

export type AnthropicRequest = Anthropic.MessageCreateParamsNonStreaming;

/** Raw assistant content of tool-use turns, keyed by the first tool-use id. The Messages API
 *  requires the thinking blocks of a tool-use turn to be sent back unchanged; the harness history
 *  (OpenAI chat format) cannot carry them. */
export type AnthropicReplayStore = Map<string, Anthropic.ContentBlockParam[]>;

export function buildAnthropicClientOptions(
  apiKey: string,
  baseURL: string,
  requestTimeoutMs: number,
  fetch: typeof globalThis.fetch,
): ClientOptions {
  return {
    apiKey,
    // Without this, a set ANTHROPIC_AUTH_TOKEN would be sent next to the key.
    authToken: null,
    baseURL,
    timeout: requestTimeoutMs,
    fetch,
    // Retries belong exclusively to the harness wrapper, which logs them.
    maxRetries: 0,
  };
}

export function createAnthropicClient(options: ClientOptions): Anthropic {
  return new Anthropic(options);
}

export async function listAnthropicModels(options: ClientOptions): Promise<string[]> {
  const client = new Anthropic(options);
  const ids: string[] = [];
  for await (const model of client.models.list()) ids.push(model.id);
  return ids;
}

function toolInput(argumentsJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toAnthropicMessages(
  messages: readonly LlmChatMessage[],
  replay: AnthropicReplayStore | undefined,
): { system: string; messages: Anthropic.MessageParam[] } {
  const system: string[] = [];
  const converted: Anthropic.MessageParam[] = [];
  let pendingResults: Anthropic.ToolResultBlockParam[] = [];
  const flushResults = (): void => {
    if (pendingResults.length === 0) return;
    converted.push({ role: "user", content: pendingResults });
    pendingResults = [];
  };
  for (const message of messages) {
    if (message.role === "tool") {
      // All results of one assistant turn go into a single user message.
      pendingResults.push({
        type: "tool_result",
        tool_use_id: message.tool_call_id,
        content: message.content,
      });
      continue;
    }
    flushResults();
    if (message.role === "system") {
      if (converted.length > 0)
        throw new Error("Anthropic request: system messages are only supported at the start");
      system.push(message.content);
    } else if (message.role === "user") {
      converted.push({ role: "user", content: message.content });
    } else {
      const calls = message.tool_calls ?? [];
      const replayed = calls[0] ? replay?.get(calls[0].id) : undefined;
      const content: Anthropic.ContentBlockParam[] = replayed ?? [
        ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
        ...calls.map((call) => ({
          type: "tool_use" as const,
          id: call.id,
          name: call.function.name,
          input: toolInput(call.function.arguments),
        })),
      ];
      converted.push({ role: "assistant", content });
    }
  }
  flushResults();
  return { system: system.join("\n\n"), messages: converted };
}

export interface AnthropicRequestExtras {
  tools?: readonly LlmToolDefinition[];
  replay?: AnthropicReplayStore;
  /** Multi-turn calls resend a growing prefix; single-shot calls would only pay the cache write. */
  cachePrefix?: boolean;
}

export function buildAnthropicRequest(
  modelId: string,
  messages: readonly LlmChatMessage[],
  options: Pick<ResolvedLlmOptions, "maxOutputTokens" | "thinking" | "reasoningEffort">,
  extras: AnthropicRequestExtras = {},
): AnthropicRequest {
  const converted = toAnthropicMessages(messages, extras.replay);
  const effort = options.reasoningEffort;
  if (options.thinking === "enabled" && (effort === "none" || effort === "minimal"))
    throw new Error(`Anthropic does not support reasoningEffort=${effort}`);
  return {
    model: modelId,
    max_tokens: options.maxOutputTokens,
    ...(converted.system ? { system: converted.system } : {}),
    messages: converted.messages,
    // Sampling parameters are not sent: current Claude models reject them.
    ...(options.thinking === "enabled"
      ? {
          thinking: { type: "adaptive" as const, display: "summarized" as const },
          output_config: { effort: effort as NonNullable<Anthropic.OutputConfig["effort"]> },
        }
      : { thinking: { type: "disabled" as const } }),
    ...(extras.tools
      ? {
          tools: extras.tools.map((tool) => ({
            name: tool.function.name,
            description: tool.function.description,
            input_schema: tool.function.parameters as Anthropic.Tool.InputSchema,
          })),
        }
      : {}),
    ...(extras.cachePrefix ? { cache_control: { type: "ephemeral" as const } } : {}),
  };
}

const FINISH_REASONS: Partial<
  Record<Anthropic.StopReason, ChatCompletion["choices"][number]["finish_reason"]>
> = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool_calls",
  // The harness treats content_filter as a provider-terminal outcome; no fallback model is
  // configured, so a refused request never gets answered by a different model.
  refusal: "content_filter",
};

/** Maps a Messages API response onto the chat-completion shape the harness wrapper evaluates.
 *  The untouched Anthropic usage stays available under `usage.anthropic`. */
export function anthropicMessageToCompletion(
  message: Anthropic.Message,
  startedMs: number,
): ChatCompletion {
  const finishReason = message.stop_reason ? FINISH_REASONS[message.stop_reason] : undefined;
  if (!finishReason) {
    throw Object.assign(
      new Error(`Anthropic response ended with stop_reason=${String(message.stop_reason)}`),
      { status: 502 },
    );
  }
  let text = "";
  const thinking: string[] = [];
  const toolCalls: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }> = [];
  for (const block of message.content) {
    if (block.type === "text") text += block.text;
    else if (block.type === "thinking" && block.thinking) thinking.push(block.thinking);
    else if (block.type === "tool_use")
      toolCalls.push({
        id: block.id,
        type: "function",
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
  }
  const usage = message.usage;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const promptTokens = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + cacheRead;
  const thinkingTokens = usage.output_tokens_details?.thinking_tokens;
  return {
    id: message.id,
    object: "chat.completion",
    created: Math.floor(startedMs / 1000),
    model: message.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text,
          refusal: null,
          ...(thinking.length > 0 ? { reasoning_content: thinking.join("\n\n") } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: usage.output_tokens,
      total_tokens: promptTokens + usage.output_tokens,
      prompt_tokens_details: { cached_tokens: cacheRead },
      ...(typeof thinkingTokens === "number"
        ? { completion_tokens_details: { reasoning_tokens: thinkingTokens } }
        : {}),
      anthropic: usage,
    } as ChatCompletion["usage"],
  };
}

export interface AnthropicTransportOptions {
  startedMs: number;
  idleTimeoutMs: number;
  signal: AbortSignal;
  idleTimeoutError(idleTimeoutMs: number): Error;
  replay?: AnthropicReplayStore;
}

/** Always streams: the client timeout only covers the response headers, and long outputs would
 *  otherwise run into HTTP timeouts. The watchdog is re-armed on every stream event. */
export async function requestAnthropicCompletion(
  client: Anthropic,
  request: AnthropicRequest,
  options: AnthropicTransportOptions,
): Promise<CompletionTransportResponse> {
  const stream = client.messages.stream(request, { signal: options.signal });
  let idleTimedOut = false;
  let firstTokenMs: number | null = null;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const armWatchdog = (): void => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      idleTimedOut = true;
      stream.abort();
    }, options.idleTimeoutMs);
  };
  stream.on("streamEvent", (event) => {
    armWatchdog();
    if (firstTokenMs === null && event.type === "content_block_delta") {
      firstTokenMs = Date.now() - options.startedMs;
    }
  });
  try {
    armWatchdog();
    const { response, request_id } = await stream.withResponse();
    const message = await stream.finalMessage();
    const firstCall = message.content.find((block) => block.type === "tool_use");
    if (firstCall && options.replay) {
      options.replay.set(firstCall.id, message.content as Anthropic.ContentBlockParam[]);
    }
    return {
      data: anthropicMessageToCompletion(message, options.startedMs),
      response,
      requestId: request_id ?? null,
      streamed: true,
      timeToFirstTokenMs: firstTokenMs,
    };
  } catch (error) {
    // The abort came from the watchdog, not the caller: report a retryable 502.
    if (idleTimedOut) throw options.idleTimeoutError(options.idleTimeoutMs);
    throw error;
  } finally {
    clearTimeout(watchdog);
  }
}

const RETRYABLE_STREAM_ERROR_TYPES = new Set([
  "overloaded_error",
  "api_error",
  "timeout_error",
  "rate_limit_error",
]);

/** Connection failures and error events delivered inside an already open stream (HTTP 200, so the
 *  SDK error carries no status). */
export function isRetryableAnthropicError(error: unknown): boolean {
  if (error instanceof Anthropic.APIConnectionError) return true;
  return (
    error instanceof Anthropic.APIError &&
    error.status === undefined &&
    RETRYABLE_STREAM_ERROR_TYPES.has(String(error.type ?? ""))
  );
}
