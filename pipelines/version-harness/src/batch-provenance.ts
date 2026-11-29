import type { GitProvenance } from "./provenance.js";

interface ExistingBatchPlan {
  plannedFromGitSha?: unknown;
  configuration?: { harnessGitSha?: unknown };
}

export interface BatchGitProvenance {
  plannedFromGitSha: string;
  executionGitSha: string;
}

/** Git-Stände werden für Plan und Ausführung getrennt erfasst, blockieren den Lauf aber nicht. */
export function resolveBatchGitProvenance(options: {
  dryRun: boolean;
  current: GitProvenance;
  existingPlan: ExistingBatchPlan | null;
}): BatchGitProvenance {
  if (options.dryRun) {
    return {
      plannedFromGitSha: options.current.sha,
      executionGitSha: options.current.sha,
    };
  }
  const planned =
    typeof options.existingPlan?.plannedFromGitSha === "string"
      ? options.existingPlan.plannedFromGitSha
      : typeof options.existingPlan?.configuration?.harnessGitSha === "string"
        ? options.existingPlan.configuration.harnessGitSha
        : null;
  if (!planned) {
    throw new Error("Batchplan besitzt keinen geplanten Git-Stand; Dry-Run erneut planen");
  }
  return {
    plannedFromGitSha: planned,
    executionGitSha: options.current.sha,
  };
}
