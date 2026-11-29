/**
 * Shared steps of model-free test jobs in the container (`re-exec`, `gold-check`): working tree
 * from the workspace layer plus dependency layer, protected-file check, pre-scripts with the
 * typecheck scoping of the measurement path, and a bounded job pool.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  fatalErrorExcerpt,
  hashFile,
  sha256,
  type MigrationTaskManifest,
  type ReExecJobResult,
} from "../../experiment-core/src/index.js";
import { reflinkDirectory } from "./copy-tree.js";
import type { attachDependencyLayer } from "./dependency-layer.js";
import type { runPreScript } from "./migration-task-runner.js";
import { preScriptInvocation } from "./solution-checks.js";
import { scopeTypecheckToSolution } from "./typecheck-scope.js";
import { resolveWithin } from "../../version-harness/src/run.js";

/** Environment of a model-free container run: no ingest, outbox and data root inside the output. */
export function modelFreeRuntimeEnvironment(
  outputRoot: string,
  workRoot: string,
): Record<string, string> {
  return {
    CI: "true",
    RESULT_STORE_AUTO_INGEST: "0",
    RESULT_OUTBOX_ROOT: path.join(outputRoot, "outbox"),
    MA_DATA_ROOT: path.join(outputRoot, "data"),
    HARNESS_TMPDIR: path.join(workRoot, "tmp"),
  };
}

/** Writable copy of the workspace layer at `workspace` with the dependency layer attached. */
export async function prepareJobWorkspace(options: {
  layer: string;
  workspace: string;
  jobWork: string;
  dependencyRoot: string;
  dependencyKey: string;
  attachDependency: typeof attachDependencyLayer;
}): Promise<void> {
  fs.mkdirSync(options.jobWork, { recursive: true });
  if (fs.existsSync(options.workspace)) {
    throw new Error(`Arbeitsbaum existiert bereits: ${options.workspace}`);
  }
  reflinkDirectory(options.layer, options.workspace, { writable: true });
  await options.attachDependency(options.workspace, options.dependencyRoot, options.dependencyKey);
}

export function protectedFilesIntact(workspace: string, task: MigrationTaskManifest): boolean {
  for (const file of task.qualification.protectedFiles) {
    const absolute = resolveWithin(workspace, file.path, "geschützte Datei");
    if (!fs.existsSync(absolute)) return false;
    // "text" wie im Harness: die utf8-Lesung hashen, nicht die Rohbytes.
    const observed =
      file.normalization === "text"
        ? sha256(fs.readFileSync(absolute, "utf8"))
        : hashFile(absolute);
    if (observed !== file.sha256) return false;
  }
  return true;
}

/** Runs the task's pre-scripts like the measurement path; the first failure ends the check. */
export async function runStaticChecks(options: {
  task: MigrationTaskManifest;
  workspace: string;
  jobWork: string;
  solutionFiles: readonly string[];
  preScript: typeof runPreScript;
  sweep: (root: string) => void;
}): Promise<ReExecJobResult["staticFailure"]> {
  const { task, workspace } = options;
  for (const script of task.tests.preScripts) {
    const check = await options.preScript(
      workspace,
      task.tests.packageRoot,
      preScriptInvocation(task, script),
      task.tests.timeoutMs,
    );
    options.sweep(options.jobWork);
    if (check.infrastructure) {
      throw new Error(`${script}: Ausführungsumgebung abgestürzt — ${check.message}`);
    }
    if (!check.ok) {
      let message = check.message;
      // Wie im Messpfad (harness.typecheckScope=solution-files bzw. solution-linked).
      const scope = task.response.typecheckScope;
      if (
        (scope === "solution-files" || scope === "solution-linked") &&
        script === "typecheck" &&
        check.execution.signal === null &&
        !check.execution.timedOut
      ) {
        const scoped = scopeTypecheckToSolution(check.output, {
          workspace,
          packageRoot: task.tests.packageRoot,
          solutionFiles: [...options.solutionFiles],
          ...(scope === "solution-linked"
            ? { solutionLinked: { aliases: task.response.importRewrite?.aliases ?? [] } }
            : {}),
          ...(task.tests.typecheck ? { fileScopedTs6: true } : {}),
        });
        if (scoped.ok) continue;
        message = fatalErrorExcerpt(scoped.output) || check.message;
      }
      return { script, message };
    }
  }
  return null;
}

export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  execute: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, () =>
    (async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        await execute(items[index]!);
      }
    })(),
  );
  await Promise.all(workers);
}
