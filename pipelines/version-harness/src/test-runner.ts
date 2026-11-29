import * as path from "node:path";
import type { InfrastructureFailureKind } from "../../experiment-core/src/infrastructure.js";
export {
  classifyTestProcessFailure,
  isInfrastructureTestFailure,
  type TestProcessFailureKind,
} from "../../experiment-core/src/test-execution.js";

export type Runner = "vitest" | "jest" | "mocha" | "unknown";
export interface TestPlan {
  runner: Runner;
  /** Lokales package.json-Skript, das den Runner (inklusive projektspezifischem Setup) startet. */
  scriptName?: string;
  /** Skript, an das Reportargumente ohne Shell-Weiterleitung gezielt angehängt werden können. */
  reportScriptName?: string;
  /** Argumente, die eine reine Skriptdelegation an das Reportskript weitergibt. */
  reportScriptArgs?: string[];
  /** Vor dem Reportlauf muss das unveränderte native Testskript vollständig erfolgreich sein. */
  requiresNativeTest?: boolean;
  /** Bereits im Runnersegment deklarierte Argumente für einen direkten Reportlauf. */
  runnerArgs?: string[];
  /** Das Repository erzwingt Watch-Modus; Jest muss nach geschriebenem Report terminieren. */
  forceExit?: boolean;
  /** Der Runner wurde im Skript eindeutig erkannt und kann nach der Repo-Validierung direkt laufen. */
  directScoped?: boolean;
  /**
   * Zielverzeichnis eines an ein Monorepo-Projekt delegierten Testskripts, relativ zum Paketroot.
   * Der Lauf braucht dessen eigene Runnerkonfiguration und muss deshalb dort starten.
   */
  packageDir?: string;
}

export interface ScopedTestCommand {
  command: string;
  args: string[];
  runner: Runner | "npm";
  scriptName?: string;
}

export type ValidationTestFailureKind =
  | "unsupported-test-runner"
  | "test-runner-unavailable"
  | "test-timeout"
  | "test-report-missing"
  | "test-report-invalid"
  | "tests-failed"
  | "test-command-failed";

export type ValidationFailureKind =
  | ValidationTestFailureKind
  | InfrastructureFailureKind
  | "install-failed"
  | "build-timeout"
  | "build-failed"
  | "blocked-by-before"
  | "host-environment";

export type ValidationFailureCategory =
  | "test-failure"
  | "historical-reproducibility"
  | "unsupported-harness-path"
  | "unsupported-oracle"
  | "infrastructure";

export function validationFailureCategory(kind: ValidationFailureKind): ValidationFailureCategory {
  if (kind === "tests-failed") return "test-failure";
  // Ein Repository ohne strukturierten Unit-Runner kann diese Harness prinzipiell nicht messen.
  // Das ist ein sauberer terminaler Ausschluss und kein wiederholbarer technischer Fehler.
  if (kind === "unsupported-test-runner") return "unsupported-oracle";
  if (
    kind === "test-runner-unavailable" ||
    kind === "test-report-missing" ||
    kind === "test-report-invalid" ||
    kind === "report-error"
  ) {
    return "unsupported-harness-path";
  }
  if (
    [
      "filesystem-write-error",
      "memory-pressure",
      "test-timeout",
      "output-overflow",
      "process-signal",
      "process-spawn-error",
      "thread-exhaustion",
      "build-timeout",
      "host-environment",
    ].includes(kind)
  ) {
    return "infrastructure";
  }
  return "historical-reproducibility";
}

/**
 * [DECISION/setup] Fehlende Host-Werkzeuge: node-gyp 3.x verlangt python2, Repository-Skripte rufen
 * pipenv oder andere nicht installierte Kommandos. Das belegt eine Lücke der Ausführungsumgebung
 * und nicht die Unreproduzierbarkeit des Repositorystands; ein dauerhafter Ausschluss wäre falsch.
 */
const HOST_ENVIRONMENT_SIGNATURE =
  /Can't find Python executable|\bpython2?\b[^\n]{0,60}?\bnot found\b|(?:^|\n)[^\n]{0,80}?\b(?:sh|bash|env|zsh):\s*(?:\d+:\s*)?[\w.+-]+:\s*(?:command\s+)?not found/im;

export function isHostEnvironmentFailure(output: string | undefined): boolean {
  return typeof output === "string" && HOST_ENVIRONMENT_SIGNATURE.test(output);
}

export function classifyValidationTestFailure(input: {
  runner: Runner;
  status: number | null;
  reportPresent: boolean;
  reportParsed: boolean;
  numFailed?: number;
  reportSuccess?: boolean;
}): ValidationTestFailureKind {
  if (input.runner === "unknown") return "unsupported-test-runner";
  if (input.status === 124) return "test-timeout";
  if (!input.reportPresent) {
    return input.status === 0 ? "test-report-missing" : "test-command-failed";
  }
  if (!input.reportParsed) return "test-report-invalid";
  if (Number(input.numFailed ?? 0) > 0 || input.reportSuccess === false) return "tests-failed";
  return "test-command-failed";
}

interface RunnerSegment {
  runner: Exclude<Runner, "unknown">;
  args: string[];
}

function runnerSegmentIn(text: string): RunnerSegment | null {
  for (const rawSegment of text.split(/&&|\|\||;|\n/)) {
    let tokens = rawSegment.trim().split(/\s+/).filter(Boolean);
    while (tokens[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1);
    if (tokens[0] === "env" || tokens[0] === "cross-env") {
      tokens = tokens.slice(1);
      while (tokens[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1);
    }
    if (["npx", "npm", "pnpm", "yarn"].includes(tokens[0])) {
      tokens = tokens.slice(1);
      if (tokens[0] === "run" || tokens[0] === "exec") tokens = tokens.slice(1);
    }
    let runnerIndex = 0;
    const wrapper = tokens[0]
      ?.replace(/^['"]|['"]$/g, "")
      .split("/")
      .pop();
    if (wrapper && ["node", "ts-node", "tsx", "babel-node"].includes(wrapper)) {
      runnerIndex = tokens.findIndex((token) =>
        /(?:^|\/)(?:vitest|jest|mocha)(?:\.[cm]?js)?$/i.test(token),
      );
      if (runnerIndex < 0) continue;
    }
    const command = tokens[runnerIndex]
      ?.replace(/^['"]|['"]$/g, "")
      .split("/")
      .pop();
    const runner = command?.match(/^(vitest|jest|mocha)(?:\.[cm]?js)?$/i)?.[1]?.toLowerCase();
    if (runner === "vitest" || runner === "jest" || runner === "mocha") {
      return { runner, args: tokens.slice(runnerIndex + 1) };
    }
  }
  return null;
}

function exactScriptDelegation(script: string): { name: string; args: string[] } | null {
  if (/(?:&&|\|\||[;|\n])/.test(script)) return null;
  const match = script
    .trim()
    .match(/^(?:npm\s+run|yarn(?:\s+run)?|pnpm(?:\s+run)?)\s+([\w:.-]+)(?:\s+(.+))?$/);
  if (!match) return null;
  return {
    name: match[1],
    args: match[2]?.trim().split(/\s+/).filter(Boolean) ?? [],
  };
}

/**
 * [DECISION/setup] Einstiegsskripte eines Unit-Testlaufs in Prioritätsreihenfolge. Fehlt `test` oder
 * löst es keinen strukturierten Runner auf, sind dies die verbreiteten Zweitnamen; ohne sie würde
 * der Runner ohne die projekteigenen Pfad- und Konfigurationsargumente aufgerufen.
 */
export const UNIT_TEST_ENTRY_SCRIPTS = ["test", "test:unit", "unit", "test:ci"];

/**
 * [DECISION/setup] Browser- und E2E-Treiber. Sie starten Server beziehungsweise Browser, liefern
 * keinen scoped Unit-Report und sind deshalb nie das Testkommando dieser Harness.
 */
const END_TO_END_TEST_DRIVERS =
  /(?:^|[\s/'"])(?:start-server-and-test|cypress|nightwatch|playwright|puppeteer|testcafe|protractor|wdio|webdriverio|karma)(?:[\s/'"-]|$)/i;

/**
 * [DECISION/setup] Abhängigkeiten, die eine Browser-/E2E-Suite im Repository belegen. Sie dienen nur
 * dazu, ein unbeschränktes `test` neben einem vorhandenen `test:unit` als E2E-haltig zu erkennen.
 */
const END_TO_END_DEPENDENCIES = [
  "puppeteer",
  "playwright",
  "@playwright/test",
  "cypress",
  "nightwatch",
];

export function isEndToEndTestScript(script: string): boolean {
  return END_TO_END_TEST_DRIVERS.test(script);
}

/** Folgt lokalen Skriptdelegationen wie `test` -> `npm run test3` -> `jest`. */
function planFromEntryScript(
  scripts: Record<string, string>,
  entry: string,
  deps: Record<string, unknown>,
): { plan?: TestPlan; endToEnd: boolean } {
  const queue: Array<{
    name: string;
    requiresNativeTest: boolean;
    forwardedArgs: string[];
  }> = [{ name: entry, requiresNativeTest: false, forwardedArgs: [] }];
  const visited = new Set<string>();
  let endToEnd = false;

  while (queue.length && visited.size < 20) {
    const { name, requiresNativeTest, forwardedArgs } = queue.shift()!;
    if (visited.has(name)) continue;
    visited.add(name);
    const script = scripts[name] ?? "";
    if (isEndToEndTestScript(script)) {
      endToEnd = true;
      continue;
    }
    const exactDelegation = exactScriptDelegation(script);
    if (exactDelegation && scripts[exactDelegation.name] && !visited.has(exactDelegation.name)) {
      queue.push({
        name: exactDelegation.name,
        requiresNativeTest,
        forwardedArgs: [...forwardedArgs, ...exactDelegation.args],
      });
      continue;
    }
    const direct = runnerSegmentIn(script);
    if (direct) {
      const composite = script.split(/&&|\|\||;|\n/).filter((part) => part.trim()).length > 1;
      const forceExit =
        direct.runner === "jest" && /(?:^|\s)--watch(?:All)?(?:\s|=|$)/i.test(script);
      const nativeRequired = requiresNativeTest || composite;
      return {
        endToEnd,
        plan: {
          runner: direct.runner,
          scriptName: entry,
          directScoped: true,
          ...(!composite ? { reportScriptName: name } : {}),
          ...(!composite && forwardedArgs.length ? { reportScriptArgs: forwardedArgs } : {}),
          ...(nativeRequired ? { requiresNativeTest: true } : {}),
          ...(direct.args.length ? { runnerArgs: direct.args } : {}),
          ...(forceExit ? { forceExit: true } : {}),
        },
      };
    }
    if (/\bvue-cli-service\s+test:unit\b/i.test(script)) {
      const runner = vueCliUnitRunner(deps);
      return {
        endToEnd,
        plan: {
          runner,
          scriptName: entry,
          reportScriptName: name,
          ...(forwardedArgs.length ? { reportScriptArgs: forwardedArgs } : {}),
          ...(runner === "jest" && /(?:^|\s)--forceExit(?:\s|=|$)/i.test(script)
            ? { forceExit: true }
            : {}),
        },
      };
    }
    for (const match of script.matchAll(
      /\b(?:npm\s+run|yarn(?:\s+run)?|pnpm(?:\s+run)?)\s+([\w:.-]+)/g,
    )) {
      if (scripts[match[1]] && !visited.has(match[1])) {
        queue.push({ name: match[1], requiresNativeTest: true, forwardedArgs: [] });
      }
    }
  }
  return { endToEnd };
}

/**
 * `vue-cli-service test:unit` startet je nach installiertem Plugin Jest oder mochapack
 * (mocha-webpack bei unit-mocha 3). Ohne unit-mocha-Plugin bleibt Jest der Default.
 */
function vueCliUnitRunner(deps: Record<string, unknown>): Runner {
  return "@vue/cli-plugin-unit-mocha" in deps && !("@vue/cli-plugin-unit-jest" in deps)
    ? "mocha"
    : "jest";
}

function hasEndToEndSuite(scripts: Record<string, string>, deps: Record<string, unknown>): boolean {
  return (
    typeof scripts["test:e2e"] === "string" || END_TO_END_DEPENDENCIES.some((name) => name in deps)
  );
}

/** Direkter Runneraufruf ohne Positionsargument, also ohne Pfad- oder Musterbeschränkung. */
function isUnrestrictedRunnerPlan(plan: TestPlan): boolean {
  return (
    plan.directScoped === true &&
    plan.reportScriptName !== undefined &&
    !plan.reportScriptArgs?.length &&
    (plan.runnerArgs ?? []).every(
      (argument, index) =>
        argument.startsWith("-") ||
        (plan.runner === "vitest" && index === 0 && /^(?:run|watch|dev)$/.test(argument)),
    )
  );
}

/** Gleicher Runneraufruf unter anderem Skriptnamen, etwa `test` und `test:unit` beide `vitest run`. */
function sameRunnerInvocation(left: TestPlan, right: TestPlan): boolean {
  return (
    left.reportScriptName === right.reportScriptName ||
    (left.runner === right.runner &&
      JSON.stringify(left.runnerArgs ?? []) === JSON.stringify(right.runnerArgs ?? []) &&
      JSON.stringify(left.reportScriptArgs ?? []) ===
        JSON.stringify(right.reportScriptArgs ?? []) &&
      !left.requiresNativeTest &&
      !right.requiresNativeTest)
  );
}

export function detectTestPlanFromPackage(pkg: any): TestPlan {
  const scripts: Record<string, string> = pkg?.scripts ?? {};
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  let endToEndOnly = false;
  for (const entry of UNIT_TEST_ENTRY_SCRIPTS) {
    if (typeof scripts[entry] !== "string") continue;
    const resolved = planFromEntryScript(scripts, entry, deps);
    if (resolved.plan) {
      // Ein unbeschränktes `test` sammelt neben den Unit-Tests auch die E2E-Suite ein (belegt:
      // DanSnow/vue-recaptcha, `jest` lädt e2e/ mit puppeteer); `test:unit` grenzt sie aus.
      if (
        entry === "test" &&
        typeof scripts["test:unit"] === "string" &&
        hasEndToEndSuite(scripts, deps) &&
        isUnrestrictedRunnerPlan(resolved.plan)
      ) {
        const unit = planFromEntryScript(scripts, "test:unit", deps);
        if (unit.plan && !sameRunnerInvocation(unit.plan, resolved.plan)) return unit.plan;
      }
      return resolved.plan;
    }
    endToEndOnly ||= resolved.endToEnd;
  }
  // Ein rein browsergetriebenes Testskript ist kein fehlender, sondern ein nicht unterstützter
  // Runner: die Abhängigkeitsheuristik würde sonst einen nie ausgeführten Unit-Runner vortäuschen.
  if (endToEndOnly) return { runner: "unknown" };
  if ("vitest" in deps) return { runner: "vitest" };
  if ("jest" in deps) return { runner: "jest" };
  if ("mocha" in deps) return { runner: "mocha" };
  return { runner: "unknown" };
}

export function detectRunnerFromPackage(pkg: any): Runner {
  return detectTestPlanFromPackage(pkg).runner;
}

// Der JSON-Reporter laesst bei Collection-Fehlern (Datei laedt nicht) `message` leer und
// schreibt nichts nach stdout; erst der Default-Reporter macht den Fehler im Rohoutput sichtbar.
const VITEST_REPORTERS = ["--reporter=json", "--reporter=default"];

/**
 * Farbabschaltung über die Umgebung statt `--no-color`: vitest 0.x lehnt das Flag mit „CACError:
 * Unknown option `--color`" ab. NO_COLOR wirkt in picocolors/tinyrainbow vor FORCE_COLOR und CI;
 * FORCE_COLOR=0 wäre dort wirkungslos, weil bereits das Vorhandensein der Variable Farbe erzwingt.
 */
export function runnerOutputEnvironment(runner: Runner | "npm"): NodeJS.ProcessEnv {
  return runner === "vitest" ? { NO_COLOR: "1" } : {};
}

/**
 * Eigene Worker-Angabe des Repository-Skripts. Jest bricht mit „Both --runInBand and --maxWorkers
 * were specified" ab, sobald die Harness daneben `--runInBand` setzt (belegt: terrestris/react-geo).
 */
export function declaresJestWorkers(args: readonly string[] | undefined): boolean {
  return (args ?? []).some((argument) =>
    /^(?:-w\d*|--maxWorkers|--max-workers)(?:=|$)/.test(argument.replace(/^['"]|['"]$/g, "")),
  );
}

/**
 * Nichtinteraktive Vollsuite-Argumente mit strukturiertem Report. `scriptArgs` sind die bereits im
 * aufgelösten Skript bzw. im direkten Runneraufruf stehenden Runnerargumente.
 */
export function buildFullTestArgs(
  runner: Runner,
  reportPath: string,
  scriptArgs?: readonly string[],
): string[] {
  if (runner === "vitest") return ["--run", ...VITEST_REPORTERS, `--outputFile=${reportPath}`];
  if (runner === "jest")
    return [
      ...(declaresJestWorkers(scriptArgs) ? [] : ["--runInBand"]),
      "--watch=false",
      "--watchAll=false",
      "--ci",
      "--no-cache",
      "--json",
      `--outputFile=${reportPath}`,
    ];
  if (runner === "mocha") return ["--reporter", "json"];
  return [];
}

/** Erzwingt bei zusammengesetzten Repository-Skripten nur den nichtinteraktiven CI-Modus. */
export function buildNativeTestArgs(runner: Runner, scriptArgs?: readonly string[]): string[] {
  if (runner === "vitest") return ["--run"];
  if (runner === "jest")
    return [
      "--watch=false",
      "--watchAll=false",
      "--ci",
      ...(declaresJestWorkers(scriptArgs) ? [] : ["--runInBand"]),
      "--forceExit",
    ];
  return [];
}

export function packageScriptSeparator(
  packageManager: "pnpm" | "yarn" | "npm-ci" | "npm",
): string[] {
  return packageManager === "pnpm" || packageManager === "yarn" ? [] : ["--"];
}

/**
 * Ohne paketlokales Runner-Binary bleibt das Kommando leer: `npx <runner>` lädt eine fremde
 * Runner-Version ohne Projektpreset und löst seine Konfiguration am Aufrufverzeichnis auf.
 */
export function directStructuredRunnerCommand(
  runner: Runner,
  localRunner: string | undefined,
  configuredArgs: string[],
  reportArgs: string[],
): string[] {
  if (runner === "unknown" || !localRunner) return [];
  return [localRunner, ...configuredArgs, ...reportArgs];
}

export interface NodeDeclaration {
  nvmrc?: string;
  nodeVersion?: string;
  voltaNode?: string;
  ciNodeVersions?: string[];
  ciUsesLts?: boolean;
  engineRange?: string;
  commitDate?: string;
}

export interface NodeResolution {
  major: string;
  source:
    | "package-nvmrc"
    | "package-node-version"
    | "package-volta"
    | "workspace-nvmrc"
    | "workspace-node-version"
    | "workspace-volta"
    | "package-ci"
    | "workspace-ci"
    | "package-ci-historical-lts"
    | "workspace-ci-historical-lts"
    | "package-engine-historical-lts"
    | "workspace-engine-historical-lts"
    | "package-engine-range"
    | "workspace-engine-range"
    | "package-engine-lts"
    | "workspace-engine-lts"
    | "workspace-commit-historical-lts"
    | "package-native-binding-ceiling"
    | "test-signature-node-retry";
}

/** [DECISION/setup] Auswahlraum für engines-konforme Ersatzlaufzeiten: ausschließlich LTS-Majors. */
export const LTS_NODE_MAJORS: readonly number[] = [8, 10, 12, 14, 16, 18, 20, 22, 24];

/** Kleinste LTS-Major, die den engines-Bereich erfüllt. */
function smallestCompatibleLtsMajor(engineRange: string | undefined): string | undefined {
  const major = LTS_NODE_MAJORS.find((value) => engineAllowsMajor(engineRange, value));
  return major === undefined ? undefined : String(major);
}

/** Ältere LTS-Majors unterhalb von `major`, die der engines-Bereich weiterhin zulässt. */
export function olderCompatibleLtsMajors(
  major: string | undefined,
  engineRange: string | undefined,
  limit: number,
): string[] {
  const current = Number(major?.match(/^\d+/)?.[0] ?? Number.POSITIVE_INFINITY);
  return LTS_NODE_MAJORS.filter((value) => value < current && engineAllowsMajor(engineRange, value))
    .reverse()
    .slice(0, limit)
    .map(String);
}

function explicitNodeMajor(
  input: NodeDeclaration,
  scope: "package" | "workspace",
  engineRange?: string,
): NodeResolution | undefined {
  for (const [field, value] of [
    ["nvmrc", input.nvmrc],
    ["node-version", input.nodeVersion],
    ["volta", input.voltaNode],
  ] as const) {
    const match = value?.trim().match(/^v?(\d+)(?:\.|$)/);
    if (!match) continue;
    if (engineAllowsMajor(engineRange, Number(match[1]))) {
      return {
        major: match[1],
        source: `${scope}-${field}` as NodeResolution["source"],
      };
    }
    // Die explizite Datei widerspricht dem engines-Bereich; sie stammt oft aus einem anderen
    // Repositoryteil. Der engines-Bereich ist die verbindlichere Angabe.
    const compatible = smallestCompatibleLtsMajor(engineRange);
    return compatible
      ? { major: compatible, source: `${scope}-engine-lts` as NodeResolution["source"] }
      : undefined;
  }
  return undefined;
}

export function historicalLtsNodeMajor(commitDate: string | undefined): string | undefined {
  if (!commitDate) return undefined;
  const timestamp = Date.parse(commitDate);
  if (!Number.isFinite(timestamp)) return undefined;
  const year = new Date(timestamp).getUTCFullYear();
  const month = new Date(timestamp).getUTCMonth() + 1;
  if (year < 2018) return "8";
  const octoberTransition = month >= 10;
  const major = 8 + (year - 2018) * 2 + (octoberTransition ? 2 : 0);
  return String(major);
}

export function engineAllowsMajor(range: string | undefined, major: number): boolean {
  if (!range) return true;
  const alternatives = range.split("||");
  return alternatives.some((alternative) => {
    const lower = alternative.match(/>=?\s*v?(\d+)/i)?.[1];
    const upperExclusive = alternative.match(/<\s*(\d+)/)?.[1];
    const upperInclusive = alternative.match(/<=\s*(\d+)/)?.[1];
    const exact = alternative.trim().match(/^(?:[~^=]?\s*)v?(\d+)(?:\.x|\.\d+(?:\.\d+)?)?$/i)?.[1];
    if (exact && !/[<>]/.test(alternative)) return major === Number(exact);
    if (lower && major < Number(lower)) return false;
    if (upperExclusive && major >= Number(upperExclusive)) return false;
    if (upperInclusive && major > Number(upperInclusive)) return false;
    return true;
  });
}

function ciNodeMajor(
  input: NodeDeclaration,
  scope: "package" | "workspace",
): NodeResolution | undefined {
  const ciMajors = (input.ciNodeVersions ?? [])
    .map((value) => Number(value.match(/v?(\d+)/)?.[1]))
    .filter((value) => Number.isInteger(value) && engineAllowsMajor(input.engineRange, value));
  // Eine CI-Matrix belegt jede ihrer Majors gleichermaßen. Die kleinste engines-konforme liegt am
  // dichtesten am historischen Stand; die größte ist häufig nur ein Vorwärtskompatibilitätstest.
  if (ciMajors.length) return { major: String(Math.min(...ciMajors)), source: `${scope}-ci` };
  const historical = historicalLtsNodeMajor(input.commitDate);
  if (input.ciUsesLts && historical) {
    const major = Number(historical);
    if (engineAllowsMajor(input.engineRange, major)) {
      return { major: historical, source: `${scope}-ci-historical-lts` };
    }
    const compatible = smallestCompatibleLtsMajor(input.engineRange);
    if (compatible) return { major: compatible, source: `${scope}-engine-lts` };
  }
  return undefined;
}

function engineNodeMajor(
  input: NodeDeclaration,
  scope: "package" | "workspace",
): NodeResolution | undefined {
  const range = input.engineRange;
  if (!range) return undefined;
  const historical = historicalLtsNodeMajor(input.commitDate);
  // Die zum Commit aktive LTS ist die obere Schranke; unterschreiten darf sie den engines-Bereich
  // nicht, sonst scheitert der Build später verlässlich an genau dieser Untergrenze.
  if (historical && engineAllowsMajor(range, Number(historical))) {
    return { major: historical, source: `${scope}-engine-historical-lts` };
  }
  const lowerBounds = range
    .split("||")
    .map((alternative) =>
      alternative.trim().match(/^(?:>=?\s*|[~^=]?\s*)v?(\d+)(?:\.x|\.\d+(?:\.\d+)?)?/i),
    )
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => Number(match[1]));
  if (lowerBounds.length) {
    const lts = smallestCompatibleLtsMajor(range);
    if (lts) return { major: lts, source: `${scope}-engine-lts` };
    return { major: String(Math.min(...lowerBounds)), source: `${scope}-engine-range` };
  }
  const upperExclusive = range.match(/<\s*(\d+)/);
  if (upperExclusive) {
    return {
      major: String(Number(upperExclusive[1]) - 1),
      source: `${scope}-engine-range`,
    };
  }
  const upperInclusive = range.match(/<=\s*(\d+)/);
  return upperInclusive ? { major: upperInclusive[1], source: `${scope}-engine-range` } : undefined;
}

export function declaredNodeMajor(input: NodeDeclaration): string | undefined {
  return (
    explicitNodeMajor(input, "workspace", input.engineRange) ??
    ciNodeMajor(input, "workspace") ??
    engineNodeMajor(input, "workspace")
  )?.major;
}

/** Paketlokale Runtime-Angaben gelten vor den allgemeineren Angaben des Workspace-Roots. */
export function effectiveNodeMajor(
  workspace: NodeDeclaration,
  packageDeclaration?: NodeDeclaration,
): string | undefined {
  return resolveEffectiveNode(workspace, packageDeclaration)?.major;
}

export function resolveEffectiveNode(
  workspace: NodeDeclaration,
  packageDeclaration?: NodeDeclaration,
): NodeResolution | undefined {
  const packageInput = packageDeclaration ?? {};
  const engineRange = packageInput.engineRange ?? workspace.engineRange;
  const declared =
    explicitNodeMajor(packageInput, "package", engineRange) ??
    explicitNodeMajor(workspace, "workspace", engineRange) ??
    ciNodeMajor(packageInput, "package") ??
    ciNodeMajor(workspace, "workspace") ??
    engineNodeMajor(packageInput, "package") ??
    engineNodeMajor(workspace, "workspace");
  if (declared) return declared;
  const historical = historicalLtsNodeMajor(packageInput.commitDate ?? workspace.commitDate);
  if (historical && engineAllowsMajor(engineRange, Number(historical))) {
    return { major: historical, source: "workspace-commit-historical-lts" };
  }
  const compatible = engineRange ? smallestCompatibleLtsMajor(engineRange) : undefined;
  return compatible ? { major: compatible, source: "workspace-engine-lts" } : undefined;
}

export function isGreenJestReport(report: any): boolean {
  return (
    report?.success === true &&
    Number(report?.numTotalTests ?? 0) > 0 &&
    Number(report?.numFailedTests ?? 0) === 0 &&
    Number(report?.numFailedTestSuites ?? 0) === 0 &&
    Number(report?.numRuntimeErrorTestSuites ?? 0) === 0
  );
}

export function shouldRetryJestWithForceExit(status: number | null, report: any): boolean {
  return status === 124 && isGreenJestReport(report);
}

/**
 * Extrahiert den ersten vollständigen Mocha-JSON-Report auch bei Vor-/Nachlauf auf stdout. Wrapper
 * wie mochapack schreiben vor dem Report die webpack-Build-Ausgabe; ein dort vorkommendes
 * `"stats"` ohne gültiges JSON-Objekt wird übersprungen.
 */
export function parseMochaJsonOutput(stdout: string): any | null {
  for (
    let marker = stdout.indexOf('"stats"');
    marker >= 0;
    marker = stdout.indexOf('"stats"', marker + 1)
  ) {
    const start = stdout.lastIndexOf("{", marker);
    if (start < 0) continue;
    const parsed = balancedJsonObjectAt(stdout, start);
    if (parsed?.stats) return parsed;
  }
  return null;
}

function balancedJsonObjectAt(text: string, start: number): any | null {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, index + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Baut einen auf die qualifizierten Testdateien begrenzten Runner-Aufruf. */
export function buildScopedTestCommand(
  plan: TestPlan,
  testFiles: string[],
  reportPath: string,
  packageManager: "npm" | "yarn" | "pnpm" = "npm",
  packageCommand: string[] = [packageManager],
  coverage?: { directory: string; include: string[] },
  localRunner?: string,
  /** Nur Tests, deren Name auf das Muster passt (Agentenmodus `run_tests(filter)`). */
  testNamePattern?: string,
): ScopedTestCommand {
  const viaScript = Boolean(plan.scriptName);
  const command = viaScript
    ? packageCommand[0]
    : plan.runner === "unknown"
      ? packageCommand[0]
      : (localRunner ?? "npx");
  // Verkettete test-Skripte (`npm run a && npm run b`) reichen Runnerflags nicht an das innere
  // npm weiter; wie in der Validierung wird deshalb das aufgeloeste Blattskript aufgerufen.
  const prefix = viaScript
    ? [
        ...packageCommand.slice(1),
        "run",
        (plan.reportScriptName ?? plan.scriptName)!,
        ...(packageManager === "npm" ? ["--"] : []),
        ...(plan.reportScriptName ? (plan.reportScriptArgs ?? []) : []),
      ]
    : plan.runner === "unknown"
      ? [...packageCommand.slice(1), "test", ...(packageManager === "npm" ? ["--"] : [])]
      : localRunner
        ? []
        : [plan.runner];
  const ignoredRunnerArgs = new Set([
    "run",
    "--run",
    "--watch",
    "--watchAll",
    "--watch=false",
    "--watchAll=false",
    "-w",
    "--maxWorkers",
    "--ci",
    "--cache",
    "--no-cache",
    "--cacheDirectory",
    "--coverage",
    "--coverage=false",
    "--json",
    "--runInBand",
  ]);
  const runnerOptionsWithValue = new Set([
    "-c",
    "--config",
    "--environment",
    "--cacheDirectory",
    "--mode",
    "--pool",
    "--project",
    "--require",
    "--rootDir",
    "--testEnvironment",
  ]);
  const configuredArgs: string[] = [];
  let keepNextValue = false;
  // Bei Aufruf über das package.json-Skript sind dessen statische Runnerargumente bereits Teil
  // des Skripts. Nur beim direkten Binary-Aufruf müssen sie erneut übernommen werden.
  const planArgs = viaScript ? [] : (plan.runnerArgs ?? []);
  for (let index = 0; index < planArgs.length; index++) {
    const argument = planArgs[index];
    if (keepNextValue) {
      configuredArgs.push(argument);
      keepNextValue = false;
      continue;
    }
    if (argument === "--projects" && planArgs[index + 1]) {
      // Jest behandelt --projects als variadische Option. In der direkten spawn-Form würde sie
      // sonst auch die nachfolgenden symbolbezogenen Testpfade als Projektkonfigurationen lesen.
      configuredArgs.push(`--projects=${planArgs[++index].replace(/^['"]|['"]$/g, "")}`);
      continue;
    }
    const ignored =
      ignoredRunnerArgs.has(argument) ||
      declaresJestWorkers([argument]) ||
      argument.startsWith("--reporter=") ||
      argument.startsWith("--outputFile=") ||
      argument.startsWith("--coverage.");
    if (ignored) continue;
    if (argument.startsWith("-")) {
      configuredArgs.push(argument);
      keepNextValue = runnerOptionsWithValue.has(argument);
      continue;
    }
    // Positionale Pfade wie `jest src` würden den symbolscoped Lauf wieder aufweiten.
  }

  if (plan.runner === "vitest") {
    return {
      command,
      args: [
        ...prefix,
        viaScript ? "--run" : "run",
        ...configuredArgs,
        ...(testNamePattern === undefined ? [] : [`--testNamePattern=${testNamePattern}`]),
        ...testFiles,
        ...VITEST_REPORTERS,
        `--outputFile=${reportPath}`,
        // Alte Vitest-Versionen lösen bereits bei `--coverage.enabled=false` den optionalen
        // Coverage-Provider auf. Ohne Messauftrag bleibt Coverage deshalb vollständig unerwähnt.
        ...(coverage
          ? [
              "--coverage.enabled",
              "--coverage.reporter=json",
              `--coverage.reportsDirectory=${coverage.directory}`,
              "--coverage.all=false",
              `--coverage.include=${coverage.include.length === 1 ? coverage.include[0] : `{${coverage.include.join(",")}}`}`,
            ]
          : []),
      ],
      runner: "vitest",
      scriptName: plan.scriptName,
    };
  }
  if (plan.runner === "jest") {
    return {
      command,
      args: [
        ...prefix,
        ...configuredArgs,
        ...(testNamePattern === undefined ? [] : [`--testNamePattern=${testNamePattern}`]),
        ...testFiles,
        "--watch=false",
        "--watchAll=false",
        "--ci",
        "--cache",
        `--cacheDirectory=${path.join(path.dirname(reportPath), ".vh-jest-cache")}`,
        // Skripte mit eigenem NODE_OPTIONS verlieren den CPU-Limit-Shim; ohne runInBand würde
        // jest dann nach allen Host-Kernen planen. Beide Flags zusammen lehnt jest ab.
        ...(plan.runnerArgs?.includes("--runInBand") ? ["--runInBand"] : ["--maxWorkers=2"]),
        // Scoped Eligibility-Läufe können die globale Coverage-Schwelle des Volltests
        // prinzipbedingt nicht erreichen. Assertions und strukturierte Testreports bleiben
        // unverändert aktiv; nur die Vollsuite-Coverage wird für den Teiltest deaktiviert.
        ...(coverage
          ? [
              "--coverage",
              "--coverageReporters=json",
              `--coverageDirectory=${coverage.directory}`,
              ...coverage.include.map((file) => `--collectCoverageFrom=${file}`),
            ]
          : ["--coverage=false"]),
        "--json",
        `--outputFile=${reportPath}`,
        ...(plan.forceExit ? ["--forceExit"] : []),
      ],
      runner: "jest",
      scriptName: plan.scriptName,
    };
  }
  if (plan.runner === "mocha") {
    return {
      command,
      args: [
        ...prefix,
        ...configuredArgs,
        ...(testNamePattern === undefined ? [] : [`--grep=${testNamePattern}`]),
        ...testFiles,
        "--reporter",
        "json",
      ],
      runner: "mocha",
      scriptName: plan.scriptName,
    };
  }
  return {
    command,
    args: [...prefix, ...testFiles],
    runner: "npm",
    scriptName: plan.scriptName,
  };
}
