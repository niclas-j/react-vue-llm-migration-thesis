// Builds the result store from the shipped result bundles and summarises it as the thesis does.
// Runs under Bun; called by results.sh, which documents the commands.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const resultsDir = path.join(root, "results");
const storeCli = path.join(root, "pipelines", "result-store");

interface IndexEntry {
  experimentId: string;
  name: string;
  kind: string;
  group: string;
  groups: string[];
  datasetId: string;
  parts: string[];
  sha256: string;
}
interface Replacement {
  original: string;
  ersatz: string;
  tasks: string[];
}
interface ExcludedTasks {
  defects: { id: string; datasets: string[] | null; tasks: string[] }[];
  exceptions: { task: string; datasets: string[] }[];
}
interface Row {
  artifact_id: string;
  outcome_pass: number | null;
  terminal_outcome: string;
  dataset_id: string | null;
}

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, "utf8")) as T;
const fail = (message: string): never => {
  console.error(`error: ${message}`);
  process.exit(1);
};

function options(args: string[]) {
  const flags = new Map<string, string>();
  const selectors: string[] = [];
  for (const arg of args) {
    const match = arg.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (match) flags.set(match[1]!, match[2] ?? "true");
    else selectors.push(arg);
  }
  return { flags, selectors };
}

function loadIndex(): IndexEntry[] {
  const file = path.join(resultsDir, "index.json");
  if (!fs.existsSync(file)) fail(`missing ${file}; this checkout ships no result bundles`);
  return readJson<{ experiments: IndexEntry[] }>(file).experiments;
}

/** The experiments the selectors name, each with the group it was selected through. */
function selectWithGroups(
  index: IndexEntry[],
  selectors: string[],
): { entry: IndexEntry; group: string }[] {
  if (!selectors.length) return index.map((entry) => ({ entry, group: entry.group }));
  return selectors.flatMap((selector) =>
    select(index, [selector]).map((entry) => ({
      entry,
      group: entry.groups.includes(selector) ? selector : "",
    })),
  );
}

function select(index: IndexEntry[], selectors: string[]): IndexEntry[] {
  if (!selectors.length) return index;
  return selectors.flatMap((selector) => {
    const hits = index.filter(
      (entry) =>
        entry.experimentId === selector ||
        entry.name === selector ||
        entry.groups.includes(selector),
    );
    if (!hits.length)
      fail(`no experiment, experiment id or group ${selector} in results/index.json`);
    return hits;
  });
}

const configPath = (entry: IndexEntry) =>
  path.join(root, "configs", entry.group, entry.name, "experiment.json");

function run(command: string, args: string[], env: NodeJS.ProcessEnv = {}, cwd = root): void {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} exited with ${result.status}`);
}

/** Checks the archive of one experiment and unpacks it to `<target>/<experiment id>`. */
export function unpack(entry: IndexEntry, target: string): string {
  const dir = path.join(target, entry.experimentId);
  const marker = path.join(target, `.${entry.experimentId}.unpacked`);
  if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === entry.sha256) return dir;
  const hash = createHash("sha256");
  for (const part of entry.parts) hash.update(fs.readFileSync(path.join(resultsDir, part)));
  const actual = hash.digest("hex");
  if (actual !== entry.sha256)
    fail(`archive checksum mismatch for ${entry.experimentId}: ${actual}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(marker, { force: true });
  fs.mkdirSync(target, { recursive: true });
  const parts = entry.parts.map((part) => JSON.stringify(path.join(resultsDir, part))).join(" ");
  run("bash", [
    "-o",
    "pipefail",
    "-c",
    `cat ${parts} | zstd -d -q -c | tar -x -C ${JSON.stringify(target)}`,
  ]);
  fs.writeFileSync(marker, `${entry.sha256}\n`);
  return dir;
}

function ingested(db: string, experimentId: string): boolean {
  if (!fs.existsSync(db)) return false;
  const sqlite = new Database(db, { readonly: true });
  try {
    const row = sqlite
      .query("SELECT COUNT(*) AS n FROM runs WHERE experiment_id = ?")
      .get(experimentId) as { n: number };
    return row.n > 0;
  } catch {
    return false;
  } finally {
    sqlite.close();
  }
}

function buildDb(args: string[]): void {
  const { flags, selectors } = options(args);
  const db = path.resolve(flags.get("out") ?? path.join(root, ".cache", "results.sqlite"));
  const keepArtifacts = flags.has("keep-artifacts");
  const keepUnpacked = flags.has("keep-unpacked");
  const store = `${db.replace(/\.sqlite$/, "")}-store`;
  const unpackRoot = path.join(root, ".cache", "results");
  const entries = select(loadIndex(), selectors);
  const env = (scratch: string) => ({
    MA_DATA_ROOT: store,
    RESULTS_DB: db,
    ...(keepArtifacts
      ? {}
      : {
          RESULT_ARTIFACTS_ROOT: path.join(scratch, "artifacts"),
          RESULT_OUTBOX_ROOT: path.join(scratch, "outbox"),
        }),
  });
  fs.mkdirSync(path.dirname(db), { recursive: true });
  run("bun", ["src/cli.ts", "init"], env(path.join(store, "scratch")), storeCli);
  let done = 0;
  for (const entry of entries) {
    done += 1;
    const label = `[${done}/${entries.length}] ${entry.experimentId}`;
    if (ingested(db, entry.experimentId)) {
      console.log(`${label}: already in the store`);
      continue;
    }
    console.log(`${label}: unpacking and ingesting`);
    const dir = unpack(entry, unpackRoot);
    const scratch = path.join(store, "scratch", entry.experimentId);
    run(
      "bun",
      ["src/cli.ts", "ingest-bundle", `--root=${dir}`, `--expect-config=${configPath(entry)}`],
      env(scratch),
      storeCli,
    );
    if (!keepArtifacts) fs.rmSync(scratch, { recursive: true, force: true });
    if (!keepUnpacked) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(path.join(unpackRoot, `.${entry.experimentId}.unpacked`), { force: true });
    }
  }
  console.log(`store: ${db}`);
}

function likeRegex(pattern: string): RegExp {
  const body = pattern
    .split("")
    .map((c) => (c === "%" ? ".*" : c === "_" ? "." : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`, "is");
}

/** The defect that drops a run of `task` on `datasetId` from the denominators, or null. */
function excludedBy(
  excluded: ExcludedTasks,
  task: string,
  datasetId: string | null,
): string | null {
  const defect = excluded.defects.find((d) => d.tasks.includes(task));
  if (!defect) return null;
  if (datasetId === null) return defect.datasets === null ? defect.id : null;
  if (defect.datasets && !defect.datasets.some((p) => likeRegex(p).test(datasetId))) return null;
  const exception = excluded.exceptions.find((e) => e.task === task);
  if (exception && exception.datasets.some((p) => likeRegex(p).test(datasetId))) return null;
  return defect.id;
}

function summary(args: string[]): void {
  const { flags, selectors } = options(args);
  const db = path.resolve(flags.get("db") ?? path.join(root, ".cache", "results.sqlite"));
  if (!fs.existsSync(db)) fail(`no result store at ${db}; run ./results.sh build-db first`);
  const index = loadIndex();
  const byName = new Map(index.map((entry) => [entry.name, entry]));
  const replacements = readJson<{ entries: Replacement[] }>(
    path.join(root, "configs", "replacements.json"),
  ).entries;
  const excluded = readJson<ExcludedTasks>(path.join(resultsDir, "excluded-tasks.json"));
  const sqlite = new Database(db, { readonly: true });
  const query = sqlite.query(
    `SELECT artifact_id, outcome_pass, terminal_outcome, dataset_id FROM runs
      WHERE experiment_id = ? AND superseded_by_run_id IS NULL ORDER BY rowid`,
  );
  const missing = new Set<string>();

  // Active run per task of one experiment, with its replacement runs applied (chains included).
  const active = (name: string, trail: string[] = []): Map<string, Row> => {
    if (trail.includes(name)) fail(`replacement cycle: ${[...trail, name].join(" -> ")}`);
    const entry = byName.get(name);
    const runs = new Map<string, Row>();
    if (!entry) return runs;
    const rows = query.all(entry.experimentId) as Row[];
    if (!rows.length) missing.add(entry.experimentId);
    for (const row of rows) if (!runs.has(row.artifact_id)) runs.set(row.artifact_id, row);
    for (const replacement of replacements.filter((r) => r.original === name)) {
      const ersatz = active(replacement.ersatz, [...trail, name]);
      for (const task of replacement.tasks) {
        const row = ersatz.get(task);
        if (row) runs.set(task, row);
      }
    }
    return runs;
  };

  const pct = (part: number, whole: number) =>
    whole ? `${((100 * part) / whole).toFixed(1)}%` : "n/a";
  const selected = selectWithGroups(index, selectors);
  let group = "";
  console.log(
    "Per experiment: tasks with an active run after replacements and exclusions (kept), passed,",
  );
  console.log("not evaluable (counted as failed), pass rate = passed / kept, excluded runs.");
  for (const { entry, group: shownGroup } of selected) {
    if (shownGroup && shownGroup !== group) {
      group = shownGroup;
      console.log(`\n== ${group}`);
    }
    const runs = active(entry.name);
    let kept = 0;
    let passed = 0;
    let notEvaluable = 0;
    let dropped = 0;
    for (const [task, row] of runs) {
      if (excludedBy(excluded, task, row.dataset_id)) {
        dropped += 1;
        continue;
      }
      kept += 1;
      if (row.outcome_pass === 1) passed += 1;
      if (row.terminal_outcome === "not-evaluable") notEvaluable += 1;
    }
    const replaced = replacements
      .filter((r) => r.original === entry.name)
      .reduce((n, r) => n + r.tasks.length, 0);
    console.log(
      `${entry.experimentId.padEnd(64)} kept ${String(kept).padStart(4)}  pass ${String(passed).padStart(4)}` +
        `  rate ${pct(passed, kept).padStart(6)}  not evaluable ${String(notEvaluable).padStart(3)}` +
        `  excluded ${String(dropped).padStart(3)}  replaced ${String(replaced).padStart(3)}` +
        (entry.kind === "replacement" ? "  (replacement run)" : ""),
    );
  }
  sqlite.close();
  if (missing.size) {
    console.log(
      `\nnot in the store (run ./results.sh build-db first): ${[...missing].sort().join(", ")}`,
    );
  }
}

const [command, ...rest] = process.argv.slice(2);
if (command === "build-db") buildDb(rest);
else if (command === "summary") summary(rest);
else if (command === "unpack") {
  const { flags, selectors } = options(rest);
  const target = path.resolve(flags.get("to") ?? path.join(root, ".cache", "results"));
  for (const entry of select(loadIndex(), selectors)) console.log(unpack(entry, target));
} else {
  console.error("usage: results.ts build-db|summary|unpack [options] [selectors]");
  process.exit(2);
}
