/**
 * Zentrale Harness-Konfiguration. Pro Harness eine versionierte config.json statt verstreuter
 * CLI-Flags: an einer Stelle editierbar, diffbar, und das aufgelöste Objekt wandert beim Versiegeln
 * in die Provenienz (Reproduzierbarkeit). Präzedenz: CLI-Override > config.json > eingebauter Default.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { LLM_DEFAULTS } from "./llm.js";
import {
  pickDefined as pick,
  readConfigFile,
  rejectConfigKey,
  resolveLlmRunConfig,
  type LlmRunConfig,
  type LlmSamplingConfig,
} from "../../experiment-core/src/config.js";
import {
  researchCandidatesRoot,
  resolveResearchDataPath,
  resultOutboxRoot,
} from "../../experiment-core/src/data-paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", ".."); // pipelines/harness/shared -> repo-root
const PORTIERUNG_DIR = path.resolve(HERE, "..", "portierung");
const MIGRATION_DIR = path.resolve(HERE, "..", "migration");

// Von beiden Phasen geteilte Defaults — nur einmal definiert.
const DEFAULT_MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash";
const SEALED_ROOT = path.join(researchCandidatesRoot(), "sealed");

export interface PortierungConfig extends LlmRunConfig {
  sealedRoot: string;
}

const DEFAULTS: PortierungConfig = {
  provider: LLM_DEFAULTS.provider,
  model: DEFAULT_MODEL,
  temperature: LLM_DEFAULTS.temperature,
  maxOutputTokens: LLM_DEFAULTS.maxOutputTokens,
  thinking: LLM_DEFAULTS.thinking,
  reasoningEffort: LLM_DEFAULTS.reasoningEffort,
  budgetN: 10, // Budget A: LLM-Call-Runden n_A (Protokoll 08 P6, P2.2) [eigen]
  budgetM: 3, // Budget A: Testausführungen mit Assertion-Phase m_A (Protokoll 08 P6, P2.1) [eigen]
  requestTimeoutMs: LLM_DEFAULTS.requestTimeoutMs,
  llmMaxAttempts: LLM_DEFAULTS.maxAttempts,
  llmBackoffBaseMs: LLM_DEFAULTS.backoffBaseMs,
  sealedRoot: SEALED_ROOT,
};

/** Doppel-Budget-Umstellung (Protokoll 08): der alte Einzel-Cap ist ersatzlos entfallen. Ein
 *  config.json mit dem Altschlüssel wird laut abgelehnt statt still auf n/m gemappt (kein
 *  Aliasing) — sonst liefe ein Lauf mit stillschweigend anderer Semantik. */
export function loadPortierungConfig(
  overrides: Partial<PortierungConfig> = {},
  configPath: string = path.join(PORTIERUNG_DIR, "config.json"),
): PortierungConfig {
  const file = readConfigFile<PortierungConfig>(configPath);
  rejectConfigKey(configPath, file, "budgetACap", "budgetN/budgetM");
  const llm = resolveLlmRunConfig(DEFAULTS, file, overrides);
  const rawSealed = pick(overrides.sealedRoot, file.sealedRoot);
  return {
    ...llm,
    sealedRoot: rawSealed ? resolveResearchDataPath(REPO_ROOT, rawSealed) : DEFAULTS.sealedRoot,
  };
}

/** Flagname je LLM-/Budget-Parameter — einzige Aufzählung dieser Parameter im Harness. Provenienz
 *  (run-result.json, Batch-/Matrixplan) und die Weitergabe an Kindprozesse leiten sich hieraus ab,
 *  damit ein neuer Parameter nicht an einer der Stellen stillschweigend fehlt. */
const LLM_RUN_CONFIG_FLAGS: Record<
  Exclude<
    keyof LlmRunConfig,
    | keyof LlmSamplingConfig
    | "providerRouting"
    | "sendSamplingWithThinking"
    | "reasoningMode"
    | "chatTemplateReasoningEffort"
  >,
  string
> = {
  provider: "provider",
  model: "model",
  temperature: "temp",
  maxOutputTokens: "maxout",
  thinking: "thinking",
  reasoningEffort: "reasoning-effort",
  reasoningMaxTokens: "reasoning-max-tokens",
  budgetN: "capN",
  budgetM: "capM",
  requestTimeoutMs: "timeout",
  llmMaxAttempts: "llm-max-attempts",
  llmBackoffBaseMs: "llm-backoff-base-ms",
  llmBackoffMaxMs: "llm-backoff-max-ms",
  llmRetryMaxWaitMs: "llm-retry-max-wait-ms",
  llmBackoffJitter: "llm-backoff-jitter",
};

const LLM_RUN_CONFIG_KEYS = Object.keys(LLM_RUN_CONFIG_FLAGS) as Array<
  keyof typeof LLM_RUN_CONFIG_FLAGS
>;

/** Reine LLM-/Budget-Parameter einer aufgelösten Harness-Konfiguration (ohne Pfade). Nicht gesetzte
 *  optionale Felder bleiben ganz weg: `stableJson` (Matrix-Zell-Hash) serialisiert einen Schlüssel
 *  mit Wert `undefined` mit und würde sonst die configSha256 bestehender Zellen verschieben. */
export function llmRunConfigOf(config: LlmRunConfig): LlmRunConfig {
  return Object.fromEntries(
    LLM_RUN_CONFIG_KEYS.filter((key) => config[key] !== undefined).map((key) => [key, config[key]]),
  ) as unknown as LlmRunConfig;
}

/** Dieselben Parameter als CLI-Flags für migration/run.ts. */
export function llmRunConfigArgs(config: LlmRunConfig): string[] {
  return LLM_RUN_CONFIG_KEYS.filter((key) => config[key] !== undefined).map(
    (key) => `--${LLM_RUN_CONFIG_FLAGS[key]}=${config[key]}`,
  );
}

// ── Phase 2 (Migration) ──────────────────────────────────────────────────────
// Zentrale Stelle für alle Parameter des Hauptexperiments. Jeder Wert (Modell, Sampling, Budgets,
// Timeout) ist hier bzw. per CLI editierbar und wandert aufgelöst in die run-result.json — so ist
// aus den Ergebnissen unmittelbar ablesbar, mit welcher Konfiguration ein Lauf entstanden ist.
export interface MigrationConfig extends LlmRunConfig {
  sealedRoot: string;
  runsRoot: string;
}

const MIGRATION_DEFAULTS: MigrationConfig = {
  provider: LLM_DEFAULTS.provider,
  model: DEFAULT_MODEL,
  temperature: LLM_DEFAULTS.temperature,
  maxOutputTokens: LLM_DEFAULTS.maxOutputTokens,
  thinking: LLM_DEFAULTS.thinking,
  reasoningEffort: LLM_DEFAULTS.reasoningEffort,
  budgetN: 10, // Budget B: LLM-Call-Runden n (Protokoll 08 P2.2) [eigen]
  budgetM: 3, // Budget B: Testausführungen mit Assertion-Phase m (Protokoll 08 P2.1) [eigen]
  requestTimeoutMs: LLM_DEFAULTS.requestTimeoutMs,
  llmMaxAttempts: LLM_DEFAULTS.maxAttempts,
  llmBackoffBaseMs: LLM_DEFAULTS.backoffBaseMs,
  sealedRoot: SEALED_ROOT,
  runsRoot: path.join(resultOutboxRoot(), "runs", "framework", "migration"),
};

export function loadMigrationConfig(
  overrides: Partial<MigrationConfig> = {},
  configPath: string = path.join(MIGRATION_DIR, "config.json"),
): MigrationConfig {
  const file = readConfigFile<MigrationConfig>(configPath);
  rejectConfigKey(configPath, file, "budgetBCap", "budgetN/budgetM");
  const d = MIGRATION_DEFAULTS;
  const llm = resolveLlmRunConfig(d, file, overrides);
  const rawSealed = pick(overrides.sealedRoot, file.sealedRoot);
  const rawRuns = pick(overrides.runsRoot, file.runsRoot);
  return {
    ...llm,
    sealedRoot: rawSealed ? resolveResearchDataPath(REPO_ROOT, rawSealed) : d.sealedRoot,
    runsRoot: rawRuns ? resolveResearchDataPath(REPO_ROOT, rawRuns) : d.runsRoot,
  };
}
