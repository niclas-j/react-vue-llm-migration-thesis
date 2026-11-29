/**
 * Providerneutraler LLM-Wrapper (offizielle OpenAI-SDK, DeepSeek, OpenCode Go, OpenRouter und
 * OpenAI-kompatible Endpunkte). Dünner
 * Wrapper-Retry um transiente API-/Parse-Fehler
 * (D3, Q3.7): getrennt von den methodischen Budgets (Budget A/B) gezählt — eine Wiederholung hier
 * ist ein Harness-Reparatur-Event, kein methodischer Versuch.
 *
 * Alle Sampling-/Retry-Parameter sind Argumente (aus der zentralen config.json gespeist), damit die
 * pro Lauf tatsächlich genutzten Werte in die Provenienz wandern. Der requestTimeoutMs bricht einen
 * hängenden Response über den SDK-Timeout ab (sonst blockiert ein einziger Call den Batch, F7b).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import OpenAI, { type ClientOptions } from "openai";
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
} from "openai/resources/chat/completions/completions";
import { headerValue, retryAfterMs } from "./http.js";
import { Logger, sleep } from "./io.js";
import { prepareHarnessTempEnvironment } from "./infrastructure.js";
import {
  ANTHROPIC_DEFAULT_BASE_URL,
  type AnthropicReplayStore,
  type AnthropicRequest,
  buildAnthropicClientOptions,
  buildAnthropicRequest,
  createAnthropicClient,
  isRetryableAnthropicError,
  listAnthropicModels,
  requestAnthropicCompletion,
} from "./anthropic.js";
import { providerFetch } from "./provider-fetch.js";
import {
  VLLM_RETRY_DEFAULTS,
  VllmModelStartupFailed,
  VllmRetryBudgetExhausted,
  isVllmModelStartupFailure,
  vllmRetryWaitMs,
  vllmStartupFailLimit,
  vllmStartupFailures,
} from "./vllm-manager-client.js";

export const PROVIDER_IDS = [
  "anthropic",
  "deepseek",
  "opencode-go",
  "opencode-zen",
  "openai-compatible",
  "openrouter",
  "zai",
] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function validateProviderReasoningEffort(
  provider: ProviderId,
  effort: unknown,
): asserts effort is ReasoningEffort {
  if (!REASONING_EFFORTS.includes(effort as ReasoningEffort)) {
    throw new Error(`reasoningEffort muss ${REASONING_EFFORTS.join(", ")} sein`);
  }
  if (provider === "deepseek" && (effort === "none" || effort === "minimal")) {
    throw new Error(`DeepSeek unterstützt reasoningEffort=${effort} nicht`);
  }
  if (provider === "anthropic" && (effort === "none" || effort === "minimal")) {
    throw new Error(`Anthropic does not support reasoningEffort=${effort}`);
  }
}

export { retryAfterMs };

export const OPENCODE_GO_DEFAULT_BASE_URL = "https://opencode.ai/zen/go/v1";
export const OPENCODE_ZEN_DEFAULT_BASE_URL = "https://opencode.ai/zen/v1";
export const ZAI_DEFAULT_BASE_URL = "https://api.z.ai/api/paas/v4";

function assertSafeProviderBaseUrl(baseUrl: string, provider: ProviderId): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Ungültige Provider-Base-URL für ${provider}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Provider-Base-URL für ${provider} muss HTTP(S) verwenden`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `Provider-Base-URL für ${provider} darf keine Userinfo, Query oder Fragment enthalten`,
    );
  }
  return baseUrl;
}

/** Optionale Sampling-Parameter; ein fehlendes Feld wird nicht gesendet (Provider-Default). */
export interface LlmSamplingOptions {
  topP?: number;
  topK?: number;
  presencePenalty?: number;
  samplingSeed?: number;
}

/** Reasoning-Budget in Tokens. Fehlt das Feld, geht es nicht in den Request; nur so bleiben
 *  bestehende Läufe unverändert. */
export interface LlmReasoningBudgetOptions {
  reasoningMaxTokens?: number;
}

export const REASONING_MODES = ["enabled"] as const;
export type ReasoningMode = (typeof REASONING_MODES)[number];

/** Stufen, die das Chat-Template von Qwen3.8 hinter vLLM als `reasoning_effort` annimmt; andere
 *  Werte beantwortet der Server mit HTTP 400. `xhigh` ist der Template-Default. */
export const CHAT_TEMPLATE_REASONING_EFFORTS = ["xhigh", "medium", "low"] as const;
export type ChatTemplateReasoningEffort = (typeof CHAT_TEMPLATE_REASONING_EFFORTS)[number];

/** Opt-ins für Thinking-Läufe (OpenRouter; `sendSamplingWithThinking` auch Z.ai). Fehlen sie,
 *  bleibt der Request wie bisher: ohne Sampling-Felder und mit `reasoning.effort` bzw.
 *  `reasoning.max_tokens` bzw. `reasoning_effort`. */
export interface LlmThinkingRequestOptions {
  /** `true`: Temperatur und gesetzte Sampling-Felder gehen auch bei Thinking in den Request
   *  (Z.ai: nur `temperature` und `top_p`, weitere Sampling-Felder lehnt die Config ab). */
  sendSamplingWithThinking?: true;
  /** `enabled`: `reasoning: {enabled: true}` ohne Stufe und ohne Token-Budget. */
  reasoningMode?: ReasoningMode;
  /** Nur openai-compatible (vLLM): geht als `chat_template_kwargs.reasoning_effort` in den Request;
   *  fehlt das Feld, gilt der Template-Default. */
  chatTemplateReasoningEffort?: ChatTemplateReasoningEffort;
}

/** Eigenschaften des Endpunkts, nicht des Experiments: kommen beim Auflösen aus der Umgebung
 *  (`PROVIDER_ENV`) und sind deshalb kein Teil von `LlmOptions`. */
export interface LlmEndpointOptions {
  /** Nur openai-compatible: Denkstufe als natives Top-Level-Feld `reasoning_effort` statt über
   *  `chat_template_kwargs` (Env `OPENAI_NATIVE_REASONING_EFFORT=1`). */
  nativeReasoningEffort?: true;
  /** Nur openai-compatible: Antwort per SSE holen (Env `OPENAI_STREAM=1`), damit lange Antworten
   *  nicht am Antwort-Zeitlimit eines vorgeschalteten Gateways (HTTP 524) enden. */
  streamResponse?: true;
}

/** OpenRouter-Provider-Routing (Body-Feld `provider`): steuert Anbieterauswahl und Fallbacks.
 *  Nur für provider="openrouter"; der rohe Request-Body wandert ohnehin in den Roh-Dump, damit
 *  die tatsächlich genutzte Route provenienzfähig bleibt. */
// Type-Alias statt Interface: nur so gilt die implizite Index-Signatur, mit der das Objekt als
// JsonValue in Plan-/Provenienz-Strukturen passt.
export type OpenRouterProviderRouting = {
  sort?: "price" | "throughput" | "latency";
  order?: string[];
  ignore?: string[];
  allow_fallbacks?: boolean;
  quantizations?: string[];
};

export const OPENROUTER_PROVIDER_ROUTING_KEYS = [
  "sort",
  "order",
  "ignore",
  "allow_fallbacks",
  "quantizations",
] as const satisfies readonly (keyof OpenRouterProviderRouting)[];

export interface LlmOptions
  extends LlmSamplingOptions, LlmReasoningBudgetOptions, LlmThinkingRequestOptions {
  provider?: ProviderId;
  temperature?: number;
  maxOutputTokens?: number;
  thinking?: "enabled" | "disabled";
  reasoningEffort?: ReasoningEffort;
  requestTimeoutMs?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  providerRouting?: OpenRouterProviderRouting;
  /** Deckel je einzelner exponentieller Backoff-Pause; fehlt = ungedeckelt (Altverhalten). */
  backoffMaxMs?: number;
  /** Summe aller Backoff-Pausen je Call; fehlt = nur maxAttempts begrenzt (Altverhalten). */
  retryMaxWaitMs?: number;
  /** `equal` entkoppelt parallel wartende Jobs; fehlt/`none` = deterministischer Backoff. */
  backoffJitter?: LlmBackoffJitter;
}

export const LLM_BACKOFF_JITTERS = ["none", "equal"] as const;
export type LlmBackoffJitter = (typeof LLM_BACKOFF_JITTERS)[number];

type LlmRetryPolicyOptions = Pick<LlmOptions, "backoffMaxMs" | "retryMaxWaitMs" | "backoffJitter">;

/** Sampling-Parameter, Reasoning-Budget, Provider-Routing und die Retry-Härtung bleiben auch
 *  aufgelöst optional — "nicht gesetzt" ist ihr Normalfall. */
export type ResolvedLlmOptions = Required<
  Omit<
    LlmOptions,
    | keyof LlmSamplingOptions
    | keyof LlmReasoningBudgetOptions
    | keyof LlmThinkingRequestOptions
    | "providerRouting"
    | keyof LlmRetryPolicyOptions
  >
> &
  LlmSamplingOptions &
  LlmReasoningBudgetOptions &
  LlmThinkingRequestOptions &
  LlmEndpointOptions &
  LlmRetryPolicyOptions & { providerRouting?: OpenRouterProviderRouting };

/** Injizierbare Zeit-/Zufallsquellen des Wrapper-Retrys (Tests); Default: echte Pause, Math.random. */
export interface LlmRetryRuntime {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Exponentielle Backoff-Pause des Versuchs `attempt` (1-basiert): Basis·2^(attempt−1), optional
 *  gedeckelt; `equal`-Jitter zieht gleichverteilt aus [d/2, d]. Retry-After/Kontingent-Reset
 *  laufen nicht hierüber und bleiben ungejittert. */
export function llmBackoffWaitMs(
  attempt: number,
  options: Pick<ResolvedLlmOptions, "backoffBaseMs" | "backoffMaxMs" | "backoffJitter">,
  random: () => number = Math.random,
): number {
  const exponential = options.backoffBaseMs * 2 ** (attempt - 1);
  const capped =
    options.backoffMaxMs === undefined ? exponential : Math.min(exponential, options.backoffMaxMs);
  if (options.backoffJitter !== "equal") return capped;
  return Math.round(capped / 2 + (random() * capped) / 2);
}

export type LlmRetryExhaustion = "max-attempts" | "wait-budget" | "not-retryable";

/** Kompakte Retry-Summe eines Laufs; null, wenn kein Call wiederholt wurde. */
export function summarizeLlmRetries(
  calls: readonly Pick<LlmCallRecord, "retries" | "retryWaitMs">[],
): { calls: number; retries: number; waitMs: number } | null {
  let retriedCalls = 0;
  let retries = 0;
  let waitMs = 0;
  for (const call of calls) {
    if (!(call.retries > 0)) continue;
    retriedCalls += 1;
    retries += call.retries;
    waitMs += call.retryWaitMs;
  }
  return retries > 0 ? { calls: retriedCalls, retries, waitMs } : null;
}

export interface ProviderModelListOptions {
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface LlmRoutingRecord {
  requested: string | null;
  strategy: string | null;
  region: string | null;
  attempt: number | null;
  isByok: boolean | null;
  selectedProvider: string | null;
  selectedModel: string | null;
  attempts: unknown[];
  raw: unknown;
}

/** Endgültig gescheiterter Call (nicht retrybar, maxAttempts oder Wartebudget erschöpft). Liegt
 *  getrennt vom callLog, damit Call-Zählungen und Usage der abgeschlossenen Calls unverändert bleiben. */
export interface LlmFailedCallRecord {
  label: string;
  attempts: number;
  retries: number;
  retryWaitMs: number;
  error: string;
  retryExhausted: LlmRetryExhaustion;
  durationMs: number;
  requestId: string | null;
  attemptLog: LlmAttemptRecord[];
}

/** Token-/Zeit-Protokoll eines abgeschlossenen LLM-Calls. Einzelne Token-Felder sind null, wenn der
 *  Provider sie nicht meldet; die Summen in {@link LlmUsageTotals} zählen fehlende Felder als 0,
 *  außer Reasoning- und sichtbaren Tokens bei Thinking: Fehlt dann einem Call die Angabe, ist die
 *  Summe null. Ohne Thinking gelten fehlende Reasoning-Tokens als 0. */
export interface LlmCallRecord {
  label: string;
  attempts: number;
  /** attempts − 1. */
  retries: number;
  /** Summe der tatsächlich geschlafenen Backoff-Pausen dieses Calls. */
  retryWaitMs: number;
  durationMs: number;
  /** Dauer nur des erfolgreichen HTTP-Requests; Backoff und vorherige Versuche sind ausgeschlossen. */
  requestDurationMs: number;
  /** Nur bei Streaming messbar: Zeit vom Requeststart bis zum ersten sichtbaren Text-Chunk. */
  timeToFirstTokenMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  cachedInputTokens: number | null;
  /** Sichtbare Completion ohne separat ausgewiesene Reasoning-Tokens; null, wenn Thinking an ist und
   *  der Provider keine Reasoning-Tokens meldet (vLLM zählt das Denken sonst in die Completion). */
  visibleOutputTokens: number | null;
  /** Completion-Tokens pro Sekunde des erfolgreichen Requests, soweit Usage verfügbar ist. */
  outputTokensPerSecond: number | null;
  /** Output-Durchsatz ab erstem sichtbaren Chunk; null bei Non-Streaming oder fehlender Usage. */
  decodeTokensPerSecond: number | null;
  streamed: boolean;
  finishReason: string | null;
  limitKind: LlmLimitKind;
  requestId: string | null;
  responseModel: string | null;
  systemFingerprint: string | null;
  temperatureRequested: number;
  temperatureEffective: number | null;
  reasoningEffortEffective: ReasoningEffort | null;
  /** OpenRouter-Routingprovenienz; bei anderen Providern und Cache-Replays null. */
  routing: LlmRoutingRecord | null;
  providerTerminal: boolean;
  /** Zeichenlänge der inline im content gelieferten Chain-of-Thought; null, wenn die Antwort
   *  kein schließendes `</think>` enthält (kein Inline-Reasoning erkennbar). */
  inlineReasoningChars: number | null;
  /** Zeichenlänge der Chain-of-Thought aus dem Provider-Feld (`reasoning_content`/`reasoning`);
   *  null, wenn der Provider keines liefert. */
  providerReasoningChars: number | null;
  attemptLog: LlmAttemptRecord[];
  /** Continuation by replay: the call was answered from the recording of the source run; the
   *  record is the source run's, no request was made. */
  replayed?: true;
}

export type LlmAttemptStatus =
  | "success"
  | "retryable-error"
  | "terminal-error"
  | "provider-terminal";

export interface LlmAttemptRecord {
  attempt: number;
  status: LlmAttemptStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  httpStatus: number | null;
  requestId: string | null;
  responseModel: string | null;
  systemFingerprint: string | null;
  finishReason: string | null;
  error: string | null;
  backoffMs: number | null;
}

export type LlmLimitKind = "max-output-tokens" | "context-window-or-provider-limit" | null;

/** DeepSeek meldet für Output-Cap und Kontextgrenze denselben Finish-Reason `length`. Erreicht
 * die gemeldete Ausgabe zugleich das konfigurierte Cap (kleine Provider-Zählabweichung erlaubt),
 * ist das Output-Cap die belastbare Unterklasse; sonst bleibt die Ursache bewusst unspezifisch. */
export function classifyLengthLimit(
  finishReason: string | null | undefined,
  outputTokens: number | null,
  maxOutputTokens: number,
): LlmLimitKind {
  if (finishReason !== "length") return null;
  const tolerance = 32;
  return outputTokens !== null && outputTokens >= maxOutputTokens - tolerance
    ? "max-output-tokens"
    : "context-window-or-provider-limit";
}

/** Qwen3.6 hinter vLLM ohne serverseitigen Reasoning-Parser liefert die Chain-of-Thought als
 * Klartext im content. Das öffnende `<think>` steckt im Prompt-Template, deshalb markiert das
 * erste schließende `</think>` die Grenze zwischen Reasoning und sichtbarer Antwort. Fehlt der
 * Marker (degenerierter Call oder Provider mit eigenem Reasoning-Feld), bleibt der Text unberührt. */
export function splitInlineReasoning(text: string): { reasoning: string | null; visible: string } {
  const marker = "</think>";
  const at = text.indexOf(marker);
  if (at === -1) return { reasoning: null, visible: text };
  return { reasoning: text.slice(0, at), visible: text.slice(at + marker.length).trimStart() };
}

interface DeepSeekChatOptions {
  thinking: { type: "enabled" | "disabled" };
  reasoning_effort: ReasoningEffort;
}

interface H200ChatOptions {
  chat_template_kwargs: {
    enable_thinking: boolean;
    reasoning_effort?: ChatTemplateReasoningEffort;
  };
}

interface OpenRouterChatOptions {
  reasoning: { effort: ReasoningEffort } | { max_tokens: number } | { enabled: true };
  provider: OpenRouterProviderRouting;
}

/** OpenRouter routet sonst lastverteilt über alle Endpunkte; preissortiert landet der Request
 *  beim günstigsten gesunden Anbieter mit mindestens FP8 (Ausweichen bei Ausfall bleibt aktiv).
 *  Eine gesetzte providerRouting-Option ersetzt diesen Vorgabewert vollständig. */
const OPENROUTER_ROUTING: OpenRouterProviderRouting = {
  sort: "price",
  quantizations: ["fp8", "fp16", "bf16", "fp32"],
};

/** top_k kennt das OpenAI-SDK nicht; vLLM akzeptiert es als zusätzliches Body-Feld. */
interface VllmSamplingChatOptions {
  top_k: number;
}

export type ProviderChatRequest = Omit<ChatCompletionCreateParamsNonStreaming, "reasoning_effort"> &
  Partial<DeepSeekChatOptions & H200ChatOptions & OpenRouterChatOptions & VllmSamplingChatOptions>;

/** Nur gesetzte Sampling-Felder wandern in den Body; alles andere bleibt Provider-Default. */
function samplingFields(
  options: Pick<ResolvedLlmOptions, keyof LlmSamplingOptions>,
  withTopK: boolean,
): Partial<Pick<ProviderChatRequest, "top_p" | "presence_penalty" | "seed" | "top_k">> {
  return {
    ...(options.topP !== undefined ? { top_p: options.topP } : {}),
    ...(withTopK && options.topK !== undefined ? { top_k: options.topK } : {}),
    ...(options.presencePenalty !== undefined ? { presence_penalty: options.presencePenalty } : {}),
    ...(options.samplingSeed !== undefined ? { seed: options.samplingSeed } : {}),
  };
}

/** Baut den vollständig protokollierbaren Request-Body. Providerabweichungen bleiben hier explizit:
 * DeepSeek verwendet Thinking/Reasoning-Parameter, Qwen hinter vLLM Chat-Template-Argumente.
 * OpenCode Go erhält ausschließlich standardisierte OpenAI-Chat-Completions-Felder. */
export function buildChatCompletionRequest(
  modelId: string,
  system: string,
  prompt: string,
  options: Pick<
    ResolvedLlmOptions,
    | "provider"
    | "temperature"
    | "maxOutputTokens"
    | "thinking"
    | "reasoningEffort"
    | "providerRouting"
    | keyof LlmSamplingOptions
    | keyof LlmReasoningBudgetOptions
    | keyof LlmThinkingRequestOptions
    | keyof LlmEndpointOptions
  >,
): ProviderChatRequest {
  if (options.provider === "anthropic")
    throw new Error("provider anthropic uses the Messages API (buildAnthropicRequest)");
  const common: Omit<ChatCompletionCreateParamsNonStreaming, "reasoning_effort"> = {
    model: modelId,
    messages: [
      { role: "system", content: system },
      { role: "user", content: prompt },
    ],
    // DeepSeek und der interne vLLM-Endpunkt unterstützen den OpenAI-kompatiblen Namen.
    max_tokens: options.maxOutputTokens,
  };
  if (options.provider === "deepseek" || options.provider === "zai") {
    return options.thinking === "enabled"
      ? {
          ...common,
          ...(options.provider === "zai" && options.sendSamplingWithThinking
            ? {
                temperature: options.temperature,
                ...(options.topP !== undefined ? { top_p: options.topP } : {}),
              }
            : {}),
          thinking: { type: "enabled" },
          reasoning_effort: options.reasoningEffort,
        }
      : {
          ...common,
          temperature: options.temperature,
          ...samplingFields(options, false),
          thinking: { type: "disabled" },
        };
  }
  if (options.provider === "openrouter") {
    // OpenRouter erwartet das Routing unter dem Body-Feld `provider`.
    const routing = options.providerRouting ?? OPENROUTER_ROUTING;
    return options.thinking === "enabled"
      ? {
          ...common,
          ...(options.sendSamplingWithThinking
            ? { temperature: options.temperature, ...samplingFields(options, false) }
            : {}),
          // OpenRouter lehnt effort und max_tokens zusammen ab (400); das Budget ersetzt die Stufe.
          reasoning:
            options.reasoningMode === "enabled"
              ? { enabled: true }
              : options.reasoningMaxTokens === undefined
                ? { effort: options.reasoningEffort }
                : { max_tokens: options.reasoningMaxTokens },
          provider: routing,
        }
      : {
          ...common,
          temperature: options.temperature,
          ...samplingFields(options, false),
          reasoning: { effort: "none" },
          provider: routing,
        };
  }
  if (options.provider === "opencode-go" || options.provider === "opencode-zen") {
    return { ...common, temperature: options.temperature, ...samplingFields(options, false) };
  }
  if (options.nativeReasoningEffort) {
    assertSingleReasoningEffortChannel(options);
    return {
      ...common,
      temperature: options.temperature,
      ...samplingFields(options, true),
      ...(options.thinking === "enabled" ? { reasoning_effort: options.reasoningEffort } : {}),
    };
  }
  return {
    ...common,
    temperature: options.temperature,
    ...samplingFields(options, true),
    chat_template_kwargs: {
      enable_thinking: options.thinking === "enabled",
      ...(options.chatTemplateReasoningEffort !== undefined
        ? { reasoning_effort: options.chatTemplateReasoningEffort }
        : {}),
    },
  };
}

function assertSingleReasoningEffortChannel(
  options: Pick<
    ResolvedLlmOptions,
    "provider" | "chatTemplateReasoningEffort" | "nativeReasoningEffort"
  >,
): void {
  if (
    options.provider === "openai-compatible" &&
    options.nativeReasoningEffort &&
    options.chatTemplateReasoningEffort !== undefined
  )
    throw new Error(
      "OPENAI_NATIVE_REASONING_EFFORT=1 und chatTemplateReasoningEffort schließen sich aus: " +
        "die Denkstufe geht entweder als natives reasoning_effort oder über chat_template_kwargs in den Request",
    );
}

export function effectiveTemperature(
  options: Pick<
    ResolvedLlmOptions,
    "provider" | "temperature" | "thinking" | "sendSamplingWithThinking"
  >,
): number | null {
  if (
    (options.provider === "openrouter" || options.provider === "zai") &&
    options.sendSamplingWithThinking
  )
    return options.temperature;
  // The Messages request never carries sampling parameters.
  if (options.provider === "anthropic") return null;
  return options.provider !== "openai-compatible" &&
    options.provider !== "opencode-go" &&
    options.provider !== "opencode-zen" &&
    options.thinking === "enabled"
    ? null
    : options.temperature;
}

export function effectiveReasoningEffort(
  options: Pick<
    ResolvedLlmOptions,
    | "provider"
    | "thinking"
    | "reasoningEffort"
    | "reasoningMode"
    | "chatTemplateReasoningEffort"
    | "nativeReasoningEffort"
  >,
): ReasoningEffort | null {
  if (options.thinking !== "enabled") return null;
  if (options.provider === "openai-compatible" && options.nativeReasoningEffort)
    return options.reasoningEffort;
  if (options.provider === "openai-compatible" && options.chatTemplateReasoningEffort !== undefined)
    return options.chatTemplateReasoningEffort;
  if (options.provider === "openrouter" && options.reasoningMode === "enabled") return null;
  if (
    options.provider === "openrouter" ||
    options.provider === "zai" ||
    options.provider === "anthropic"
  )
    return options.reasoningEffort;
  if (options.provider === "deepseek") {
    if (options.reasoningEffort === "xhigh" || options.reasoningEffort === "max") return "max";
    if (["low", "medium", "high"].includes(options.reasoningEffort)) return "high";
  }
  return null;
}

type ProviderEnv = Readonly<Record<string, string | undefined>>;

interface ProviderEnvSpec {
  apiKey(env: ProviderEnv): string | undefined;
  apiKeyName: string;
  baseUrl(env: ProviderEnv): string | undefined;
  baseUrlName: string;
  defaultHeaders?: Record<string, string>;
  /** Bereitschaft der Umgebung; strenger als die reine Auflösung, wo ein Paar nötig ist. */
  ready(env: ProviderEnv): boolean;
  missing: string;
  /** Endpunkt erwartet die Denkstufe als natives `reasoning_effort`; fehlt = nie. */
  nativeReasoningEffort?(env: ProviderEnv): boolean;
  /** Endpunkt soll per SSE antworten; fehlt = Transportwahl wie bisher. */
  streamResponse?(env: ProviderEnv): boolean;
}

/** Einzige Quelle der providerspezifischen Env-Namen, Default-URLs und Fallbackketten. */
const PROVIDER_ENV: Record<ProviderId, ProviderEnvSpec> = {
  anthropic: {
    apiKey: (env) => env.ANTHROPIC_API_KEY,
    apiKeyName: "ANTHROPIC_API_KEY",
    baseUrl: (env) => env.ANTHROPIC_BASE_URL ?? ANTHROPIC_DEFAULT_BASE_URL,
    baseUrlName: "Base-URL",
    ready: (env) => Boolean(env.ANTHROPIC_API_KEY),
    missing: "ANTHROPIC_API_KEY fehlt in der Umgebung",
  },
  deepseek: {
    apiKey: (env) => env.DEEPSEEK_API_KEY,
    apiKeyName: "DEEPSEEK_API_KEY",
    baseUrl: (env) => env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com",
    baseUrlName: "Base-URL",
    ready: (env) => Boolean(env.DEEPSEEK_API_KEY),
    missing: "DEEPSEEK_API_KEY fehlt in der Umgebung",
  },
  "opencode-go": {
    apiKey: (env) => env.OPENCODE_GO_API_KEY,
    apiKeyName: "OPENCODE_GO_API_KEY",
    baseUrl: (env) => env.OPENCODE_GO_BASE_URL ?? OPENCODE_GO_DEFAULT_BASE_URL,
    baseUrlName: "Base-URL",
    ready: (env) => Boolean(env.OPENCODE_GO_API_KEY),
    missing: "OPENCODE_GO_API_KEY fehlt in der Umgebung",
  },
  "opencode-zen": {
    apiKey: (env) => env.OPENCODE_ZEN_API_KEY ?? env.OPENCODE_GO_API_KEY,
    apiKeyName: "OPENCODE_ZEN_API_KEY oder OPENCODE_GO_API_KEY",
    baseUrl: (env) => env.OPENCODE_ZEN_BASE_URL ?? OPENCODE_ZEN_DEFAULT_BASE_URL,
    baseUrlName: "Base-URL",
    ready: (env) => Boolean(env.OPENCODE_ZEN_API_KEY || env.OPENCODE_GO_API_KEY),
    missing: "OPENCODE_ZEN_API_KEY oder OPENCODE_GO_API_KEY fehlt in der Umgebung",
  },
  "openai-compatible": {
    apiKey: (env) => env.OPENAI_API_KEY ?? env.VLLM_MANAGER_TOKEN,
    apiKeyName: "OPENAI_API_KEY oder VLLM_MANAGER_TOKEN",
    baseUrl: (env) =>
      env.OPENAI_BASE_URL ??
      (env.VLLM_MANAGER_URL ? `${env.VLLM_MANAGER_URL.replace(/\/+$/, "")}/v1` : undefined),
    baseUrlName: "OPENAI_BASE_URL oder VLLM_MANAGER_URL",
    ready: (env) =>
      Boolean(
        (env.OPENAI_BASE_URL && env.OPENAI_API_KEY) ||
        (env.VLLM_MANAGER_URL && env.VLLM_MANAGER_TOKEN),
      ),
    missing:
      "Vollständiges OPENAI_BASE_URL/OPENAI_API_KEY- oder VLLM_MANAGER_URL/VLLM_MANAGER_TOKEN-Paar fehlt in der Umgebung",
    nativeReasoningEffort: (env) => env.OPENAI_NATIVE_REASONING_EFFORT === "1",
    streamResponse: (env) => env.OPENAI_STREAM === "1",
  },
  openrouter: {
    apiKey: (env) => env.OPENROUTER_API_KEY,
    apiKeyName: "OPENROUTER_API_KEY",
    baseUrl: (env) => env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1",
    baseUrlName: "Base-URL",
    defaultHeaders: { "X-OpenRouter-Metadata": "enabled" },
    ready: (env) => Boolean(env.OPENROUTER_API_KEY),
    missing: "OPENROUTER_API_KEY fehlt in der Umgebung",
  },
  zai: {
    apiKey: (env) => env.ZAI_API_KEY,
    apiKeyName: "ZAI_API_KEY",
    baseUrl: (env) => env.ZAI_BASE_URL ?? ZAI_DEFAULT_BASE_URL,
    baseUrlName: "Base-URL",
    ready: (env) => Boolean(env.ZAI_API_KEY),
    missing: "ZAI_API_KEY fehlt in der Umgebung",
  },
};

export function buildOpenAIClientOptions(
  options: Pick<ResolvedLlmOptions, "provider" | "requestTimeoutMs">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClientOptions {
  const spec = PROVIDER_ENV[options.provider];
  const apiKey = spec.apiKey(env);
  const baseURL = spec.baseUrl(env);
  if (!apiKey) throw new Error(`${spec.apiKeyName} fehlt in der Umgebung`);
  if (!baseURL) throw new Error(`${spec.baseUrlName} fehlt in der Umgebung`);
  return {
    apiKey,
    baseURL: assertSafeProviderBaseUrl(baseURL, options.provider),
    ...(spec.defaultHeaders ? { defaultHeaders: { ...spec.defaultHeaders } } : {}),
    timeout: options.requestTimeoutMs,
    fetch: providerFetch(options.requestTimeoutMs),
    // Wiederholungen gehören ausschließlich dem methodisch protokollierten Harness-Wrapper.
    maxRetries: 0,
  };
}

export async function listProviderModels(
  provider: ProviderId,
  options: ProviderModelListOptions = {},
): Promise<string[]> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const clientOptions = buildOpenAIClientOptions({ provider, requestTimeoutMs: timeoutMs }, env);
  if (provider === "anthropic") {
    let ids: string[];
    try {
      ids = await listAnthropicModels(
        buildAnthropicClientOptions(
          String(clientOptions.apiKey),
          String(clientOptions.baseURL),
          timeoutMs,
          options.fetch ?? globalThis.fetch,
        ),
      );
    } catch (error) {
      throw new Error(`Modellliste für ${provider} konnte nicht abgerufen werden`, {
        cause: error,
      });
    }
    return [...new Set(ids)].sort((left, right) => left.localeCompare(right));
  }
  const baseURL = String(clientOptions.baseURL).replace(/\/+$/, "");
  const endpoint = new URL(`${baseURL}/models`);
  if (provider === "openrouter") {
    endpoint.searchParams.set("output_modalities", "text");
    endpoint.searchParams.set("max_price", "0");
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const headers = new Headers({
    Accept: "application/json",
    Authorization: `Bearer ${String(clientOptions.apiKey)}`,
  });
  for (const [name, value] of Object.entries(
    (clientOptions.defaultHeaders ?? {}) as Record<string, string>,
  )) {
    headers.set(name, value);
  }
  let response: Response;
  try {
    response = await (options.fetch ?? globalThis.fetch)(endpoint, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
  } catch (error) {
    throw new Error(`Modellliste für ${provider} konnte nicht abgerufen werden`, { cause: error });
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    throw new Error(`Modellliste für ${provider} antwortete mit HTTP ${response.status}`);
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (error) {
    throw new Error(`Modellliste für ${provider} ist kein gültiges JSON`, { cause: error });
  }
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { data?: unknown }).data)) {
    throw new Error(`Modellliste für ${provider} hat kein data-Array`);
  }
  const models = (raw as { data: unknown[] }).data.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== "string" || !id.trim()) return [];
    if (provider === "openrouter" && !id.trim().toLowerCase().endsWith(":free")) return [];
    try {
      validateProviderModel(provider, id);
      return [id.trim()];
    } catch {
      return [];
    }
  });
  return [...new Set(models)].sort((left, right) => left.localeCompare(right));
}

/** Im Manifest speicherbare Routingprovenienz. Enthält niemals Credentials. */
export function resolveProviderBaseUrl(
  provider: ProviderId,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const baseUrl = PROVIDER_ENV[provider].baseUrl(env);
  return baseUrl === undefined ? null : assertSafeProviderBaseUrl(baseUrl, provider);
}

/** Kanonischer Endpoint für Legacy-Artefakte ohne gespeicherte Routingprovenienz. */
export function canonicalProviderBaseUrl(provider: ProviderId): string | null {
  return resolveProviderBaseUrl(provider, {});
}

/** Lehnt bewusst nur den dynamischen Free-Router ab; konkrete `author/model:free`-IDs bleiben
 * zulässig und reproduzierbar als angeforderte Modell-ID protokolliert. */
export function validateProviderModel(provider: ProviderId, model: string): void {
  if (!model.trim()) throw new Error("model muss gesetzt sein");
  if (provider === "opencode-go" && model.trim().toLowerCase().startsWith("opencode-go/")) {
    throw new Error(
      'OpenCode Go erwartet am API-Endpunkt eine direkte Modell-ID wie "deepseek-v4-flash", nicht das OpenCode-Konfigurationspräfix "opencode-go/".',
    );
  }
  if (provider === "opencode-zen" && model.trim().toLowerCase().startsWith("opencode/")) {
    throw new Error(
      'OpenCode Zen erwartet am API-Endpunkt eine direkte Modell-ID wie "deepseek-v4-flash-free", nicht das OpenCode-Konfigurationspräfix "opencode/".',
    );
  }
  if (provider === "openrouter" && model.trim().toLowerCase() === "openrouter/free") {
    throw new Error(
      'openrouter/free ist als dynamischer Router nicht zulässig. Bitte eine konkrete Modell-ID wie "author/model:free" verwenden.',
    );
  }
}

export function assertProviderEnvironment(
  providers: Iterable<ProviderId>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  for (const provider of new Set(providers)) {
    const spec = PROVIDER_ENV[provider];
    if (!spec.ready(env)) throw new Error(spec.missing);
  }
}

/** Bereitschaft je Provider-ID nach denselben Regeln wie {@link assertProviderEnvironment}. */
export function providerReadiness(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<ProviderId, boolean> {
  return Object.fromEntries(
    PROVIDER_IDS.map((provider) => [provider, PROVIDER_ENV[provider].ready(env)]),
  ) as Record<ProviderId, boolean>;
}

/** Über alle Calls eines Llm-Objekts summierte Usage (ein Lauf ⇒ ein Llm ⇒ eine Summe). */
export interface LlmUsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** null, sobald ein Call mit Thinking keine Reasoning-Tokens meldet — die Summe wäre sonst
   *  unvollständig. */
  reasoningTokens: number | null;
  cachedInputTokens: number;
  visibleOutputTokens: number | null;
}

interface LlmUsageMetrics {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  cachedInputTokens: number | null;
  visibleOutputTokens: number | null;
  outputTokensPerSecond: number | null;
}

type ProviderUsage = NonNullable<ChatCompletion["usage"]> & {
  prompt_cache_hit_tokens?: number;
};

function deriveUsageMetrics(
  rawUsage: ChatCompletion["usage"],
  requestDurationMs: number,
  thinkingEnabled: boolean,
): LlmUsageMetrics {
  const providerUsage = rawUsage as ProviderUsage | undefined;
  const inputTokens = rawUsage?.prompt_tokens ?? null;
  const outputTokens = rawUsage?.completion_tokens ?? null;
  const totalTokens = rawUsage?.total_tokens ?? null;
  // Ohne Thinking gibt es kein Denken, das in der Completion stecken könnte: fehlende Angabe = 0.
  const reasoningTokens =
    rawUsage?.completion_tokens_details?.reasoning_tokens ?? (thinkingEnabled ? null : 0);
  const cachedInputTokens =
    rawUsage?.prompt_tokens_details?.cached_tokens ??
    providerUsage?.prompt_cache_hit_tokens ??
    null;
  const visibleOutputTokens =
    outputTokens === null || reasoningTokens === null
      ? null
      : Math.max(0, outputTokens - reasoningTokens);
  const outputTokensPerSecond =
    outputTokens !== null && requestDurationMs > 0
      ? outputTokens / (requestDurationMs / 1000)
      : null;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    reasoningTokens,
    cachedInputTokens,
    visibleOutputTokens,
    outputTokensPerSecond,
  };
}

function deriveDecodeTokensPerSecond(
  outputTokens: number | null,
  requestDurationMs: number,
  timeToFirstTokenMs: number | null,
): number | null {
  return timeToFirstTokenMs !== null &&
    outputTokens !== null &&
    requestDurationMs > timeToFirstTokenMs
    ? outputTokens / ((requestDurationMs - timeToFirstTokenMs) / 1000)
    : null;
}

function addNullable(total: number | null, value: number | null): number | null {
  return total === null || value === null ? null : total + value;
}

export function emptyLlmUsageTotals(): LlmUsageTotals {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    cachedInputTokens: 0,
    visibleOutputTokens: 0,
  };
}

export function accumulateUsage(
  totals: LlmUsageTotals,
  metrics: Omit<LlmUsageMetrics, "outputTokensPerSecond">,
  thinkingEnabled: boolean,
): void {
  totals.calls += 1;
  totals.inputTokens += metrics.inputTokens ?? 0;
  totals.outputTokens += metrics.outputTokens ?? 0;
  totals.totalTokens += metrics.totalTokens ?? 0;
  totals.reasoningTokens = addNullable(
    totals.reasoningTokens,
    thinkingEnabled ? metrics.reasoningTokens : (metrics.reasoningTokens ?? 0),
  );
  totals.cachedInputTokens += metrics.cachedInputTokens ?? 0;
  totals.visibleOutputTokens = addNullable(
    totals.visibleOutputTokens,
    thinkingEnabled ? metrics.visibleOutputTokens : (metrics.visibleOutputTokens ?? 0),
  );
}

/** Kanonische Default-Sampling-/Retry-Werte — einzige Quelle, auch von der zentralen
 *  config.json (MIGRATION_DEFAULTS) referenziert, damit es die Zahlen nur einmal gibt.
 *  temperature=0: deterministische Dekodierung, Reproduzierbarkeit der Läufe [DECISION].
 *  maxOutputTokens/requestTimeoutMs/maxAttempts/backoffBaseMs: operative Harness-Grenzen,
 *  kein methodischer Parameter — Wrapper-Retry ist von den Budgets A/B getrennt (D3/Q3.7) [setup]. */
export const LLM_DEFAULTS: ResolvedLlmOptions = {
  provider: "deepseek",
  temperature: 0,
  maxOutputTokens: 8192,
  thinking: "enabled",
  reasoningEffort: "high",
  requestTimeoutMs: 600_000,
  maxAttempts: 4,
  backoffBaseMs: 1500,
};

/** Denk-Modus eines DeepSeek-Modells (Stratifizierungsvariable der Auswertung) heuristisch aus der
 *  Modell-ID. EINE Quelle für Phase 1 (seal.ts) und Phase 2 (migration/run.ts) — separate Kopien
 *  würden bei neuen Modellfamilien auseinanderlaufen und die modus-stratifizierte Analyse verfälschen. */
export function modeOf(model: string): "thinking" | "non-thinking" | "unbekannt" {
  if (/reasoner|v4(\.\d+)?-flash/.test(model)) return "thinking";
  if (/chat/.test(model)) return "non-thinking";
  return "unbekannt";
}

export function modeFromThinking(thinking: "enabled" | "disabled"): "thinking" | "non-thinking" {
  return thinking === "enabled" ? "thinking" : "non-thinking";
}

/** Roh-Dump einer einzelnen LLM-Interaktion (Protokoll 09, D2): vollständiger system- UND
 *  user-Prompt plus Roh-Antwort ODER Fehler ALLER Versuche eines Calls. Wird als Plain-JSON
 *  abgelegt, damit die H/P/M/T-Triage (Protokoll 07b) nachprüfbar bleibt. */
export interface LlmRawRecord {
  label: string;
  attempts: number;
  startedAt: string;
  finishedAt: string;
  system: string;
  prompt: string;
  response: string | null;
  /** Chain-of-Thought aus dem Provider-Feld (vLLM/OpenRouter) — bei Cap-Calls mit leerem content
   *  die einzige Evidenz, woran sich das Modell verrannt hat. */
  reasoning?: string | null;
  error: string | null;
  finishReason: string | null;
  limitKind: LlmLimitKind;
  usage: unknown;
  attempt?: number;
  status?: LlmAttemptStatus;
  durationMs?: number;
  timeToFirstTokenMs?: number | null;
  decodeTokensPerSecond?: number | null;
  streamed?: boolean;
  backoffMs?: number | null;
  httpStatus?: number | null;
  requestId?: string | null;
  responseModel?: string | null;
  systemFingerprint?: string | null;
  routing?: LlmRoutingRecord | null;
  request?: unknown;
}

export class LlmProviderTerminalError extends Error {
  readonly providerTerminal = true;
  constructor(
    message: string,
    readonly finishReason: string,
  ) {
    super(message);
    this.name = "LlmProviderTerminalError";
  }
}

export interface CompletionTransportResponse {
  data: ChatCompletion;
  response: Response;
  requestId: string | null;
  streamed: boolean;
  timeToFirstTokenMs: number | null;
}

/** Provider-Erweiterung: vLLM liefert die Chain-of-Thought als `reasoning_content`, OpenRouter als
 *  `reasoning`. Beide Felder kennen die OpenAI-Typen nicht. */
interface ReasoningChannel {
  reasoning_content?: string | null;
  reasoning?: string | null;
}

function reasoningOf(source: unknown): string | null {
  const channel = source as ReasoningChannel | null | undefined;
  const value = channel?.reasoning_content ?? channel?.reasoning;
  return typeof value === "string" ? value : null;
}

function streamIdleTimeoutError(idleTimeoutMs: number): Error {
  return Object.assign(
    new Error(`Streaming-Antwort ${Math.round(idleTimeoutMs / 1000)}s ohne Daten`),
    { status: 502, idleTimeout: true },
  );
}

/** Vielfaches des Idle-/Header-Timeouts als harte Gesamtdauer eines Requests. */
export const LLM_WALL_CLOCK_FACTOR = 3;

function wallClockTimeoutError(wallClockMs: number, stream: boolean): Error {
  return Object.assign(
    new Error(
      `${stream ? "Streaming-Antwort" : "Request"} nach ${Math.round(wallClockMs / 1000)}s Gesamtdauer abgebrochen`,
    ),
    { status: 502 },
  );
}

/** Weder der Idle-Watchdog noch der Header-Timeout begrenzen die Gesamtdauer: ein langsam, aber
 *  stetig liefernder Provider kann einen einzigen Call über Stunden ziehen und den Batch blockieren.
 *  Der Deckel bricht ihn als retrybaren 502 ab. */
export async function requestCompletion(
  client: OpenAI,
  request: ProviderChatRequest,
  stream: boolean,
  startedMs: number,
  idleTimeoutMs: number,
): Promise<CompletionTransportResponse> {
  return withWallClock(stream, idleTimeoutMs, (signal) =>
    performCompletion(client, request, stream, startedMs, idleTimeoutMs, signal),
  );
}

async function withWallClock(
  stream: boolean,
  idleTimeoutMs: number,
  perform: (signal: AbortSignal) => Promise<CompletionTransportResponse>,
): Promise<CompletionTransportResponse> {
  const wallClockMs = idleTimeoutMs * LLM_WALL_CLOCK_FACTOR;
  const wallClock = new AbortController();
  let wallClockExceeded = false;
  const wallClockTimer = setTimeout(() => {
    wallClockExceeded = true;
    wallClock.abort();
  }, wallClockMs);
  try {
    return await perform(wallClock.signal);
  } catch (error) {
    if (wallClockExceeded && !(error as { idleTimeout?: boolean } | null)?.idleTimeout) {
      throw wallClockTimeoutError(wallClockMs, stream);
    }
    throw error;
  } finally {
    clearTimeout(wallClockTimer);
  }
}

/** Der Client-Timeout deckt nur die Antwortheader ab — ein Stream, der danach ohne Daten
 *  offenbleibt, hinge sonst unbegrenzt. Der Watchdog wird bei jedem Chunk neu gestellt. */
async function performCompletion(
  client: OpenAI,
  request: ProviderChatRequest,
  stream: boolean,
  startedMs: number,
  idleTimeoutMs: number,
  signal: AbortSignal,
): Promise<CompletionTransportResponse> {
  if (!stream) {
    const result = await client.chat.completions.create(request, { signal }).withResponse();
    return {
      data: result.data,
      response: result.response,
      requestId: result.request_id ?? null,
      streamed: false,
      timeToFirstTokenMs: null,
    };
  }

  const result = await client.chat.completions
    .create(
      {
        ...request,
        stream: true,
        stream_options: { include_usage: true },
      },
      { signal },
    )
    .withResponse();
  let content = "";
  let reasoning = "";
  const toolCallParts: Array<{ id: string; name: string; arguments: string }> = [];
  let finishReason: ChatCompletion["choices"][number]["finish_reason"] | null = null;
  let firstTokenMs: number | null = null;
  let id = "";
  let created = Math.floor(startedMs / 1000);
  let model = "";
  let systemFingerprint: string | null = null;
  let usage: ChatCompletion["usage"];
  let idleTimedOut = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const armWatchdog = (): void => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      idleTimedOut = true;
      result.data.controller.abort();
    }, idleTimeoutMs);
  };
  try {
    armWatchdog();
    for await (const chunk of result.data) {
      armWatchdog();
      id = chunk.id || id;
      created = chunk.created || created;
      model = chunk.model || model;
      systemFingerprint = chunk.system_fingerprint ?? systemFingerprint;
      usage = chunk.usage ?? usage;
      const choice = chunk.choices[0];
      const delta = choice?.delta.content;
      const reasoningDelta = reasoningOf(choice?.delta);
      // TTFT gilt für den ersten Token gleich welchen Kanals — bei Thinking-Modellen liefe die
      // Messung sonst über die gesamte Denkphase.
      if (
        firstTokenMs === null &&
        ((typeof delta === "string" && delta.length > 0) ||
          (reasoningDelta !== null && reasoningDelta.length > 0))
      ) {
        firstTokenMs = Date.now() - startedMs;
      }
      if (typeof delta === "string") content += delta;
      if (reasoningDelta !== null) reasoning += reasoningDelta;
      for (const part of choice?.delta.tool_calls ?? []) {
        const slot = (toolCallParts[part.index ?? 0] ??= { id: "", name: "", arguments: "" });
        if (part.id) slot.id = part.id;
        if (part.function?.name) slot.name += part.function.name;
        if (part.function?.arguments) slot.arguments += part.function.arguments;
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason;
    }
  } catch (error) {
    // Der Abbruch stammt vom Watchdog, nicht vom Aufrufer: als retryabler 502 melden statt als
    // terminaler AbortError.
    if (idleTimedOut) throw streamIdleTimeoutError(idleTimeoutMs);
    throw error;
  } finally {
    clearTimeout(watchdog);
  }
  if (idleTimedOut) throw streamIdleTimeoutError(idleTimeoutMs);
  if (finishReason === null) {
    throw Object.assign(new Error("Streaming-Antwort endete ohne finish_reason"), { status: 502 });
  }
  return {
    data: {
      id: id || "chatcmpl-streamed",
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content,
            refusal: null,
            ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
            ...(toolCallParts.length > 0
              ? {
                  tool_calls: toolCallParts.filter(Boolean).map((part) => ({
                    id: part.id,
                    type: "function" as const,
                    function: { name: part.name, arguments: part.arguments },
                  })),
                }
              : {}),
          },
          finish_reason: finishReason,
          logprobs: null,
        },
      ],
      ...(usage ? { usage } : {}),
      ...(systemFingerprint ? { system_fingerprint: systemFingerprint } : {}),
    },
    response: result.response,
    requestId: result.request_id ?? null,
    streamed: true,
    timeToFirstTokenMs: firstTokenMs,
  };
}

function extractRouting(completion: unknown): LlmRoutingRecord | null {
  const raw = (completion as Record<string, unknown> | null)?.openrouter_metadata;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const meta = raw as Record<string, unknown>;
  const endpoints =
    meta.endpoints && typeof meta.endpoints === "object" && !Array.isArray(meta.endpoints)
      ? (meta.endpoints as Record<string, unknown>)
      : null;
  const available = Array.isArray(endpoints?.available) ? endpoints.available : [];
  const selected = available.find(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).selected === true,
  ) as Record<string, unknown> | undefined;
  return {
    requested: typeof meta.requested === "string" ? meta.requested : null,
    strategy: typeof meta.strategy === "string" ? meta.strategy : null,
    region: typeof meta.region === "string" ? meta.region : null,
    attempt: typeof meta.attempt === "number" ? meta.attempt : null,
    isByok: typeof meta.is_byok === "boolean" ? meta.is_byok : null,
    selectedProvider: typeof selected?.provider === "string" ? selected.provider : null,
    selectedModel: typeof selected?.model === "string" ? selected.model : null,
    attempts: Array.isArray(meta.attempts) ? meta.attempts : [],
    raw,
  };
}

/**
 * Provider-Kontingentfenster (z. B. opencode: "5-hour usage limit reached.
 * Resets in 1hr 22min."). Ohne diese Erkennung verbrennt der exponentielle
 * Backoff alle Versuche in Sekunden und die Kampagne dreht den Restpool auf
 * failed; stattdessen bis zum Reset warten (+2 min Puffer, Kappe 150 min,
 * konservativ 30 min wenn keine Restzeit parsebar).
 */
export function usageLimitResetMs(message: string): number | null {
  if (!/usage limit reached/i.test(message)) return null;
  const m = /resets in\s*(?:(\d+)\s*hr)?\s*(?:(\d+)\s*min)?/i.exec(message);
  const minutes = m ? Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) : 0;
  return (minutes > 0 ? Math.min(minutes + 2, 150) : 30) * 60_000;
}

const RETRYABLE_NETWORK_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ETIMEDOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** OpenRouter kann Generierungsfehler als HTTP 200 mit Fehler-Body statt `choices` liefern.
 *  Übersetzt das in einen Error mit `status` aus dem Body-Fehlercode, damit die bestehende
 *  Retry-Klassifikation greift; ohne Fehlercode gilt die Antwort als kaputte Upstream-Antwort
 *  (502, transient). */
export function assertCompletionHasChoices(completion: any, headers?: unknown): void {
  if (Array.isArray(completion?.choices) && completion.choices.length > 0) return;
  const bodyError = completion?.error;
  const message = bodyError?.message ?? "Antwort ohne choices";
  throw Object.assign(new Error(`Provider-Antwort ohne choices: ${message}`), {
    status: Number(bodyError?.code) || 502,
    error: bodyError,
    headers,
  });
}

/**
 * Der vLLM-Manager bricht einen Stream nach `forward_timeout_seconds` (Default 600 s) ohne Chunk ab
 * und schickt `{"error": "Stream timed out"}` als SSE-Event; das SDK macht daraus einen APIError
 * ohne Status (Nachricht JSON-quotiert). Das ist dieselbe Lage wie der eigene Idle-Watchdog.
 */
const MANAGER_STREAM_TIMEOUT = /^"?Stream timed out"?$/i;

/**
 * Proxys vor gestreamten Upstreams melden einen abgerissenen Upstream-Stream ebenfalls als
 * SSE-Fehler-Event bei HTTP 200 (z. B. „stream disconnected before completion: stream closed
 * before response.completed“); auch das wird ein APIError ohne Status. Die Antwort ist unvollständig,
 * über den Request sagt der Abriss nichts aus.
 */
const UPSTREAM_STREAM_ABORTED = /\bstream (disconnected|closed)\b/i;

export function isRetryableLlmError(error: any): boolean {
  const pending: unknown[] = [error];
  const visited = new Set<object>();
  while (pending.length > 0 && visited.size < 16) {
    const current = pending.shift();
    if ((typeof current !== "object" && typeof current !== "function") || current === null) {
      continue;
    }
    const node = current as Record<string, unknown>;
    if (visited.has(current)) continue;
    visited.add(current);

    if (
      current instanceof OpenAI.APIConnectionTimeoutError ||
      current instanceof OpenAI.APIConnectionError ||
      isRetryableAnthropicError(current) ||
      node.name === "TimeoutError" ||
      node.name === "AbortError" ||
      // Undici wirft einen nackten SyntaxError, wenn der Response-Body mitten im
      // JSON abreißt (z. B. instabile Free-Endpunkte) — das ist ein Transportfehler.
      (node.name === "SyntaxError" && /JSON/i.test(String(node.message ?? ""))) ||
      node.code === "insufficient_system_resource" ||
      RETRYABLE_NETWORK_CODES.has(String(node.code ?? "")) ||
      (current instanceof OpenAI.APIError &&
        node.status === undefined &&
        (MANAGER_STREAM_TIMEOUT.test(String(node.message ?? "")) ||
          UPSTREAM_STREAM_ABORTED.test(String(node.message ?? ""))))
    ) {
      return true;
    }
    const status = Number(node.status);
    if (status === 408 || status === 409 || status === 429 || status >= 500) return true;

    // Fetch/Undici kapseln Transportfehler typischerweise als `TypeError: terminated` und legen
    // den eigentlichen Socketfehler unter `cause` ab. Providerfehler können analog unter `error`
    // liegen. Beides wird begrenzt und zyklensicher durchlaufen.
    if (node.cause !== undefined) pending.push(node.cause);
    if (node.error !== undefined) pending.push(node.error);
  }
  return false;
}

/** Schreibt einen Roh-Dump nach `<rawDir>/llm/<seq 2-stellig>__<label>.json` (Verzeichnis wird
 *  angelegt). seq ist die laufende Nummer (1-basiert) pro Llm-Instanz. Rein (kein LLM/Netz) und
 *  damit direkt testbar. Der label wird für den Dateinamen auf dateisystemsichere Zeichen reduziert. */
export function writeLlmRaw(rawDir: string, seq: number, rec: LlmRawRecord): string {
  const dir = path.join(rawDir, "llm");
  fs.mkdirSync(dir, { recursive: true });
  const idx = String(seq).padStart(2, "0");
  const safe = rec.label.replace(/[^A-Za-z0-9._#-]+/g, "_");
  const fp = path.join(dir, `${idx}__${safe}.json`);
  fs.writeFileSync(fp, JSON.stringify(rec, null, 2));
  return fp;
}

/** Nachricht des Agentenmodus im OpenAI-Chat-Format. */
export type LlmChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: LlmToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface LlmToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface LlmToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmChatTurn {
  /** Sichtbarer Text ohne Inline-Reasoning; leer, wenn das Modell nur Werkzeuge aufruft. */
  content: string;
  toolCalls: LlmToolCall[];
  finishReason: string | null;
  limitKind: LlmLimitKind;
  /** Roh-Usage des Providers (inklusive `cost`, falls gemeldet). */
  usage: unknown;
}

export interface LlmChatOptions {
  /** Stabiler Schlüssel für providerseitiges Prompt-Caching (`prompt_cache_key`). */
  promptCacheKey?: string;
}

/** Ob ein Provider OpenAI-Tool-Calling bedient. Der Agentenmodus prüft das beim Laufstart; ein
 *  Textprotokoll-Fallback für Provider ohne Tools ist nicht gebaut. vLLM braucht dafür serverseitig
 *  `--enable-auto-tool-choice` mit passendem `--tool-call-parser`. */
export const PROVIDER_TOOL_CALLING: Readonly<Record<ProviderId, boolean>> = {
  anthropic: true,
  deepseek: true,
  "opencode-go": true,
  "opencode-zen": true,
  "openai-compatible": true,
  openrouter: true,
  zai: true,
};

/** Provider, denen der Agentenmodus `prompt_cache_key` mitschickt. Lehnt ein Endpunkt das Feld
 *  dennoch ab (HTTP 400 mit Feldnamen), lässt die Llm-Instanz es für alle weiteren Calls weg. */
export const PROVIDER_PROMPT_CACHE_KEY: Readonly<Record<ProviderId, boolean>> = {
  // Anthropic caches via cache_control in the request, not via a key.
  anthropic: false,
  deepseek: false,
  "opencode-go": false,
  "opencode-zen": false,
  "openai-compatible": true,
  openrouter: true,
  zai: false,
};

export function assertProviderSupportsToolCalling(
  provider: ProviderId,
  thinking?: LlmOptions["thinking"],
): void {
  if (!PROVIDER_TOOL_CALLING[provider]) {
    throw new Error(
      `Provider ${provider} unterstützt kein Tool-Calling; harness.solverMode=tool-loop ist damit nicht ausführbar`,
    );
  }
  // DeepSeek verlangt im Thinking-Modus, dass reasoning_content der Werkzeug-Turns zurückgesendet
  // wird; der Agentenmodus sendet Reasoning nicht zurück.
  if (provider === "deepseek" && thinking === "enabled") {
    throw new Error(
      "harness.solverMode=tool-loop ist mit provider deepseek und thinking=enabled nicht zulässig: die Rücksendung von reasoning_content ist nicht gebaut (thinking=disabled verwenden)",
    );
  }
}

/** Request des Agentenmodus: dieselben Provider-, Sampling- und Reasoning-Felder wie ein
 *  Einzelschuss-Call, nur mit dem Nachrichtenverlauf und den Werkzeugdefinitionen. */
export function buildToolChatRequest(
  modelId: string,
  messages: readonly LlmChatMessage[],
  tools: readonly LlmToolDefinition[],
  options: Parameters<typeof buildChatCompletionRequest>[3],
  promptCacheKey?: string,
): ProviderChatRequest {
  const base = buildChatCompletionRequest(modelId, "", "", options);
  return {
    ...base,
    messages: messages as ProviderChatRequest["messages"],
    tools: tools as ProviderChatRequest["tools"],
    tool_choice: "auto",
    ...(promptCacheKey === undefined ? {} : { prompt_cache_key: promptCacheKey }),
  } as ProviderChatRequest;
}

/** Request des Gesprächsmodus: dieselben Provider-, Sampling- und Reasoning-Felder wie ein
 *  Einzelschuss-Call, nur mit dem Nachrichtenverlauf statt System + Prompt; ohne Werkzeuge. */
export function buildConversationRequest(
  modelId: string,
  messages: readonly LlmChatMessage[],
  options: Parameters<typeof buildChatCompletionRequest>[3],
  promptCacheKey?: string,
): ProviderChatRequest {
  const base = buildChatCompletionRequest(modelId, "", "", options);
  return {
    ...base,
    messages: messages as ProviderChatRequest["messages"],
    ...(promptCacheKey === undefined ? {} : { prompt_cache_key: promptCacheKey }),
  } as ProviderChatRequest;
}

export function toolCallsOf(message: unknown): LlmToolCall[] {
  const calls = (message as { tool_calls?: unknown } | null | undefined)?.tool_calls;
  if (!Array.isArray(calls)) return [];
  return calls
    .filter((call) => call && typeof call === "object" && call.function)
    .map((call) => ({
      // Fehlende IDs vergibt die Schleife turnübergreifend eindeutig (`call_<turn>_<index>`).
      id: typeof call.id === "string" ? call.id : "",
      type: "function" as const,
      function: {
        name: String(call.function.name ?? ""),
        arguments:
          typeof call.function.arguments === "string"
            ? call.function.arguments
            : call.function.arguments && typeof call.function.arguments === "object"
              ? JSON.stringify(call.function.arguments)
              : "{}",
      },
    }));
}

export interface Llm {
  (system: string, prompt: string, label: string): Promise<string>;
  /** Agentenmodus: ein Turn mit Nachrichtenverlauf und Werkzeugen; Retry/Backoff wie beim
   *  Einzelschuss-Call. Optional, damit Test-Fakes des Einzelschuss-Pfads unverändert bleiben. */
  chat?(
    messages: readonly LlmChatMessage[],
    tools: readonly LlmToolDefinition[],
    label: string,
    options?: LlmChatOptions,
  ): Promise<LlmChatTurn>;
  /** Rundenbasierter Gesprächsmodus (`repairContext=conversation`): ein Call mit vollständigem
   *  Nachrichtenverlauf ohne Werkzeuge; liefert wie der Einzelschuss-Call den sichtbaren Text. */
  converse?(
    messages: readonly LlmChatMessage[],
    label: string,
    options?: LlmChatOptions,
  ): Promise<string>;
  modelId: string;
  options: ResolvedLlmOptions;
  /** Ein Eintrag je abgeschlossenem Call (Reihenfolge = Aufrufreihenfolge). */
  callLog: LlmCallRecord[];
  /** Ein Eintrag je endgültig gescheitertem Call; geht nicht in usage ein. */
  failedCallLog: LlmFailedCallRecord[];
  /** Laufende Summe über callLog — Provenienz der pro Lauf verbrauchten Tokens. */
  usage: LlmUsageTotals;
  /** Zielverzeichnis der Roh-Dumps (Protokoll 09); undefiniert = kein Dump (Verhalten unverändert). */
  rawDir?: string;
  /** Setzt rawDir nachträglich — für Call-Sites, die das Lauf-Verzeichnis erst nach createLlm kennen. */
  setRawDir(dir: string): void;
}

/** Endpunkt-Eigenschaften aus der Umgebung; dieselbe Quelle für den Request (`createLlm`) und für
 *  Provenienzfelder, die ohne Llm-Instanz aus der Experiment-Config entstehen. */
export function resolveLlmEndpointOptions(
  provider: ProviderId,
  env: ProviderEnv = process.env,
): LlmEndpointOptions {
  const spec = PROVIDER_ENV[provider];
  return {
    ...(spec.nativeReasoningEffort?.(env) ? { nativeReasoningEffort: true as const } : {}),
    ...(spec.streamResponse?.(env) ? { streamResponse: true as const } : {}),
  };
}

/** `effectiveReasoningEffort` für Config-Optionen: ergänzt die Endpunkt-Eigenschaften der Umgebung. */
export function effectiveReasoningEffortInEnvironment(
  options: Parameters<typeof effectiveReasoningEffort>[0],
  env: ProviderEnv = process.env,
): ReasoningEffort | null {
  return effectiveReasoningEffort({
    ...options,
    ...resolveLlmEndpointOptions(options.provider, env),
  });
}

export function createLlm(
  modelId: string,
  logger: Logger,
  opts: LlmOptions = {},
  rawDir?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  retryRuntime: LlmRetryRuntime = {},
): Llm {
  const sleepFor = retryRuntime.sleep ?? sleep;
  const random = retryRuntime.random ?? Math.random;
  // Zentraler letzter Schutz vor dem ersten externen Call; alle Harness-Einstiegspunkte profitieren.
  prepareHarnessTempEnvironment();
  const resolved: ResolvedLlmOptions = {
    provider: opts.provider ?? LLM_DEFAULTS.provider,
    temperature: opts.temperature ?? LLM_DEFAULTS.temperature,
    maxOutputTokens: opts.maxOutputTokens ?? LLM_DEFAULTS.maxOutputTokens,
    thinking: opts.thinking ?? LLM_DEFAULTS.thinking,
    reasoningEffort: opts.reasoningEffort ?? LLM_DEFAULTS.reasoningEffort,
    requestTimeoutMs: opts.requestTimeoutMs ?? LLM_DEFAULTS.requestTimeoutMs,
    maxAttempts: opts.maxAttempts ?? LLM_DEFAULTS.maxAttempts,
    backoffBaseMs: opts.backoffBaseMs ?? LLM_DEFAULTS.backoffBaseMs,
    reasoningMaxTokens: opts.reasoningMaxTokens,
    ...(opts.sendSamplingWithThinking ? { sendSamplingWithThinking: true as const } : {}),
    ...(opts.reasoningMode !== undefined ? { reasoningMode: opts.reasoningMode } : {}),
    ...(opts.chatTemplateReasoningEffort !== undefined
      ? { chatTemplateReasoningEffort: opts.chatTemplateReasoningEffort }
      : {}),
    topP: opts.topP,
    topK: opts.topK,
    presencePenalty: opts.presencePenalty,
    samplingSeed: opts.samplingSeed,
    ...(opts.providerRouting !== undefined ? { providerRouting: opts.providerRouting } : {}),
    ...(opts.backoffMaxMs !== undefined ? { backoffMaxMs: opts.backoffMaxMs } : {}),
    ...(opts.retryMaxWaitMs !== undefined ? { retryMaxWaitMs: opts.retryMaxWaitMs } : {}),
    ...(opts.backoffJitter !== undefined ? { backoffJitter: opts.backoffJitter } : {}),
    ...resolveLlmEndpointOptions(opts.provider ?? LLM_DEFAULTS.provider, env),
  };
  assertSingleReasoningEffortChannel(resolved);
  validateProviderModel(resolved.provider, modelId);
  const openAIClientOptions = buildOpenAIClientOptions(resolved, env);
  const anthropicClient =
    resolved.provider === "anthropic"
      ? createAnthropicClient(
          buildAnthropicClientOptions(
            String(openAIClientOptions.apiKey),
            String(openAIClientOptions.baseURL),
            resolved.requestTimeoutMs,
            providerFetch(resolved.requestTimeoutMs),
          ),
        )
      : null;
  const anthropicReplay: AnthropicReplayStore = new Map();
  const client = new OpenAI(openAIClientOptions);
  const usesInjectedVllmManager =
    resolved.provider === "openai-compatible" &&
    !env.OPENAI_BASE_URL &&
    !env.OPENAI_API_KEY &&
    Boolean(env.VLLM_MANAGER_URL && env.VLLM_MANAGER_TOKEN);
  const attemptLimit = usesInjectedVllmManager ? Number.POSITIVE_INFINITY : resolved.maxAttempts;
  const tracksVllmStartup = resolved.provider === "openai-compatible";
  const startupFailLimit = tracksVllmStartup ? vllmStartupFailLimit(env) : 0;
  const callLog: LlmCallRecord[] = [];
  const failedCallLog: LlmFailedCallRecord[] = [];
  const usage: LlmUsageTotals = {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    cachedInputTokens: 0,
    visibleOutputTokens: 0,
  };
  let currentRawDir = rawDir;
  let rawSeq = 0; // laufende Nummer der Roh-Dumps, pro Llm-Instanz
  const invoke = async (
    system: string,
    prompt: string,
    label: string,
    request: ProviderChatRequest | AnthropicRequest,
    toolMode: boolean,
    dumpRequest: unknown,
  ): Promise<LlmChatTurn> => {
    const t0 = Date.now();
    let lastErr: any;
    let managerWaitedMs = 0;
    let retryWaitMs = 0;
    const attemptLog: LlmAttemptRecord[] = [];
    /** Protokolliert einen Versuch, der eine vollständige Provider-Antwort erhalten hat — den
     *  Erfolgsfall ebenso wie den providerseitig terminalen content_filter-Abbruch. Streaming- und
     *  Non-Streaming-Pfad laufen beide hier durch; deshalb trennt diese Stelle als einzige das
     *  Inline-Reasoning ab und gibt den sichtbaren Teil zurück. Rohdump und `response` im Call-Log
     *  behalten den vollen Originaltext. */
    const recordCompletedAttempt = (input: {
      attempt: number;
      attemptStartedAt: string;
      requestDurationMs: number;
      response: CompletionTransportResponse;
      usage: ChatCompletion["usage"];
      metrics: LlmUsageMetrics;
      decodeTokensPerSecond: number | null;
      finishReason: string | null;
      requestId: string | null;
      responseModel: string | null;
      systemFingerprint: string | null;
      routing: LlmRoutingRecord | null;
      status: LlmAttemptStatus;
      error: string | null;
      limitKind: LlmLimitKind;
      providerTerminal: boolean;
      text: string | null;
      reasoning: string | null;
      logLine: string | null;
    }): string | null => {
      const finishedAt = new Date().toISOString();
      const split = input.text === null ? null : splitInlineReasoning(input.text);
      attemptLog.push({
        attempt: input.attempt,
        status: input.status,
        startedAt: input.attemptStartedAt,
        finishedAt,
        durationMs: input.requestDurationMs,
        httpStatus: input.response.response.status,
        requestId: input.requestId,
        responseModel: input.responseModel,
        systemFingerprint: input.systemFingerprint,
        finishReason: input.finishReason,
        error: input.error,
        backoffMs: null,
      });
      callLog.push({
        label,
        attempts: input.attempt,
        retries: input.attempt - 1,
        retryWaitMs,
        durationMs: Date.now() - t0,
        requestDurationMs: input.requestDurationMs,
        timeToFirstTokenMs: input.response.timeToFirstTokenMs,
        ...input.metrics,
        decodeTokensPerSecond: input.decodeTokensPerSecond,
        streamed: input.response.streamed,
        finishReason: input.finishReason,
        limitKind: input.limitKind,
        requestId: input.requestId,
        responseModel: input.responseModel,
        systemFingerprint: input.systemFingerprint,
        temperatureRequested: resolved.temperature,
        temperatureEffective: effectiveTemperature(resolved),
        reasoningEffortEffective: effectiveReasoningEffort(resolved),
        routing: input.routing,
        providerTerminal: input.providerTerminal,
        inlineReasoningChars: split?.reasoning?.length ?? null,
        providerReasoningChars: input.reasoning?.length ?? null,
        attemptLog: [...attemptLog],
      });
      accumulateUsage(usage, input.metrics, resolved.thinking === "enabled");
      if (input.logLine) logger.log(input.logLine);
      if (currentRawDir)
        writeLlmRaw(currentRawDir, ++rawSeq, {
          label,
          attempts: input.attempt,
          attempt: input.attempt,
          status: input.status,
          startedAt: input.attemptStartedAt,
          finishedAt,
          durationMs: input.requestDurationMs,
          timeToFirstTokenMs: input.response.timeToFirstTokenMs,
          decodeTokensPerSecond: input.decodeTokensPerSecond,
          streamed: input.response.streamed,
          system,
          prompt,
          request: dumpRequest,
          response: input.text,
          reasoning: input.reasoning ?? split?.reasoning ?? null,
          error: input.error,
          finishReason: input.finishReason,
          limitKind: input.limitKind,
          usage: input.usage ?? null,
          httpStatus: input.response.response.status,
          requestId: input.requestId,
          responseModel: input.responseModel,
          systemFingerprint: input.systemFingerprint,
          routing: input.routing,
          backoffMs: null,
        });
      return split?.visible ?? null;
    };
    /** Endgültig gescheiterter Call: Telemetrieeintrag ohne Usage, damit Retries und Abbruchgrund
     *  auch in nicht auswertbaren Läufen sichtbar bleiben. Die Usage-Summen bleiben unberührt. */
    const recordFailedCall = (
      last: LlmAttemptRecord,
      error: string,
      retryExhausted: LlmRetryExhaustion,
    ): void => {
      failedCallLog.push({
        label,
        attempts: last.attempt,
        retries: last.attempt - 1,
        retryWaitMs,
        error,
        retryExhausted,
        durationMs: Date.now() - t0,
        requestId: last.requestId,
        attemptLog: [...attemptLog],
      });
    };
    for (let attempt = 1; attempt <= attemptLimit; attempt++) {
      const tripped = tracksVllmStartup ? vllmStartupFailures.trippedError(modelId) : null;
      if (tripped) {
        const last = attemptLog.at(-1);
        if (last) recordFailedCall(last, tripped.message, "not-retryable");
        logger.log(`  [LLM ${label}] abgebrochen: ${tripped.message}`);
        throw tripped;
      }
      const requestT0 = Date.now();
      const attemptStartedAt = new Date().toISOString();
      try {
        const response = anthropicClient
          ? await withWallClock(true, resolved.requestTimeoutMs, (signal) =>
              requestAnthropicCompletion(anthropicClient, request as AnthropicRequest, {
                startedMs: requestT0,
                idleTimeoutMs: resolved.requestTimeoutMs,
                signal,
                idleTimeoutError: streamIdleTimeoutError,
                replay: anthropicReplay,
              }),
            )
          : await requestCompletion(
              client,
              request as ProviderChatRequest,
              usesInjectedVllmManager ||
                resolved.streamResponse === true ||
                resolved.provider === "opencode-go" ||
                resolved.provider === "opencode-zen" ||
                resolved.provider === "zai",
              requestT0,
              resolved.requestTimeoutMs,
            );
        const completion = response.data;
        assertCompletionHasChoices(completion, response.response.headers);
        const choice = completion.choices[0];
        let text = choice?.message.content;
        const toolCalls = toolMode ? toolCallsOf(choice?.message) : [];
        const apiReasoning = reasoningOf(choice?.message);
        const u = completion.usage;
        const finishReason: string | null = choice?.finish_reason ?? null;
        const requestDurationMs = Date.now() - requestT0;
        const requestId =
          response.requestId ??
          response.response.headers.get("x-request-id") ??
          response.response.headers.get("request-id") ??
          completion.id ??
          null;
        const responseModel = completion.model ?? null;
        const systemFingerprint = completion.system_fingerprint ?? null;
        const routing = extractRouting(completion);
        if (finishReason === "insufficient_system_resource") {
          const error = Object.assign(new Error("DeepSeek meldet insufficient_system_resource"), {
            status: 503,
            headers: response.response.headers,
          });
          throw error;
        }
        if (finishReason === "content_filter") {
          const contentFilterError = "Provider beendete die Ausgabe durch content_filter";
          const metrics = deriveUsageMetrics(u, requestDurationMs, resolved.thinking === "enabled");
          recordCompletedAttempt({
            attempt,
            attemptStartedAt,
            requestDurationMs,
            response,
            usage: u,
            metrics,
            decodeTokensPerSecond: deriveDecodeTokensPerSecond(
              metrics.outputTokens,
              requestDurationMs,
              response.timeToFirstTokenMs,
            ),
            finishReason,
            requestId,
            responseModel,
            systemFingerprint,
            routing,
            status: "provider-terminal",
            error: contentFilterError,
            limitKind: null,
            providerTerminal: true,
            text: typeof text === "string" ? text : null,
            reasoning: apiReasoning,
            logLine: null,
          });
          throw new LlmProviderTerminalError(contentFilterError, finishReason);
        }
        if (typeof text !== "string") {
          // Reasoning-Modelle können das gesamte Output-Budget im Denken verbrauchen; dann fehlt
          // content bei finish_reason=length. Das ist Modellverhalten (Längenabbruch), kein
          // Infrastrukturfehler — leerer Text durchläuft die reguläre Längenklassifikation.
          if (finishReason === "length" || toolCalls.length > 0) {
            text = "";
          } else {
            throw Object.assign(
              new Error("Provider-Antwort enthält keinen Text in choices[0].message.content"),
              { status: 502 },
            );
          }
        }
        // Ein regulär beendeter Call ohne sichtbaren Text ist keine Modellrunde, sondern ein
        // transienter Providerausfall: sonst schriebe die letzte Budget-Runde eine leere Datei.
        // finish_reason=length bleibt bewusst Längenklassifikation (Modellverhalten).
        if (
          toolCalls.length === 0 &&
          finishReason === "stop" &&
          splitInlineReasoning(text).visible.trim() === ""
        ) {
          throw Object.assign(
            new Error("Provider-Antwort enthält keinen Text in choices[0].message.content"),
            { status: 502 },
          );
        }
        // Usage-Provenienz festhalten: Einzelfelder null, wenn der Provider sie nicht meldet;
        // DeepSeek liefert Cache-Hits zusätzlich als providerseitiges Top-Level-Feld.
        const metrics = deriveUsageMetrics(u, requestDurationMs, resolved.thinking === "enabled");
        const decodeTokensPerSecond = deriveDecodeTokensPerSecond(
          metrics.outputTokens,
          requestDurationMs,
          response.timeToFirstTokenMs,
        );
        const limitKind = classifyLengthLimit(
          finishReason,
          metrics.outputTokens,
          resolved.maxOutputTokens,
        );
        if (tracksVllmStartup) vllmStartupFailures.recordSuccess(modelId);
        const visibleText = recordCompletedAttempt({
          attempt,
          attemptStartedAt,
          requestDurationMs,
          response,
          usage: u,
          metrics,
          decodeTokensPerSecond,
          finishReason,
          requestId,
          responseModel,
          systemFingerprint,
          routing,
          status: "success",
          error: null,
          limitKind,
          providerTerminal: false,
          text,
          reasoning: apiReasoning,
          logLine: `  [LLM ${label}] ${modelId} · ${metrics.totalTokens ?? "?"} tok · ${((Date.now() - t0) / 1000).toFixed(1)}s${metrics.outputTokensPerSecond === null ? "" : ` · ${metrics.outputTokensPerSecond.toFixed(1)} tok/s`}${limitKind ? ` · ${limitKind}` : ""}${attempt > 1 ? ` (Versuch ${attempt})` : ""}`,
        });
        return {
          content: visibleText ?? text,
          toolCalls,
          finishReason,
          limitKind,
          usage: u ?? null,
        };
      } catch (e: any) {
        if (e instanceof LlmProviderTerminalError) throw e;
        lastErr = e;
        const startup =
          tracksVllmStartup && isVllmModelStartupFailure(e)
            ? vllmStartupFailures.recordFailure(modelId, String(e?.message ?? e), startupFailLimit)
            : null;
        if (startup?.newlyTripped) {
          console.error(`[vllm] ${startup.error!.message}`);
        }
        const startupAbort: VllmModelStartupFailed | null = startup?.error ?? null;
        const retryable = startupAbort === null && isRetryableLlmError(e);
        const retryAfter = retryAfterMs(e?.headers);
        const quotaResetMs = usageLimitResetMs(String(e?.message ?? ""));
        const proposedBackoffMs = usesInjectedVllmManager
          ? vllmRetryWaitMs(attempt, VLLM_RETRY_DEFAULTS, retryAfter)
          : (quotaResetMs ?? retryAfter ?? llmBackoffWaitMs(attempt, resolved, random));
        const managerBudgetExceeded =
          usesInjectedVllmManager &&
          managerWaitedMs + proposedBackoffMs > VLLM_RETRY_DEFAULTS.maxTotalWaitMs;
        // Gesamt-Wartebudget: auch Retry-After/Kontingent-Reset zählen dagegen und werden
        // höchstens auf das Restbudget gekürzt; ist nichts mehr übrig, endet der Call.
        const remainingWaitMs =
          !usesInjectedVllmManager && resolved.retryMaxWaitMs !== undefined
            ? resolved.retryMaxWaitMs - retryWaitMs
            : null;
        const waitBudgetExhausted = remainingWaitMs !== null && remainingWaitMs <= 0;
        const plannedBackoffMs =
          remainingWaitMs === null
            ? proposedBackoffMs
            : Math.min(proposedBackoffMs, remainingWaitMs);
        const willRetry =
          retryable && attempt < attemptLimit && !managerBudgetExceeded && !waitBudgetExhausted;
        const backoffMs = willRetry ? plannedBackoffMs : null;
        const finishedAt = new Date().toISOString();
        const errorText = String(e?.message ?? e);
        const record: LlmAttemptRecord = {
          attempt,
          status: retryable ? "retryable-error" : "terminal-error",
          startedAt: attemptStartedAt,
          finishedAt,
          durationMs: Date.now() - requestT0,
          httpStatus: Number.isFinite(Number(e?.status)) ? Number(e.status) : null,
          requestId:
            headerValue(e?.headers, "x-request-id") ?? headerValue(e?.headers, "request-id"),
          responseModel: null,
          systemFingerprint: null,
          finishReason: null,
          error: errorText,
          backoffMs,
        };
        attemptLog.push(record);
        const attemptBudget = usesInjectedVllmManager
          ? `Manager-Wartebudget ${Math.round(managerWaitedMs / 1000)}s/14400s`
          : `${attempt}/${resolved.maxAttempts}`;
        if (startup) {
          logger.log(
            `  [LLM ${label}] vLLM-Modellstart fehlgeschlagen (${startup.failures}/${startupFailLimit} in Folge)`,
          );
        }
        logger.log(
          `  [LLM ${label}] ${retryable ? "transienter Infrastrukturfehler" : "terminaler Requestfehler"} (Versuch ${attempt}, ${attemptBudget}): ${errorText.slice(0, 120)}` +
            (backoffMs && backoffMs > 60_000
              ? ` — warte ${Math.round(backoffMs / 60_000)} min bis Kontingent-Reset`
              : ""),
        );
        if (currentRawDir)
          writeLlmRaw(currentRawDir, ++rawSeq, {
            label,
            attempts: attempt,
            attempt,
            status: record.status,
            startedAt: attemptStartedAt,
            finishedAt,
            durationMs: record.durationMs,
            system,
            prompt,
            request: dumpRequest,
            response: null,
            error: errorText,
            finishReason: null,
            limitKind: null,
            usage: null,
            backoffMs,
            httpStatus: record.httpStatus,
            requestId: record.requestId,
            responseModel: null,
            systemFingerprint: null,
          });
        if (!retryable) {
          recordFailedCall(record, errorText, "not-retryable");
          throw startupAbort ?? e;
        }
        if (!willRetry) {
          const exhausted =
            (waitBudgetExhausted || managerBudgetExceeded) && attempt < attemptLimit;
          if (waitBudgetExhausted && attempt < attemptLimit)
            logger.log(
              `  [LLM ${label}] Retry-Wartebudget ${resolved.retryMaxWaitMs} ms ausgeschöpft — kein weiterer Versuch`,
            );
          recordFailedCall(record, errorText, exhausted ? "wait-budget" : "max-attempts");
          if (managerBudgetExceeded) {
            throw new VllmRetryBudgetExhausted(
              `LLM-Call ${label} hat das vLLM-Wartebudget von ` +
                `${VLLM_RETRY_DEFAULTS.maxTotalWaitMs} ms ausgeschöpft`,
            );
          }
          throw e;
        }
        await sleepFor(plannedBackoffMs);
        retryWaitMs += plannedBackoffMs;
        if (usesInjectedVllmManager) managerWaitedMs += proposedBackoffMs;
      }
    }
    throw lastErr;
  };
  /** Request bodies carry the growing history; the dump keeps only the rest. */
  const anthropicDump = (request: AnthropicRequest, messageCount: number): unknown => {
    const { messages: _messages, tools, system: _system, ...rest } = request;
    return {
      ...rest,
      messageCount,
      ...(tools
        ? { toolNames: tools.map((tool) => ("name" in tool ? tool.name : tool.type)) }
        : {}),
    };
  };
  const fn = async (system: string, prompt: string, label: string): Promise<string> => {
    if (anthropicClient) {
      const request = buildAnthropicRequest(
        modelId,
        [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        resolved,
      );
      return (await invoke(system, prompt, label, request, false, request)).content;
    }
    const request = buildChatCompletionRequest(modelId, system, prompt, resolved);
    return (await invoke(system, prompt, label, request, false, request)).content;
  };
  let promptCacheKeyRejected = false;
  /** Sendet mit `prompt_cache_key`, solange der Endpunkt ihn nicht abgelehnt hat; lehnt er ihn mit
   *  HTTP 400 ab, gilt das für alle weiteren Calls dieser Instanz. */
  const withPromptCacheKey = async <T>(
    label: string,
    requested: string | undefined,
    send: (key: string | undefined) => Promise<T>,
  ): Promise<T> => {
    const cacheKey =
      requested !== undefined &&
      PROVIDER_PROMPT_CACHE_KEY[resolved.provider] &&
      !promptCacheKeyRejected
        ? requested
        : undefined;
    try {
      return await send(cacheKey);
    } catch (error: any) {
      if (
        cacheKey !== undefined &&
        Number(error?.status) === 400 &&
        String(error?.message ?? "").includes("prompt_cache_key")
      ) {
        promptCacheKeyRejected = true;
        logger.log(`  [LLM ${label}] prompt_cache_key abgelehnt — weiter ohne`);
        return send(undefined);
      }
      throw error;
    }
  };
  const converse = async (
    messages: readonly LlmChatMessage[],
    label: string,
    chatOptions: LlmChatOptions = {},
  ): Promise<string> => {
    const system = messages[0]?.role === "system" ? messages[0].content : "";
    const last = messages.at(-1);
    const prompt = last && last.role === "user" ? last.content : "";
    if (anthropicClient) {
      const request = buildAnthropicRequest(modelId, messages, resolved, { cachePrefix: true });
      return (
        await invoke(system, prompt, label, request, false, anthropicDump(request, messages.length))
      ).content;
    }
    const turn = await withPromptCacheKey(label, chatOptions.promptCacheKey, (key) => {
      const request = buildConversationRequest(modelId, messages, resolved, key);
      // Wie im Agentenmodus trägt der Dump nur die neue Nachricht (`prompt`) und die Länge des
      // Verlaufs, nicht den gesamten Verlauf je Runde erneut.
      const { messages: _messages, ...rest } = request;
      return invoke(system, prompt, label, request, false, {
        ...rest,
        messageCount: messages.length,
      });
    });
    return turn.content;
  };
  const chat = async (
    messages: readonly LlmChatMessage[],
    tools: readonly LlmToolDefinition[],
    label: string,
    chatOptions: LlmChatOptions = {},
  ): Promise<LlmChatTurn> => {
    const system = messages[0]?.role === "system" ? messages[0].content : "";
    const last = messages.at(-1);
    const prompt = last && last.role !== "assistant" ? last.content : "";
    if (anthropicClient) {
      const request = buildAnthropicRequest(modelId, messages, resolved, {
        tools,
        replay: anthropicReplay,
        cachePrefix: true,
      });
      return invoke(system, prompt, label, request, true, anthropicDump(request, messages.length));
    }
    return withPromptCacheKey(label, chatOptions.promptCacheKey, (key) => {
      const request = buildToolChatRequest(modelId, messages, tools, resolved, key);
      // Der Verlauf wächst mit jedem Turn; der Dump trägt nur die neue Nachricht, sonst würde jeder
      // Turn den gesamten bisherigen Verlauf erneut ablegen.
      const { messages: _messages, tools: _tools, ...rest } = request;
      return invoke(system, prompt, label, request, true, {
        ...rest,
        messageCount: messages.length,
        toolNames: tools.map((tool) => tool.function.name),
      });
    });
  };
  (fn as Llm).chat = chat;
  (fn as Llm).converse = converse;
  (fn as Llm).modelId = modelId;
  (fn as Llm).options = resolved;
  (fn as Llm).callLog = callLog;
  (fn as Llm).failedCallLog = failedCallLog;
  (fn as Llm).usage = usage;
  (fn as Llm).rawDir = currentRawDir;
  (fn as Llm).setRawDir = (dir: string) => {
    currentRawDir = dir;
    (fn as Llm).rawDir = dir;
  };
  return fn as Llm;
}
