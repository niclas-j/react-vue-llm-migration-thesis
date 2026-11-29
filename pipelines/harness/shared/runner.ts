/**
 * Test-/Typecheck-Ausführung im target_scaffold. Die exec-vs-assertion-Trennung (Q3.2/Q3.3) kommt
 * aus dem strukturierten Vitest-JSON-Report: Collection-/Crash-vor-Assertion = exec-Klasse (Retry),
 * exekutierter expect-Mismatch = assertion-Klasse (terminal).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { readJsonFile } from "../../experiment-core/src/fs.js";
import { Framework } from "./bundle.js";
import {
  InfrastructureError,
  classifyInfrastructureFailure,
  infrastructureDiagnostic,
} from "../../experiment-core/src/infrastructure.js";
import {
  classifyTestProcessFailure,
  testExecutionTelemetry,
  type TestExecutionTelemetry,
  type TestProcessFailureKind,
} from "../../experiment-core/src/test-execution.js";

// Schemalose Gelegenheitslesung: die Struktur wird an den Aufrufstellen geprüft.
const readJson = readJsonFile<any>;

const ASSET_EXT =
  /\.(css|scss|sass|less|styl|svg|png|jpe?g|gif|webp|avif|ico|json|md|txt|woff2?|ttf)$/i;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
const FAILURE_MSG_CAP = 2000;

function localExecutable(scaffold: string, name: string): { command: string; prefix: string[] } {
  const executable = path.join(scaffold, "node_modules", ".bin", name);
  return fs.existsSync(executable)
    ? { command: executable, prefix: [] }
    : { command: "npx", prefix: [name] };
}

/**
 * Bereitet die Vitest-Fehlermeldung für die Ablage auf: ANSI-Codes raus (reines Rendering),
 * Stack-Frames ("    at …") raus (Bloat ohne diagnostischen Wert), Rest auf FAILURE_MSG_CAP
 * Zeichen als Sicherheitskappe begrenzt. Erhält damit das Expected/Received-Segment vollständig.
 */
function cleanFailureMessage(messages: string[]): string {
  const cleaned = messages
    .join(" ")
    .replace(ANSI, "")
    .split("\n")
    .filter((line) => !/^\s*at\s/.test(line))
    .join("\n")
    .trimEnd();
  return cleaned.length > FAILURE_MSG_CAP ? cleaned.slice(0, FAILURE_MSG_CAP) + "…" : cleaned;
}

export interface RunResult {
  ok: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
  assertionFailures: string[];
  testCases: Array<{
    file: string;
    title: string;
    status: string;
    /** Bereinigte Fehlermeldung (ohne Stack-Frames), nur bei status "failed". */
    failureMessage?: string;
  }>;
  execError: boolean;
  /** Befund G9: bei reinen Collection-Fehlern steht der Grund NUR im JSON-Report
   *  (testResults[].message), nicht im stderr — hier strukturiert herausgezogen. */
  collectionErrors: string[];
  execErrorKind?: "collection" | TestProcessFailureKind;
  stderr: string;
  telemetry: TestExecutionTelemetry;
}

export function runVitest(scaffold: string, testFiles: string[] = []): RunResult {
  const reportPath = path.join(scaffold, ".vitest-report.json");
  fs.rmSync(reportPath, { force: true });
  const executable = localExecutable(scaffold, "vitest");
  const command = executable.command;
  const args = [
    ...executable.prefix,
    "run",
    ...testFiles,
    "--reporter=json",
    `--outputFile=${reportPath}`,
    "--no-color",
  ];
  const started = Date.now();
  const r = spawnSync(command, args, {
    cwd: scaffold,
    encoding: "utf8",
    env: { ...process.env, CI: "true" },
    timeout: 180_000,
  });
  const durationMs = Date.now() - started;
  const stderr = (r.stderr || "") + (r.stdout || "");
  let report: any = null;
  try {
    if (fs.existsSync(reportPath)) report = readJson(reportPath);
  } catch {
    /* ignore */
  }
  const reportPresent = fs.existsSync(reportPath);
  const reportParsed = report !== null;
  const telemetry = testExecutionTelemetry({
    runner: "vitest",
    command,
    args,
    cwd: scaffold,
    result: r,
    durationMs,
    reportPresent,
    reportParsed,
  });
  const infrastructureKind = classifyInfrastructureFailure({
    spawnErrorCode: telemetry.spawnErrorCode,
    signal: r.signal,
    stderr,
    reportPresent,
    reportParsed,
  });
  if (infrastructureKind) {
    throw new InfrastructureError(
      infrastructureKind,
      infrastructureDiagnostic(infrastructureKind, stderr || String(r.error ?? "")),
    );
  }
  if (!report || typeof report.numTotalTests !== "number") {
    return {
      ok: false,
      numTests: 0,
      numPassed: 0,
      numFailed: 0,
      assertionFailures: [],
      testCases: [],
      execError: true,
      collectionErrors: [],
      execErrorKind: classifyTestProcessFailure({
        spawnErrorCode: telemetry.spawnErrorCode,
        signal: telemetry.signal,
        stderr,
        reportPresent,
        reportParsed,
      }),
      stderr,
      telemetry,
    };
  }
  const assertionFailures: string[] = [];
  const testCases: RunResult["testCases"] = [];
  const collectionErrors: string[] = [];
  let collectionError = false;
  for (const file of report.testResults ?? []) {
    if (file.status === "failed" && (file.assertionResults?.length ?? 0) === 0) {
      collectionError = true;
      if (typeof file.message === "string" && file.message.trim())
        collectionErrors.push(`${file.name ?? "?"}: ${cleanFailureMessage([file.message])}`);
    }
    for (const a of file.assertionResults ?? []) {
      const failureMessage =
        a.status === "failed" ? cleanFailureMessage(a.failureMessages ?? []) : undefined;
      testCases.push({
        file: String(file.name ?? "?"),
        title: String(a.title ?? "?"),
        status: String(a.status ?? "unknown"),
        ...(failureMessage === undefined ? {} : { failureMessage }),
      });
      if (failureMessage !== undefined) assertionFailures.push(`${a.title}: ${failureMessage}`);
    }
  }
  const numTests = report.numTotalTests ?? 0;
  const numFailed = report.numFailedTests ?? 0;
  const numPassed = report.numPassedTests ?? 0;
  const execError = collectionError || numTests === 0;
  return {
    ok: report.success === true && numFailed === 0 && !execError,
    numTests,
    numPassed,
    numFailed,
    assertionFailures,
    testCases,
    execError,
    collectionErrors,
    execErrorKind: execError ? "collection" : undefined,
    stderr,
    telemetry,
  };
}

/**
 * Einzige Typecheck-Implementierung. Asynchron, damit die davon unabhängige Vitest-Collection
 * einer Portierungsrunde gleichzeitig laufen kann; alle Aufrufer sind async.
 */
export function typecheckAsync(
  scaffold: string,
  targetFw: Framework,
): Promise<{ ok: boolean; stderr: string }> {
  const binary = targetFw === "vue" ? "vue-tsc" : "tsc";
  const executable = localExecutable(scaffold, binary);
  return new Promise((resolve, reject) => {
    execFile(
      executable.command,
      [...executable.prefix, "--noEmit"],
      {
        cwd: scaffold,
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderrOutput) => {
        const stderr = (stdout || "") + (stderrOutput || "");
        const processError = error as
          | (NodeJS.ErrnoException & { code?: string | number; signal?: NodeJS.Signals })
          | null;
        // execFile setzt `error.code` bei einem normal gestarteten Prozess mit Exitstatus != 0
        // auf den numerischen Exitstatus. Nur stringförmige Systemcodes wie ENOENT/ETIMEDOUT
        // beschreiben einen Infrastrukturfehler; ein numerischer tsc-Exit bleibt ein erwarteter
        // statischer Portierungsfehler und muss in Budget A reparierbar sein.
        const spawnErrorCode = typeof processError?.code === "string" ? processError.code : null;
        const infrastructureKind = classifyInfrastructureFailure({
          spawnErrorCode,
          signal: processError?.signal ?? null,
          stderr,
          reportPresent: false,
          reportParsed: false,
        });
        if (infrastructureKind) {
          reject(
            new InfrastructureError(
              infrastructureKind,
              infrastructureDiagnostic(infrastructureKind, stderr || String(processError ?? "")),
            ),
          );
          return;
        }
        resolve({ ok: error === null, stderr });
      },
    );
  });
}

/** Q3.4: Closure-Defekt aus der Extraktion (statisch, nicht zur Laufzeit geraten). Protokoll 03:
 *  Closure-Vollständigkeit ist Aufgabe des AST-Extraktors; ein als unauflösbar markiertes Artefakt
 *  wird ausgeschlossen (kein Fabrizier-Retry um den Defekt herum). Assets zählen nicht. */
export function knownClosureDefect(meta: any): string | null {
  // Vite-Query am Specifier (`?react`, `?raw`, `?url`, …) verdeckt sonst die Asset-Endung.
  const unresolved: string[] = (meta.unresolvedImports ?? []).filter(
    (s: string) => !ASSET_EXT.test(s.split("?")[0]),
  );
  return unresolved.length ? unresolved.join(", ") : null;
}
