/**
 * Zentrale Konfiguration der Versions-Migrations-Harness. Muster von harness/shared/config.ts:
 * eine versionierte config.json statt verstreuter CLI-Flags, das aufgeloeste Objekt wandert in die
 * run-result.json (Reproduzierbarkeit). Praezedenz: CLI-Override > config.json > eingebauter Default.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  pickDefined as pick,
  readConfigFile,
  rejectConfigKey,
  resolveLlmRunConfig,
  type LlmRunConfig,
} from "../../experiment-core/src/config.js";
import {
  researchCandidatesRoot,
  resolveResearchDataPath,
  versionWorkRoot,
} from "../../experiment-core/src/data-paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, ".."); // src -> pipelines/version-harness
const REPO_ROOT = path.resolve(HERE, "..", "..", ".."); // src -> version-harness -> pipelines -> repo-root

/** Default-Modell wie im Framework-Port-Harness (harness/shared/config.ts). */
const DEFAULT_MODEL = process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash";

export interface VersionConfig extends LlmRunConfig {
  workRoot: string;
  /** Getrackte Discovery-, Pool- und Stichprobenartefakte. */
  dataRoot: string;
}

const DEFAULTS: VersionConfig = {
  provider: "deepseek",
  model: DEFAULT_MODEL,
  temperature: 0, // deterministische Dekodierung, Reproduzierbarkeit [DECISION]
  maxOutputTokens: 65_536, // Protokoll 08, Output-/Reasoning-Amendment [DECISION]
  thinking: "enabled", // entspricht dem effektiven Default der bisherigen V4-Flash-Läufe
  reasoningEffort: "high", // entspricht dem effektiven Provider-Default der bisherigen Läufe
  budgetN: 12, // Protokoll 08 P2.2, explorativ angepasst: decisions/rundenbudget-n12-m6.md [DECISION]
  budgetM: 6, // Protokoll 08 P2.1, explorativ angepasst: decisions/rundenbudget-n12-m6.md [DECISION]
  requestTimeoutMs: 600_000,
  llmMaxAttempts: 3,
  llmBackoffBaseMs: 1500,
  workRoot: versionWorkRoot(),
  dataRoot: path.join(researchCandidatesRoot(), "version-migrations", "vue-2-to-3"),
};

export function loadConfig(
  overrides: Partial<VersionConfig> = {},
  configPath: string = path.join(PKG_ROOT, "config.json"),
): VersionConfig {
  const file = readConfigFile<VersionConfig>(configPath);
  rejectConfigKey(configPath, file, "maxRetries", "budgetN und budgetM");
  const d = DEFAULTS;
  const rawWork = pick(overrides.workRoot, file.workRoot);
  const rawData = pick(overrides.dataRoot, file.dataRoot);
  const llm = resolveLlmRunConfig(d, file, overrides);
  const resolved: VersionConfig = {
    ...llm,
    workRoot: rawWork ? resolveResearchDataPath(REPO_ROOT, rawWork) : d.workRoot,
    dataRoot: rawData ? resolveResearchDataPath(REPO_ROOT, rawData) : d.dataRoot,
  };
  return resolved;
}

// ── geteilte kleine CLI-Helfer (jetzt zentral in experiment-core/src/cli-args.ts) ──
export { flag, hasFlag, num, positional } from "../../experiment-core/src/cli-args.js";

/** Slug fuer Arbeitsverzeichnisse: owner/repo -> owner__repo. */
export function repoSlug(fullName: string): string {
  return fullName.replace("/", "__");
}

/** Prueft, ob ein Name exakt dem Muster owner/repo entspricht (Pfad-Traversal-Guard). */
export function isRepoSlug(fullName: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName);
}
