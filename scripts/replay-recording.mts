// Builds the recording a model-free replay answers every model call from: the conversation and
// round classes of each run of an unpacked result bundle, in the schema of the harness replay.
// Usage: tsx replay-recording.mts --bundle=<unpacked result bundle> --name=<experiment name>
//          --out=<recording file> [--tasks=a,b,c]
// Prints a JSON report: the recorded tasks with their recorded outcome, and the tasks skipped
// with the reasons their recording is incomplete.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  REPLAY_BUNDLE_SCHEMA,
  replayabilityIssues,
  replayRunFrom,
  serializeReplayBundle,
  type ReplayRun,
} from "../pipelines/experiment-core/src/run-continuation-replay.js";

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const bundle = option("bundle");
const name = option("name");
const out = option("out");
if (!bundle || !name || !out) {
  process.stderr.write(
    "usage: replay-recording.mts --bundle=<dir> --name=<experiment name> --out=<file> [--tasks=a,b]\n",
  );
  process.exit(2);
}
const wanted = option("tasks")?.split(",").filter(Boolean);
const manifest = JSON.parse(fs.readFileSync(path.join(bundle, "result-manifest.json"), "utf8"));
const runsRoot = path.join(bundle, "runs", manifest.experimentId);

interface Expected {
  taskId: string;
  replicate: number;
  pass: boolean;
  terminal: string;
  rounds: number;
}

const recorded: ReplayRun[] = [];
const expected: Expected[] = [];
const skipped: { taskId: string; replicate: number; issues: string[] }[] = [];
const seen = new Set<string>();
for (const replicateDir of fs.readdirSync(runsRoot).sort()) {
  const replicate = Number(replicateDir.replace(/^r/, ""));
  for (const taskId of fs.readdirSync(path.join(runsRoot, replicateDir)).sort()) {
    if (wanted && !wanted.includes(taskId)) continue;
    const runDir = path.join(runsRoot, replicateDir, taskId);
    const resultFile = path.join(runDir, "run-result.json");
    if (!fs.existsSync(resultFile)) continue;
    seen.add(taskId);
    const bytes = fs.readFileSync(resultFile);
    const result = JSON.parse(bytes.toString("utf8"));
    const transcriptFile = path.join(runDir, "artifacts", "conversation-transcript.json");
    const transcript = fs.existsSync(transcriptFile)
      ? JSON.parse(fs.readFileSync(transcriptFile, "utf8"))
      : null;
    const issues = replayabilityIssues(result, transcript, { rescore: true });
    if (issues.length) {
      skipped.push({ taskId, replicate, issues });
      continue;
    }
    const recordSha256 = createHash("sha256").update(bytes).digest("hex");
    recorded.push(replayRunFrom(result, transcript, recordSha256, { rescore: true }));
    expected.push({
      taskId,
      replicate,
      pass: result.outcome?.pass === true,
      terminal: String(result.terminal?.outcome),
      rounds: Array.isArray(result.rounds) ? result.rounds.length : 0,
    });
  }
}
const missing = (wanted ?? []).filter((taskId) => !seen.has(taskId));

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(
  out,
  serializeReplayBundle({
    schemaVersion: REPLAY_BUNDLE_SCHEMA,
    sourceExperiment: name,
    runs: recorded,
  }),
);
process.stdout.write(
  JSON.stringify({ experimentId: manifest.experimentId, recorded: expected, skipped, missing }) +
    "\n",
);
