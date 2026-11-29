import * as fs from "node:fs";
import * as path from "node:path";
import { isRunTerminal, readJsonFileIfExists } from "../../experiment-core/src/index.js";

/**
 * Zählt die Einzelläufe, die als `not-evaluable` finalisiert sind — Infrastrukturfehler, die den
 * Messlauf nicht abbrechen (`stopOnFailure=false`), aber auch keine Bewertung tragen.
 */
export function countNotEvaluableRuns(outputRoot: string): number {
  const runsRoot = path.join(outputRoot, "runs");
  if (!fs.existsSync(runsRoot)) return 0;
  let count = 0;
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(target);
        continue;
      }
      if (entry.name !== "run-result.json") continue;
      const result = readJsonFileIfExists<{ terminal?: unknown }>(target);
      if (!result || !isRunTerminal(result.terminal)) continue;
      if (result.terminal.outcome === "not-evaluable") count += 1;
    }
  };
  walk(runsRoot);
  return count;
}
