/**
 * Gold-Arbeitsbaum eines Datensatzsymbols. Sowohl die Kandidatengenerierung (Stufe 1+2) als auch
 * das Bundle-Overlay (Stufe 3) brauchen denselben Einstieg: Worktrees sicherstellen, Symbolzeile
 * aus `symbols.json` ziehen, Before-/After-Baum benennen.
 */
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonFile } from "../../../experiment-core/src/fs.js";
import { repoSlug } from "../config.js";
import { ensureExperimentWorktrees } from "../experiment-worktrees.js";
import type { SymbolOut } from "../run.js";
import type { DatasetTask } from "./dataset.js";

export interface SymbolDocument {
  runner?: string;
  framework?: string;
  packageRoot?: string;
  symbols: SymbolOut[];
}

export interface SymbolRunContext {
  workdir: string;
  afterDir: string;
  beforeDir: string;
  symbol: SymbolOut;
  document: SymbolDocument;
  packageRoot: string;
}

const VALIDATE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "validate.ts");
const builtAfterTrees = new Map<string, Error | null>();

/**
 * Builds the after tree as the eligibility gate did (`--prepare-eligibility`): the runtime
 * preparation only installs, so workspace packages of a monorepo (e.g. `packages/*\/dist`) can be
 * missing, while the dataset image builds them. Runs once per repository and process.
 */
export function ensureBuiltAfterTree(task: DatasetTask, workRoot: string): void {
  const key = `${workRoot}\0${task.symbol.repo}`;
  if (!builtAfterTrees.has(key)) {
    const result = spawnSync(
      "npx",
      [
        "tsx",
        VALIDATE,
        task.symbol.repo,
        "--prepare-eligibility",
        `--work=${workRoot}`,
        `--candidates=${path.join(task.dataRoot, "candidates.json")}`,
      ],
      {
        cwd: path.dirname(path.dirname(VALIDATE)),
        env: { ...process.env, CI: "true" },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    builtAfterTrees.set(
      key,
      result.status === 0
        ? null
        : new Error(
            `After build (--prepare-eligibility) failed for ${task.symbol.repo} (exit ${result.status ?? result.signal})`,
          ),
    );
  }
  const error = builtAfterTrees.get(key);
  if (error) throw error;
}

export function prepareSymbolWorkspace(task: DatasetTask, workRoot: string): SymbolRunContext {
  const workdir = path.join(workRoot, repoSlug(task.symbol.repo));
  // Kein Fallback auf "." hier: ohne packageRoot löst ensureExperimentWorktrees ihn über
  // candidates.json/Runtime-Quittung auf (Korpus-Einträge wie threat-dragon tragen ihn nicht).
  ensureExperimentWorktrees(
    [
      {
        repo: task.symbol.repo,
        packageRoot: task.symbol.packageRoot,
        beforeSha: task.symbol.before.sha,
        afterSha: task.symbol.after.sha,
      },
    ],
    { workRoot, dataRoot: task.dataRoot },
  );
  const document = readJsonFile<SymbolDocument>(path.join(workdir, "symbols.json"));
  const packageRoot = task.symbol.packageRoot ?? document.packageRoot ?? ".";
  const symbol = document.symbols.find((entry) => entry.id === task.symbol.symbolId);
  if (!symbol) {
    throw new Error(`Symbol fehlt in symbols.json: ${task.symbol.symbolId}`);
  }
  return {
    workdir,
    afterDir: path.join(workdir, "after"),
    beforeDir: path.join(workdir, "before"),
    symbol,
    document,
    packageRoot: symbol.packageRoot ?? packageRoot,
  };
}
