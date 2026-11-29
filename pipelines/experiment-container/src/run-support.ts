import * as fs from "node:fs";
import * as path from "node:path";
import {
  RESULT_SUCCESS_SCHEMA,
  VLLM_WARMUP_SCHEMA,
  type ExperimentResultBundleManifest,
  VllmLeaseUnavailable,
  VllmManagerClient,
  VllmWarmupFailed,
  hashFile,
  isQueueRunnerLiveFile,
  loadMigrationPlan,
  vllmStartupFailLimit,
  vllmWarmupTimeoutMs,
  warmUpVllmModel,
  type VllmWarmupOptions,
  type VllmWarmupReport,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { assertLeaseTtlSeconds } from "./lease-ttl.js";
import { runMigrationPlan, type RunMigrationPlanOptions } from "./migration-task-runner.js";
import {
  ensurePrewarmedStores,
  planDependencyKeys,
  removePrewarmedStores,
} from "./prewarmed-stores.js";

export interface VllmLeaseConfiguration {
  ttlSeconds: number;
  required: boolean;
}

export function booleanEnvironment(value: string | undefined): boolean | null {
  if (value === undefined || value === "") return null;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(`Boolesche Build-Umgebung ist ungültig: ${value}`);
}

export function assertOutputStartsClean(outputRoot: string): void {
  fs.mkdirSync(outputRoot, { recursive: true });
  const unexpected = fs
    .readdirSync(outputRoot)
    .filter((name) => !isQueueRunnerLiveFile(name))
    .sort();
  if (unexpected.length) {
    throw new Error(
      `Ausgabeverzeichnis muss neu sein; gefunden: ${unexpected.join(", ")}. ` +
        "Queue-Retries benötigen ein neues results_dir.",
    );
  }
}

/**
 * Lease-Vertrag des v3-Pfads. Die Lease ist Betriebssache des Zielservers und darf die
 * Experimentidentität nicht verändern; sie kommt deshalb aus der Umgebung, nicht aus
 * `experiment.json`: `VLLM_MANAGER_LEASE=1`, `VLLM_LEASE_TTL_SECONDS`, `VLLM_LEASE_REQUIRED`.
 */
export function vllmLeaseFromEnvironment(env: NodeJS.ProcessEnv): VllmLeaseConfiguration | null {
  if (booleanEnvironment(env.VLLM_MANAGER_LEASE) !== true) return null;
  const ttlSeconds = assertLeaseTtlSeconds(
    Number(env.VLLM_LEASE_TTL_SECONDS ?? 60),
    "VLLM_LEASE_TTL_SECONDS",
  );
  return { ttlSeconds, required: booleanEnvironment(env.VLLM_LEASE_REQUIRED) !== false };
}

export async function withProcessEnvironment<T>(
  environment: NodeJS.ProcessEnv,
  execute: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(environment)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await execute();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export function finalizeResult(outputRoot: string, manifest: ExperimentResultBundleManifest): void {
  const resultManifestPath = path.join(outputRoot, "result-manifest.json");
  writeJsonAtomic(resultManifestPath, manifest);
  const manifestSha256 = hashFile(resultManifestPath);
  const markerName = manifest.status === "success" ? "_SUCCESS" : "_FAILED";
  writeJsonAtomic(path.join(outputRoot, markerName), {
    schemaVersion:
      manifest.status === "success" ? RESULT_SUCCESS_SCHEMA : "experiment-result-failure-v1",
    resultManifestSha256: manifestSha256,
    ...(manifest.status === "failed" ? { exitCode: manifest.exitCode } : {}),
  });
}

/** Modelle, die vor dem Batch über den Manager vorgewärmt werden: nur `openai-compatible` mit
 *  injizierter Manager-URL (dieselbe Bedingung, unter der createLlm den Manager-Retry nutzt). */
export function vllmWarmupModels(
  cells: ReadonlyArray<{ configuration: { provider: string; model: string } }>,
  env: NodeJS.ProcessEnv,
): string[] {
  if (!env.VLLM_MANAGER_URL || !env.VLLM_MANAGER_TOKEN) return [];
  if (env.OPENAI_BASE_URL || env.OPENAI_API_KEY) return [];
  return [
    ...new Set(
      cells
        .filter((cell) => cell.configuration.provider === "openai-compatible")
        .map((cell) => cell.configuration.model),
    ),
  ];
}

/**
 * Wärmt jedes Manager-Modell mit genau einem Minimal-Request vor, bevor der Pool startet, und legt
 * `vllm-warmup.json` neben `vllm-lease.json` ab. Ein endgültiger Fehlschlag bricht den Job ab, bevor
 * ein Task beginnt.
 */
export async function warmUpVllmModels(
  models: readonly string[],
  env: NodeJS.ProcessEnv,
  outputRoot: string,
  overrides: Pick<VllmWarmupOptions, "fetch" | "sleep" | "now" | "random"> = {},
): Promise<void> {
  if (!models.length) return;
  const timeoutMs = vllmWarmupTimeoutMs(env);
  const startupFailLimit = vllmStartupFailLimit(env);
  const reports: VllmWarmupReport[] = [];
  const write = () =>
    writeJsonAtomic(path.join(outputRoot, "vllm-warmup.json"), {
      schemaVersion: VLLM_WARMUP_SCHEMA,
      warmups: reports,
    });
  for (const model of models) {
    try {
      reports.push(
        await warmUpVllmModel({
          model,
          baseUrl: env.VLLM_MANAGER_URL!,
          token: env.VLLM_MANAGER_TOKEN!,
          timeoutMs,
          startupFailLimit,
          ...overrides,
        }),
      );
    } catch (error) {
      if (error instanceof VllmWarmupFailed) reports.push(error.report);
      write();
      throw error;
    }
  }
  write();
}

export interface MigrationExecutionOptions {
  bundleRoot: string;
  planPath: string;
  outputRoot: string;
  workRoot: string;
  mode: "dry-run" | "run";
  env: NodeJS.ProcessEnv;
  lease: VllmLeaseConfiguration | null;
  resume?: RunMigrationPlanOptions["resume"];
  replay?: RunMigrationPlanOptions["replay"];
  concurrencyOverride?: number;
  /** Nur Tests: Zeit-/Transportquellen des Warm-ups. */
  warmup?: Pick<VllmWarmupOptions, "fetch" | "sleep" | "now" | "random">;
}

/**
 * Migrationsplan ausführen — inklusive vorgewärmter Stores und optionaler vLLM-Lease. Die
 * entpackten Stores werden am Ende jedes Laufs (auch nach Fehlern) wieder entfernt, außer der
 * Host hat sie per `MIGRATION_PREWARMED_KEEP=1` zur Wiederverwendung angefordert.
 */
export async function executeMigrationRun(options: MigrationExecutionOptions): Promise<number> {
  try {
    return await executeWithPrewarmedStores(options);
  } finally {
    cleanUpPrewarmedStoresAfterRun(options.env);
  }
}

export function cleanUpPrewarmedStoresAfterRun(env: NodeJS.ProcessEnv): void {
  if (env.MIGRATION_PREWARMED_KEEP === "1") {
    process.stderr.write("[run-prep] Unpacked stores kept for reuse by the host\n");
    return;
  }
  try {
    if (removePrewarmedStores(env)) {
      process.stderr.write("[run-prep] Entpackte Stores nach dem Lauf entfernt\n");
    }
  } catch (error) {
    process.stderr.write(
      `[run-prep] Warnung: entpackte Stores nicht entfernt: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

async function executeWithPrewarmedStores(options: MigrationExecutionOptions): Promise<number> {
  const { env, outputRoot, workRoot } = options;
  // Die Stores liegen als Archiv im Image (IOPS-Physik des Build-Hosts) und werden hier
  // einmalig in den beschreibbaren Zielbaum entpackt, bevor irgendein Job sie erwartet.
  await ensurePrewarmedStores(env, {
    dependencyKeys: planDependencyKeys(options.bundleRoot, options.planPath),
  });
  const runtimeEnvironment = {
    CI: "true",
    RESULT_STORE_AUTO_INGEST: "0",
    RESULT_OUTBOX_ROOT: path.join(outputRoot, "outbox"),
    MA_DATA_ROOT: path.join(outputRoot, "data"),
    HARNESS_TMPDIR: path.join(workRoot, "tmp"),
  };
  const childEnvironment = { ...env, ...runtimeEnvironment };
  const warmupModels =
    options.mode === "run"
      ? vllmWarmupModels(loadMigrationPlan(options.bundleRoot, options.planPath).plan.cells, env)
      : [];
  const execute = async () => {
    await warmUpVllmModels(warmupModels, env, outputRoot, options.warmup);
    return withProcessEnvironment(runtimeEnvironment, () =>
      runMigrationPlan({
        bundleRoot: options.bundleRoot,
        planPath: options.planPath,
        outputRoot,
        workRoot,
        mode: options.mode,
        dependencyRoot: env.MIGRATION_DEPENDENCY_ROOT,
        environment: childEnvironment,
        ...(options.resume ? { resume: options.resume } : {}),
        ...(options.replay ? { replay: options.replay } : {}),
        ...(options.concurrencyOverride !== undefined
          ? { concurrencyOverride: options.concurrencyOverride }
          : {}),
      }),
    );
  };
  const leaseConfig = options.lease;
  if (!leaseConfig) return execute();
  if (!env.VLLM_MANAGER_URL || !env.VLLM_MANAGER_TOKEN) {
    throw new Error(
      "Eine vLLM-Lease ist gefordert, aber VLLM_MANAGER_URL/VLLM_MANAGER_TOKEN fehlen",
    );
  }
  const manager = new VllmManagerClient({
    baseUrl: env.VLLM_MANAGER_URL,
    token: env.VLLM_MANAGER_TOKEN,
  });
  try {
    const leased = await manager.withModelLease(leaseConfig.ttlSeconds, execute);
    writeJsonAtomic(path.join(outputRoot, "vllm-lease.json"), {
      schemaVersion: "experiment-vllm-lease-v1",
      acquired: true,
      fallbackWithoutLease: false,
      ...leased.lease,
    });
    return leased.result;
  } catch (error) {
    if (!(error instanceof VllmLeaseUnavailable) || leaseConfig.required) throw error;
    writeJsonAtomic(path.join(outputRoot, "vllm-lease.json"), {
      schemaVersion: "experiment-vllm-lease-v1",
      acquired: false,
      fallbackWithoutLease: true,
      error: error.message,
    });
    return execute();
  }
}
