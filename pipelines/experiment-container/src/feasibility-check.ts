#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  flag,
  hasFlag,
  num,
  requiredFlag,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { verifyDatasetBundle } from "../../experiment-core/src/dataset-bundle.js";
import { loadExperimentConfigFile } from "../../experiment-core/src/experiment-config.js";
import { AsyncSemaphore } from "./async-semaphore.js";
import { compileExperimentPlan } from "./experiment-plan.js";
import { REPO_ROOT } from "./image-build.js";

export const FEASIBILITY_SCHEMA = "framework-feasibility-static-v1";

const HARD_CODES = new Set([
  "TS2307",
  "TS2503",
  "TS2304",
  "TS2552",
  "TS2580",
  "TS2582",
  "TS2591",
  "TS2593",
  "TS7016",
  "TS2688",
]);

const SOURCE_FRAMEWORK_MODULES =
  /^(react|react-dom|react\/.*|react-dom\/.*|vue|@vue\/.*|vue-demi)$/;

export type FeasibilityCause =
  | "quell-framework"
  | "closure-luecke"
  | "baseurl-import"
  | "paket-fehlt"
  | "ambient-global"
  | "js-ohne-typen"
  | "sonstige";

export interface TypecheckDiagnostic {
  file: string;
  line: number;
  column: number;
  code: string;
  message: string;
  editable: boolean;
  blocking: boolean;
  cause: FeasibilityCause | null;
}

export interface TaskFeasibility {
  taskId: string;
  dependencyKey: string;
  status: "ok" | "blockiert" | "stub-fehler" | "deps-fehlen" | "infrastruktur";
  exitCode: number | null;
  causes: FeasibilityCause[];
  blockingFiles: string[];
  diagnostics: TypecheckDiagnostic[];
  runtimeFailures?: RuntimeFailure[];
}

export interface RuntimeFailure {
  file: string;
  testFile?: string;
  message: string;
}

interface TaskManifestView {
  taskId: string;
  workspace: {
    layerPath: string;
    dependencyKey: string;
    initialization?: { sourcePath: string; targetPath: string }[];
  };
  allowedFiles: string[];
  tests: { preScripts?: string[]; files?: string[] };
}

const MODULE_FILE = /\.(?:[cm]?[jt]sx?|vue)$/;
const EXCLUDED_MODULE = /(?:\.d\.[cm]?ts|\.(?:test|spec)\.[cm]?[jt]sx?)$|(?:^|\/)__tests__\//;

export function runtimeProbeTargets(
  files: readonly string[],
  allowedFiles: readonly string[],
  testFiles: readonly string[],
): string[] {
  const excluded = new Set(
    [...allowedFiles, ...testFiles].map((file) => file.replaceAll("\\", "/")),
  );
  return files
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) =>
        file.startsWith("src/") &&
        MODULE_FILE.test(file) &&
        !EXCLUDED_MODULE.test(file) &&
        !excluded.has(file) &&
        !file.includes(".maprobe."),
    )
    .sort();
}

export function probeFileFor(testFile: string): string {
  const match = /^(.*?)(?:\.(?:test|spec))?(\.[cm]?[jt]sx?)$/.exec(testFile);
  if (!match) throw new Error(`Testdatei ohne Skriptendung: ${testFile}`);
  return `${match[1]}.maprobe.test${match[2]}`;
}

export function runtimeProbeSource(
  testFile: string,
  testSource: string,
  targets: readonly string[],
): string {
  const fromDir = path.posix.dirname(testFile);
  const entries = targets.map((file) => {
    const relative = path.posix.relative(fromDir, file);
    return [file, relative.startsWith(".") ? relative : `./${relative}`];
  });
  return (
    `${testSource}\n` +
    `import { test as __maProbeTest } from "vitest";\n` +
    `for (const [__maFile, __maSpecifier] of ${JSON.stringify(entries)}) {\n` +
    `  __maProbeTest(\`ma-probe:\${__maFile}\`, async () => {\n` +
    `    await import(/* @vite-ignore */ __maSpecifier);\n` +
    `  });\n` +
    `}\n`
  );
}

export function parseRuntimeProbeReport(report: unknown): RuntimeFailure[] {
  const results = (report as { testResults?: unknown[] } | null)?.testResults ?? [];
  const failures: RuntimeFailure[] = [];
  for (const suite of results as Array<Record<string, any>>) {
    const testFile = String(suite.name ?? "");
    const assertions = (suite.assertionResults ?? []) as Array<Record<string, any>>;
    const probes = assertions.filter((a) => String(a.title ?? "").startsWith("ma-probe:"));
    if (!probes.length && suite.status === "failed") {
      failures.push({
        file: "(suite)",
        testFile,
        message: String(suite.message ?? "").slice(0, 2000),
      });
    }
    for (const assertion of probes) {
      if (assertion.status === "passed") continue;
      failures.push({
        file: String(assertion.title).slice("ma-probe:".length),
        testFile,
        message: String((assertion.failureMessages ?? []).join("\n")).slice(0, 2000),
      });
    }
  }
  return failures;
}

function listFiles(root: string, relative = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function runVitestProbe(cwd: string, files: string[], logFile: string): Promise<unknown> {
  return new Promise((resolve) => {
    const log = fs.openSync(logFile, "a");
    const reportFile = path.join(cwd, ".runtime-probe.json");
    const child = spawn(
      path.join(cwd, "node_modules", ".bin", "vitest"),
      ["run", ...files, "--reporter=json", `--outputFile=${reportFile}`, "--no-color"],
      { cwd, env: { ...process.env, CI: "true" }, stdio: ["ignore", log, log] },
    );
    const timer = setTimeout(() => child.kill("SIGKILL"), 600_000);
    child.on("close", () => {
      clearTimeout(timer);
      fs.closeSync(log);
      resolve(fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, "utf8")) : null);
    });
  });
}

export function parseTypecheckOutput(
  output: string,
): Omit<TypecheckDiagnostic, "editable" | "blocking" | "cause">[] {
  const diagnostics: Omit<TypecheckDiagnostic, "editable" | "blocking" | "cause">[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line.trim());
    if (!match) continue;
    diagnostics.push({
      file: match[1].replaceAll("\\", "/").replace(/^\.\//, ""),
      line: Number(match[2]),
      column: Number(match[3]),
      code: match[4],
      message: match[5],
    });
  }
  return diagnostics;
}

function missingModule(message: string): string | null {
  return /Cannot find module '([^']+)'/.exec(message)?.[1] ?? null;
}

export function classifyCause(
  code: string,
  message: string,
  workspaceHasPath: (relative: string) => boolean,
): FeasibilityCause {
  if (code === "TS7016") return "js-ohne-typen";
  if (code === "TS2503" && /namespace '(React|JSX|Vue)'/.test(message)) return "quell-framework";
  if (["TS2304", "TS2552", "TS2580", "TS2582", "TS2591", "TS2593", "TS2688"].includes(code)) {
    return /name '(React|JSX)'/.test(message) ? "quell-framework" : "ambient-global";
  }
  const specifier = code === "TS2307" ? missingModule(message) : null;
  if (specifier) {
    if (SOURCE_FRAMEWORK_MODULES.test(specifier)) return "quell-framework";
    if (specifier.startsWith(".")) return "closure-luecke";
    if (/^[@~]\//.test(specifier)) return "closure-luecke";
    const head = specifier.split("/")[0];
    if (!head.startsWith("@") && workspaceHasPath(path.posix.join("src", head))) {
      return "baseurl-import";
    }
    return "paket-fehlt";
  }
  return "sonstige";
}

export function assessDiagnostics(
  raw: ReturnType<typeof parseTypecheckOutput>,
  allowedFiles: readonly string[],
  workspaceHasPath: (relative: string) => boolean,
): TypecheckDiagnostic[] {
  const allowed = new Set(allowedFiles.map((file) => file.replaceAll("\\", "/")));
  return raw.map((diagnostic) => {
    const editable = allowed.has(diagnostic.file);
    const blocking = !editable && HARD_CODES.has(diagnostic.code);
    return {
      ...diagnostic,
      editable,
      blocking,
      cause: blocking ? classifyCause(diagnostic.code, diagnostic.message, workspaceHasPath) : null,
    };
  });
}

export function summarizeTask(
  taskId: string,
  dependencyKey: string,
  exitCode: number | null,
  diagnostics: TypecheckDiagnostic[],
): TaskFeasibility {
  const blocking = diagnostics.filter((diagnostic) => diagnostic.blocking);
  const causes = [...new Set(blocking.map((diagnostic) => diagnostic.cause!))].sort();
  const status =
    exitCode === 0
      ? "ok"
      : blocking.length
        ? "blockiert"
        : diagnostics.length
          ? "stub-fehler"
          : "infrastruktur";
  return {
    taskId,
    dependencyKey,
    status,
    exitCode,
    causes,
    blockingFiles: [...new Set(blocking.map((diagnostic) => diagnostic.file))].sort(),
    diagnostics,
  };
}

function runScript(cwd: string, script: string, logFile: string): Promise<number | null> {
  return new Promise((resolve) => {
    const log = fs.openSync(logFile, "a");
    const child = spawn("npm", ["run", "--silent", script], {
      cwd,
      env: { ...process.env, CI: "true", NPM_CONFIG_OFFLINE: "true" },
      stdio: ["ignore", log, log],
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 600_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      fs.closeSync(log);
      resolve(code);
    });
  });
}

async function checkTask(options: {
  bundleRoot: string;
  dependencyRoot: string;
  scratchRoot: string;
  logRoot: string;
  taskFile: string;
  runtime: boolean;
}): Promise<TaskFeasibility> {
  const task = JSON.parse(fs.readFileSync(options.taskFile, "utf8")) as TaskManifestView;
  const dependencyKey = task.workspace.dependencyKey;
  const nodeModules = path.join(options.dependencyRoot, dependencyKey, "tree", "node_modules");
  if (!fs.existsSync(nodeModules)) {
    return { ...summarizeTask(task.taskId, dependencyKey, null, []), status: "deps-fehlen" };
  }
  const workspace = path.join(options.scratchRoot, task.taskId);
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.cpSync(path.join(options.bundleRoot, task.workspace.layerPath), workspace, {
    recursive: true,
  });
  for (const entry of task.workspace.initialization ?? []) {
    const destination = path.join(workspace, entry.targetPath);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(options.bundleRoot, entry.sourcePath), destination);
  }
  fs.symlinkSync(nodeModules, path.join(workspace, "node_modules"));
  const logFile = path.join(options.logRoot, `${task.taskId}.log`);
  fs.rmSync(logFile, { force: true });
  const scripts = task.tests.preScripts?.length ? task.tests.preScripts : ["typecheck"];
  let exitCode: number | null = 0;
  for (const script of scripts) {
    exitCode = await runScript(workspace, script, logFile);
    if (exitCode !== 0) break;
  }
  const raw = parseTypecheckOutput(fs.readFileSync(logFile, "utf8"));
  const diagnostics = assessDiagnostics(raw, task.allowedFiles, (relative) =>
    fs.existsSync(path.join(workspace, relative)),
  );
  let runtimeFailures: RuntimeFailure[] | undefined;
  if (options.runtime) {
    const targets = runtimeProbeTargets(
      listFiles(workspace),
      task.allowedFiles,
      task.tests.files ?? [],
    );
    runtimeFailures = [];
    const testFiles = task.tests.files ?? [];
    if (targets.length && testFiles.length) {
      const probes = testFiles.map((testFile) => {
        const probe = probeFileFor(testFile);
        const source = fs.readFileSync(path.join(workspace, testFile), "utf8");
        fs.writeFileSync(
          path.join(workspace, probe),
          runtimeProbeSource(testFile, source, targets),
        );
        return probe;
      });
      const report = await runVitestProbe(
        workspace,
        probes,
        path.join(options.logRoot, `${task.taskId}.runtime.log`),
      );
      runtimeFailures = report
        ? parseRuntimeProbeReport(report)
        : [{ file: "(probe)", message: "kein Vitest-Bericht" }];
    }
  }
  fs.rmSync(workspace, { recursive: true, force: true });
  return {
    ...summarizeTask(task.taskId, dependencyKey, exitCode, diagnostics),
    ...(runtimeFailures ? { runtimeFailures } : {}),
  };
}

function compileBundle(configPath: string, datasetRoot: string, bundleRoot: string): void {
  const experiment = loadExperimentConfigFile(path.resolve(configPath));
  const manifest = verifyDatasetBundle(path.resolve(datasetRoot));
  const gitSha = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).stdout.trim();
  compileExperimentPlan({
    dataset: { root: path.resolve(datasetRoot), manifest },
    experiment,
    harness: { gitSha, dirty: true },
    modelParameterCatalogPath: path.join(REPO_ROOT, "pipelines", "config", "model-parameters.json"),
    bundleRoot,
    createdAt: "1970-01-01T00:00:00.000Z",
  });
}

export async function runFeasibilityCheck(options: {
  outRoot: string;
  dependencyRoot: string;
  bundleRoot?: string;
  configPath?: string;
  datasetRoot?: string;
  concurrency: number;
  taskFilter?: ReadonlySet<string>;
  runtime?: boolean;
}): Promise<TaskFeasibility[]> {
  const outRoot = path.resolve(options.outRoot);
  if (fs.existsSync(path.join(outRoot, "report.json"))) {
    throw new Error(`Ergebnisverzeichnis ist nicht neu: ${outRoot}`);
  }
  fs.mkdirSync(outRoot, { recursive: true });
  let bundleRoot = options.bundleRoot ? path.resolve(options.bundleRoot) : "";
  if (!bundleRoot) {
    if (!options.configPath || !options.datasetRoot) {
      throw new Error("--bundle oder --config zusammen mit --dataset ist Pflicht");
    }
    bundleRoot = path.join(outRoot, "bundle");
    compileBundle(options.configPath, options.datasetRoot, bundleRoot);
  }
  const logRoot = path.join(outRoot, "logs");
  const scratchRoot = path.join(outRoot, "workspaces");
  fs.mkdirSync(logRoot, { recursive: true });
  fs.mkdirSync(scratchRoot, { recursive: true });
  const taskIds = fs
    .readdirSync(path.join(bundleRoot, "tasks"))
    .filter((taskId) => !options.taskFilter || options.taskFilter.has(taskId))
    .sort();
  const semaphore = new AsyncSemaphore(options.concurrency);
  const results = await Promise.all(
    taskIds.map((taskId) =>
      semaphore.run(() =>
        checkTask({
          bundleRoot,
          dependencyRoot: path.resolve(options.dependencyRoot),
          scratchRoot,
          logRoot,
          taskFile: path.join(bundleRoot, "tasks", taskId, "task.json"),
          runtime: options.runtime ?? false,
        }),
      ),
    ),
  );
  fs.rmSync(scratchRoot, { recursive: true, force: true });
  writeJsonAtomic(path.join(outRoot, "report.json"), {
    schemaVersion: FEASIBILITY_SCHEMA,
    bundleRoot,
    tasks: results,
  });
  fs.writeFileSync(
    path.join(outRoot, "summary.tsv"),
    results
      .map((result) =>
        [
          result.taskId,
          result.status,
          result.causes.join(","),
          result.blockingFiles.join(","),
          result.runtimeFailures ? String(result.runtimeFailures.length) : "",
        ].join("\t"),
      )
      .join("\n") + "\n",
  );
  return results;
}

async function main(): Promise<void> {
  const subset = flag("tasks");
  const results = await runFeasibilityCheck({
    outRoot: requiredFlag("out"),
    dependencyRoot: requiredFlag("deps"),
    bundleRoot: flag("bundle"),
    configPath: flag("config"),
    datasetRoot: flag("dataset"),
    concurrency: num("concurrency") ?? 4,
    taskFilter: subset ? new Set(subset.split(",")) : undefined,
    runtime: hasFlag("runtime"),
  });
  const counts = new Map<string, number>();
  for (const result of results) counts.set(result.status, (counts.get(result.status) ?? 0) + 1);
  for (const [status, count] of [...counts].sort()) console.log(`${status}\t${count}`);
  const runtimeFailed = results.filter((result) => result.runtimeFailures?.length);
  if (hasFlag("runtime")) console.log(`laufzeit-fehler\t${runtimeFailed.length}`);
  if (hasFlag("strict") && results.some((result) => result.status === "blockiert")) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
