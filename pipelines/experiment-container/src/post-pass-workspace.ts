import * as fs from "node:fs";
import * as path from "node:path";
import { killProcessesUnder } from "../../experiment-core/src/index.js";
import {
  runPostPassValidationAsync,
  type PostPassOptions,
  type PostPassValidationResult,
} from "../../version-harness/src/post-pass-validation.js";
import { reflinkDirectory } from "./copy-tree.js";
import { attachDependencyLayer } from "./dependency-layer.js";

/**
 * `harness.postPassWorkspace=fresh`: jeder Post-Pass-Lauf bekommt einen eigenen Klon des
 * Workspace-Layers statt des Job-Arbeitsbaums. Im Job-Baum hinterlassen frühere Post-Pass-Läufe
 * Artefakte (`dist/`, von rollup-plugin-typescript2 generierte `*.vue.js`), die die Folgerunde
 * zum Scheitern bringen — die Baseline misst dagegen seit immer auf einem frischen Klon.
 */

/**
 * Spiegelt den Kandidatenstand von `source` nach `target`: existiert ein Pfad in der Quelle, wird
 * er kopiert, sonst im Ziel entfernt. Kein Verzeichnisvergleich — die Bäume tragen zehntausende
 * unveränderte Dateien.
 */
export function syncCandidateFiles(
  source: string,
  target: string,
  paths: Iterable<string>,
): { kopiert: number; entfernt: number } {
  let kopiert = 0;
  let entfernt = 0;
  for (const relative of paths) {
    const von = path.join(source, relative);
    const nach = path.join(target, relative);
    if (fs.existsSync(von)) {
      fs.mkdirSync(path.dirname(nach), { recursive: true });
      fs.rmSync(nach, { force: true });
      fs.copyFileSync(von, nach);
      kopiert += 1;
    } else if (fs.existsSync(nach)) {
      fs.rmSync(nach, { force: true });
      entfernt += 1;
    }
  }
  return { kopiert, entfernt };
}

export interface FreshPostPassRequest {
  taskWork: string;
  workspace: string;
  workspaceLayer: string;
  dependencyRoot: string;
  dependencyKey: string;
  packageRoot: string;
  round: number;
  logDir: string;
  timeout: number;
  candidatePaths: Iterable<string>;
  stages?: PostPassOptions["stages"];
  continueOnFailure?: boolean;
}

/** Baut den frischen Baum, fährt den Post-Pass darin und räumt ihn in jedem Fall wieder ab. */
export async function runFreshPostPass(
  request: FreshPostPassRequest,
): Promise<PostPassValidationResult> {
  const clone = path.join(request.taskWork, "post-pass", `r${request.round}`, "workspace");
  fs.rmSync(clone, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  try {
    reflinkDirectory(request.workspaceLayer, clone, { writable: true });
    await attachDependencyLayer(clone, request.dependencyRoot, request.dependencyKey);
    syncCandidateFiles(request.workspace, clone, request.candidatePaths);
    return await runPostPassValidationAsync({
      tree: clone,
      packageRoot: request.packageRoot,
      round: request.round,
      logDir: request.logDir,
      timeout: request.timeout,
      ...(request.stages === undefined ? {} : { stages: request.stages }),
      ...(request.continueOnFailure ? { continueOnFailure: true } : {}),
    });
  } finally {
    killProcessesUnder(clone);
    fs.rmSync(clone, { recursive: true, force: true });
  }
}
