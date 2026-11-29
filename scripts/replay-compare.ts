// Compares a model-free replay with the recorded runs it replayed. Runs under Bun.
//   bun scripts/replay-compare.ts --recording-report=<replay-recording.mts output> --results=<dir>
// A task agrees when the replay ends with the recorded outcome (pass, terminal outcome, number of
// rounds) and the harness reported no divergence from the recording.
import * as fs from "node:fs";
import * as path from "node:path";

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const reportFile = option("recording-report");
const results = option("results");
if (!reportFile || !results) {
  console.error("usage: replay-compare.ts --recording-report=<file> --results=<dir>");
  process.exit(2);
}

interface Recorded {
  taskId: string;
  replicate: number;
  pass: boolean;
  terminal: string;
  rounds: number;
}
const report = JSON.parse(fs.readFileSync(reportFile, "utf8")) as {
  experimentId: string;
  recorded: Recorded[];
  skipped: { taskId: string; issues: string[] }[];
};
const manifest = JSON.parse(fs.readFileSync(path.join(results, "result-manifest.json"), "utf8"));

const describe = (pass: boolean, terminal: string, rounds: number) =>
  `${pass ? "pass" : "fail"} (${terminal}, ${rounds} round${rounds === 1 ? "" : "s"})`;
const seconds = (ms: unknown) => (typeof ms === "number" ? `${(ms / 1000).toFixed(1)} s` : "n/a");

const disagreements: string[] = [];
let agree = 0;
let passed = 0;
console.log(`Replay of ${report.experimentId} as ${manifest.experimentId}`);
for (const recorded of report.recorded) {
  const file = path.join(
    results,
    "runs",
    manifest.experimentId,
    `r${recorded.replicate}`,
    recorded.taskId,
    "run-result.json",
  );
  const label = `${recorded.taskId}#${recorded.replicate}`;
  if (!fs.existsSync(file)) {
    disagreements.push(`${label}: no replayed run`);
    console.log(
      `  disagree ${label}: recorded ${describe(recorded.pass, recorded.terminal, recorded.rounds)}, no replayed run`,
    );
    continue;
  }
  const result = JSON.parse(fs.readFileSync(file, "utf8"));
  const pass = result.outcome?.pass === true;
  const terminal = String(result.terminal?.outcome);
  const rounds = Array.isArray(result.rounds) ? result.rounds.length : 0;
  const mismatch = result.replay?.mismatch;
  const same =
    !mismatch &&
    pass === recorded.pass &&
    terminal === recorded.terminal &&
    rounds === recorded.rounds;
  if (pass) passed += 1;
  if (same) agree += 1;
  const detail =
    `recorded ${describe(recorded.pass, recorded.terminal, recorded.rounds)}, ` +
    `replayed ${describe(pass, terminal, rounds)}` +
    (mismatch ? `, divergence ${JSON.stringify(mismatch)}` : "") +
    `, ${result.replay?.replayedCalls ?? 0} call(s) from the recording, wall time ${seconds(result.runtime?.durationMs)}`;
  if (!same) disagreements.push(`${label}: ${detail}`);
  console.log(`  ${same ? "agree   " : "disagree"} ${label}: ${detail}`);
}
for (const skipped of report.skipped) {
  console.log(`  skipped  ${skipped.taskId}: not replayable (${skipped.issues.join("; ")})`);
}
const total = report.recorded.length;
console.log(`Replayed runs: ${total}, passed ${passed}`);
console.log(
  disagreements.length
    ? `REPLAY DISAGREES: ${agree}/${total} runs agree with the recording; disagreements:\n${disagreements.map((d) => `  ${d}`).join("\n")}`
    : `REPLAY AGREES: ${agree}/${total} runs reproduce the recorded outcome`,
);
process.exit(disagreements.length ? 1 : 0);
