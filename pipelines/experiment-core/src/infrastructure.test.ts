import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  InfrastructureError,
  assertHarnessDiskReserve,
  assertHarnessMemoryReserve,
  availableHarnessMemoryBytes,
  classifyInfrastructureFailure,
  isForkPressure,
  isInfrastructureFailure,
  prepareHarnessTempEnvironment,
  pruneHarnessTempEntries,
} from "./infrastructure.js";
import { isInfrastructureTestFailure } from "./test-execution.js";

const UV_THREAD_CRASH =
  "node: ../deps/uv/src/unix/thread.c:280: uv_thread_create_ex: " +
  "Assertion `(0) == (uv_thread_create(&thread, entry, arg))' failed.\n";
const NODE_ABORT_CRASH =
  "----- Native stack trace -----\n\n 1: 0xdd1b5c node::Abort()\nAborted (core dumped)\n";

const original = {
  HARNESS_TMP_RETENTION_DAYS: process.env.HARNESS_TMP_RETENTION_DAYS,
  HARNESS_TMPDIR: process.env.HARNESS_TMPDIR,
  TMPDIR: process.env.TMPDIR,
  TMP: process.env.TMP,
  TEMP: process.env.TEMP,
};
const cleanup: string[] = [];

afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const target of cleanup.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

test("klassifiziert Quota-Schreibfehler eindeutig als Infrastruktur", () => {
  assert.equal(
    classifyInfrastructureFailure({
      stderr: "Unknown system error -122: unknown error, write",
      reportPresent: false,
      reportParsed: false,
    }),
    "filesystem-write-error",
  );
});

test("Plattenschutz stoppt vor Unterschreiten der Reserve", () => {
  assert.doesNotThrow(() => assertHarnessDiskReserve(os.tmpdir(), "Test", 1));
  assert.throws(
    () => assertHarnessDiskReserve(os.tmpdir(), "Test", Number.MAX_SAFE_INTEGER),
    InfrastructureError,
  );
});

test("liest den tatsächlich verfügbaren Linux-Speicher statt nur freien RAM", () => {
  assert.equal(
    availableHarnessMemoryBytes(
      "MemTotal:       16777216 kB\nMemFree:         1048576 kB\nMemAvailable:    6291456 kB\n",
    ),
    6 * 1024 ** 3,
  );
});

test("RAM-Schutz stoppt als eigener Infrastrukturfehler vor Unterschreiten der Reserve", () => {
  assert.doesNotThrow(() => assertHarnessMemoryReserve("Test", 4 * 1024 ** 3, 5 * 1024 ** 3));
  assert.throws(
    () => assertHarnessMemoryReserve("Test", 4 * 1024 ** 3, 3 * 1024 ** 3),
    (error: unknown) =>
      error instanceof InfrastructureError &&
      error.kind === "memory-pressure" &&
      error.message.includes("RAM-Schutz vor Test"),
  );
});

test("klassifiziert Betriebssystem- und Node-Speicherfehler als Speicherdruck", () => {
  for (const stderr of ["spawn ENOMEM", "FATAL ERROR: JavaScript heap out of memory"]) {
    assert.equal(
      classifyInfrastructureFailure({
        stderr,
        reportPresent: false,
        reportParsed: false,
      }),
      "memory-pressure",
    );
  }
});

test("klassifiziert einen nicht schreibbaren Xvfb-Lock als Infrastruktur", () => {
  assert.equal(
    classifyInfrastructureFailure({
      stderr: "Fatal server error: Could not write pid to lock file in /tmp/.tX100-lock",
      reportPresent: false,
      reportParsed: false,
    }),
    "filesystem-write-error",
  );
});

test("klassifiziert einen fehlenden von Cypress angeforderten Browser als Infrastruktur", () => {
  assert.equal(
    classifyInfrastructureFailure({
      stderr: "Browser: chrome was not found on your system or is not supported by Cypress.",
      reportPresent: false,
      reportParsed: false,
    }),
    "process-spawn-error",
  );
});

test("klassifiziert fehlende historische Build-Werkzeuge als Infrastruktur", () => {
  assert.equal(
    classifyInfrastructureFailure({
      stderr: "Error: spawnSync gofmt ENOENT",
      reportPresent: false,
      reportParsed: false,
    }),
    "process-spawn-error",
  );
  assert.equal(
    classifyInfrastructureFailure({
      stderr: `gyp ERR! stack Error: Can't find Python executable "python"`,
      reportPresent: false,
      reportParsed: false,
    }),
    "process-spawn-error",
  );
});

test("prüft und setzt ein dediziertes Harness-Tempverzeichnis", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "harness-temp-test-"));
  cleanup.push(base);
  process.env.HARNESS_TMPDIR = base;

  const resolved = prepareHarnessTempEnvironment();

  assert.equal(process.env.TMPDIR, resolved);
  assert.equal(process.env.TMP, resolved);
  assert.equal(process.env.TEMP, resolved);
  assert.ok(resolved.startsWith(base + path.sep));
});

test("bricht bei fehlgeschlagener Temp-Probe vor dem Experiment ab", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "harness-temp-broken-"));
  cleanup.push(base);
  const file = path.join(base, "not-a-directory");
  fs.writeFileSync(file, "x");
  process.env.HARNESS_TMPDIR = file;

  assert.throws(() => prepareHarnessTempEnvironment(), InfrastructureError);
});

test("räumt nur Scratch-Einträge jenseits der Retention", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-temp-retention-"));
  cleanup.push(root);
  const stale = path.join(root, "jest_rs");
  const fresh = path.join(root, "vh-artifacts-aktuell");
  fs.mkdirSync(stale);
  fs.writeFileSync(path.join(stale, "cache.bin"), "x");
  fs.mkdirSync(fresh);
  const old = Date.now() - 30 * 24 * 60 * 60 * 1000;
  fs.utimesSync(stale, old / 1000, old / 1000);

  const removed = pruneHarnessTempEntries(root, 7);

  assert.deepEqual(removed, [stale]);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
});

test("deaktivierte Retention räumt nichts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-temp-retention-off-"));
  cleanup.push(root);
  const stale = path.join(root, "alt");
  fs.mkdirSync(stale);
  const old = Date.now() - 90 * 24 * 60 * 60 * 1000;
  fs.utimesSync(stale, old / 1000, old / 1000);

  assert.deepEqual(pruneHarnessTempEntries(root, 0), []);
  assert.equal(fs.existsSync(stale), true);
});

test("prepareHarnessTempEnvironment räumt Altbestand des Scratch-Roots", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "harness-temp-prune-"));
  cleanup.push(base);
  const root = path.join(base, `masterarbeit-harness-${process.getuid?.() ?? ""}`);
  fs.mkdirSync(root, { recursive: true });
  const stale = path.join(root, "jest_rs");
  fs.mkdirSync(stale);
  const old = Date.now() - 30 * 24 * 60 * 60 * 1000;
  fs.utimesSync(stale, old / 1000, old / 1000);
  process.env.HARNESS_TMPDIR = base;
  process.env.HARNESS_TMP_RETENTION_DAYS = "7";

  const resolved = prepareHarnessTempEnvironment();

  assert.equal(resolved, path.join(root, `session-${process.pid}`));
  assert.equal(fs.existsSync(stale), false);
});

test("räumt Scratch-Sessions beendeter Prozesse sofort", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-temp-sessions-"));
  cleanup.push(root);
  const stale = path.join(root, "session-99999999");
  const unrelated = path.join(root, "yarn-cache");
  fs.mkdirSync(stale);
  fs.mkdirSync(unrelated);

  assert.deepEqual(pruneHarnessTempEntries(root, 0), [stale]);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(unrelated), true);
});

test("erkennt Fork-Druck an den realen Meldungen des PID-Limits", () => {
  assert.equal(
    isForkPressure(
      "Dependency-Klon konnte nicht beschreibbar gemacht werden: find: cannot fork: Resource temporarily unavailable\n",
    ),
    true,
  );
  assert.equal(isForkPressure("error Error: spawn /bin/sh EAGAIN"), true);
  assert.equal(
    isForkPressure("runtime: failed to create new OS thread (have 7 already; errno=11)"),
    true,
  );
  assert.equal(isForkPressure("pthread_create: Resource temporarily unavailable"), true);
  // Der abgebrochene Thread-Start der Node-Laufzeit gehört zur selben Ressourcenfamilie und
  // qualifiziert den Versuch für die Job-Wiederholung mit Worker-Pause.
  assert.equal(isForkPressure(UV_THREAD_CRASH), true);
  assert.equal(isForkPressure("ENOENT"), false);
  assert.equal(isForkPressure(""), false);
  assert.equal(isForkPressure(null), false);
});

test("erkennt den Toolchain-Absturz an uv_thread_create", () => {
  assert.equal(isInfrastructureFailure(UV_THREAD_CRASH, 134), true);
});

test("erkennt den Abbruch mit nativem Stacktrace als Infrastrukturfehler", () => {
  assert.equal(isInfrastructureFailure(NODE_ABORT_CRASH, 134), true);
  assert.equal(isInfrastructureFailure("Aborted (core dumped)\n", 134), false);
});

test("wertet einen signalgekillten Prozess ohne Timeout als Infrastrukturfehler", () => {
  assert.equal(isInfrastructureFailure("npm error command failed\n", null), true);
});

test("wertet harnessseitige Abbrüche nie als Infrastrukturfehler", () => {
  assert.equal(isInfrastructureFailure(UV_THREAD_CRASH, null, "ETIMEDOUT"), false);
  assert.equal(isInfrastructureFailure("", null, "ETIMEDOUT"), false);
  assert.equal(isInfrastructureFailure(UV_THREAD_CRASH, null, "ENOBUFS"), false);
});

test("lässt echte TS-Diagnosen unberührt, auch neben einem Absturz", () => {
  const output = `src/app.tsx(12,3): error TS2307: Cannot find module './x'.\n${NODE_ABORT_CRASH}`;
  assert.equal(isInfrastructureFailure(output, 134), false);
  assert.equal(isInfrastructureFailure(output, null), false);
});

test("klassifiziert einen als Exit-Code durchgereichten Laufzeitabsturz als Thread-Erschöpfung", () => {
  assert.equal(
    classifyInfrastructureFailure({
      spawnErrorCode: null,
      signal: null,
      stderr: UV_THREAD_CRASH,
      reportPresent: false,
      reportParsed: false,
    }),
    "thread-exhaustion",
  );
  assert.equal(
    classifyInfrastructureFailure({
      spawnErrorCode: null,
      signal: null,
      stderr: NODE_ABORT_CRASH,
      reportPresent: false,
      reportParsed: false,
    }),
    "thread-exhaustion",
  );
});

test("lässt einen Absturz neben echten TS-Diagnosen unklassifiziert", () => {
  assert.equal(
    classifyInfrastructureFailure({
      spawnErrorCode: null,
      signal: null,
      stderr: `src/app.tsx(12,3): error TS2307: Cannot find module './x'.\n${UV_THREAD_CRASH}`,
      reportPresent: false,
      reportParsed: false,
    }),
    null,
  );
});

test("Timeout und Signal behalten Vorrang vor der Absturzsignatur", () => {
  assert.equal(
    classifyInfrastructureFailure({
      spawnErrorCode: "ETIMEDOUT",
      signal: "SIGKILL",
      stderr: UV_THREAD_CRASH,
      reportPresent: false,
      reportParsed: false,
    }),
    "test-timeout",
  );
});

test("führt die neue Fehlerart als Infrastrukturfehler des Testlaufs", () => {
  assert.equal(isInfrastructureTestFailure("thread-exhaustion"), true);
  assert.equal(isInfrastructureTestFailure("runner-process-error"), false);
});
