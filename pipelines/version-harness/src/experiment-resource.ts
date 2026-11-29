import * as path from "node:path";
import { repoSlug } from "./config.js";
import { readJsonOrNull as readJson } from "../../experiment-core/src/fs.js";
import { detectTestPlanFromPackage } from "./test-runner.js";

/**
 * Jest darf dank isolierter Worker-Bäume je Symbol parallel laufen. Andere Runner bleiben
 * konservativ repositoryweit serialisiert, bis ihre Cache-/Prozessisolation ebenfalls belegt ist.
 */
export function experimentConcurrencyResourceKey(options: {
  workRoot: string;
  repo: string;
  symbolId: string;
}): string {
  const workdir = path.join(options.workRoot, repoSlug(options.repo));
  const symbols = readJson(path.join(workdir, "symbols.json"));
  const symbol = symbols?.symbols?.find((entry: any) => entry.id === options.symbolId);
  const packageRoot = symbol?.packageRoot ?? symbols?.packageRoot ?? ".";
  const packageJsons = [
    path.join(workdir, "after", packageRoot, "package.json"),
    path.join(workdir, "after", "package.json"),
  ];
  const jest = packageJsons.some((file) => {
    const pkg = readJson(file);
    return pkg && detectTestPlanFromPackage(pkg).runner === "jest";
  });
  return jest ? `${options.repo}\0${options.symbolId}` : options.repo;
}
