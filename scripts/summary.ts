// Prints the summary of a run.sh run. Runs under Bun.
//   bun scripts/summary.ts --db=<results.sqlite> --results=<result bundle dir>
//   bun scripts/summary.ts --gold-check=<gold-check output dir>
//   bun scripts/summary.ts --baseline=<re-exec results dir>
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const pct = (part: number, whole: number) =>
  whole ? `${((100 * part) / whole).toFixed(1)}%` : "n/a";

// Version tasks record the exact ranges (`vue@^2.6.11->vue@^3.5.17`); the summary groups them by
// package and major version (`vue@2->vue@3`), as the gold check does.
function directionLabel(direction: string): string {
  const sides = direction.split("->");
  if (sides.length !== 2 || !sides.every((side) => side.includes("@"))) return direction;
  return sides
    .map((side) => {
      const at = side.lastIndexOf("@");
      const major = side.slice(at + 1).match(/\d+/)?.[0] ?? side.slice(at + 1);
      return `${side.slice(0, at)}@${major}`;
    })
    .join("->");
}

function storeSummary(db: string, results: string): void {
  const manifest = readJson(path.join(results, "result-manifest.json"));
  const experimentId: string = manifest.experimentId;
  const sqlite = new Database(db, { readonly: true });
  const rows = sqlite
    .query(
      `SELECT direction,
              COUNT(*) AS runs,
              SUM(CASE WHEN outcome_pass = 1 THEN 1 ELSE 0 END) AS passed,
              SUM(CASE WHEN terminal_outcome = 'not-evaluable' THEN 1 ELSE 0 END) AS not_evaluable
         FROM runs
        WHERE experiment_id = ? AND superseded_by_run_id IS NULL
        GROUP BY direction ORDER BY direction`,
    )
    .all(experimentId) as {
    direction: string;
    runs: number;
    passed: number;
    not_evaluable: number;
  }[];
  sqlite.close();
  const byDirection = new Map<string, { runs: number; passed: number; notEvaluable: number }>();
  for (const row of rows) {
    const key = directionLabel(row.direction);
    const entry = byDirection.get(key) ?? { runs: 0, passed: 0, notEvaluable: 0 };
    entry.runs += row.runs;
    entry.passed += row.passed;
    entry.notEvaluable += row.not_evaluable;
    byDirection.set(key, entry);
  }
  const line = (label: string, runs: number, passed: number, notEvaluable: number) =>
    `  ${label.padEnd(18)} runs ${String(runs).padStart(4)}  pass ${String(passed).padStart(4)}` +
    `  rate ${pct(passed, runs).padStart(6)} of all, ${pct(passed, runs - notEvaluable).padStart(6)}` +
    ` of evaluable  not evaluable ${notEvaluable}`;
  const total = rows.reduce(
    (sum, row) => ({
      runs: sum.runs + row.runs,
      passed: sum.passed + row.passed,
      notEvaluable: sum.notEvaluable + row.not_evaluable,
    }),
    { runs: 0, passed: 0, notEvaluable: 0 },
  );
  console.log(
    `Experiment ${experimentId} (dataset ${manifest.datasetId}, status ${manifest.status})`,
  );
  console.log(line("overall", total.runs, total.passed, total.notEvaluable));
  for (const [direction, entry] of [...byDirection].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(line(direction, entry.runs, entry.passed, entry.notEvaluable));
  }
  console.log(`  store: ${db}`);
}

function goldCheckSummary(dir: string): void {
  const results = readJson(path.join(dir, "gold-check.json"));
  const summary = results.summary;
  console.log(
    `Gold check of ${results.datasetId}: ${summary.usable}/${summary.tasks} tasks usable ` +
      `(gold runs green and stable, baseline red, typecheck clean), ${summary.errors} with errors`,
  );
  for (const [direction, entry] of Object.entries(summary.byDirection) as [string, any][]) {
    console.log(`  ${direction.padEnd(16)} usable ${entry.usable}/${entry.tasks}`);
  }
  console.log(`  verdicts: ${JSON.stringify(summary.verdicts)}`);
  console.log(`  baseline: ${JSON.stringify(summary.baselineVerdicts)}`);
  console.log(`  typecheck: ${JSON.stringify(summary.typecheckVerdicts)}`);
  for (const task of results.tasks) {
    console.log(
      `  ${task.usable ? "usable  " : "excluded"} ${task.taskId} ${task.reason ?? ""}`.trimEnd(),
    );
  }
}

function baselineSummary(dir: string): void {
  const results = readJson(path.join(dir, "re-exec-results.json"));
  const counts = { red: 0, green: 0, staticFailure: 0, notEvaluable: 0 };
  const lines: string[] = [];
  for (const job of results.jobs) {
    const og = job.suites.og;
    let verdict: keyof typeof counts;
    if (job.staticFailure) verdict = "staticFailure";
    else if (!og?.evaluable) verdict = "notEvaluable";
    else verdict = og.pass ? "green" : "red";
    counts[verdict] += 1;
    const detail = job.staticFailure
      ? `static check ${job.staticFailure.script} failed`
      : og
        ? `${og.numPassed}/${og.numTests} tests passed${og.errorKind ? `, ${og.errorKind}` : ""}`
        : "";
    lines.push(`  ${verdict.padEnd(13)} ${job.taskId} ${detail}`);
  }
  const total = results.jobs.length + results.errors.length;
  console.log(
    `Scaffold baseline of ${results.datasetId}: ${total} tasks, ${counts.red} red, ` +
      `${counts.staticFailure} failing the static checks, ${counts.green} green, ` +
      `${counts.notEvaluable} not evaluable, ${results.errors.length} errors`,
  );
  console.log(
    "  Expected: every task red or failing the static checks on the untouched scaffold; a green task has tests that do not need the migration.",
  );
  for (const line of lines) console.log(line);
  for (const error of results.errors)
    console.log(`  error         run ${error.runId}: ${error.error}`);
}

const db = option("db");
const results = option("results");
const goldCheck = option("gold-check");
const baseline = option("baseline");
if (db && results) storeSummary(db, results);
else if (goldCheck) goldCheckSummary(goldCheck);
else if (baseline) baselineSummary(baseline);
else {
  console.error(
    "usage: summary.ts --db=<sqlite> --results=<dir> | --gold-check=<dir> | --baseline=<dir>",
  );
  process.exit(2);
}
