import * as fs from "node:fs";
import { hashFile, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import {
  assertExperimentRuntimeReceipt,
  experimentRuntimeReceiptPath,
} from "./experiment-worktrees.js";

export const EXPERIMENT_PREFLIGHT_SCHEMA = "version-experiment-preflight-v1";

export interface ExperimentPreflightTask {
  repo: string;
  symbolId: string;
  featureSha256: string;
  eligibility?: {
    artifactSha256: string;
  };
  before?: { sha?: string };
  after?: { sha?: string };
}

interface ExperimentPreflightReceipt {
  schemaVersion: typeof EXPERIMENT_PREFLIGHT_SCHEMA;
  generatedAt: string;
  corpusSha256: string;
  harnessGitSha: string;
  repositories: Array<{
    repo: string;
    beforeSha: string;
    afterSha: string;
    runtimeReceiptPath: string;
    runtimeReceiptSha256: string;
  }>;
  tasks: Array<{
    repo: string;
    symbolId: string;
    featureSha256: string;
    eligibilityArtifactSha256: string;
  }>;
}

function readReceipt(file: string): ExperimentPreflightReceipt {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    parsed?.schemaVersion !== EXPERIMENT_PREFLIGHT_SCHEMA ||
    !Array.isArray(parsed.repositories) ||
    !Array.isArray(parsed.tasks)
  ) {
    throw new Error(`Ungültiger Experiment-Preflight-Receipt: ${file}`);
  }
  return parsed;
}

function repositoryEntries(tasks: ExperimentPreflightTask[], workRoot: string) {
  const unique = new Map<string, ExperimentPreflightTask>();
  for (const task of tasks) unique.set(task.repo, task);
  return [...unique.values()]
    .sort((a, b) => a.repo.localeCompare(b.repo))
    .map((task) => {
      const beforeSha = task.before?.sha;
      const afterSha = task.after?.sha;
      if (!beforeSha || !afterSha) {
        throw new Error(`Git-SHAs fehlen im Experimentkorpus: ${task.repo}`);
      }
      const runtimePath = experimentRuntimeReceiptPath(workRoot, task.repo);
      if (!fs.existsSync(runtimePath)) {
        throw new Error(`Runtime-Receipt fehlt: ${task.repo}`);
      }
      assertExperimentRuntimeReceipt({
        workRoot,
        repo: task.repo,
        beforeSha,
        afterSha,
      });
      return {
        repo: task.repo,
        beforeSha,
        afterSha,
        runtimeReceiptPath: runtimePath,
        runtimeReceiptSha256: hashFile(runtimePath),
      };
    });
}

export function writeExperimentPreflightReceipt(options: {
  file: string;
  corpusSha256: string;
  harnessGitSha: string;
  workRoot: string;
  tasks: ExperimentPreflightTask[];
}): { path: string; sha256: string } {
  const receipt: ExperimentPreflightReceipt = {
    schemaVersion: EXPERIMENT_PREFLIGHT_SCHEMA,
    generatedAt: new Date().toISOString(),
    corpusSha256: options.corpusSha256,
    harnessGitSha: options.harnessGitSha,
    repositories: repositoryEntries(options.tasks, options.workRoot),
    tasks: options.tasks
      .map((task) => {
        if (!task.eligibility?.artifactSha256) {
          throw new Error(
            `Eligibility-Freeze fehlt im Experimentkorpus: ${task.repo} :: ${task.symbolId}`,
          );
        }
        return {
          repo: task.repo,
          symbolId: task.symbolId,
          featureSha256: task.featureSha256,
          eligibilityArtifactSha256: task.eligibility.artifactSha256,
        };
      })
      .sort((a, b) => a.repo.localeCompare(b.repo) || a.symbolId.localeCompare(b.symbolId)),
  };
  writeJsonAtomic(options.file, receipt);
  return { path: options.file, sha256: hashFile(options.file) };
}

export function assertExperimentPreflightReceipt(options: {
  file: string;
  workRoot: string;
  expectedSha256: string;
  corpusSha256: string;
  harnessGitSha: string;
  repo?: string;
  symbolId?: string;
  featureSha256?: string;
  eligibilityArtifactSha256?: string;
}): ExperimentPreflightReceipt {
  if (hashFile(options.file) !== options.expectedSha256) {
    throw new Error(`Experiment-Preflight-Receipt wurde verändert: ${options.file}`);
  }
  const receipt = readReceipt(options.file);
  if (
    receipt.corpusSha256 !== options.corpusSha256 ||
    receipt.harnessGitSha !== options.harnessGitSha
  ) {
    throw new Error("Experiment-Preflight gehört zu einem anderen Korpus oder Harness-Stand");
  }
  const repositories = options.repo
    ? receipt.repositories.filter((entry) => entry.repo === options.repo)
    : receipt.repositories;
  for (const repository of repositories) {
    try {
      assertExperimentRuntimeReceipt({
        workRoot: options.workRoot,
        repo: repository.repo,
        beforeSha: repository.beforeSha,
        afterSha: repository.afterSha,
        expectedSha256: repository.runtimeReceiptSha256,
      });
    } catch {
      throw new Error(
        `Repository-Runtime hat sich seit dem Preflight geändert: ${repository.repo}`,
      );
    }
  }
  if (options.repo && options.symbolId) {
    const task = receipt.tasks.find(
      (entry) => entry.repo === options.repo && entry.symbolId === options.symbolId,
    );
    if (
      !task ||
      task.featureSha256 !== options.featureSha256 ||
      task.eligibilityArtifactSha256 !== options.eligibilityArtifactSha256
    ) {
      throw new Error(
        `Task ist nicht durch den zentralen Preflight bestätigt: ${options.repo} :: ${options.symbolId}`,
      );
    }
  }
  return receipt;
}
