import {
  LLM_BACKOFF_JITTERS,
  PROVIDER_IDS,
  REASONING_EFFORTS,
  type LlmBackoffJitter,
  type ProviderId,
  type ReasoningEffort,
} from "../../experiment-core/src/llm.js";
import {
  assertExactKeys,
  enumValue,
  integer,
  record,
  string,
  stringList,
} from "../../experiment-core/src/schema.js";

export interface FrameworkMatrixCellInput {
  id: string;
  experimentId: string;
  title: string;
  description: string;
  status?: "spike" | "pilot" | "hauptlauf";
  tags?: string[];
  parameters: {
    provider?: ProviderId;
    model?: string;
    temperature?: number;
    maxOutputTokens?: number;
    thinking?: "enabled" | "disabled";
    reasoningEffort?: ReasoningEffort;
    budgetN?: number;
    budgetM?: number;
    requestTimeoutMs?: number;
    llmMaxAttempts?: number;
    llmBackoffBaseMs?: number;
    llmBackoffMaxMs?: number;
    llmRetryMaxWaitMs?: number;
    llmBackoffJitter?: LlmBackoffJitter;
  };
}

export interface FrameworkMatrixSpec {
  schemaVersion: "framework-experiment-matrix-v1";
  matrixId: string;
  sealedRoot?: string;
  sealIds?: string[];
  configPath?: string;
  execution: { repetitions: number; taskConcurrency: number };
  cells: FrameworkMatrixCellInput[];
}

const ID = /^[A-Za-z0-9._-]+$/;
const STATUS = ["spike", "pilot", "hauptlauf"] as const;
const THINKING = ["enabled", "disabled"] as const;
const PARAMETER_KEYS = [
  "provider",
  "model",
  "temperature",
  "maxOutputTokens",
  "thinking",
  "reasoningEffort",
  "budgetN",
  "budgetM",
  "requestTimeoutMs",
  "llmMaxAttempts",
  "llmBackoffBaseMs",
  "llmBackoffMaxMs",
  "llmRetryMaxWaitMs",
  "llmBackoffJitter",
];

function optionalString(value: unknown, label: string): void {
  if (value !== undefined) string(value, label);
}

function validateParameters(value: unknown, cellId: string): void {
  const label = `Zelle ${cellId}: parameters`;
  const parameters = record(value, label);
  assertExactKeys(parameters, PARAMETER_KEYS, label);
  optionalString(parameters.model, `${label}.model`);
  if (parameters.provider !== undefined)
    enumValue(parameters.provider, PROVIDER_IDS, `${label}.provider`);
  if (parameters.thinking !== undefined)
    enumValue(parameters.thinking, THINKING, `${label}.thinking`);
  if (parameters.reasoningEffort !== undefined)
    enumValue(parameters.reasoningEffort, REASONING_EFFORTS, `${label}.reasoningEffort`);
  if (
    parameters.temperature !== undefined &&
    (typeof parameters.temperature !== "number" ||
      !Number.isFinite(parameters.temperature) ||
      parameters.temperature < 0)
  ) {
    throw new Error(`${label}.temperature muss eine Zahl >=0 sein`);
  }
  for (const [key, minimum] of [
    ["maxOutputTokens", 1],
    ["budgetN", 1],
    ["budgetM", 1],
    ["requestTimeoutMs", 1],
    ["llmMaxAttempts", 1],
    ["llmBackoffBaseMs", 0],
    ["llmBackoffMaxMs", 1],
    ["llmRetryMaxWaitMs", 1],
  ] as const) {
    if (parameters[key] !== undefined) integer(parameters[key], `${label}.${key}`, minimum);
  }
  if (parameters.llmBackoffJitter !== undefined)
    enumValue(parameters.llmBackoffJitter, LLM_BACKOFF_JITTERS, `${label}.llmBackoffJitter`);
}

export function resolveFrameworkMatrixSpec(value: unknown): FrameworkMatrixSpec {
  const spec = record(value, "Matrix-Spec");
  if (spec.schemaVersion !== "framework-experiment-matrix-v1") {
    throw new Error("Matrix-Spec benötigt schemaVersion=framework-experiment-matrix-v1");
  }
  if (typeof spec.matrixId !== "string" || !ID.test(spec.matrixId))
    throw new Error("matrixId ist ungültig");
  optionalString(spec.sealedRoot, "sealedRoot");
  optionalString(spec.configPath, "configPath");
  const execution = record(spec.execution, "execution");
  integer(execution.repetitions, "execution.repetitions", 1);
  integer(execution.taskConcurrency, "execution.taskConcurrency", 1);
  if (!Array.isArray(spec.cells) || spec.cells.length === 0)
    throw new Error("cells darf nicht leer sein");
  const cellIds = new Set<string>();
  const experimentIds = new Set<string>();
  for (const rawCell of spec.cells) {
    const cell = record(rawCell, "Matrixzelle");
    if (typeof cell.id !== "string" || !ID.test(cell.id) || cellIds.has(cell.id))
      throw new Error(`Ungültige/doppelte cell.id: ${String(cell.id)}`);
    if (
      typeof cell.experimentId !== "string" ||
      !ID.test(cell.experimentId) ||
      experimentIds.has(cell.experimentId)
    ) {
      throw new Error(`Ungültige/doppelte experimentId: ${String(cell.experimentId)}`);
    }
    string(cell.title, `Zelle ${cell.id}: title`);
    string(cell.description, `Zelle ${cell.id}: description`);
    if (cell.status !== undefined) enumValue(cell.status, STATUS, `Zelle ${cell.id}: status`);
    if (
      cell.tags !== undefined &&
      (!Array.isArray(cell.tags) || cell.tags.some((tag) => typeof tag !== "string" || !tag.trim()))
    ) {
      throw new Error(`Zelle ${cell.id}: tags muss eine Liste nichtleerer Zeichenketten sein`);
    }
    validateParameters(cell.parameters, cell.id);
    cellIds.add(cell.id);
    experimentIds.add(cell.experimentId);
  }
  if (spec.sealIds !== undefined) {
    const sealIds = stringList(spec.sealIds, "sealIds", false);
    if (sealIds.some((id) => !ID.test(id)))
      throw new Error("sealIds muss entfallen oder eine nichtleere Liste eindeutiger IDs sein");
  }
  return spec as unknown as FrameworkMatrixSpec;
}
