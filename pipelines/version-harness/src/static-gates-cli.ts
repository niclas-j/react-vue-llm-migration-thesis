/**
 * Static gates of eligibility policy v7 over an existing pool.
 * Usage: npm run static-gates -- --direction=<vue-2-to-3|react-17-to-18> [--repo=<owner/name>]
 *          [--dry-run] --out=<dir> [--keep-trees] [--direct-clone] [--work=<root>] [--data=<pool>] [--candidates=<json>]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { researchCandidatesRoot, versionWorkRoot } from "../../experiment-core/src/data-paths.js";
import { flag, hasFlag } from "./config.js";
import { STATIC_GATE_DIRECTIONS, type StaticGateDirection } from "./static-gate-rules.js";
import {
  applyStaticGates,
  assertNotTmp,
  gitTreeProvider,
  staticGatesDryRun,
} from "./static-gates-pool.js";

const USAGE = `Usage: npm run static-gates -- --direction=<vue-2-to-3|react-17-to-18> [--repo=<owner/name>] [--dry-run] --out=<dir> [--keep-trees] [--direct-clone] [--work=<root>] [--data=<pool>] [--candidates=<json>]`;

export function defaultRoots(direction: StaticGateDirection): {
  workRoot: string;
  dataRoot: string;
} {
  return {
    workRoot:
      direction === "vue-2-to-3" ? versionWorkRoot() : path.join(versionWorkRoot(), direction),
    dataRoot: path.join(researchCandidatesRoot(), "version-migrations", direction),
  };
}

function main(): void {
  if (hasFlag("help") || hasFlag("h")) {
    console.log(USAGE);
    return;
  }
  const direction = flag("direction") as StaticGateDirection | undefined;
  if (!direction || !STATIC_GATE_DIRECTIONS.includes(direction)) {
    throw new Error(`--direction expects ${STATIC_GATE_DIRECTIONS.join("|")}\n${USAGE}`);
  }
  const out = flag("out");
  if (!out) throw new Error(`--out is required\n${USAGE}`);
  const defaults = defaultRoots(direction);
  const workRoot = path.resolve(flag("work") ?? defaults.workRoot);
  const dataRoot = path.resolve(flag("data") ?? defaults.dataRoot);
  const outDir = path.resolve(out);
  assertNotTmp("--out", outDir);
  assertNotTmp("work directory", workRoot);
  const trees = gitTreeProvider(workRoot, {
    keepTrees: hasFlag("keep-trees"),
    directClone: hasFlag("direct-clone"),
  });
  const repo = flag("repo");
  if (hasFlag("dry-run")) {
    const { summary } = staticGatesDryRun({ direction, dataRoot, out: outDir, trees, repo });
    console.error(
      `[static-gates] ${summary.tasks} tasks: ${JSON.stringify(summary.outcomes)}; report under ${outDir}`,
    );
    return;
  }
  const candidatesPath = path.resolve(flag("candidates") ?? path.join(dataRoot, "candidates.json"));
  const candidates = JSON.parse(fs.readFileSync(candidatesPath, "utf8"));
  const result = applyStaticGates({ direction, dataRoot, candidates, trees, repo });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "static-gates-apply.json"),
    JSON.stringify(result, null, 2) + "\n",
  );
  console.error(
    `[static-gates] upgraded=${result.upgraded} rejected=${result.rejected} skipped=${result.skipped.length} statesOnV7=${result.statesOnCurrentPolicy}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
