/**
 * Vertrag zwischen Dockerfiles und lokalen Läufen: Mountpfade, Startkommando,
 * Label-Schlüssel und Image-Tags. Die Dockerfiles können nichts importieren; `container-contract.test.ts`
 * hält ihre `CMD`- und `LABEL`-Zeilen gegen diese Konstanten.
 */
import type { ResultExecutionOverride } from "../../experiment-core/src/index.js";
import { safeName } from "./image-build.js";

export const EXPERIMENT_MOUNT = "/experiment";
export const DATASET_MOUNT = "/dataset";
export const RESULTS_MOUNT = "/results";
export const WORK_MOUNT = "/work";
export const REEXEC_MOUNT = "/reexec";
export const OG_CACHE_MOUNT = "/og-cache";

export const RUN_EXPERIMENT_COMMAND = [
  "run-experiment",
  `--experiment=${EXPERIMENT_MOUNT}`,
  `--dataset=${DATASET_MOUNT}`,
  `--output=${RESULTS_MOUNT}`,
  `--work=${WORK_MOUNT}`,
] as const;

export const RE_EXEC_COMMAND = [
  "re-exec",
  `--input=${REEXEC_MOUNT}`,
  `--dataset=${DATASET_MOUNT}`,
  `--output=${RESULTS_MOUNT}`,
  `--work=${WORK_MOUNT}`,
] as const;

export const GOLD_CHECK_COMMAND = [
  "gold-check",
  `--dataset=${DATASET_MOUNT}`,
  `--output=${RESULTS_MOUNT}`,
  `--work=${WORK_MOUNT}`,
] as const;

export const DATASET_BUNDLE_SHA256_LABEL = "de.htwk.masterarbeit.dataset-bundle-sha256";
export const EXPERIMENT_CONFIG_SHA256_LABEL = "de.htwk.masterarbeit.experiment-config-sha256";
export const DATASET_IMAGE_LABEL = "de.htwk.masterarbeit.dataset-image";

export function baseImageTag(gitSha: string): string {
  return `masterarbeit-harness:migration-base-${gitSha.slice(0, 12)}`;
}

export function depsImageTag(sha256: string): string {
  return `masterarbeit-deps:${sha256.slice(0, 12)}`;
}

/**
 * Datensatz-Unterbau ohne Harness: haengt an Bundle, Deps-Image und Laufzeitbasis. Deps und
 * Laufzeit gehen ueber ihre Image-Ids ein, weil `--deps-image` auch ein beliebiges Tag sein darf.
 */
export function datasetBaseImageTag(
  datasetBundleSha256: string,
  depsImageId: string,
  runtimeImageId: string,
): string {
  const short = (id: string) => id.replace(/^sha256:/, "").slice(0, 12);
  return `masterarbeit-dataset-base:${datasetBundleSha256.slice(0, 12)}-${short(depsImageId)}-${short(runtimeImageId)}`;
}

/** `dependencySubsetSha256`: deps-image hash of a dependency-key subset; absent for the full set. */
export function datasetImageTag(
  datasetBundleSha256: string,
  gitSha: string,
  dependencySubsetSha256?: string,
): string {
  const subset = dependencySubsetSha256 ? `-subset-${dependencySubsetSha256.slice(0, 12)}` : "";
  return `masterarbeit-dataset:${datasetBundleSha256.slice(0, 12)}-${gitSha.slice(0, 12)}${subset}`;
}

export function experimentImageTag(name: string, configSha256: string): string {
  return `masterarbeit-exp:${safeName(name, 64)}-${configSha256.slice(0, 12)}`;
}

export const CONCURRENCY_OVERRIDE_ENV = "EXPERIMENT_CONCURRENCY_OVERRIDE";
export const POST_PASS_CONCURRENCY_ENV = "MIGRATION_POST_PASS_CONCURRENCY";
export const MAX_POST_PASS_CONCURRENCY = 8;
/** Provenienz des Overrides im Ausgabebaum; `finalize-partial` liest sie bei Abbrüchen zurück. */
export const EXECUTION_OVERRIDE_FILE = "execution-override.json";

export interface ConcurrencyOverride {
  value: number;
  source: ResultExecutionOverride["concurrency"]["source"];
}

/**
 * Parallelität ist ein Ausführungsparameter, kein Treatment: der Override wirkt nur auf den
 * Worker-Pool und lässt `experiment.json`, Plan und damit experimentId/runBundleContentSha256
 * unverändert. Erhöhen und Verringern sind beide erlaubt; protokolliert wird beides.
 */
export function resolveConcurrencyOverride(
  env: NodeJS.ProcessEnv,
  flagValue?: string,
): ConcurrencyOverride | undefined {
  const [raw, source, label] =
    flagValue !== undefined
      ? [flagValue, "flag" as const, "--concurrency"]
      : [env[CONCURRENCY_OVERRIDE_ENV], "env" as const, CONCURRENCY_OVERRIDE_ENV];
  if (raw === undefined || (source === "env" && raw.trim() === "")) return undefined;
  if (!/^[1-9]\d*$/.test(raw.trim()) || !Number.isSafeInteger(Number(raw.trim()))) {
    throw new Error(`${label} muss eine positive Ganzzahl sein: ${JSON.stringify(raw)}`);
  }
  return { value: Number(raw.trim()), source };
}
