import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonFile, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { createDatasetIndex } from "./dataset-index.js";
import { frameworkSpec } from "./framework-spec.js";
import type { FrameworkMigrationSpec } from "./framework-spec.js";
import { researchCandidatesRoot } from "../../experiment-core/src/data-paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const ROOT = path.join(researchCandidatesRoot(), "version-migrations");

function input(spec: FrameworkMigrationSpec): any {
  const dataRoot = path.join(ROOT, spec.slug);
  return {
    framework: spec.framework,
    from: String(spec.fromMajor),
    to: String(spec.toMajor),
    path: path.relative(REPO_ROOT, path.join(dataRoot, "corpus.json")).split(path.sep).join("/"),
    corpus: readJsonFile(path.join(dataRoot, "corpus.json")),
    pool: readJsonFile(path.join(dataRoot, "symbol-pool.json")),
    eligibility: readJsonFile(path.join(dataRoot, "eligibility-summary.json")),
  };
}

const index = createDatasetIndex(
  [input(frameworkSpec("vue")), input(frameworkSpec("react"))],
  new Date().toISOString(),
);
const target = path.join(ROOT, "dataset-index.json");
writeJsonAtomic(target, index);
console.error(`[dataset-index] ${index.counts.symbols} Symbole -> ${target}`);
