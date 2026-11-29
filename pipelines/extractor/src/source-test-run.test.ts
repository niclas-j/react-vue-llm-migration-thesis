import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  runnerArgs,
  scriptLaunch,
  scriptRunnerFlags,
  summarizeRunnerReport,
  wholeSeconds,
  withHeapLimit,
  withScriptEnv,
} from "./source-test-run.js";

const meta = { exitCode: 0, timedOut: false, outputTail: "tail", durationMs: 12 };

test("grüner Report zählt bestandene Tests und meldet keinen Ausführungsfehler", () => {
  const run = summarizeRunnerReport({
    ...meta,
    report: {
      testResults: [
        {
          status: "passed",
          assertionResults: [
            { status: "passed", title: "a" },
            { status: "passed", title: "b" },
            { status: "pending", title: "übersprungen" },
          ],
        },
      ],
    },
  });
  assert.equal(run.ok, true);
  assert.equal(run.numTests, 2);
  assert.equal(run.numPassed, 2);
  assert.equal(run.numFailed, 0);
  assert.equal(run.execError, false);
  assert.equal(run.execErrorKind, null);
  assert.deepEqual(run.failedTitles, []);
});

test("rote Tests liefern ihre Titel ohne Ausführungsfehler", () => {
  const run = summarizeRunnerReport({
    ...meta,
    exitCode: 1,
    report: {
      testResults: [
        {
          status: "failed",
          assertionResults: [
            { status: "passed", title: "a" },
            { status: "failed", title: "b" },
          ],
        },
      ],
    },
  });
  assert.equal(run.ok, false);
  assert.equal(run.numTests, 2);
  assert.equal(run.numFailed, 1);
  assert.equal(run.execError, false);
  assert.deepEqual(run.failedTitles, ["b"]);
});

test("Datei ohne ausgeführte Tests und mit Fehlerstatus ist ein Kollektionsfehler", () => {
  const run = summarizeRunnerReport({
    ...meta,
    exitCode: 1,
    report: {
      testResults: [
        { status: "passed", assertionResults: [{ status: "passed", title: "a" }] },
        { status: "failed", message: "SyntaxError: Unexpected token", assertionResults: [] },
      ],
    },
  });
  assert.equal(run.ok, false);
  assert.equal(run.execError, true);
  assert.equal(run.execErrorKind, "collection");
  assert.equal(run.numTests, 1);
  assert.match(run.stderrTail ?? "", /SyntaxError/);
});

test("fehlender Report zählt als Kollektionsfehler, Fristablauf als Timeout", () => {
  const missing = summarizeRunnerReport({ ...meta, exitCode: 1, report: null });
  assert.equal(missing.execErrorKind, "collection");
  assert.equal(missing.stderrTail, "tail");
  const timeout = summarizeRunnerReport({ ...meta, exitCode: 124, timedOut: true, report: null });
  assert.equal(timeout.execErrorKind, "timeout");
  assert.equal(timeout.ok, false);
});

test("Exit ungleich null ohne roten Test bleibt nicht grün", () => {
  const run = summarizeRunnerReport({
    ...meta,
    exitCode: 1,
    report: {
      testResults: [{ status: "passed", assertionResults: [{ status: "passed", title: "a" }] }],
    },
  });
  assert.equal(run.ok, false);
  assert.equal(run.numFailed, 0);
  assert.equal(run.execError, false);
});

test("Heap-Grenze ergänzt vorhandene Node-Optionen und ersetzt eine frühere Grenze", () => {
  assert.equal(withHeapLimit(undefined, 1024), "--max-old-space-size=1024");
  assert.equal(
    withHeapLimit("--no-experimental-webstorage --max-old-space-size=4096", 1024),
    "--no-experimental-webstorage --max-old-space-size=1024",
  );
});

test("Skript-Flags: vitest übernimmt Umgebung und das Ignorieren unbehandelter Fehler", () => {
  assert.deepEqual(
    scriptRunnerFlags("vitest", ["vitest --dom --dangerouslyIgnoreUnhandledErrors"]),
    ["--environment=happy-dom", "--dangerouslyIgnoreUnhandledErrors"],
  );
  assert.deepEqual(scriptRunnerFlags("vitest", ["vitest run --environment jsdom"]), [
    "--environment=jsdom",
  ]);
  assert.deepEqual(scriptRunnerFlags("vitest", ["vitest --environment=happy-dom --coverage"]), [
    "--environment=happy-dom",
  ]);
  assert.deepEqual(scriptRunnerFlags("vitest", ["vitest run --dangerouslyIgnoreUnhandledErrors"]), [
    "--dangerouslyIgnoreUnhandledErrors",
  ]);
  assert.deepEqual(
    scriptRunnerFlags("vitest", ["vitest run --dangerouslyIgnoreUnhandledErrors=false"]),
    [],
  );
});

test("Skript-Flags: jest übernimmt nur die Umgebung", () => {
  assert.deepEqual(scriptRunnerFlags("jest", ["jest --env=jsdom --coverage --watch"]), [
    "--env=jsdom",
  ]);
  assert.deepEqual(scriptRunnerFlags("jest", ["react-scripts test --env=jsdom"]), ["--env=jsdom"]);
  assert.deepEqual(scriptRunnerFlags("jest", ["jest --testEnvironment node src/"]), ["--env=node"]);
  assert.deepEqual(scriptRunnerFlags("jest", ["jest --dangerouslyIgnoreUnhandledErrors"]), []);
});

test("Skript-Flags: nichts ohne Flags, bei fremdem Runner oder fremdem Befehl der Kette", () => {
  assert.deepEqual(scriptRunnerFlags("vitest", ["vitest run"]), []);
  assert.deepEqual(scriptRunnerFlags("jest", ["jest"]), []);
  assert.deepEqual(scriptRunnerFlags("vitest", []), []);
  assert.deepEqual(scriptRunnerFlags("jest", ["vitest --dom"]), []);
  assert.deepEqual(scriptRunnerFlags("vitest", ["jest --env=jsdom"]), []);
  assert.deepEqual(scriptRunnerFlags("vitest", ["vitest run && playwright test --dom"]), []);
  assert.deepEqual(
    scriptRunnerFlags("vitest", ["vitest run && other --dangerouslyIgnoreUnhandledErrors"]),
    [],
  );
  assert.deepEqual(
    scriptRunnerFlags("jest", ["tsc --noEmit && jest; cypress run --env=jsdom"]),
    [],
  );
  assert.deepEqual(scriptRunnerFlags("vitest", ["eslint . && vitest --dom"]), [
    "--environment=happy-dom",
  ]);
});

test("Skript-Flags: das erste Skript mit Umgebung entscheidet", () => {
  assert.deepEqual(
    scriptRunnerFlags("vitest", ["vitest run", "vitest --environment jsdom", "vitest --dom"]),
    ["--environment=jsdom"],
  );
});

test("Skript-Flags erscheinen im Laufergebnis", () => {
  const run = summarizeRunnerReport({ ...meta, report: null, scriptFlags: ["--env=jsdom"] });
  assert.deepEqual(run.scriptFlags, ["--env=jsdom"]);
  assert.deepEqual(summarizeRunnerReport({ ...meta, report: null }).scriptFlags, []);
});

test("Frist wird auf ganze Sekunden aufgerundet", () => {
  assert.equal(wholeSeconds(186.342), 187);
  assert.equal(wholeSeconds(300), 300);
  assert.equal(wholeSeconds(0.2), 1);
  assert.equal(wholeSeconds(0), 1);
  assert.ok(Number.isInteger((wholeSeconds(31.0000001 * 6) + 30) * 1000));
});

test("Skript-Aufruf: direkter Runner ohne Launcher, mit vorangestellter Umgebung", () => {
  assert.deepEqual(scriptLaunch("jest", { test: "jest --coverage" }, "test"), {
    env: {},
    launcher: null,
  });
  assert.deepEqual(scriptLaunch("jest", { test: "NODE_ENV=test BABEL_ENV=testing jest" }, "test"), {
    env: { NODE_ENV: "test", BABEL_ENV: "testing" },
    launcher: null,
  });
  assert.deepEqual(scriptLaunch("jest", { test: "cross-env TZ='UTC' jest" }, "test"), {
    env: { TZ: "UTC" },
    launcher: null,
  });
  assert.deepEqual(scriptLaunch("jest", { test: "FOO=$BAR jest" }, "test"), {
    env: {},
    launcher: null,
  });
});

test("Skript-Aufruf: Wrapper mit eigener Konfiguration werden übernommen", () => {
  assert.deepEqual(scriptLaunch("jest", { test: "react-scripts test --env=jsdom" }, "test"), {
    env: {},
    launcher: ["react-scripts", "test"],
  });
  assert.deepEqual(scriptLaunch("jest", { test: "tsdx test --passWithNoTests" }, "test"), {
    env: {},
    launcher: ["tsdx", "test"],
  });
  assert.deepEqual(scriptLaunch("vitest", { test: "vp test" }, "test"), {
    env: {},
    launcher: ["vp", "test"],
  });
  assert.equal(scriptLaunch("vitest", { test: "react-scripts test" }, "test"), null);
  assert.equal(scriptLaunch("jest", { test: "react-scripts build" }, "test"), null);
});

test("Skript-Aufruf: node mit Flags vor der Runner-Datei", () => {
  assert.deepEqual(
    scriptLaunch(
      "jest",
      {
        test: "cross-env BROWSERSLIST_IGNORE_OLD_DATA=1 node --experimental-vm-modules node_modules/jest/bin/jest.js",
      },
      "test",
    ),
    {
      env: { BROWSERSLIST_IGNORE_OLD_DATA: "1" },
      launcher: ["node", "--experimental-vm-modules", "node_modules/jest/bin/jest.js"],
    },
  );
  assert.equal(scriptLaunch("jest", { test: "node scripts/build.js" }, "test"), null);
});

test("Skript-Aufruf: Verweise auf andere Skripte werden verfolgt, Schleifen enden", () => {
  const scripts = {
    test: "yarn lint && CI=1 yarn test:unit",
    lint: "eslint .",
    "test:unit": "npm run test:jest",
    "test:jest": "NODE_ENV=test jest",
  };
  assert.deepEqual(scriptLaunch("jest", scripts, "test"), {
    env: { CI: "1", NODE_ENV: "test" },
    launcher: null,
  });
  assert.equal(scriptLaunch("jest", { test: "npm run test" }, "test"), null);
  assert.equal(scriptLaunch("jest", {}, "test"), null);
});

test("Skript-Umgebung überschreibt weder CI noch PATH und ergänzt NODE_OPTIONS", () => {
  const merged = withScriptEnv(
    { CI: "true", PATH: "/pin/bin", NODE_OPTIONS: "--no-experimental-webstorage" },
    { CI: "", PATH: "/fremd", NODE_ENV: "test", NODE_OPTIONS: "--experimental-vm-modules" },
  );
  assert.equal(merged.CI, "true");
  assert.equal(merged.PATH, "/pin/bin");
  assert.equal(merged.NODE_ENV, "test");
  assert.equal(merged.NODE_OPTIONS, "--no-experimental-webstorage --experimental-vm-modules");
});

test("Skript-Aufruf: Wrapper ohne Unterkommando", () => {
  assert.deepEqual(scriptLaunch("jest", { test: "rc-test" }, "test"), {
    env: {},
    launcher: ["rc-test"],
  });
  assert.equal(scriptLaunch("vitest", { test: "rc-test" }, "test"), null);
});

test("Runner-Argumente: jest direkt mit Wertform, Pfade nach --runTestsByPath", () => {
  const { args } = runnerArgs(
    "/nirgends",
    "jest",
    ["a.test.ts", "b.test.ts"],
    "r.json",
    "x",
    [],
    null,
  );
  assert.deepEqual(args.slice(-3), ["--runTestsByPath", "a.test.ts", "b.test.ts"]);
  assert.ok(args.includes("--watchAll=false"));
  assert.ok(args.includes("--coverage=false"));
  assert.ok(args.includes("--testNamePattern=x"));
});

test("Runner-Argumente: selbst parsende Wrapper bekommen Schalter ohne Wert", () => {
  const { args } = runnerArgs(
    "/nirgends",
    "jest",
    ["a.test.ts", "b.test.ts"],
    "r.json",
    undefined,
    [],
    {
      env: {},
      launcher: ["rc-test"],
    },
  );
  assert.deepEqual(args.slice(-3), ["--runTestsByPath=true", "a.test.ts", "b.test.ts"]);
  assert.ok(args.includes("--no-watchAll"));
  assert.ok(args.includes("--no-coverage"));
  assert.ok(!args.includes("--watchAll=false"));
});

test("Runner-Argumente: vitest schaltet die Coverage in der Form aller Versionen ab", () => {
  const { args } = runnerArgs("/nirgends", "vitest", ["a.test.ts"], "r.json", undefined, [], null);
  assert.ok(args.includes("--coverage=false"));
  assert.ok(!args.some((arg) => arg.startsWith("--coverage.enabled")));
});

test("jest läuft auf Anforderung ohne Transform-Cache, vitest bleibt unverändert", () => {
  const call = (runner: "jest" | "vitest", options?: { jestNoCache?: boolean }) =>
    runnerArgs("/nirgends", runner, ["a.test.ts"], "r.json", undefined, [], null, options).args;
  assert.ok(call("jest", { jestNoCache: true }).includes("--no-cache"));
  assert.ok(!call("jest").includes("--no-cache"));
  assert.ok(!call("vitest", { jestNoCache: true }).includes("--no-cache"));
  const rcTest = runnerArgs(
    "/nirgends",
    "jest",
    ["a.test.ts"],
    "r.json",
    undefined,
    [],
    { env: {}, launcher: ["rc-test"] },
    { jestNoCache: true },
  ).args;
  assert.ok(rcTest.indexOf("--no-cache") < rcTest.indexOf("--runTestsByPath=true"));
});

test("Browser-Projekte bleiben ausgeschlossen, bis der Aufrufer sie anfordert", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ma-browser-projekt-"));
  try {
    fs.writeFileSync(
      path.join(dir, "vitest.config.ts"),
      [
        "import { playwright } from '@vitest/browser-playwright';",
        "export default { test: { projects: [",
        "  { test: { name: 'unit', environment: 'jsdom' } },",
        "  { test: { name: 'echt', browser: { enabled: true, provider: playwright() } } },",
        "] } };",
      ].join("\n"),
    );
    const call = (includeBrowserProjects?: boolean) =>
      runnerArgs(dir, "vitest", ["a.test.ts"], "r.json", undefined, [], null, {
        includeBrowserProjects,
      });
    const excluded = call();
    assert.deepEqual(excluded.excludedProjects, ["echt"]);
    assert.deepEqual(excluded.browserProjects, []);
    assert.ok(excluded.args.includes("--project=!echt"));
    const included = call(true);
    assert.deepEqual(included.excludedProjects, []);
    assert.deepEqual(included.browserProjects, ["echt"]);
    assert.ok(!included.args.some((arg) => arg.startsWith("--project")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Lauf ohne Test und mit Fehlerstatus behält die Runner-Ausgabe", () => {
  const run = summarizeRunnerReport({
    ...meta,
    exitCode: 1,
    outputTail: "No tests found, exiting with code 1",
    report: { testResults: [] },
  });
  assert.equal(run.numTests, 0);
  assert.equal(run.ok, false);
  assert.match(run.noTestsTail ?? "", /No tests found/);
  const green = summarizeRunnerReport({
    ...meta,
    report: {
      testResults: [{ status: "passed", assertionResults: [{ status: "passed", title: "a" }] }],
    },
  });
  assert.equal(green.noTestsTail ?? null, null);
});
