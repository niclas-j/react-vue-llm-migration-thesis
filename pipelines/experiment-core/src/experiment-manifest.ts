import * as fs from "node:fs";
import { readJsonFile, writeJsonAtomic } from "./fs.js";

export interface ExperimentManifest {
  schemaVersion: "experiment-v2";
  id: string;
  title: string;
  description: string;
  directions: unknown[];
  tags: string[];
  configuration: Record<string, unknown>;
  status: string;
  createdAt: string;
  batches: unknown[];
  [key: string]: unknown;
}

function assertComplete(
  manifest: Partial<ExperimentManifest>,
  file: string,
): asserts manifest is ExperimentManifest {
  const missing = [
    manifest.schemaVersion !== "experiment-v2" && "schemaVersion=experiment-v2",
    !manifest.id && "id",
    !manifest.title && "title",
    !manifest.description && "description",
    (!Array.isArray(manifest.directions) || manifest.directions.length === 0) && "directions",
    !Array.isArray(manifest.tags) && "tags",
    (!manifest.configuration || typeof manifest.configuration !== "object") && "configuration",
    !manifest.status && "status",
  ].filter(Boolean);
  if (missing.length)
    throw new Error(`Experiment-Manifest ${file} ist unvollständig: ${missing.join(", ")}`);
}

export function ensureExperimentManifest(options: {
  file: string;
  create: ExperimentManifest;
  immutableConfiguration: Record<string, unknown>;
  legacyDefaults?: Record<string, unknown>;
}): ExperimentManifest {
  if (!fs.existsSync(options.file)) {
    assertComplete(options.create, options.file);
    writeJsonAtomic(options.file, options.create);
    return options.create;
  }
  const manifest = readJsonFile<ExperimentManifest>(options.file);
  assertComplete(manifest, options.file);
  if (manifest.id !== options.create.id) {
    throw new Error(
      `Experiment-ID weicht vom Manifestpfad ab: ${manifest.id} != ${options.create.id}`,
    );
  }
  for (const [key, requested] of Object.entries(options.immutableConfiguration)) {
    const configured = Object.prototype.hasOwnProperty.call(manifest.configuration, key)
      ? manifest.configuration[key]
      : options.legacyDefaults?.[key];
    if (JSON.stringify(configured) !== JSON.stringify(requested)) {
      throw new Error(
        `Experiment ${manifest.id} ist bei ${key}=${JSON.stringify(configured)} festgelegt; angefordert wurde ${JSON.stringify(requested)}. Neue Experiment-ID verwenden.`,
      );
    }
  }
  return manifest;
}

export function appendExperimentBatch(file: string, batch: unknown): void {
  const manifest = readJsonFile<ExperimentManifest>(file);
  assertComplete(manifest, file);
  manifest.batches = Array.isArray(manifest.batches) ? [...manifest.batches, batch] : [batch];
  writeJsonAtomic(file, manifest);
}
