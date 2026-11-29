import { createHash } from "node:crypto";

/**
 * Thinking-Provenienz je LLM-Aufruf: gesendete Denk-Felder, wirksame Denkstufe und die Aufteilung
 * der Ausgabe in Denk- und sichtbare Tokens. Reine Regeln ohne IO; Store-Zugriff und
 * Tokenizer-Nachzählung liegen in `thinking-provenance-service.ts`.
 */

export const THINKING_PROVENANCE_SCHEMA = "thinking-provenance-v1";
export const THINKING_PROVENANCE_KIND = `thinking-provenance/${THINKING_PROVENANCE_SCHEMA}`;
export const THINKING_PROVENANCE_ENGINE_VERSION = "1.0.0";

/** Zeichen je Denk-Token, außerhalb dessen eine Provider-Zahl ohne Nachzählung als unplausibel gilt. */
export const PLAUSIBLE_CHARS_PER_TOKEN = { min: 2, max: 8 } as const;

export type ThinkingMethod =
  | "provider-reported"
  | "tokenizer-recount"
  | "total-minus-visible"
  | "thinking-off"
  | "unavailable";

export type EffortEvidence =
  | "request"
  | "template-prompt-tokens"
  | "template-default"
  | "template-without-levels"
  | "call-record"
  | "none";

export interface TokenizerSpec {
  key: string;
  repo: string;
  revision: string;
  files: Record<string, string>;
  /**
   * Strukturtokens der Ausgabe außerhalb von Denk- und Antworttext (`</think>`, EOS); nur für
   * die Subtraktion ohne Denktext.
   */
  structuralTokens: number;
  /** Chat-Template mit Stufen: Default und erlaubte Werte; `null` = Template kennt nur an/aus. */
  templateEffort?: { default: string; levels: string[] } | null;
  /** Provider-`reasoning_tokens` systematisch falsch, Nachzählung hat Vorrang. */
  providerReasoningUnreliable?: string;
}

const QWEN36: TokenizerSpec = {
  key: "qwen3.6",
  repo: "Qwen/Qwen3.6-27B",
  revision: "6a9e13bd6fc8f0983b9b99948120bc37f49c13e9",
  files: {
    "tokenizer.json": "5f9e4d4901a92b997e463c1f46055088b6cca5ca61a6522d1b9f64c4bb81cb42",
    "chat_template.jinja": "e84f32a23fdda27689f868aa4a1a5621f41133e51a48d7f3efcbea2839574259",
  },
  structuralTokens: 2,
  templateEffort: null,
};

const QWEN38: TokenizerSpec = {
  key: "qwen3.8",
  repo: "Qwen/Qwen3.8-27B",
  revision: "1d4bf0f2ff6012fd82039f2fa52739d0dd7c60c0",
  files: {
    "tokenizer.json": "0997f410c57a1f4e53b09e4be8f4a172d90edd9564368fb0847030937229b9f3",
    "chat_template.jinja": "c3cf9e34abf4f9e36c2d72165aa9c132d3e2a725b6c2586aaa3a8af9d7a81041",
  },
  structuralTokens: 2,
  templateEffort: { default: "xhigh", levels: ["xhigh", "medium", "low"] },
};

const GEMMA4: TokenizerSpec = {
  key: "gemma4",
  repo: "google/gemma-4-26b-a4b-it",
  revision: "4d7ae4984b7db7de8f8457170b3f1a419ee76d52",
  files: {
    "tokenizer.json": "cc8d3a0ce36466ccc1278bf987df5f71db1719b9ca6b4118264f45cb627bfe0f",
  },
  structuralTokens: 2,
  providerReasoningUnreliable:
    "OpenRouter-reasoning_tokens/Nachzählung im Median 0,908 (p5 0,874, p95 0,977), Summe stimmt",
};

const NEMOTRON35: TokenizerSpec = {
  key: "nemotron3.5",
  repo: "nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16",
  revision: "a9904d24bcc1d289a1950fa9d2b978c47cf903b9",
  files: {
    "tokenizer.json": "623c34567aebb18582765289fbe23d901c62704d6518d71866e0e58db892b5b7",
  },
  structuralTokens: 2,
};

const GLM53FLASH: TokenizerSpec = {
  key: "glm5.3-flash",
  repo: "zai-org/GLM-5.3-Flash",
  revision: "eb9eb208eb0d988989d07a6a12d0fdeb5f52574a",
  files: {
    "tokenizer.json": "19e773648cb4e65de8660ea6365e10acca112d42a854923df93db4a6f333a82d",
  },
  structuralTokens: 2,
};

/** Modellname (Request bzw. `llm_calls.model`) → Tokenizer. Qwen3.6-27B und -35B-A3B teilen ihn. */
export const TOKENIZER_REGISTRY: ReadonlyArray<{ pattern: RegExp; spec: TokenizerSpec }> = [
  { pattern: /^Qwen\/Qwen3\.6-(27B|35B-A3B)(:|$)/, spec: QWEN36 },
  { pattern: /^Qwen\/Qwen3\.8-27B(:|$)/, spec: QWEN38 },
  { pattern: /gemma-4-26b-a4b/, spec: GEMMA4 },
  { pattern: /nemotron-3\.5-lightning/i, spec: NEMOTRON35 },
  { pattern: /glm-5\.3-flash/, spec: GLM53FLASH },
];

export function tokenizerFor(model: string | null | undefined): TokenizerSpec | null {
  if (!model) return null;
  return TOKENIZER_REGISTRY.find((entry) => entry.pattern.test(model))?.spec ?? null;
}

/** Felder eines Rohdumps, die die Regeln brauchen (ohne Nachrichten und Texte). */
export interface DumpSummary {
  sha256: string;
  status: string | null;
  label: string | null;
  requestId: string | null;
  model: string | null;
  request: Record<string, unknown>;
  usage: Record<string, unknown> | null;
  reasoningChars: number | null;
  responseChars: number | null;
}

export function summarizeDump(sha256: string, dump: Record<string, any>): DumpSummary {
  const request = (dump.request ?? {}) as Record<string, unknown>;
  return {
    sha256,
    status: typeof dump.status === "string" ? dump.status : null,
    label: typeof dump.label === "string" ? dump.label : null,
    requestId: typeof dump.requestId === "string" ? dump.requestId : null,
    model: typeof request.model === "string" ? request.model : null,
    request: sentThinkingFields(request) ?? {},
    usage: dump.usage && typeof dump.usage === "object" ? dump.usage : null,
    reasoningChars: typeof dump.reasoning === "string" ? dump.reasoning.length : null,
    responseChars: typeof dump.response === "string" ? dump.response.length : null,
  };
}

/** Nur die denkrelevanten Request-Felder; `chat_template_kwargs` ohne Fremdschlüssel. */
export function sentThinkingFields(
  request: Record<string, unknown>,
): Record<string, unknown> | null {
  const sent: Record<string, unknown> = {};
  for (const key of ["reasoning", "reasoning_effort", "thinking"]) {
    if (request[key] !== undefined) sent[key] = request[key];
  }
  const kwargs = request.chat_template_kwargs;
  if (kwargs && typeof kwargs === "object") {
    const picked: Record<string, unknown> = {};
    for (const key of ["enable_thinking", "reasoning_effort"]) {
      const value = (kwargs as Record<string, unknown>)[key];
      if (value !== undefined) picked[key] = value;
    }
    sent.chat_template_kwargs = picked;
  }
  return sent;
}

export interface CallInput {
  callIndex: number;
  model: string | null;
  finishReason: string | null;
  outputTokens: number | null;
  providerReasoningTokens: number | null;
  /** `llm_calls.raw_json.reasoningEffortEffective` (Call-Ebene, `null` = nicht gesendet). */
  callRecordEffort: string | null;
  requestId: string | null;
  /** `runs.thinking` als Rückfall ohne Rohdump. */
  runThinking: string | null;
  dump: DumpSummary | null;
}

export interface Recount {
  reasoningTokens: number | null;
  responseTokens: number | null;
  promptTokensByEffort: Record<string, number> | null;
  error: string | null;
}

export interface CallProvenance {
  callIndex: number;
  requestId: string | null;
  dumpSha256: string | null;
  finishReason: string | null;
  sent: Record<string, unknown> | null;
  thinking: "on" | "off" | "unknown";
  effortEffective: string;
  effortEvidence: EffortEvidence;
  completionTokens: number | null;
  reasoningTokens: number | null;
  visibleTokens: number | null;
  reasoningShare: number | null;
  method: ThinkingMethod;
  providerReasoningTokens: number | null;
  recount: { reasoningTokens: number | null; visibleTokens: number | null } | null;
  tokenizer: { key: string; repo: string; revision: string; sha256: string } | null;
  /** completion − (reasoning + visible) der gewählten Werte; bei Nachzählung die Prüfgröße. */
  residualTokens: number | null;
  /** Provider-`reasoning_tokens` − nachgezählte Denk-Tokens, wenn beides vorliegt. */
  providerDeviation: number | null;
  promptTokensByEffort: Record<string, number> | null;
  flags: string[];
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function thinkingState(sent: Record<string, unknown>): "on" | "off" | "unknown" {
  const kwargs = record(sent.chat_template_kwargs);
  const thinking = record(sent.thinking);
  const reasoning = record(sent.reasoning);
  if (
    kwargs?.enable_thinking === false ||
    thinking?.type === "disabled" ||
    reasoning?.enabled === false ||
    reasoning?.effort === "none" ||
    sent.reasoning_effort === "none"
  ) {
    return "off";
  }
  if (
    kwargs?.enable_thinking === true ||
    thinking?.type === "enabled" ||
    reasoning !== null ||
    typeof sent.reasoning_effort === "string"
  ) {
    return "on";
  }
  return "unknown";
}

function effortFromRequest(
  sent: Record<string, unknown>,
  spec: TokenizerSpec | null,
  promptTokens: number | null,
  recount: Recount | null,
  flags: string[],
): { effort: string; evidence: EffortEvidence } {
  const kwargs = record(sent.chat_template_kwargs);
  if (kwargs) {
    const sentEffort = typeof kwargs.reasoning_effort === "string" ? kwargs.reasoning_effort : null;
    const template = spec?.templateEffort;
    if (template === null) {
      if (sentEffort) flags.push("sent-effort-ignored-by-template");
      return { effort: "none-levels", evidence: "template-without-levels" };
    }
    if (!template) {
      return sentEffort
        ? { effort: sentEffort, evidence: "request" }
        : { effort: "unknown", evidence: "none" };
    }
    const expected = sentEffort ?? template.default;
    const measured = recount?.promptTokensByEffort ?? null;
    if (measured && promptTokens !== null) {
      const matches = Object.entries(measured)
        .filter(([, tokens]) => tokens === promptTokens)
        .map(([effort]) => effort);
      if (matches.length === 1 && matches[0] === expected) {
        return { effort: expected, evidence: "template-prompt-tokens" };
      }
      flags.push(matches.length ? "template-effort-mismatch" : "template-prompt-tokens-unmatched");
    } else {
      flags.push("template-unverified");
    }
    return sentEffort
      ? { effort: sentEffort, evidence: "request" }
      : { effort: template.default, evidence: "template-default" };
  }
  const reasoning = record(sent.reasoning);
  if (reasoning) {
    if (typeof reasoning.effort === "string")
      return { effort: reasoning.effort, evidence: "request" };
    if (typeof reasoning.max_tokens === "number") {
      return { effort: `budget:${reasoning.max_tokens}`, evidence: "request" };
    }
    if (reasoning.enabled === true) return { effort: "provider-default", evidence: "request" };
  }
  if (typeof sent.reasoning_effort === "string") {
    return { effort: sent.reasoning_effort, evidence: "request" };
  }
  return { effort: "provider-default", evidence: "request" };
}

/** Wirksame Stufe, Methode und Token-Aufteilung eines Aufrufs. */
export function annotateCall(input: CallInput, recount: Recount | null): CallProvenance {
  const flags: string[] = [];
  const dump = input.dump;
  const model = dump?.model ?? input.model;
  const spec = tokenizerFor(model);
  const sent = dump ? dump.request : null;
  const usage = dump?.usage ?? null;
  const completion = integer(usage?.completion_tokens) ?? input.outputTokens;
  const promptTokens = integer(usage?.prompt_tokens);
  const providerReasoning =
    integer(record(usage?.completion_tokens_details)?.reasoning_tokens) ??
    input.providerReasoningTokens;
  if (recount?.error) flags.push(`recount-error:${recount.error}`);

  let thinking: CallProvenance["thinking"];
  let effort: { effort: string; evidence: EffortEvidence };
  if (sent) {
    thinking = thinkingState(sent);
    effort =
      thinking === "off"
        ? { effort: "off", evidence: "request" }
        : effortFromRequest(sent, spec, promptTokens, recount, flags);
  } else {
    flags.push("no-raw-dump");
    thinking =
      input.runThinking === "disabled" ? "off" : input.runThinking === "enabled" ? "on" : "unknown";
    effort =
      thinking === "off"
        ? { effort: "off", evidence: "call-record" }
        : input.callRecordEffort
          ? { effort: input.callRecordEffort, evidence: "call-record" }
          : { effort: "unknown", evidence: "none" };
  }

  const hasText = (dump?.reasoningChars ?? 0) > 0;
  const recountReasoning = hasText ? (recount?.reasoningTokens ?? null) : null;
  const recountVisible = recount?.responseTokens ?? null;
  const recountAvailable = spec !== null && recount !== null && !recount.error;

  let method: ThinkingMethod = "unavailable";
  let reasoning: number | null = null;
  let visible: number | null = null;
  if (thinking === "off") {
    method = "thinking-off";
    reasoning = 0;
    visible = completion;
    if (providerReasoning) flags.push("provider-reasoning-while-off");
  } else if (recountAvailable && recountReasoning !== null && recountVisible !== null) {
    if (providerReasoning !== null && !spec.providerReasoningUnreliable) {
      method = "provider-reported";
      reasoning = providerReasoning;
      visible = completion === null ? null : completion - providerReasoning;
    } else {
      method = "tokenizer-recount";
      reasoning = recountReasoning;
      visible = recountVisible;
      if (providerReasoning !== null) flags.push("provider-reasoning-unreliable");
    }
  } else if (providerReasoning !== null) {
    const chars = dump?.reasoningChars ?? 0;
    const implausible =
      hasText &&
      (providerReasoning === 0 ||
        chars / providerReasoning < PLAUSIBLE_CHARS_PER_TOKEN.min ||
        chars / providerReasoning > PLAUSIBLE_CHARS_PER_TOKEN.max);
    if (implausible) {
      flags.push("provider-implausible");
    } else {
      method = "provider-reported";
      reasoning = providerReasoning;
      visible = completion === null ? null : completion - providerReasoning;
    }
  } else if (recountAvailable && recountVisible !== null && completion !== null && dump) {
    method = "total-minus-visible";
    visible = recountVisible;
    reasoning = Math.max(0, completion - recountVisible - spec.structuralTokens);
    if (!hasText) flags.push("no-reasoning-text");
  }

  const residual =
    completion !== null && reasoning !== null && visible !== null
      ? completion - reasoning - visible
      : null;
  const tokenizerUsed = recountAvailable && spec ? spec : null;
  if (
    method === "tokenizer-recount" &&
    residual !== null &&
    completion !== null &&
    Math.abs(residual) > Math.max(16, completion * 0.01)
  ) {
    flags.push("residual-large");
  }
  return {
    callIndex: input.callIndex,
    requestId: input.requestId,
    dumpSha256: dump?.sha256 ?? null,
    finishReason: input.finishReason,
    sent,
    thinking,
    effortEffective: effort.effort,
    effortEvidence: effort.evidence,
    completionTokens: completion,
    reasoningTokens: reasoning,
    visibleTokens: visible,
    reasoningShare:
      reasoning !== null && visible !== null && reasoning + visible > 0
        ? reasoning / (reasoning + visible)
        : null,
    method,
    providerReasoningTokens: providerReasoning,
    recount: tokenizerUsed
      ? { reasoningTokens: recountReasoning, visibleTokens: recountVisible }
      : null,
    tokenizer: tokenizerUsed
      ? {
          key: tokenizerUsed.key,
          repo: tokenizerUsed.repo,
          revision: tokenizerUsed.revision,
          sha256: tokenizerUsed.files["tokenizer.json"]!,
        }
      : null,
    residualTokens: residual,
    providerDeviation:
      tokenizerUsed && providerReasoning !== null && recountReasoning !== null
        ? providerReasoning - recountReasoning
        : null,
    promptTokensByEffort: recount?.promptTokensByEffort ?? null,
    flags,
  };
}

export interface RunProvenance {
  calls: number;
  callsWithSplit: number;
  complete: boolean;
  completionTokens: number | null;
  reasoningTokens: number | null;
  visibleTokens: number | null;
  reasoningShare: number | null;
  effortEffective: string | null;
  efforts: Record<string, number>;
  methods: Record<string, number>;
  lengthCalls: number;
  flags: Record<string, number>;
}

function sum(values: Array<number | null>): number {
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values.toSorted()) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

export function summarizeRun(calls: CallProvenance[]): RunProvenance {
  const split = calls.filter(
    (call) => call.reasoningTokens !== null && call.visibleTokens !== null,
  );
  // Ohne aufgeteilten Aufruf ist die Summe unbekannt, außer der Run hat gar keinen Aufruf.
  const known = split.length > 0 || calls.length === 0;
  const reasoning = known ? sum(split.map((call) => call.reasoningTokens)) : null;
  const visible = known ? sum(split.map((call) => call.visibleTokens)) : null;
  const efforts = tally(calls.map((call) => call.effortEffective));
  const effortKeys = Object.keys(efforts);
  return {
    calls: calls.length,
    callsWithSplit: split.length,
    complete: split.length === calls.length,
    completionTokens: calls.some((call) => call.completionTokens === null)
      ? null
      : sum(calls.map((call) => call.completionTokens)),
    reasoningTokens: reasoning,
    visibleTokens: visible,
    reasoningShare:
      reasoning !== null && visible !== null && reasoning + visible > 0
        ? reasoning / (reasoning + visible)
        : null,
    effortEffective: effortKeys.length === 1 ? effortKeys[0]! : effortKeys.length ? "mixed" : null,
    efforts,
    methods: tally(calls.map((call) => call.method)),
    lengthCalls: calls.filter((call) => call.finishReason === "length").length,
    flags: tally(calls.flatMap((call) => call.flags.map((flag) => flag.split(":")[0]!))),
  };
}

export interface ThinkingProvenanceAnnotation {
  schemaVersion: typeof THINKING_PROVENANCE_SCHEMA;
  provenanceId: string;
  engine: { name: "thinking-provenance"; version: string };
  input: { runSha256: string; rawDumpSha256: string[] };
  calls: CallProvenance[];
  run: RunProvenance;
  annotatedAt: string;
}

export function buildAnnotation(
  runSha256: string,
  calls: CallProvenance[],
  annotatedAt: string,
): ThinkingProvenanceAnnotation {
  const rawDumpSha256 = calls
    .map((call) => call.dumpSha256)
    .filter((sha): sha is string => sha !== null);
  const tokenizers = [
    ...new Set(calls.map((call) => call.tokenizer?.sha256).filter(Boolean)),
  ].toSorted();
  const provenanceId = createHash("sha256")
    .update(
      JSON.stringify([THINKING_PROVENANCE_ENGINE_VERSION, runSha256, rawDumpSha256, tokenizers]),
    )
    .digest("hex");
  return {
    schemaVersion: THINKING_PROVENANCE_SCHEMA,
    provenanceId,
    engine: { name: "thinking-provenance", version: THINKING_PROVENANCE_ENGINE_VERSION },
    input: { runSha256, rawDumpSha256 },
    calls,
    run: summarizeRun(calls),
    annotatedAt,
  };
}
