import assert from "node:assert/strict";
import { test } from "vitest";
import {
  buildFullTestArgs,
  buildNativeTestArgs,
  classifyValidationTestFailure,
  declaredNodeMajor,
  declaresJestWorkers,
  effectiveNodeMajor,
  historicalLtsNodeMajor,
  buildScopedTestCommand,
  classifyTestProcessFailure,
  detectRunnerFromPackage,
  detectTestPlanFromPackage,
  directStructuredRunnerCommand,
  isEndToEndTestScript,
  isHostEnvironmentFailure,
  olderCompatibleLtsMajors,
  shouldRetryJestWithForceExit,
  isGreenJestReport,
  packageScriptSeparator,
  parseMochaJsonOutput,
  resolveEffectiveNode,
  runnerOutputEnvironment,
  validationFailureCategory,
} from "./test-runner.js";

test("deaktiviert Watch und Cache auch bei der Validierungs-Vollsuite", () => {
  assert.deepEqual(buildFullTestArgs("jest", "/tmp/report.json"), [
    "--runInBand",
    "--watch=false",
    "--watchAll=false",
    "--ci",
    "--no-cache",
    "--json",
    "--outputFile=/tmp/report.json",
  ]);
});

test("erlaubt forceExit-Retry nur nach grünem Jest-Report und Timeout", () => {
  const greenReport = {
    success: true,
    numTotalTests: 383,
    numFailedTests: 0,
    numFailedTestSuites: 0,
    numRuntimeErrorTestSuites: 0,
  };
  assert.equal(shouldRetryJestWithForceExit(124, greenReport), true);
  assert.equal(shouldRetryJestWithForceExit(0, greenReport), false);
  assert.equal(shouldRetryJestWithForceExit(124, { ...greenReport, numFailedTests: 1 }), false);
  assert.equal(shouldRetryJestWithForceExit(124, { ...greenReport, success: false }), false);
  assert.equal(isGreenJestReport(greenReport), true);
});

test("übergibt Runner-Argumente ohne literales Trennzeichen an pnpm und Yarn", () => {
  assert.deepEqual(packageScriptSeparator("pnpm"), []);
  assert.deepEqual(packageScriptSeparator("yarn"), []);
  assert.deepEqual(packageScriptSeparator("npm-ci"), ["--"]);
  assert.deepEqual(packageScriptSeparator("npm"), ["--"]);
});

test("bevorzugt explizite historische Node-Dateien vor breiten Engine-Ranges", () => {
  assert.equal(declaredNodeMajor({ nvmrc: "v14.21.3\n", engineRange: ">=14" }), "14");
  assert.equal(declaredNodeMajor({ nodeVersion: "20\n", engineRange: ">=18" }), "20");
  assert.equal(declaredNodeMajor({ engineRange: "22.x" }), "22");
  assert.equal(declaredNodeMajor({ engineRange: ">=18 <23" }), "18");
  assert.equal(declaredNodeMajor({ engineRange: "14.x || >=16" }), "14");
  assert.equal(declaredNodeMajor({ engineRange: "^14.17.0 || >=16" }), "14");
});

test("bevorzugt die Runtime-Anforderung des validierten Pakets vor dem Workspace-Root", () => {
  assert.equal(effectiveNodeMajor({ engineRange: ">=16.18" }, { engineRange: ">=18.13" }), "18");
  assert.equal(effectiveNodeMajor({ nvmrc: "v16.20.2" }), "16");
});

test("verwendet bei breiter Engine-Range die am Commit belegte LTS-Laufzeit", () => {
  assert.equal(historicalLtsNodeMajor("2022-06-18T06:01:19Z"), "16");
  assert.equal(
    declaredNodeMajor({
      engineRange: ">=12.22.0",
      ciUsesLts: true,
      commitDate: "2022-06-18T06:01:19Z",
    }),
    "16",
  );
  assert.equal(
    effectiveNodeMajor(
      { nvmrc: "14.17.0", ciNodeVersions: ["16", "18"] },
      { engineRange: ">=10.13" },
    ),
    "14",
  );
  assert.deepEqual(
    resolveEffectiveNode(
      {
        engineRange: ">=12.22.0",
        ciUsesLts: true,
        commitDate: "2022-06-18T06:01:19Z",
      },
      undefined,
    ),
    { major: "16", source: "workspace-ci-historical-lts" },
  );
  assert.deepEqual(
    resolveEffectiveNode(
      { ciNodeVersions: ["18"], engineRange: ">=16" },
      { engineRange: ">=12", commitDate: "2022-06-18T06:01:19Z" },
    ),
    { major: "18", source: "workspace-ci" },
  );
});

test("verwendet ohne Runtime-Deklaration die LTS-Version des historischen Commits", () => {
  assert.deepEqual(resolveEffectiveNode({ commitDate: "2023-11-15T06:52:42Z" }), {
    major: "20",
    source: "workspace-commit-historical-lts",
  });
});

test("bevorzugt beim strukturierten Report das lokal installierte Runner-Binary", () => {
  assert.deepEqual(
    directStructuredRunnerCommand(
      "jest",
      "/repo/node_modules/.bin/jest",
      ["--config", "jest.config.js"],
      ["--json", "--outputFile=report.json"],
    ),
    [
      "/repo/node_modules/.bin/jest",
      "--config",
      "jest.config.js",
      "--json",
      "--outputFile=report.json",
    ],
  );
  assert.deepEqual(directStructuredRunnerCommand("vitest", undefined, [], ["--run"]), []);
  assert.deepEqual(
    directStructuredRunnerCommand("unknown", "/repo/node_modules/.bin/vitest", [], ["--run"]),
    [],
  );
});

test("behält vue-cli-service test:unit als projektnativen Jest-Wrapper bei", () => {
  assert.deepEqual(
    detectTestPlanFromPackage({
      scripts: {
        test: "npm run test:unit",
        "test:unit": "vue-cli-service test:unit --verbose --forceExit --detectOpenHandles",
      },
      devDependencies: { jest: "^27.5.1" },
    }),
    {
      runner: "jest",
      scriptName: "test",
      reportScriptName: "test:unit",
      forceExit: true,
    },
  );
});

test("klassifiziert technische Validation-Testfehler getrennt von Testfehlschlägen", () => {
  assert.equal(
    classifyValidationTestFailure({
      runner: "jest",
      status: 124,
      reportPresent: true,
      reportParsed: true,
      numFailed: 0,
      reportSuccess: true,
    }),
    "test-timeout",
  );
  assert.equal(
    classifyValidationTestFailure({
      runner: "vitest",
      status: 2,
      reportPresent: false,
      reportParsed: false,
    }),
    "test-command-failed",
  );
  assert.equal(
    classifyValidationTestFailure({
      runner: "jest",
      status: 0,
      reportPresent: false,
      reportParsed: false,
    }),
    "test-report-missing",
  );
  assert.equal(
    classifyValidationTestFailure({
      runner: "jest",
      status: 1,
      reportPresent: true,
      reportParsed: true,
      numFailed: 1,
      reportSuccess: false,
    }),
    "tests-failed",
  );
});

test("folgt lokalen npm-Skriptdelegationen", () => {
  assert.deepEqual(
    detectTestPlanFromPackage({
      scripts: { test: "npm run test3", test3: "vue-demi-switch 3 && jest" },
    }),
    { runner: "jest", scriptName: "test", directScoped: true, requiresNativeTest: true },
  );
});

test("hängt Reportargumente bei reiner npm-Delegation an das Runner-Skript", () => {
  assert.deepEqual(
    detectTestPlanFromPackage({
      scripts: { test: "npm run jest", jest: "jest src --coverage" },
    }),
    {
      runner: "jest",
      scriptName: "test",
      directScoped: true,
      reportScriptName: "jest",
      runnerArgs: ["src", "--coverage"],
    },
  );
});

test("trennt den Reportlauf von zusammengesetzten Yarn-Testskripten", () => {
  assert.deepEqual(
    detectTestPlanFromPackage({
      scripts: {
        test: "cross-env NODE_ENV=test yarn lint && jest --coverage && yarn typescript",
      },
    }),
    {
      runner: "jest",
      scriptName: "test",
      directScoped: true,
      requiresNativeTest: true,
      runnerArgs: ["--coverage"],
    },
  );
});

test("leitet Shell-Folgeskripte nicht als Argumente an das Reportskript weiter", () => {
  assert.deepEqual(
    detectTestPlanFromPackage({
      scripts: {
        test: "pnpm run test:unit && pnpm run test:e2e:ci",
        "test:unit": "jest --silent",
        "test:e2e:ci": "start-server-and-test serve http://localhost:8080 cypress:run:ci",
      },
    }),
    {
      runner: "jest",
      scriptName: "test",
      directScoped: true,
      reportScriptName: "test:unit",
      requiresNativeTest: true,
      runnerArgs: ["--silent"],
    },
  );
});

test("terminiert explizite Jest-Watch-Skripte nach dem strukturierten Report", () => {
  const plan = detectTestPlanFromPackage({
    scripts: { test: "yarn lint && jest --watchAll" },
  });
  assert.deepEqual(plan, {
    runner: "jest",
    scriptName: "test",
    directScoped: true,
    requiresNativeTest: true,
    runnerArgs: ["--watchAll"],
    forceExit: true,
  });
  assert.deepEqual(
    buildScopedTestCommand(plan, ["src/example.test.tsx"], "/tmp/report.json", "yarn"),
    {
      command: "yarn",
      args: [
        "run",
        "test",
        "src/example.test.tsx",
        "--watch=false",
        "--watchAll=false",
        "--ci",
        "--cache",
        "--cacheDirectory=/tmp/.vh-jest-cache",
        "--maxWorkers=2",
        "--coverage=false",
        "--json",
        "--outputFile=/tmp/report.json",
        "--forceExit",
      ],
      runner: "jest",
      scriptName: "test",
    },
  );
});

test("direkter scoped Runner übernimmt Config, aber keine breiten Positionspfade", () => {
  const command = buildScopedTestCommand(
    {
      runner: "jest",
      runnerArgs: ["src", "--config", "jest.config.js", "--coverage"],
    },
    ["src/example.test.tsx"],
    "/tmp/report.json",
  );
  assert.equal(command.command, "npx");
  assert.deepEqual(command.args.slice(0, 5), [
    "jest",
    "--config",
    "jest.config.js",
    "src/example.test.tsx",
    "--watch=false",
  ]);
  assert.equal(command.args.includes("src"), false);
  assert.equal(command.args.includes("--coverage=false"), true);
});

test("scoped Jest-Skript dupliziert seine statische Config nicht", () => {
  const command = buildScopedTestCommand(
    {
      runner: "jest",
      scriptName: "test",
      runnerArgs: ["--config", "jest.config.js", "--runInBand"],
    },
    ["src/example.test.tsx"],
    "/tmp/report.json",
    "yarn",
  );
  assert.deepEqual(command.args.slice(0, 4), [
    "run",
    "test",
    "src/example.test.tsx",
    "--watch=false",
  ]);
  assert.equal(command.args.includes("--config"), false);
});

test("direkter scoped Mocha-Lauf behält notwendige Require-Hooks", () => {
  const command = buildScopedTestCommand(
    {
      runner: "mocha",
      runnerArgs: [
        "--require",
        "ts-node/register/transpile-only",
        "--require",
        "./src/tests/shim.ts",
        '"./src/**/*.test.tsx"',
        "--exit",
      ],
    },
    ["src/components/Image.test.tsx"],
    "/tmp/report.json",
  );
  assert.deepEqual(command.args, [
    "mocha",
    "--require",
    "ts-node/register/transpile-only",
    "--require",
    "./src/tests/shim.ts",
    "--exit",
    "src/components/Image.test.tsx",
    "--reporter",
    "json",
  ]);
});

test("Jest --projects verschluckt keine symbolbezogenen Testpfade", () => {
  const command = buildScopedTestCommand(
    { runner: "jest", runnerArgs: ["--projects", "jest*.js"] },
    ["src/index.test.js"],
    "/tmp/report.json",
  );
  assert.deepEqual(command.args.slice(0, 4), [
    "jest",
    "--projects=jest*.js",
    "src/index.test.js",
    "--watch=false",
  ]);
});

test("scoped Jest entfernt kollidierende kurze Workeroptionen", () => {
  const command = buildScopedTestCommand(
    { runner: "jest", runnerArgs: ["-w", "2", "--runInBand"] },
    ["src/Form.spec.js"],
    "/tmp/report.json",
  );
  assert.equal(command.args.includes("-w"), false);
  assert.equal(command.args.includes("2"), false);
  assert.equal(command.args.includes("--runInBand"), true);
});

test("komplexe native Jest-Skripte werden nichtinteraktiv beendet", () => {
  assert.deepEqual(buildNativeTestArgs("jest"), [
    "--watch=false",
    "--watchAll=false",
    "--ci",
    "--runInBand",
    "--forceExit",
  ]);
  assert.deepEqual(buildNativeTestArgs("vitest"), ["--run"]);
  assert.deepEqual(buildNativeTestArgs("mocha"), []);
});

test("Vitest-Farbabschaltung läuft über NO_COLOR statt über ein CLI-Flag", () => {
  // vitest 0.19 bricht bei --no-color mit „CACError: Unknown option `--color`" ab.
  const scoped = buildScopedTestCommand({ runner: "vitest" }, ["a.spec.ts"], "/tmp/r.json");
  for (const args of [
    buildFullTestArgs("vitest", "/tmp/r.json"),
    buildNativeTestArgs("vitest"),
    scoped.args,
  ]) {
    assert.equal(
      args.some((argument) => /color/.test(argument)),
      false,
    );
  }
  assert.deepEqual(runnerOutputEnvironment("vitest"), { NO_COLOR: "1" });
  assert.deepEqual(runnerOutputEnvironment(scoped.runner), { NO_COLOR: "1" });
  assert.deepEqual(runnerOutputEnvironment("jest"), {});
  assert.deepEqual(runnerOutputEnvironment("npm"), {});
});

test("Jest-Skripte mit eigener Worker-Angabe erhalten kein zusätzliches --runInBand", () => {
  for (const scriptArgs of [
    ["--maxWorkers=4"],
    ["--maxWorkers", "4"],
    ["--max-workers=50%"],
    ["-w", "2"],
    ["-w=2"],
    ["-w2"],
    ["'--maxWorkers=2'"],
  ]) {
    assert.equal(declaresJestWorkers(scriptArgs), true, scriptArgs.join(" "));
    assert.equal(
      buildFullTestArgs("jest", "/tmp/r.json", scriptArgs).includes("--runInBand"),
      false,
    );
    assert.equal(buildNativeTestArgs("jest", scriptArgs).includes("--runInBand"), false);
  }
  for (const scriptArgs of [undefined, [], ["--coverage"], ["--watch"], ["--watchAll=false"]]) {
    assert.equal(declaresJestWorkers(scriptArgs), false);
    assert.equal(buildFullTestArgs("jest", "/tmp/r.json", scriptArgs)[0], "--runInBand");
    assert.equal(buildNativeTestArgs("jest", scriptArgs).includes("--runInBand"), true);
  }
});

test("scoped Jest entfernt auch Workeroptionen in Gleichheitsform", () => {
  const command = buildScopedTestCommand(
    { runner: "jest", runnerArgs: ["--maxWorkers=4", "--max-workers=2", "--runInBand"] },
    ["src/Form.spec.js"],
    "/tmp/report.json",
  );
  assert.equal(
    command.args.some((argument) => /maxWorkers=4|max-workers/.test(argument)),
    false,
  );
  assert.equal(command.args.includes("--runInBand"), true);
});

test("liest Mocha-JSON trotz umgebender Prozessausgabe vollständig", () => {
  const parsed = parseMochaJsonOutput(
    'Setup\n{\n  "stats": {"tests": 3, "passes": 3, "failures": 0},\n  "tests": []\n}\nCleanup\n',
  );
  assert.equal(parsed?.stats?.passes, 3);
  assert.equal(parseMochaJsonOutput("kein Report"), null);
});

test("trennt fachliche, technische und historische Validation-Fehler", () => {
  assert.equal(validationFailureCategory("tests-failed"), "test-failure");
  assert.equal(validationFailureCategory("test-report-missing"), "unsupported-harness-path");
  assert.equal(validationFailureCategory("filesystem-write-error"), "infrastructure");
  assert.equal(validationFailureCategory("memory-pressure"), "infrastructure");
  assert.equal(validationFailureCategory("install-failed"), "historical-reproducibility");
  // Ein fehlendes Runner-Binary ist ein Pfad dieser Harness und bleibt wiederholbar; ein Repository
  // ohne strukturierten Unit-Runner ist dagegen prinzipiell nicht messbar.
  assert.equal(validationFailureCategory("test-runner-unavailable"), "unsupported-harness-path");
  assert.equal(validationFailureCategory("unsupported-test-runner"), "unsupported-oracle");
});

test("nimmt browsergetriebene Testskripte nicht als Unit-Kommando", () => {
  for (const script of [
    "start-server-and-test dev http://localhost:8080 cy:run",
    "cypress run",
    "nightwatch --env chrome",
    "playwright test",
    "karma start --single-run --browsers ChromeHeadless",
    "wdio run wdio.conf.js",
  ]) {
    assert.equal(isEndToEndTestScript(script), true);
  }
  for (const script of [
    "vitest run",
    "jest --ci",
    "mocha test/**/*.spec.js",
    "node test/karmatic.js",
  ]) {
    assert.equal(isEndToEndTestScript(script), false);
  }
});

test("wählt neben einem E2E-Skript das vorhandene Unit-Skript", () => {
  assert.deepEqual(
    detectTestPlanFromPackage({
      scripts: {
        test: "start-server-and-test serve http://localhost:8080 test:e2e",
        "test:unit": "vitest run",
      },
      devDependencies: { vitest: "^1.0.0" },
    }),
    {
      runner: "vitest",
      scriptName: "test:unit",
      reportScriptName: "test:unit",
      runnerArgs: ["run"],
      directScoped: true,
    },
  );
});

test("meldet ein rein browsergetriebenes Repository als nicht unterstützten Runner", () => {
  assert.deepEqual(
    detectTestPlanFromPackage({
      scripts: { test: "nightwatch --env chrome" },
      devDependencies: { jest: "^27.0.0", nightwatch: "^2.0.0" },
    }),
    { runner: "unknown" },
  );
});

test("steigt nur auf ältere, engines-konforme LTS-Majors ab", () => {
  assert.deepEqual(olderCompatibleLtsMajors("18", ">=14", 2), ["16", "14"]);
  assert.deepEqual(olderCompatibleLtsMajors("18", ">=16", 2), ["16"]);
  assert.deepEqual(olderCompatibleLtsMajors("14", ">=14", 2), []);
  assert.deepEqual(olderCompatibleLtsMajors("20", undefined, 2), ["18", "16"]);
});

test("nimmt aus einer CI-Matrix die kleinste engines-konforme Major", () => {
  assert.equal(
    effectiveNodeMajor({ ciNodeVersions: ["14", "16", "18"], engineRange: ">=14" }),
    "14",
  );
  assert.equal(effectiveNodeMajor({ ciNodeVersions: ["16", "18", "20"] }), "16");
});

test("verwirft eine explizite Node-Datei, die der engines-Angabe widerspricht", () => {
  assert.deepEqual(resolveEffectiveNode({ nvmrc: "v10.24.1", engineRange: ">=16" }), {
    major: "16",
    source: "workspace-engine-lts",
  });
  assert.deepEqual(resolveEffectiveNode({ nvmrc: "v16.20.2", engineRange: ">=16" }), {
    major: "16",
    source: "workspace-nvmrc",
  });
});

test("hält die historische Commit-LTS an der engines-Untergrenze", () => {
  // Commitdatum 2018 (LTS 8), aber engines fordert >=14: die Untergrenze schlägt das Commitdatum.
  assert.deepEqual(
    resolveEffectiveNode({ commitDate: "2018-06-01T00:00:00Z", engineRange: ">=14" }),
    {
      major: "14",
      source: "workspace-engine-lts",
    },
  );
});

test("trennt Timeout, Outputlimit, Signal und Reportfehler", () => {
  assert.equal(
    classifyTestProcessFailure({
      spawnErrorCode: "ETIMEDOUT",
      signal: "SIGTERM",
      reportPresent: false,
      reportParsed: false,
    }),
    "test-timeout",
  );
  assert.equal(
    classifyTestProcessFailure({
      spawnErrorCode: "ENOBUFS",
      signal: null,
      reportPresent: false,
      reportParsed: false,
    }),
    "output-overflow",
  );
  assert.equal(
    classifyTestProcessFailure({
      signal: "SIGKILL",
      reportPresent: false,
      reportParsed: false,
    }),
    "process-signal",
  );
  assert.equal(
    classifyTestProcessFailure({
      signal: null,
      reportPresent: true,
      reportParsed: false,
    }),
    "report-error",
  );
});

test("erkennt Host-Schreibfehler vor der Modellergebnis-Taxonomie", () => {
  assert.equal(
    classifyTestProcessFailure({
      signal: null,
      reportPresent: false,
      reportParsed: false,
      stderr: "Error: UNKNOWN: unknown error, write",
    }),
    "filesystem-write-error",
  );
  assert.equal(
    classifyTestProcessFailure({
      signal: null,
      reportPresent: false,
      reportParsed: false,
      stderr: "SyntaxError: Unexpected token",
    }),
    "runner-process-error",
  );
});

test("erkennt eine durch die Projektkonfiguration leere Testauswahl", () => {
  assert.equal(
    classifyTestProcessFailure({
      signal: null,
      reportPresent: false,
      reportParsed: false,
      stderr:
        "No tests found, exiting with code 1\nPattern: __tests__/portal/Portal.spec.jsx - 0 matches",
    }),
    "test-selection-empty",
  );
  assert.equal(
    classifyTestProcessFailure({
      signal: null,
      reportPresent: false,
      reportParsed: false,
      stderr: "Error: No test files found: test/example.spec.ts",
    }),
    "test-selection-empty",
  );
});

test("begrenzt zyklische Skriptdelegationen", () => {
  assert.equal(
    detectRunnerFromPackage({ scripts: { test: "yarn again", again: "npm run test" } }),
    "unknown",
  );
});

test("erkennt direkte Runner und exakte Abhängigkeiten", () => {
  assert.equal(detectRunnerFromPackage({ scripts: { test: "vitest --run" } }), "vitest");
  assert.equal(detectRunnerFromPackage({ scripts: {}, devDependencies: { mocha: "1" } }), "mocha");
  assert.equal(
    detectRunnerFromPackage({ scripts: { test: 'echo "jest disabled" && npm run custom' } }),
    "unknown",
  );
  assert.equal(
    detectRunnerFromPackage({ scripts: { test: "cross-env NODE_ENV=test jest --runInBand" } }),
    "jest",
  );
  assert.equal(detectRunnerFromPackage({ scripts: { test: "pnpm exec vitest" } }), "vitest");
  assert.equal(
    detectRunnerFromPackage({
      scripts: { test: "node --experimental-vm-modules ./node_modules/jest/bin/jest.js" },
    }),
    "jest",
  );
  assert.equal(
    detectRunnerFromPackage({ scripts: { test: "node ./node_modules/vitest/vitest.mjs" } }),
    "vitest",
  );
  assert.equal(
    detectRunnerFromPackage({ scripts: { test: "ts-node ./node_modules/.bin/mocha" } }),
    "mocha",
  );
});

test("behält das native Vitest-Skript ohne implizite Coverage-Provider-Aktivierung", () => {
  const command = buildScopedTestCommand(
    { runner: "vitest", scriptName: "test" },
    ["test/query.spec.ts"],
    "/tmp/report.json",
  );
  assert.deepEqual(command, {
    command: "npm",
    args: [
      "run",
      "test",
      "--",
      "--run",
      "test/query.spec.ts",
      "--reporter=json",
      "--reporter=default",
      "--outputFile=/tmp/report.json",
    ],
    runner: "vitest",
    scriptName: "test",
  });
  assert.equal(
    command.args.some((argument) => argument.startsWith("--coverage")),
    false,
  );
});

test("deaktiviert den Jest-Watchmodus auch bei einem nativen Skript", () => {
  const command = buildScopedTestCommand(
    { runner: "jest", scriptName: "test" },
    ["src/example.test.ts"],
    "/tmp/report.json",
  );
  assert.equal(command.command, "npm");
  assert.deepEqual(command.args.slice(0, 4), ["run", "test", "--", "src/example.test.ts"]);
  assert.ok(command.args.includes("--watch=false"));
  assert.ok(command.args.includes("--cache"));
  assert.ok(command.args.includes("--cacheDirectory=/tmp/.vh-jest-cache"));
  assert.equal(command.args.includes("--no-cache"), false);
  assert.ok(command.args.includes("--coverage=false"));
});

test("kann scoped Jest ohne interne Workerparallelität ausführen", () => {
  const command = buildScopedTestCommand(
    { runner: "jest", scriptName: "test", runnerArgs: ["--coverage", "--runInBand"] },
    ["src/example.test.ts"],
    "/tmp/report.json",
  );
  assert.ok(command.args.includes("--runInBand"));
  assert.ok(command.args.includes("--coverage=false"));
  assert.equal(command.args.includes("--coverage"), false);
});

test("deaktiviert Coverage-Schwellen bei scoped Jest-Eligibility-Läufen", () => {
  const command = buildScopedTestCommand(
    { runner: "jest" },
    ["__tests__/date-picker/index.spec.jsx"],
    "/tmp/report.json",
  );
  assert.deepEqual(command.args, [
    "jest",
    "__tests__/date-picker/index.spec.jsx",
    "--watch=false",
    "--watchAll=false",
    "--ci",
    "--cache",
    "--cacheDirectory=/tmp/.vh-jest-cache",
    "--maxWorkers=2",
    "--coverage=false",
    "--json",
    "--outputFile=/tmp/report.json",
  ]);
});

test("verwendet für scoped Tests das paketlokale Runner-Binary", () => {
  const command = buildScopedTestCommand(
    { runner: "jest" },
    ["src/example.test.ts"],
    "/tmp/report.json",
    "npm",
    ["npm"],
    undefined,
    "/repo/packages/ui/node_modules/.bin/jest",
  );
  assert.equal(command.command, "/repo/packages/ui/node_modules/.bin/jest");
  assert.equal(command.args[0], "src/example.test.ts");
  assert.equal(command.args.includes("jest"), false);
});

test("instrumentiert die Gold-Canary gezielt ohne globale Coverage-Schwellen", () => {
  const command = buildScopedTestCommand(
    { runner: "jest", scriptName: "test" },
    ["src/example.test.ts"],
    "/tmp/report.json",
    "npm",
    ["npm"],
    { directory: "/tmp/coverage", include: ["src/example.ts"] },
  );
  assert.ok(command.args.includes("--coverage"));
  assert.ok(command.args.includes("--coverageReporters=json"));
  assert.ok(command.args.includes("--collectCoverageFrom=src/example.ts"));
  assert.equal(command.args.includes("--coverage=false"), false);
});

test("verwendet für scoped Skripte den historischen Paketmanager", () => {
  const command = buildScopedTestCommand(
    { runner: "vitest", scriptName: "test" },
    ["src/example.test.ts"],
    "/tmp/report.json",
    "pnpm",
  );
  assert.equal(command.command, "pnpm");
  assert.deepEqual(command.args.slice(0, 3), ["run", "test", "--run"]);
});

test("unterstützt einen versioniert aufgelösten Paketmanagerbefehl", () => {
  const command = buildScopedTestCommand(
    { runner: "jest", scriptName: "test" },
    ["src/example.test.ts"],
    "/tmp/report.json",
    "yarn",
    ["npx", "-y", "yarn@1.22.22"],
  );
  assert.equal(command.command, "npx");
  assert.deepEqual(command.args.slice(0, 5), [
    "-y",
    "yarn@1.22.22",
    "run",
    "test",
    "src/example.test.ts",
  ]);
});

test("scoped Aufruf nutzt das aufgeloeste Blattskript statt verketteter test-Skripte", () => {
  const plan = detectTestPlanFromPackage({
    scripts: {
      test: "npm run validate && npm run test:unit",
      validate: "eslint .",
      "test:unit": "NODE_OPTIONS=--no-deprecation vue-cli-service test:unit",
    },
  });
  assert.equal(plan.reportScriptName, "test:unit");
  const command = buildScopedTestCommand(
    plan,
    ["tests/unit/views/Random.spec.js"],
    "/tmp/report.json",
  );
  assert.equal(command.args[1], "test:unit");
  assert.ok(command.args.includes("--outputFile=/tmp/report.json"));
});

test("wertet fehlende Host-Werkzeuge als Umgebungsfehler statt als Ausschlussgrund", () => {
  const nodeGyp = [
    "gyp ERR! configure error",
    'gyp ERR! stack Error: Can\'t find Python executable "python", you can set the PYTHON env variable.',
    "gyp ERR! node -v v14.21.3",
  ].join("\n");
  assert.equal(isHostEnvironmentFailure(nodeGyp), true);
  assert.equal(isHostEnvironmentFailure("sh: 1: pipenv: not found"), true);
  assert.equal(isHostEnvironmentFailure("bash: protoc: command not found"), true);
  assert.equal(isHostEnvironmentFailure("gyp verb check python checking for python2"), false);
  assert.equal(isHostEnvironmentFailure("npm ERR! 404 Not Found - GET registry"), false);
  assert.equal(isHostEnvironmentFailure(undefined), false);

  assert.equal(validationFailureCategory("host-environment"), "infrastructure");
  assert.equal(validationFailureCategory("install-failed"), "historical-reproducibility");
});

test("erkennt mochapack hinter vue-cli-service test:unit am unit-mocha-Plugin", () => {
  const pkg = {
    scripts: { test: "vue-cli-service test:unit --colors --forceExit" },
    devDependencies: { "@vue/cli-plugin-unit-mocha": "^4.5.0", mocha: "^8.0.0" },
  };
  const plan = detectTestPlanFromPackage(pkg);
  assert.deepEqual(plan, { runner: "mocha", scriptName: "test", reportScriptName: "test" });
  assert.deepEqual(buildFullTestArgs(plan.runner, "/tmp/report.json"), ["--reporter", "json"]);
  assert.deepEqual(buildNativeTestArgs(plan.runner), []);
  assert.deepEqual(
    buildScopedTestCommand(plan, ["tests/unit/a.spec.js"], "/tmp/report.json", "npm"),
    {
      command: "npm",
      args: ["run", "test", "--", "tests/unit/a.spec.js", "--reporter", "json"],
      runner: "mocha",
      scriptName: "test",
    },
  );
});

test("bleibt bei vue-cli-service test:unit mit Jest-Plugin oder beiden Plugins bei Jest", () => {
  for (const devDependencies of [
    { "@vue/cli-plugin-unit-jest": "^4.5.0" },
    { "@vue/cli-plugin-unit-jest": "^4.5.0", "@vue/cli-plugin-unit-mocha": "^4.5.0" },
    {},
  ]) {
    assert.equal(
      detectTestPlanFromPackage({
        scripts: { test: "vue-cli-service test:unit" },
        devDependencies,
      }).runner,
      "jest",
    );
  }
});

test("liest den Mocha-Report hinter vorangestellter webpack-Ausgabe von mochapack", () => {
  const stdout = [
    " WEBPACK  Compiling...",
    "",
    '  [=========================] 98% (after emitting) {"stats": unvollständig',
    "",
    " DONE  Compiled successfully in 2310ms",
    "",
    " MOCHA  Testing...",
    "",
    JSON.stringify(
      {
        stats: { suites: 1, tests: 2, passes: 2, failures: 0 },
        tests: [{ title: "a {b}", fullTitle: 'x "stats" y' }],
        failures: [],
        passes: [],
      },
      null,
      2,
    ),
    "",
    " MOCHA  Tests completed successfully",
  ].join("\n");
  const parsed = parseMochaJsonOutput(stdout);
  assert.equal(parsed?.stats?.tests, 2);
  assert.equal(parsed?.stats?.passes, 2);
});

test("bevorzugt test:unit, wenn ein unbeschränktes test die E2E-Suite mitlaufen lässt", () => {
  assert.deepEqual(
    detectTestPlanFromPackage({
      scripts: { test: "jest", "test:unit": "jest src" },
      devDependencies: { jest: "^24.0.0", puppeteer: "^1.0.0" },
    }),
    {
      runner: "jest",
      scriptName: "test:unit",
      reportScriptName: "test:unit",
      runnerArgs: ["src"],
      directScoped: true,
    },
  );
  assert.equal(
    detectTestPlanFromPackage({
      scripts: { test: "vitest run", "test:unit": "vitest run src", "test:e2e": "node e2e.js" },
      devDependencies: { vitest: "^1.0.0" },
    }).scriptName,
    "test:unit",
  );
});

test("behält test ohne E2E-Suite oder mit eigener Pfadbeschränkung bei", () => {
  const cases = [
    { scripts: { test: "jest", "test:unit": "jest src" }, devDependencies: { jest: "^27.0.0" } },
    {
      scripts: { test: "jest tests/unit", "test:unit": "jest src" },
      devDependencies: { jest: "^27.0.0", puppeteer: "^1.0.0" },
    },
    {
      scripts: { test: "jest", "test:e2e": "jest -c e2e.config.js" },
      devDependencies: { jest: "^27.0.0" },
    },
    {
      scripts: { test: "npm run test:unit", "test:unit": "jest", "test:e2e": "cypress run" },
      devDependencies: { jest: "^27.0.0", cypress: "^9.0.0" },
    },
    {
      // belegt: Wlada/vue-carousel-3d, gleicher Aufruf unter beiden Namen
      scripts: { test: "vitest run", "test:unit": "vitest run", "test:browser": "playwright test" },
      devDependencies: { vitest: "^4.0.0", "@playwright/test": "^1.0.0" },
    },
  ];
  for (const pkg of cases) assert.equal(detectTestPlanFromPackage(pkg).scriptName, "test");
});

test("erkennt puppeteer-Skripte als E2E-Treiber, nicht aber jest-puppeteer-Presets", () => {
  assert.equal(isEndToEndTestScript("node scripts/puppeteer.js"), false);
  assert.equal(isEndToEndTestScript("puppeteer-run tests"), true);
  assert.equal(isEndToEndTestScript("jest --preset jest-puppeteer"), false);
});

test("Testnamenfilter geht als ein argv-Element an den Runner und kann kein Flag einschleusen", () => {
  const pattern = "--reporter=evil x";
  for (const [runner, expected] of [
    ["vitest", `--testNamePattern=${pattern}`],
    ["jest", `--testNamePattern=${pattern}`],
    ["mocha", `--grep=${pattern}`],
  ] as const) {
    const command = buildScopedTestCommand(
      { runner },
      ["src/example.test.ts"],
      "/tmp/report.json",
      "npm",
      ["npm"],
      undefined,
      undefined,
      pattern,
    );
    assert.equal(command.args.filter((arg) => arg.includes("evil")).length, 1, runner);
    assert.ok(command.args.includes(expected), runner);
  }
});
