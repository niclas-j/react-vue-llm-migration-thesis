import { promptArtifactId, type LoadedContext } from "./context-artifact.js";
import { HARNESS_POLICY } from "./harness-policy.js";
import type { MatrixCell } from "./matrix.js";
import {
  effectiveReasoningEffortInEnvironment,
  effectiveTemperature,
  resolveProviderBaseUrl,
} from "../../experiment-core/src/llm.js";

/** Vollständige unveränderliche Kindkonfiguration, auch für die Revision alter Pläne. */
export function matrixManifestConfiguration(
  cell: MatrixCell,
  context: LoadedContext | null,
  matrixId: string,
  corpusSha256: string,
  concurrency: number,
  replicate: number,
): Record<string, unknown> {
  return {
    provider: cell.parameters.provider,
    providerBaseUrl: resolveProviderBaseUrl(cell.parameters.provider),
    model: cell.parameters.model,
    temperature: cell.parameters.temperature,
    temperatureRequested: cell.parameters.temperature,
    temperatureEffective: effectiveTemperature(cell.parameters),
    maxOutputTokens: cell.parameters.maxOutputTokens,
    thinking: cell.parameters.thinking,
    reasoningEffort: cell.parameters.reasoningEffort,
    reasoningEffortEffective: effectiveReasoningEffortInEnvironment(cell.parameters),
    budgetN: cell.parameters.budgetN,
    budgetM: cell.parameters.budgetM,
    requestTimeoutMs: cell.parameters.requestTimeoutMs,
    llmMaxAttempts: cell.parameters.llmMaxAttempts,
    llmBackoffBaseMs: cell.parameters.llmBackoffBaseMs,
    concurrency,
    context: context?.configuration ?? null,
    promptArtifactId: promptArtifactId(context),
    corpusSha256,
    replicate,
    matrixId,
    cellId: cell.id,
    matrixCellConfigSha256: cell.configSha256,
    ...HARNESS_POLICY,
  };
}
