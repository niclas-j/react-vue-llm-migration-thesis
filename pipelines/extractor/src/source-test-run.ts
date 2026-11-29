/**
 * Gezielter Lauf einzelner Testdateien im Quell-Repository mit strukturiertem Ergebnis je Test.
 * Aufruf, Arbeitsverzeichnis und Umgebung folgen dem Coverage-Lauf (coverage-verify.ts), damit ein
 * Kandidatentest unter denselben Bedingungen läuft wie die qualifizierte Quell-Suite.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  GROUP_TIMEOUT_EXIT,
  browserProjectExclusions,
  installRoot,
  isUnitTestScript,
  localBin,
  outputTail,
  pmCommand,
  repoRuntimeEnv,
  testRunLocation,
  withGroupTimeout,
  type Runner,
} from "./pm.js";
import { isTestScriptName, scriptEnvironment } from "./test-setup-transfer.js";

export interface SourceTestRun {
  ok: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
  execError: boolean;
  execErrorKind: string | null;
  stderrTail: string | null;
  failedTitles: string[];
  exitCode: number | null;
  durationMs: number;
  /** Aus dem Testskript des Repositories übernommene Runner-Flags. */
  scriptFlags: string[];
  /** Aufruf des Runners, wie ihn das Testskript vorgibt (`jest`, `react-scripts test`, …). */
  launcher?: string;
  /** Aus dem Testskript übernommene Umgebungsvariablen als `NAME=wert`. */
  scriptEnv?: string[];
  /** Vitest-Projekte im Browser-Mode, die der Lauf ausschließt. */
  excludedProjects?: string[];
  /** Vitest-Projekte im Browser-Mode, die auf Anforderung des Aufrufers mitlaufen. */
  browserProjects?: string[];
  /** Runner-Ausgabe, wenn er ohne Ausführungsfehler keinen Test ausgeführt und rot geendet hat. */
  noTestsTail?: string | null;
}

interface RunnerAssertion {
  status?: string;
  title?: string;
}

interface RunnerFileResult {
  status?: string;
  message?: string;
  assertionResults?: RunnerAssertion[];
}

/** Gemeinsame Teilmenge des JSON-Reports von jest (`--json`) und vitest (`--reporter=json`). */
export interface RunnerJsonReport {
  testResults?: RunnerFileResult[];
}

export function summarizeRunnerReport(options: {
  report: RunnerJsonReport | null;
  exitCode: number | null;
  timedOut: boolean;
  outputTail: string;
  durationMs: number;
  scriptFlags?: string[];
}): SourceTestRun {
  const base = {
    exitCode: options.exitCode,
    durationMs: options.durationMs,
    scriptFlags: options.scriptFlags ?? [],
  };
  if (options.timedOut) {
    return {
      ...base,
      ok: false,
      numTests: 0,
      numPassed: 0,
      numFailed: 0,
      execError: true,
      execErrorKind: "timeout",
      stderrTail: options.outputTail,
      failedTitles: [],
    };
  }
  const files = options.report?.testResults ?? null;
  if (!files) {
    // Ohne Report hat der Runner keine Datei geladen (Konfigurationsfehler, kein Treffer im
    // Testmuster): für das Gate derselbe Befund wie eine nicht kollektierbare Datei.
    return {
      ...base,
      ok: false,
      numTests: 0,
      numPassed: 0,
      numFailed: 0,
      execError: true,
      execErrorKind: "collection",
      stderrTail: options.outputTail,
      failedTitles: [],
    };
  }
  const assertions = files.flatMap((file) => file.assertionResults ?? []);
  const numPassed = assertions.filter((entry) => entry.status === "passed").length;
  const failed = assertions.filter((entry) => entry.status === "failed");
  const brokenFiles = files.filter(
    (file) =>
      file.status === "failed" &&
      !(file.assertionResults ?? []).some((entry) => entry.status === "failed"),
  );
  if (brokenFiles.length) {
    return {
      ...base,
      ok: false,
      numTests: numPassed + failed.length,
      numPassed,
      numFailed: failed.length,
      execError: true,
      execErrorKind: "collection",
      stderrTail:
        brokenFiles
          .map((file) => file.message ?? "")
          .join("\n")
          .trim()
          .slice(-2000) || options.outputTail,
      failedTitles: failed.map((entry) => entry.title ?? ""),
    };
  }
  return {
    ...base,
    ...(assertions.length === 0 && options.exitCode !== 0
      ? { noTestsTail: options.outputTail || null }
      : {}),
    ok: options.exitCode === 0 && failed.length === 0,
    numTests: numPassed + failed.length,
    numPassed,
    numFailed: failed.length,
    execError: false,
    execErrorKind: null,
    stderrTail: null,
    failedTitles: failed.map((entry) => entry.title ?? ""),
  };
}

export interface SourceTestRunOptions {
  reportRoot?: string;
  /** Regulärer Ausdruck über den vollen Testnamen; nur passende Tests laufen. */
  testNamePattern?: string;
  /** Heap-Grenze des Runner-Prozesses in MB (`--max-old-space-size`); 0/undefiniert = keine. */
  maxOldSpaceMb?: number;
  /** Node-Major der Qualifikation; ohne Angabe leitet `repoRuntimeEnv` sie aus dem Repo ab. */
  nodeMajor?: number | null;
  /** Vitest-Projekte im Browser-Mode nicht ausschließen; der Aufrufer stellt die Browser bereit. */
  includeBrowserProjects?: boolean;
  /** Jest ohne Transform-Cache starten (`--no-cache`). */
  jestNoCache?: boolean;
}

export type RunnerArgOptions = Pick<SourceTestRunOptions, "includeBrowserProjects" | "jestNoCache">;

const VITEST_IGNORE_UNHANDLED =
  /\bvitest\b[^&|;]*?\s--dangerouslyIgnoreUnhandledErrors(?![\w-]|[= ]['"]?false\b)/;

/**
 * Flags, die das Repository nur im Testskript setzt und ohne die der direkte Runner-Aufruf anders
 * läuft als die Suite des Repositories. Bewusst eng: Umgebung und (vitest) das Ignorieren
 * unbehandelter Fehler; Reporter, Coverage, Watch und Pfadfilter bleiben beim Skript.
 */
export function scriptRunnerFlags(runner: Runner, scriptTexts: string[]): string[] {
  const flags: string[] = [];
  for (const script of scriptTexts) {
    const environment = scriptEnvironment(script, runner);
    if (environment === null) continue;
    flags.push(runner === "vitest" ? `--environment=${environment}` : `--env=${environment}`);
    break;
  }
  if (runner === "vitest" && scriptTexts.some((script) => VITEST_IGNORE_UNHANDLED.test(script))) {
    flags.push("--dangerouslyIgnoreUnhandledErrors");
  }
  return flags;
}

function testScriptTexts(directories: string[]): string[] {
  const texts: string[] = [];
  for (const directory of new Set(directories.map((entry) => path.resolve(entry)))) {
    try {
      const scripts = JSON.parse(
        fs.readFileSync(path.join(directory, "package.json"), "utf8"),
      )?.scripts;
      for (const [name, script] of Object.entries(scripts ?? {})) {
        if (isTestScriptName(name) && typeof script === "string") texts.push(script);
      }
    } catch {
      /* fehlende oder kaputte package.json: keine Skript-Flags */
    }
  }
  return texts;
}

/** Was das Testskript des Repositories um den Runner herum setzt. */
export interface ScriptLaunch {
  /** Umgebungsvariablen, die das Skript dem Runner voranstellt (`NODE_ENV=test jest`). */
  env: Record<string, string>;
  /** Aufruf, über den das Skript den Runner startet; `null` beim direkten Runner-Aufruf. */
  launcher: string[] | null;
}

/**
 * Werkzeuge, die den Runner mit eigener Konfiguration starten und seine Argumente durchreichen;
 * ohne zweiten Eintrag hat das Werkzeug kein Unterkommando.
 */
const RUNNER_WRAPPERS: Record<Runner, Array<[string, string?]>> = {
  jest: [
    ["react-scripts", "test"],
    ["craco", "test"],
    ["react-app-rewired", "test"],
    ["tsdx", "test"],
    ["dts", "test"],
    ["vue-cli-service", "test:unit"],
    ["rc-test"],
  ],
  vitest: [["vp", "test"]],
};

/**
 * Wrapper, die die Kommandozeile selbst zerlegen und jest das Ergebnis als Objekt übergeben
 * (`runCLI`). Ohne die Typangaben von jest wird `--watchAll=false` dort zur Zeichenkette "false"
 * (wahr, der Lauf endet nie) und `--runTestsByPath <datei>` verschluckt die erste Datei.
 */
const SELF_PARSING_WRAPPERS = new Set(["rc-test"]);

const SCRIPT_RUNNERS = new Set(["yarn", "npm", "pnpm", "bun"]);
const ENV_PREFIX_COMMANDS = new Set(["cross-env", "cross-env-shell", "env", "npx"]);

function shellTokens(segment: string): string[] {
  return (segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((token) =>
    token.replace(/^(["'])(.*)\1$/, "$2").replace(/=(["'])(.*)\1$/, "=$2"),
  );
}

/**
 * Liest aus einem Testskript, wie das Repository seinen Runner startet. Der direkte Runner-Aufruf
 * übernimmt genau das: vorangestellte Umgebungsvariablen, Wrapper mit eigener Konfiguration und
 * `node <flags> <runner-datei>`. Verweise auf andere Skripte werden verfolgt.
 */
export function scriptLaunch(
  runner: Runner,
  scripts: Record<string, unknown>,
  scriptName: string,
  depth = 0,
): ScriptLaunch | null {
  const text = scripts[scriptName];
  if (typeof text !== "string" || depth > 3) return null;
  for (const segment of text.split(/&&|\|\||;/)) {
    const tokens = shellTokens(segment);
    const env: Record<string, string> = {};
    while (tokens.length) {
      const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tokens[0]);
      if (assignment) {
        if (!assignment[2].includes("$")) env[assignment[1]] = assignment[2];
      } else if (!ENV_PREFIX_COMMANDS.has(tokens[0])) {
        break;
      }
      tokens.shift();
    }
    const [command, argument] = tokens;
    if (!command) continue;
    if (SCRIPT_RUNNERS.has(command)) {
      const name = argument === "run" ? tokens[2] : argument;
      const nested = name ? scriptLaunch(runner, scripts, name, depth + 1) : null;
      if (nested) return { env: { ...env, ...nested.env }, launcher: nested.launcher };
      continue;
    }
    if (command === "node") {
      const fileIndex = tokens.findIndex((token, index) => index > 0 && !token.startsWith("-"));
      const file = fileIndex > 0 ? tokens[fileIndex] : "";
      if (new RegExp(`(^|[\\\\/])${runner}([\\\\/.]|$)`).test(file)) {
        return { env, launcher: tokens.slice(0, fileIndex + 1) };
      }
      continue;
    }
    const wrapper = RUNNER_WRAPPERS[runner].find(
      ([bin, sub]) => bin === command && (sub === undefined || sub === argument),
    );
    if (wrapper)
      return { env, launcher: wrapper[1] === undefined ? [command] : [command, argument] };
    if (command === runner) return { env, launcher: null };
  }
  return null;
}

/** Skript, mit dem die Qualifikation die Suite fährt (deep-check): `test:unit`, sonst `test`. */
function primaryScriptLaunch(cwd: string, runner: Runner): ScriptLaunch | null {
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"))?.scripts;
    const name = ["test:unit", "test"].find((entry) => isUnitTestScript(scripts?.[entry]));
    return name ? scriptLaunch(runner, scripts, name) : null;
  } catch {
    return null;
  }
}

/**
 * Lokales Binary; bei Yarn Plug'n'Play gibt es kein `node_modules/.bin`, dort löst nur der
 * Paketmanager das Binary auf (`npx` lüde ein fremdes aus der Registry).
 */
function resolveBin(cwd: string, name: string): { cmd: string; prefix: string[]; local: boolean } {
  const local = localBin(cwd, name);
  if (local.cmd !== "npx") return { ...local, local: true };
  if (fs.existsSync(path.join(installRoot(cwd), ".pnp.cjs"))) {
    const pm = pmCommand(cwd);
    if (pm.name === "yarn") {
      return { cmd: pm.cmd, prefix: [...pm.prefix, "run", name], local: true };
    }
  }
  return { ...local, local: false };
}

function runnerCommand(
  cwd: string,
  runner: Runner,
  launch: ScriptLaunch | null,
): { cmd: string; prefix: string[]; label: string } {
  const launcher = launch?.launcher ?? null;
  if (launcher?.[0] === "node") {
    const file = launcher[launcher.length - 1];
    if (fs.existsSync(path.resolve(cwd, file))) {
      return { cmd: "node", prefix: launcher.slice(1), label: launcher.join(" ") };
    }
  } else if (launcher) {
    const bin = resolveBin(cwd, launcher[0]);
    if (bin.local) {
      return {
        cmd: bin.cmd,
        prefix: [...bin.prefix, ...launcher.slice(1)],
        label: launcher.join(" "),
      };
    }
  }
  const bin = resolveBin(cwd, runner);
  return { cmd: bin.cmd, prefix: bin.prefix, label: runner };
}

export function runnerArgs(
  cwd: string,
  runner: Runner,
  files: string[],
  reportFile: string,
  testNamePattern: string | undefined,
  scriptFlags: string[],
  launch: ScriptLaunch | null,
  options: RunnerArgOptions = {},
): {
  cmd: string;
  args: string[];
  label: string;
  excludedProjects: string[];
  browserProjects: string[];
} {
  const bin = runnerCommand(cwd, runner, launch);
  // Coverage-Schwellen des Repositories gelten der ganzen Suite; im Lauf einzelner Dateien
  // verfehlt sie jeder grüne Test und der Runner endet mit Exit 1.
  if (runner === "vitest") {
    const detected = browserProjectExclusions(cwd);
    const excludedProjects = options.includeBrowserProjects ? [] : detected;
    return {
      cmd: bin.cmd,
      label: bin.label,
      excludedProjects,
      browserProjects: options.includeBrowserProjects ? detected : [],
      args: [
        ...bin.prefix,
        "run",
        ...files,
        "--reporter=json",
        `--outputFile=${reportFile}`,
        // Nicht `--coverage.enabled=false`: vitest bis 1.2 liest den Wert als Zeichenkette und
        // schaltet die Erhebung damit ein.
        "--coverage=false",
        ...(testNamePattern ? ["-t", testNamePattern] : []),
        ...excludedProjects.map((name) => `--project=!${name}`),
        ...scriptFlags,
      ],
    };
  }
  const selfParsing = SELF_PARSING_WRAPPERS.has(launch?.launcher?.[0] ?? "");
  return {
    cmd: bin.cmd,
    label: bin.label,
    excludedProjects: [],
    browserProjects: [],
    args: [
      ...bin.prefix,
      "--json",
      `--outputFile=${reportFile}`,
      ...(options.jestNoCache ? ["--no-cache"] : []),
      ...(selfParsing
        ? ["--no-watchAll", "--no-coverage"]
        : ["--watchAll=false", "--coverage=false"]),
      ...(testNamePattern ? [`--testNamePattern=${testNamePattern}`] : []),
      ...scriptFlags,
      selfParsing ? "--runTestsByPath=true" : "--runTestsByPath",
      ...files,
    ],
  };
}

function runFiles(
  packageDir: string,
  files: string[],
): { cwd: string; files: string[]; launch(runner: Runner): ScriptLaunch | null } {
  const location = testRunLocation(packageDir);
  return {
    cwd: location.cwd,
    files: location.pathFilter
      ? files.map((file) => path.posix.join(location.pathFilter as string, file))
      : files,
    // Im Workspace-Root ruft auch die Qualifikation den Runner direkt auf, ohne Skript.
    launch: (runner) =>
      location.scope === "package" ? primaryScriptLaunch(location.cwd, runner) : null,
  };
}

export function withHeapLimit(nodeOptions: string | undefined, maxOldSpaceMb: number): string {
  const kept = (nodeOptions ?? "")
    .split(/\s+/)
    .filter((option) => option && !option.startsWith("--max-old-space-size"));
  return [...kept, `--max-old-space-size=${maxOldSpaceMb}`].join(" ");
}

/** Skript-Variablen über der Laufzeitumgebung; `CI` und `PATH` bleiben die der Pipeline. */
export function withScriptEnv(
  env: NodeJS.ProcessEnv,
  scriptEnv: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const [name, value] of Object.entries(scriptEnv)) {
    if (name === "CI" || name === "PATH") continue;
    merged[name] =
      name === "NODE_OPTIONS" ? [env.NODE_OPTIONS, value].filter(Boolean).join(" ") : value;
  }
  return merged;
}

function runnerEnv(
  cwd: string,
  options: { maxOldSpaceMb?: number; nodeMajor?: number | null; launch: ScriptLaunch | null },
): NodeJS.ProcessEnv {
  const env = withScriptEnv(
    { ...repoRuntimeEnv(cwd, { nodeMajor: options.nodeMajor }), CI: "true" },
    options.launch?.env ?? {},
  );
  if (options.maxOldSpaceMb) {
    env.NODE_OPTIONS = withHeapLimit(env.NODE_OPTIONS, options.maxOldSpaceMb);
  }
  return env;
}

/** `spawnSync({ timeout })` nimmt nur ganze Millisekunden an; Bruchteile entstehen aus ms-Limits. */
export function wholeSeconds(timeoutSec: number): number {
  return Math.max(1, Math.ceil(timeoutSec));
}

/** `files` sind Pfade relativ zum Paketverzeichnis. */
export function runSourceTests(
  packageDir: string,
  runner: Runner,
  files: string[],
  requestedTimeoutSec: number,
  options: SourceTestRunOptions = {},
): SourceTestRun {
  const timeoutSec = wholeSeconds(requestedTimeoutSec);
  const target = runFiles(packageDir, files);
  const launch = target.launch(runner);
  const reportRoot = options.reportRoot ?? os.tmpdir();
  fs.mkdirSync(reportRoot, { recursive: true });
  const reportDir = fs.mkdtempSync(path.join(reportRoot, "ma-source-test-"));
  const reportFile = path.join(reportDir, "report.json");
  const scriptFlags = scriptRunnerFlags(runner, testScriptTexts([target.cwd, packageDir]));
  const invocation = runnerArgs(
    target.cwd,
    runner,
    target.files,
    reportFile,
    options.testNamePattern,
    scriptFlags,
    launch,
    { includeBrowserProjects: options.includeBrowserProjects, jestNoCache: options.jestNoCache },
  );
  const [cmd, args] = withGroupTimeout(timeoutSec, invocation.cmd, invocation.args);
  const started = Date.now();
  const result = spawnSync(cmd, args, {
    cwd: target.cwd,
    timeout: (timeoutSec + 30) * 1000,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: runnerEnv(target.cwd, {
      maxOldSpaceMb: options.maxOldSpaceMb,
      nodeMajor: options.nodeMajor,
      launch,
    }),
  });
  let report: RunnerJsonReport | null = null;
  try {
    report = JSON.parse(fs.readFileSync(reportFile, "utf8")) as RunnerJsonReport;
  } catch {
    report = null;
  }
  fs.rmSync(reportDir, { recursive: true, force: true });
  return {
    ...summarizeRunnerReport({
      report,
      exitCode: result.status,
      timedOut: result.status === GROUP_TIMEOUT_EXIT || Boolean(result.error),
      outputTail: outputTail(result.stdout, result.stderr),
      durationMs: Date.now() - started,
      scriptFlags,
    }),
    launcher: invocation.label,
    scriptEnv: Object.entries(launch?.env ?? {}).map(([name, value]) => `${name}=${value}`),
    excludedProjects: invocation.excludedProjects,
    ...(invocation.browserProjects.length ? { browserProjects: invocation.browserProjects } : {}),
  };
}

/**
 * Prüft, ob jest die Datei über `testMatch`/`testRegex` selbst findet. `--runTestsByPath` führt
 * auch Dateien aus, die das Muster verfehlen: ein Kandidat wäre dann nur in diesem Lauf sichtbar.
 * Vitest wendet seine Include-Muster auch auf Dateifilter an und braucht die Prüfung nicht.
 */
export function jestDiscoversTestFile(
  packageDir: string,
  file: string,
  options: { nodeMajor?: number | null } = {},
): boolean {
  const target = runFiles(packageDir, [file]);
  const launch = target.launch("jest");
  const bin = runnerCommand(target.cwd, "jest", launch);
  const [cmd, args] = withGroupTimeout(120, bin.cmd, [...bin.prefix, "--listTests"]);
  const result = spawnSync(cmd, args, {
    cwd: target.cwd,
    timeout: 150_000,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: runnerEnv(target.cwd, { nodeMajor: options.nodeMajor, launch }),
  });
  if (result.status !== 0) return false;
  const wanted = path.resolve(target.cwd, target.files[0]);
  const realWanted = fs.existsSync(wanted) ? fs.realpathSync(wanted) : wanted;
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .some((line) => line === wanted || line === realWanted);
}
