import { hashFile, readJsonFile } from "./fs.js";
import type { JsonValue } from "./schema.js";

export const MODEL_PARAMETER_CATALOG_SCHEMA = "model-parameter-catalog-v1" as const;

export interface ModelParameterCatalogEntry {
  modelIds: string[];
  totalParameters: number;
  activeParametersPerToken: number | null;
  sourceUrl: string;
  sourceAccessedAt: string;
}

export interface ModelParameterCatalog {
  schemaVersion: typeof MODEL_PARAMETER_CATALOG_SCHEMA;
  sourceSha256: string;
  entries: ModelParameterCatalogEntry[];
}

export interface FrozenModelParameters {
  [key: string]: JsonValue;
  status: "reported" | "unknown";
  totalParameters: number | null;
  activeParametersPerToken: number | null;
  sourceUrl: string | null;
  sourceAccessedAt: string | null;
  catalogSha256: string;
}

function positiveSafeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) {
    throw new Error(`${label} muss eine positive sichere Ganzzahl sein`);
  }
  return Number(value);
}

export function loadModelParameterCatalog(sourcePath: string): ModelParameterCatalog {
  const raw = readJsonFile<Record<string, unknown>>(sourcePath);
  if (raw.schemaVersion !== MODEL_PARAMETER_CATALOG_SCHEMA || !Array.isArray(raw.entries)) {
    throw new Error(`Ungültiger Modellparameter-Katalog: ${sourcePath}`);
  }
  const seen = new Set<string>();
  const entries = raw.entries.map((rawEntry, index): ModelParameterCatalogEntry => {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw new Error(`Modellparameter-Eintrag ${index + 1} muss ein Objekt sein`);
    }
    const entry = rawEntry as Record<string, unknown>;
    const modelIds = Array.isArray(entry.modelIds)
      ? entry.modelIds.map((value) => (typeof value === "string" ? value.trim() : ""))
      : [];
    if (!modelIds.length || modelIds.some((value) => !value)) {
      throw new Error(`Modellparameter-Eintrag ${index + 1} benötigt modelIds`);
    }
    for (const modelId of modelIds) {
      if (seen.has(modelId)) throw new Error(`Doppelte Modellparameter-ID: ${modelId}`);
      seen.add(modelId);
    }
    const active =
      entry.activeParametersPerToken === null
        ? null
        : positiveSafeInteger(
            entry.activeParametersPerToken,
            `Eintrag ${index + 1}.activeParametersPerToken`,
          );
    if (typeof entry.sourceUrl !== "string" || !entry.sourceUrl.startsWith("https://")) {
      throw new Error(`Modellparameter-Eintrag ${index + 1} benötigt eine HTTPS-Quelle`);
    }
    if (
      typeof entry.sourceAccessedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entry.sourceAccessedAt)
    ) {
      throw new Error(`Modellparameter-Eintrag ${index + 1} benötigt sourceAccessedAt=YYYY-MM-DD`);
    }
    return {
      modelIds,
      totalParameters: positiveSafeInteger(
        entry.totalParameters,
        `Eintrag ${index + 1}.totalParameters`,
      ),
      activeParametersPerToken: active,
      sourceUrl: entry.sourceUrl,
      sourceAccessedAt: entry.sourceAccessedAt,
    };
  });
  return {
    schemaVersion: MODEL_PARAMETER_CATALOG_SCHEMA,
    sourceSha256: hashFile(sourcePath),
    entries,
  };
}

export function resolveModelParameters(
  catalog: ModelParameterCatalog,
  modelId: string,
): FrozenModelParameters {
  const entry = catalog.entries.find((candidate) => candidate.modelIds.includes(modelId));
  return entry
    ? {
        status: "reported",
        totalParameters: entry.totalParameters,
        activeParametersPerToken: entry.activeParametersPerToken,
        sourceUrl: entry.sourceUrl,
        sourceAccessedAt: entry.sourceAccessedAt,
        catalogSha256: catalog.sourceSha256,
      }
    : {
        status: "unknown",
        totalParameters: null,
        activeParametersPerToken: null,
        sourceUrl: null,
        sourceAccessedAt: null,
        catalogSha256: catalog.sourceSha256,
      };
}
