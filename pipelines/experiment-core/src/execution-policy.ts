import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface ExecutionPolicy {
  schemaVersion: "experiment-execution-policy-v1";
  vpsDefaultConcurrency: number;
  effectiveRule: "min(configuredConcurrency, independentTaskCount)";
  evidence: string;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = path.resolve(HERE, "..", "execution-policy.json");

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isInteger(value) || Number(value) < 1) {
    throw new Error(`${label} muss ganzzahlig >=1 sein`);
  }
  return Number(value);
}

export function loadExecutionPolicy(policyPath = POLICY_PATH): ExecutionPolicy {
  const raw = JSON.parse(fs.readFileSync(policyPath, "utf8")) as Record<string, unknown>;
  if (raw.schemaVersion !== "experiment-execution-policy-v1") {
    throw new Error(`Ungültige Execution-Policy: ${policyPath}`);
  }
  if (raw.effectiveRule !== "min(configuredConcurrency, independentTaskCount)") {
    throw new Error(`Unbekannte Parallelitätsregel in ${policyPath}`);
  }
  if (typeof raw.evidence !== "string" || !raw.evidence.trim()) {
    throw new Error(`Execution-Policy ohne Evidenzpfad: ${policyPath}`);
  }
  return {
    schemaVersion: raw.schemaVersion,
    vpsDefaultConcurrency: positiveInteger(raw.vpsDefaultConcurrency, "vpsDefaultConcurrency"),
    effectiveRule: raw.effectiveRule,
    evidence: raw.evidence,
  };
}

let cachedPolicy: ExecutionPolicy | null = null;

export function executionPolicy(): ExecutionPolicy {
  cachedPolicy ??= Object.freeze(loadExecutionPolicy());
  return cachedPolicy;
}

/**
 * Feldzugriffe lesen die Policy erst beim ersten Gebrauch: Ein Import des experiment-core-Barrels
 * darf weder Datei-I/O kosten noch an einer defekten execution-policy.json scheitern.
 */
export const EXECUTION_POLICY: ExecutionPolicy = Object.freeze({
  get schemaVersion() {
    return executionPolicy().schemaVersion;
  },
  get vpsDefaultConcurrency() {
    return executionPolicy().vpsDefaultConcurrency;
  },
  get effectiveRule() {
    return executionPolicy().effectiveRule;
  },
  get evidence() {
    return executionPolicy().evidence;
  },
});
