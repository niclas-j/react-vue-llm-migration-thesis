/**
 * Gemeinsame Freeze-Validierung der Korpus-Tasks für Batch- und Matrixlauf: Symbol-Schema,
 * Eligibility-Freeze, Feature-Hash und Artefaktbindung. Die Rehydrationsprüfung und die
 * Pfadauflösung bleiben pro Runner konfigurierbar.
 */
import * as path from "node:path";
import { readJsonFileIfExists as readJson } from "../../experiment-core/src/fs.js";
import { repoSlug } from "./config.js";
import {
  artifactInputsCompatible,
  assertEligibleArtifact,
  buildEligibilityInput,
  readEligibilityArtifact,
} from "./eligibility.js";

export interface FrozenCorpusTask {
  repo: string;
  symbolId: string;
  featureSha256: string;
  eligibility?: {
    status: "eligible";
    artifactPath: string;
    artifactSha256: string;
    inputFingerprintSha256: string;
  };
}

export interface CorpusFreezeOptions<T extends FrozenCorpusTask> {
  taskLabel: (task: T) => string;
  /** Kopfzeile der Sammelmeldung über nicht lauffähige Tasks. */
  invalidHeadline: string;
  resolveArtifactPath: (relative: string) => string;
  /** Je Repository einmalig: prüft, dass die Worktrees dem eingefrorenen Stand entsprechen. */
  assertRehydrated: (
    task: T,
    paths: { workDir: string; beforeDir: string; afterDir: string },
  ) => void;
  /** Zusätzlicher Vergleich des Eligibility-Fingerprints gegen den erwarteten Input. */
  requireCompatibleInputs?: boolean;
}

export function assertFrozenCorpusTasks<T extends FrozenCorpusTask>(
  tasks: T[],
  workRoot: string,
  options: CorpusFreezeOptions<T>,
): void {
  const invalid = tasks.filter((task) => {
    const symbols = readJson<any>(path.join(workRoot, repoSlug(task.repo), "symbols.json"));
    return (
      symbols?.schemaVersion !== "version-symbols-v4" ||
      !symbols?.symbols?.find(
        (entry: any) => entry.id === task.symbolId && entry.runnable && entry.features,
      )
    );
  });
  if (invalid.length)
    throw new Error(`${options.invalidHeadline}\n${invalid.map(options.taskLabel).join("\n")}`);

  const rehydratedRepositories = new Set<string>();
  for (const task of tasks) {
    if (!task.eligibility || task.eligibility.status !== "eligible") {
      throw new Error(`Task besitzt keinen Eligibility-Freeze: ${options.taskLabel(task)}`);
    }
    const workDir = path.join(workRoot, repoSlug(task.repo));
    const afterDir = path.join(workDir, "after");
    const beforeDir = path.join(workDir, "before");
    const symbols = readJson<any>(path.join(workDir, "symbols.json"));
    const symbol = symbols.symbols.find((entry: any) => entry.id === task.symbolId);
    const artifactPath = options.resolveArtifactPath(task.eligibility.artifactPath);
    const frozenArtifact = readEligibilityArtifact(artifactPath);
    if (frozenArtifact?.featureSha256 !== task.featureSha256) {
      throw new Error(`Symbol-Features passen nicht zum Korpus-Freeze: ${options.taskLabel(task)}`);
    }
    if (frozenArtifact?.input.fingerprintSha256 !== task.eligibility.inputFingerprintSha256) {
      throw new Error(
        `Eligibility-Artefakt passt nicht zum Korpus-Freeze: ${options.taskLabel(task)}`,
      );
    }
    if (!rehydratedRepositories.has(task.repo)) {
      options.assertRehydrated(task, { workDir, beforeDir, afterDir });
      rehydratedRepositories.add(task.repo);
    }
    const expectedInput = buildEligibilityInput({
      beforeDir,
      afterDir,
      symbol,
      runnerFallback: symbols.runner,
      timeoutMs: frozenArtifact?.input.timeoutMs,
      afterTreeSha256: frozenArtifact?.input.afterTreeSha256,
    });
    if (
      options.requireCompatibleInputs &&
      !artifactInputsCompatible(frozenArtifact.input, expectedInput)
    ) {
      throw new Error(`Eligibility-Fingerprint weicht vom Korpus ab: ${options.taskLabel(task)}`);
    }
    assertEligibleArtifact({
      artifactPath,
      expectedSha256: task.eligibility.artifactSha256,
      repo: task.repo,
      symbolId: task.symbolId,
      expectedInput,
    });
  }
}
