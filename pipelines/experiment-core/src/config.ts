import * as fs from "node:fs";
import {
  CHAT_TEMPLATE_REASONING_EFFORTS,
  LLM_BACKOFF_JITTERS,
  PROVIDER_IDS,
  REASONING_MODES,
  validateProviderModel,
  validateProviderReasoningEffort,
  OPENROUTER_PROVIDER_ROUTING_KEYS,
  type ChatTemplateReasoningEffort,
  type LlmBackoffJitter,
  type LlmOptions,
  type OpenRouterProviderRouting,
  type ProviderId,
  type ReasoningEffort,
  type ReasoningMode,
} from "./llm.js";

/** Optionale Sampling-Parameter. Fehlt ein Feld, geht es nicht in den Request und der
 *  Provider-Default gilt; nur so bleiben bestehende Konfigurationen byteidentisch. */
export interface LlmSamplingConfig {
  topP?: number;
  /** vLLM-Erweiterung; kein OpenAI-Standardfeld und deshalb nur für openai-compatible. */
  topK?: number;
  presencePenalty?: number;
  /** Geht als `seed` in den Request. */
  samplingSeed?: number;
}

export const LLM_SAMPLING_KEYS = [
  "topP",
  "topK",
  "presencePenalty",
  "samplingSeed",
] as const satisfies readonly (keyof LlmSamplingConfig)[];

/** Gemeinsame, vollständig provenancefähige LLM- und Budgetkonfiguration beider Harnesses. */
export interface LlmRunConfig extends LlmSamplingConfig {
  provider: ProviderId;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  thinking: "enabled" | "disabled";
  reasoningEffort: ReasoningEffort;
  /** Reasoning-Budget in Tokens (OpenRouter `reasoning.max_tokens`). Fehlt das Feld, bestimmt der
   *  Provider allein, wie viel des Output-Budgets ins Denken geht. */
  reasoningMaxTokens?: number;
  /** Nur openrouter + thinking: Temperatur/Sampling auch bei Thinking senden (fehlt = Altverhalten). */
  sendSamplingWithThinking?: true;
  /** Nur openrouter + thinking: `reasoning: {enabled: true}` statt Stufe/Budget. */
  reasoningMode?: ReasoningMode;
  /** Nur openai-compatible (vLLM) + thinking: `chat_template_kwargs.reasoning_effort`. Eigenes Feld,
   *  weil `reasoningEffort` dort bisher wirkungslos war und die Wertemenge abweicht. */
  chatTemplateReasoningEffort?: ChatTemplateReasoningEffort;
  budgetN: number;
  budgetM: number;
  requestTimeoutMs: number;
  llmMaxAttempts: number;
  llmBackoffBaseMs: number;
  /** Retry-Härtung gegen längere Provider-Ausfälle. Fehlen die Felder, gilt das Altverhalten:
   *  ungedeckelter exponentieller Backoff, kein Gesamt-Wartebudget, kein Jitter. */
  llmBackoffMaxMs?: number;
  llmRetryMaxWaitMs?: number;
  llmBackoffJitter?: LlmBackoffJitter;
  /** Nur für provider="openrouter"; fehlt das Feld, routet OpenRouter nach eigenem Default. */
  providerRouting?: OpenRouterProviderRouting;
}

export type ResolvedLlmRunConfig = LlmRunConfig;

/** Einzige Aufzählung der gemeinsamen Konfigurationsfelder; Auflösung und Planparser teilen sie. */
export const LLM_RUN_CONFIG_KEYS = [
  "provider",
  "model",
  "temperature",
  "maxOutputTokens",
  "thinking",
  "reasoningEffort",
  "reasoningMaxTokens",
  "sendSamplingWithThinking",
  "reasoningMode",
  "chatTemplateReasoningEffort",
  "budgetN",
  "budgetM",
  "requestTimeoutMs",
  "llmMaxAttempts",
  "llmBackoffBaseMs",
  "llmBackoffMaxMs",
  "llmRetryMaxWaitMs",
  "llmBackoffJitter",
  "providerRouting",
  ...LLM_SAMPLING_KEYS,
] as const satisfies readonly (keyof LlmRunConfig)[];

export function pickDefined<T>(...values: Array<T | undefined>): T | undefined {
  for (const value of values) if (value !== undefined) return value;
  return undefined;
}

export function readConfigFile<T>(configPath: string): Partial<T> {
  if (!fs.existsSync(configPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Konfigurationsdatei ungültig (${configPath}): ${String((error as Error).message)}`,
    );
  }
}

export function rejectConfigKey(
  configPath: string,
  file: object,
  legacy: string,
  replacement: string,
): void {
  if (legacy in file) {
    throw new Error(
      `Konfigurationsdatei (${configPath}) verwendet den entfernten Schlüssel "${legacy}". ` +
        `Bitte stattdessen ${replacement} verwenden.`,
    );
  }
}

/** Übernimmt ausschließlich gesetzte Werte der gemeinsamen Felder; Fremdschlüssel bleiben außen. */
function definedLlmFields(source: Partial<LlmRunConfig>): Partial<LlmRunConfig> {
  return Object.fromEntries(
    LLM_RUN_CONFIG_KEYS.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]),
  ) as Partial<LlmRunConfig>;
}

/** Löst ausschließlich den gemeinsamen Kern auf. Fachliche Pfade ergänzen die Harnesses danach. */
export function resolveLlmRunConfig(
  defaults: LlmRunConfig,
  file: Partial<LlmRunConfig> = {},
  overrides: Partial<LlmRunConfig> = {},
): ResolvedLlmRunConfig {
  const resolved = {
    ...definedLlmFields(defaults),
    ...definedLlmFields(file),
    ...definedLlmFields(overrides),
  } as LlmRunConfig;
  validateLlmRunConfig(resolved);
  return resolved;
}

export function validateLlmRunConfig(config: LlmRunConfig): void {
  if (!PROVIDER_IDS.includes(config.provider))
    throw new Error(`provider muss einer von ${PROVIDER_IDS.join(", ")} sein`);
  validateProviderModel(config.provider, config.model);
  if (!Number.isFinite(config.temperature) || config.temperature < 0)
    throw new Error("temperature muss eine Zahl >=0 sein");
  if (config.thinking !== "enabled" && config.thinking !== "disabled")
    throw new Error('thinking muss "enabled" oder "disabled" sein');
  validateProviderReasoningEffort(config.provider, config.reasoningEffort);
  for (const [name, value, minimum] of [
    ["maxOutputTokens", config.maxOutputTokens, 1],
    ["budgetN", config.budgetN, 1],
    ["budgetM", config.budgetM, 1],
    ["requestTimeoutMs", config.requestTimeoutMs, 1],
    ["llmMaxAttempts", config.llmMaxAttempts, 1],
    ["llmBackoffBaseMs", config.llmBackoffBaseMs, 0],
  ] as const) {
    if (!Number.isInteger(value) || value < minimum)
      throw new Error(`${name} muss eine ganze Zahl >=${minimum} sein`);
  }
  for (const [name, value] of [
    ["llmBackoffMaxMs", config.llmBackoffMaxMs],
    ["llmRetryMaxWaitMs", config.llmRetryMaxWaitMs],
  ] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 1))
      throw new Error(`${name} muss eine ganze Zahl >=1 sein`);
  }
  if (
    config.llmBackoffJitter !== undefined &&
    !(LLM_BACKOFF_JITTERS as readonly unknown[]).includes(config.llmBackoffJitter)
  )
    throw new Error(
      `llmBackoffJitter muss ${LLM_BACKOFF_JITTERS.map((j) => `"${j}"`).join(" oder ")} sein`,
    );
  if (config.reasoningMaxTokens !== undefined) {
    if (!Number.isInteger(config.reasoningMaxTokens) || config.reasoningMaxTokens < 1)
      throw new Error("reasoningMaxTokens muss eine ganze Zahl >=1 sein");
    if (config.provider !== "openrouter")
      throw new Error("reasoningMaxTokens ist nur für provider=openrouter zulässig");
    if (config.thinking !== "enabled")
      throw new Error("reasoningMaxTokens ist nur mit thinking=enabled zulässig");
    if (config.reasoningMaxTokens >= config.maxOutputTokens)
      throw new Error(
        `reasoningMaxTokens muss kleiner als maxOutputTokens sein (${config.reasoningMaxTokens} >= ${config.maxOutputTokens})`,
      );
  }
  if (config.sendSamplingWithThinking !== undefined) {
    if (config.sendSamplingWithThinking !== true)
      throw new Error("sendSamplingWithThinking muss true sein oder fehlen");
    if (config.provider !== "openrouter" && config.provider !== "zai")
      throw new Error("sendSamplingWithThinking ist nur für provider=openrouter oder zai zulässig");
    if (config.thinking !== "enabled")
      throw new Error("sendSamplingWithThinking ist nur mit thinking=enabled zulässig");
    // Z.ai nimmt laut API-Referenz nur temperature und top_p; alles andere fiele still weg.
    if (config.provider === "zai") {
      const unzulaessig = (["topK", "presencePenalty", "samplingSeed"] as const).filter(
        (key) => config[key] !== undefined,
      );
      if (unzulaessig.length > 0)
        throw new Error(
          `sendSamplingWithThinking sendet für provider=zai nur temperature und topP, nicht ${unzulaessig.join(", ")}`,
        );
    }
  }
  if (config.reasoningMode !== undefined) {
    if (!(REASONING_MODES as readonly unknown[]).includes(config.reasoningMode))
      throw new Error(
        `reasoningMode muss ${REASONING_MODES.map((m) => `"${m}"`).join(" oder ")} sein`,
      );
    if (config.provider !== "openrouter")
      throw new Error("reasoningMode ist nur für provider=openrouter zulässig");
    if (config.thinking !== "enabled")
      throw new Error("reasoningMode ist nur mit thinking=enabled zulässig");
    if (config.reasoningMaxTokens !== undefined)
      throw new Error("reasoningMode und reasoningMaxTokens schließen sich aus");
  }
  if (config.chatTemplateReasoningEffort !== undefined) {
    if (
      !(CHAT_TEMPLATE_REASONING_EFFORTS as readonly unknown[]).includes(
        config.chatTemplateReasoningEffort,
      )
    )
      throw new Error(
        `chatTemplateReasoningEffort muss ${CHAT_TEMPLATE_REASONING_EFFORTS.map((e) => `"${e}"`).join(", ")} sein`,
      );
    if (config.provider !== "openai-compatible")
      throw new Error(
        "chatTemplateReasoningEffort ist nur für provider=openai-compatible zulässig",
      );
    if (config.thinking !== "enabled")
      throw new Error("chatTemplateReasoningEffort ist nur mit thinking=enabled zulässig");
  }
  if (
    config.topP !== undefined &&
    (!Number.isFinite(config.topP) || config.topP <= 0 || config.topP > 1)
  ) {
    throw new Error("topP muss zwischen 0 (exklusiv) und 1 liegen");
  }
  if (config.topK !== undefined && (!Number.isInteger(config.topK) || config.topK < 1))
    throw new Error("topK muss eine ganze Zahl >=1 sein");
  if (
    config.presencePenalty !== undefined &&
    (!Number.isFinite(config.presencePenalty) ||
      config.presencePenalty < -2 ||
      config.presencePenalty > 2)
  ) {
    throw new Error("presencePenalty muss zwischen -2 und 2 liegen");
  }
  if (
    config.samplingSeed !== undefined &&
    (!Number.isInteger(config.samplingSeed) || config.samplingSeed < 0)
  ) {
    throw new Error("samplingSeed muss eine ganze Zahl >=0 sein");
  }
  if (config.providerRouting !== undefined) {
    if (config.provider !== "openrouter") throw new Error("providerRouting nur für openrouter");
    validateProviderRouting(config.providerRouting);
  }
}

/** Prüft ein Provider-Routing-Objekt strukturell; unbekannte Schlüssel werden abgelehnt, damit ein
 *  Tippfehler nicht still ohne Wirkung an OpenRouter durchläuft. */
export function validateProviderRouting(value: unknown): OpenRouterProviderRouting {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("providerRouting muss ein JSON-Objekt sein");
  const routing = value as Record<string, unknown>;
  for (const key of Object.keys(routing)) {
    if (!(OPENROUTER_PROVIDER_ROUTING_KEYS as readonly string[]).includes(key))
      throw new Error(
        `providerRouting kennt den Schlüssel "${key}" nicht (erlaubt: ${OPENROUTER_PROVIDER_ROUTING_KEYS.join(", ")})`,
      );
  }
  if (
    routing.sort !== undefined &&
    !["price", "throughput", "latency"].includes(String(routing.sort))
  ) {
    throw new Error('providerRouting.sort muss "price", "throughput" oder "latency" sein');
  }
  for (const key of ["order", "ignore", "quantizations"] as const) {
    const entry = routing[key];
    if (entry === undefined) continue;
    if (!Array.isArray(entry) || entry.some((item) => typeof item !== "string"))
      throw new Error(`providerRouting.${key} muss eine Liste von Zeichenketten sein`);
  }
  if (routing.allow_fallbacks !== undefined && typeof routing.allow_fallbacks !== "boolean")
    throw new Error("providerRouting.allow_fallbacks muss ein Boolean sein");
  return routing as OpenRouterProviderRouting;
}

/** CLI-Flag `--provider-routing=<json>`. */
export function parseProviderRoutingFlag(value: string): OpenRouterProviderRouting {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(
      `--provider-routing ist kein gültiges JSON: ${String((error as Error).message)}`,
    );
  }
  return validateProviderRouting(parsed);
}

export function llmOptionsFromConfig(config: LlmRunConfig): LlmOptions {
  return {
    provider: config.provider,
    temperature: config.temperature,
    maxOutputTokens: config.maxOutputTokens,
    thinking: config.thinking,
    reasoningEffort: config.reasoningEffort,
    reasoningMaxTokens: config.reasoningMaxTokens,
    sendSamplingWithThinking: config.sendSamplingWithThinking,
    reasoningMode: config.reasoningMode,
    chatTemplateReasoningEffort: config.chatTemplateReasoningEffort,
    requestTimeoutMs: config.requestTimeoutMs,
    maxAttempts: config.llmMaxAttempts,
    backoffBaseMs: config.llmBackoffBaseMs,
    backoffMaxMs: config.llmBackoffMaxMs,
    retryMaxWaitMs: config.llmRetryMaxWaitMs,
    backoffJitter: config.llmBackoffJitter,
    topP: config.topP,
    topK: config.topK,
    presencePenalty: config.presencePenalty,
    samplingSeed: config.samplingSeed,
    providerRouting: config.providerRouting,
  };
}
