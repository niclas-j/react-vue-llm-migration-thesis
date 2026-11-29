/**
 * Aggregiert die in pipeline-state/*.json gespeicherten Schrittzeiten eines Datenordners.
 * Usage: tsx src/timing-report.ts [--data=<dataRoot>] [--json]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonOrNull } from "../../experiment-core/src/fs.js";
import { flag, hasFlag, loadConfig } from "./config.js";
import { formatTimingSummary, summarizeTimings, type StepTimings } from "./step-timing.js";

export function collectStateTimings(dataRoot: string): {
  states: number;
  carriedOver: number;
  timings: StepTimings[];
} {
  const directory = path.join(dataRoot, "pipeline-state");
  const files = fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.endsWith(".json"))
    : [];
  const timings: StepTimings[] = [];
  let carriedOver = 0;
  for (const name of files) {
    const state = readJsonOrNull<any>(path.join(directory, name));
    if (state?.carryOver) carriedOver++;
    if (state?.timings && typeof state.timings === "object") timings.push(state.timings);
  }
  return { states: files.length, carriedOver, timings };
}

function main(): void {
  const cfg = loadConfig({ dataRoot: flag("data") });
  const collected = collectStateTimings(cfg.dataRoot);
  const rows = summarizeTimings(collected.timings);
  if (hasFlag("json")) {
    console.log(JSON.stringify({ dataRoot: cfg.dataRoot, ...collected, rows }, null, 2));
    return;
  }
  console.log(
    `[zeit] ${collected.timings.length}/${collected.states} Zustände mit Zeiten, ${collected.carriedOver} übertragen (${cfg.dataRoot})`,
  );
  for (const line of formatTimingSummary(rows)) console.log(line);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
