import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "cli.ts");
const temporaryRoots: string[] = [];

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function run(root: string, ...arguments_: string[]): string {
  const {
    RESULTS_DB: _resultsDb,
    RESULT_ARTIFACTS_ROOT: _artifactRoot,
    RESULT_OUTBOX_ROOT: _outboxRoot,
    ...environment
  } = process.env;
  return execFileSync("bun", [cli, ...arguments_], {
    encoding: "utf8",
    env: { ...environment, MA_DATA_ROOT: root },
    maxBuffer: 16 * 1024 * 1024,
  });
}

function query(database: string, statement: string): Array<Record<string, unknown>> {
  const output = execFileSync("sqlite3", ["-readonly", "-json", database, statement], {
    encoding: "utf8",
  });
  return output.trim() ? JSON.parse(output) : [];
}

function execute(database: string, statement: string): void {
  execFileSync("sqlite3", [database, statement]);
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("Automatische Fehlerklassifikation", () => {
  test("klassifiziert beim Ingest idempotent und stellt Grafana-Views bereit", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "result-store-fault-integration-"));
    temporaryRoots.push(root);
    const resultFile = path.join(root, "runs", "dashboard-test", "task-1", "run-result.json");
    writeJson(resultFile, {
      schemaVersion: "version-run-result-v5",
      experiment: {
        id: "dashboard-test",
        title: "Dashboard-Test",
      },
      repo: "example/repository",
      symbol: {
        id: "S2:src/Example.vue#Example",
        stufe: "S2",
      },
      framework: "vue",
      versions: { from: "2", to: "3" },
      config: { model: "deepseek-v4-flash" },
      runtime: {
        startedAt: "2026-07-28T10:00:00.000Z",
        finishedAt: "2026-07-28T10:00:05.000Z",
      },
      eligibility: { eligible: true },
      triage: "assertion-fail",
      terminal: { outcome: "fail" },
      outcome: { pass: false, numPassed: 2, numFailed: 1 },
      failure: {
        reason: "assertion-fail",
        detail: "should render: expected true, received false",
      },
      budgetB: {
        rounds: [{ round: 1, klasse: "assertion", pass: false }],
      },
    });

    const first = run(root, "ingest-run", `--file=${resultFile}`);
    expect(first).toContain("Fehlerklassifikation: 1 neu");
    expect(
      fs.existsSync(path.join(path.dirname(resultFile), "diagnostics", "fault-classifications")),
    ).toBe(true);

    const database = path.join(root, "db", "results.sqlite");
    expect(
      query(
        database,
        `SELECT kind, COUNT(*) AS count
         FROM annotations GROUP BY kind ORDER BY kind`,
      ),
    ).toEqual([
      {
        kind: "fault-classification/fault-classification-v3",
        count: 1,
      },
      {
        kind: "fault-diagnosis-request/fault-diagnosis-request-v3",
        count: 1,
      },
    ]);
    expect(
      query(
        database,
        `SELECT classified, validity_code, outcome_code, fault_count,
                observation_count, explained_observation_count,
                unresolved_observation_count, observation_coverage,
                llm_root_cause_status
         FROM fault_run_analysis`,
      ),
    ).toEqual([
      {
        classified: 1,
        validity_code: "EVALUATION_VALID",
        outcome_code: "OUTCOME_ASSERTION_FAILURE",
        fault_count: 0,
        observation_count: 1,
        explained_observation_count: 0,
        unresolved_observation_count: 1,
        observation_coverage: 0,
        llm_root_cause_status: "AVAILABLE",
      },
    ]);
    expect(query(database, "SELECT tag FROM fault_run_tags ORDER BY tag")).toEqual([
      { tag: "EXPECTED_ACTUAL" },
    ]);
    expect(
      query(
        database,
        `SELECT total_runs, classified_runs, valid_runs, failed_valid_runs,
                runs_with_faults, runs_without_faults,
                observations, explained_observations, unresolved_observations
         FROM experiment_result_summary
         WHERE experiment_id='dashboard-test'`,
      ),
    ).toEqual([
      {
        total_runs: 1,
        classified_runs: 1,
        valid_runs: 1,
        failed_valid_runs: 1,
        runs_with_faults: 0,
        runs_without_faults: 1,
        observations: 1,
        explained_observations: 0,
        unresolved_observations: 1,
      },
    ]);

    execute(database, "DELETE FROM annotations");
    const backfill = run(root, "categorize-runs", "--experiment=dashboard-test");
    expect(backfill).toContain("1 Klassifikationen und 1 Diagnoseaufträge neu gespeichert");
    expect(query(database, "SELECT COUNT(*) AS count FROM annotations")).toEqual([{ count: 2 }]);

    const second = run(root, "ingest-run", `--file=${resultFile}`);
    expect(second).toContain("Fehlerklassifikation: 0 neu, 1 wiederverwendet");
    expect(query(database, "SELECT COUNT(*) AS count FROM annotations")).toEqual([{ count: 2 }]);
  });
});
