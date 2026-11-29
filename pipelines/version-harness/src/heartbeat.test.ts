import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { spawnCollect, type StallWatch } from "../../experiment-core/src/child-process.js";
import { classifyInfrastructureFailure } from "../../experiment-core/src/infrastructure.js";
import { withOpensslLegacyProvider } from "./environment-repairs.js";
import {
  HEARTBEAT_DIR_VARIABLE,
  HEARTBEAT_PRELOAD,
  validationProcessEnvironment,
  withHeartbeatPreload,
  withoutNodeDumpOptions,
} from "./validation-environment.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporary(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "heartbeat-")));
  roots.push(root);
  return root;
}

// The preload beats once per second; the stall value has to stay clear of that.
const STALL_MS = 2_500;
const LIMIT_MS = 30_000;
const IDLE_MS = STALL_MS + 1_500;

function script(root: string, name: string, source: string): string {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}

async function watched(command: string, args: string[], root: string) {
  const heartbeatDir = path.join(root, "beats");
  fs.mkdirSync(heartbeatDir);
  const stall: StallWatch = { heartbeatDir, stallMs: STALL_MS, pollMs: 100 };
  const started = Date.now();
  const result = await spawnCollect(command, args, {
    cwd: root,
    timeoutMs: LIMIT_MS,
    killSignal: "SIGKILL",
    env: withHeartbeatPreload(validationProcessEnvironment(), heartbeatDir),
    stall,
  });
  return { result, heartbeatDir, elapsedMs: Date.now() - started };
}

test("a blocked event loop ends the run like the time limit", { timeout: 20_000 }, async () => {
  const root = temporary();
  const blocked = script(root, "blocked.cjs", "setTimeout(() => { while (true) {} }, 200);\n");
  const { result, elapsedMs } = await watched(process.execPath, [blocked], root);

  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  assert.equal(code, "ETIMEDOUT");
  assert.equal(result.status, null);
  assert.equal(result.signal, "SIGKILL");
  assert.ok(elapsedMs < LIMIT_MS / 2, String(elapsedMs));
  const observation = result.stallObservation!;
  assert.equal(observation.stall?.pid, result.pid);
  assert.ok(observation.stall!.silentMs > STALL_MS, String(observation.stall!.silentMs));
  assert.equal(observation.maxHeartbeatGapMs, observation.stall!.silentMs);
  assert.equal(
    classifyInfrastructureFailure({
      spawnErrorCode: code,
      signal: result.signal,
      stderr: result.stderr,
      reportPresent: false,
      reportParsed: false,
    }),
    "test-timeout",
  );
});

test("an idle process with a free event loop is not a stall", { timeout: 20_000 }, async () => {
  const root = temporary();
  const idle = script(root, "idle.cjs", `setTimeout(() => process.exit(0), ${IDLE_MS});\n`);
  const { result, heartbeatDir, elapsedMs } = await watched(process.execPath, [idle], root);

  assert.equal(result.status, 0);
  assert.equal(result.error, undefined);
  assert.ok(elapsedMs >= IDLE_MS, String(elapsedMs));
  assert.equal(result.stallObservation?.stall, undefined);
  assert.ok(result.stallObservation!.maxHeartbeatGapMs > 0);
  assert.ok(result.stallObservation!.maxHeartbeatGapMs < STALL_MS);
  // The exit handler removed the heartbeat.
  assert.deepEqual(fs.readdirSync(heartbeatDir), []);
});

test("a process without heartbeat runs until its own end", { timeout: 20_000 }, async () => {
  const root = temporary();
  const { result, heartbeatDir } = await watched("sleep", [String(IDLE_MS / 1000)], root);

  assert.equal(result.status, 0);
  assert.deepEqual(result.stallObservation, { maxHeartbeatGapMs: 0 });
  assert.deepEqual(fs.readdirSync(heartbeatDir), []);
});

test("workers that exit or are killed leave no stall behind", { timeout: 20_000 }, async () => {
  const root = temporary();
  script(root, "worker.cjs", "setTimeout(() => process.exit(0), Number(process.argv[2]));\n");
  const parent = script(
    root,
    "parent.cjs",
    [
      'const { fork } = require("node:child_process");',
      'const done = fork("./worker.cjs", ["300"]);',
      'const killed = fork("./worker.cjs", ["60000"]);',
      'setTimeout(() => killed.kill("SIGKILL"), 600);',
      "process.stdout.write(`${done.pid} ${killed.pid}`);",
      `setTimeout(() => process.exit(0), ${IDLE_MS});`,
      "",
    ].join("\n"),
  );
  const { result, heartbeatDir } = await watched(process.execPath, [parent], root);

  assert.equal(result.status, 0);
  assert.equal(result.stallObservation?.stall, undefined);
  assert.ok(result.stallObservation!.maxHeartbeatGapMs < STALL_MS);
  // Only the killed worker could not remove its file; its pid is dead and therefore ignored.
  const [, killedPid] = result.stdout.split(" ");
  assert.deepEqual(fs.readdirSync(heartbeatDir), [killedPid]);
});

test("a killed worker that stays a zombie is not a stall", { timeout: 20_000 }, async () => {
  const root = temporary();
  const suicide = script(
    root,
    "suicide.cjs",
    'setTimeout(() => process.kill(process.pid, "SIGKILL"), 300);\n',
  );
  // `sleep` inherits the node child through exec and never reaps it.
  const { result, heartbeatDir } = await watched(
    "/bin/sh",
    ["-c", `"$0" "$1" & exec sleep ${IDLE_MS / 1000}`, process.execPath, suicide],
    root,
  );

  assert.equal(result.status, 0);
  assert.equal(result.stallObservation?.stall, undefined);
  assert.equal(fs.readdirSync(heartbeatDir).length, 1);
});

test("a blocked fork worker is found next to a healthy parent", { timeout: 20_000 }, async () => {
  const root = temporary();
  script(root, "worker.cjs", "setTimeout(() => { while (true) {} }, 200);\n");
  const parent = script(
    root,
    "parent.cjs",
    [
      'const { fork } = require("node:child_process");',
      'const worker = fork("./worker.cjs");',
      "process.stdout.write(String(worker.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  const { result, elapsedMs } = await watched(process.execPath, [parent], root);

  assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, "ETIMEDOUT");
  assert.ok(elapsedMs < LIMIT_MS / 2, String(elapsedMs));
  assert.equal(result.stallObservation?.stall?.pid, Number(result.stdout));
  assert.notEqual(result.stallObservation?.stall?.pid, result.pid);
});

test("fake timers and a mocked fs do not stop the heartbeat", { timeout: 20_000 }, async () => {
  const root = temporary();
  const mocked = script(
    root,
    "mocked.cjs",
    [
      'const fs = require("node:fs");',
      "const { statSync, readdirSync } = fs;",
      "const realTimeout = setTimeout;",
      "const dir = process.env.VH_HEARTBEAT_DIR;",
      'const refuse = () => { throw new Error("mocked"); };',
      "globalThis.setInterval = refuse;",
      "globalThis.setTimeout = refuse;",
      "globalThis.clearInterval = refuse;",
      "fs.writeFileSync = refuse;",
      "fs.unlinkSync = refuse;",
      "Date.now = () => 0;",
      "const first = statSync(`${dir}/${process.pid}`).mtimeMs;",
      "realTimeout(() => {",
      "  const later = statSync(`${dir}/${process.pid}`).mtimeMs;",
      "  process.stdout.write(JSON.stringify({ advancedMs: later - first }));",
      "  process.exitCode = 0;",
      `}, ${IDLE_MS});`,
      "",
    ].join("\n"),
  );
  const { result, heartbeatDir } = await watched(process.execPath, [mocked], root);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stallObservation?.stall, undefined);
  assert.ok(result.stallObservation!.maxHeartbeatGapMs < STALL_MS);
  assert.ok(JSON.parse(result.stdout).advancedMs >= IDLE_MS - 1_500, result.stdout);
  // The captured unlinkSync still removed the file on exit.
  assert.deepEqual(fs.readdirSync(heartbeatDir), []);
});

test("the preload stays silent without the variable and in worker threads", async () => {
  const root = temporary();
  const heartbeatDir = path.join(root, "beats");
  fs.mkdirSync(heartbeatDir);
  const env = withHeartbeatPreload(validationProcessEnvironment(), heartbeatDir);
  const count = script(
    root,
    "count.cjs",
    [
      'const { Worker, isMainThread, parentPort } = require("node:worker_threads");',
      'const fs = require("node:fs");',
      "if (isMainThread) {",
      "  const worker = new Worker(__filename);",
      '  worker.on("message", (files) => process.stdout.write(JSON.stringify(files)));',
      "} else {",
      "  parentPort.postMessage(fs.readdirSync(process.env.LIST_DIR));",
      "}",
      "",
    ].join("\n"),
  );

  const withVariable = await spawnCollect(process.execPath, [count], {
    cwd: root,
    env: { ...env, LIST_DIR: heartbeatDir },
  });
  assert.equal(withVariable.status, 0, withVariable.stderr);
  assert.deepEqual(JSON.parse(withVariable.stdout), [String(withVariable.pid)]);
  assert.equal(withVariable.stderr, "");

  const { [HEARTBEAT_DIR_VARIABLE]: _unset, ...withoutVariable } = env;
  const silent = await spawnCollect(process.execPath, [count], {
    cwd: root,
    env: { ...withoutVariable, LIST_DIR: heartbeatDir },
  });
  assert.equal(silent.status, 0, silent.stderr);
  assert.deepEqual(JSON.parse(silent.stdout), []);
});

test("the heartbeat preload extends NODE_OPTIONS and survives the OpenSSL retry", () => {
  const dir = "/var/tmp/beats";
  const option = `--require ${HEARTBEAT_PRELOAD}`;
  const base = validationProcessEnvironment({ NODE_OPTIONS: "--report-on-signal" }, 1_024);
  for (const environment of [base, withoutNodeDumpOptions(base)]) {
    const env = withHeartbeatPreload(environment, dir);
    assert.equal(env.NODE_OPTIONS, `${environment.NODE_OPTIONS} ${option}`);
    assert.match(env.NODE_OPTIONS!, /--max-old-space-size=1024 /);
    assert.match(env.NODE_OPTIONS!, /cpu-limit-preload\.cjs /);
    assert.equal(env[HEARTBEAT_DIR_VARIABLE], dir);
    assert.equal(withHeartbeatPreload(env, dir).NODE_OPTIONS, env.NODE_OPTIONS);
    assert.equal(
      withOpensslLegacyProvider(env).NODE_OPTIONS,
      `${env.NODE_OPTIONS} --openssl-legacy-provider`,
    );
  }
  assert.match(base.NODE_OPTIONS!, /--report-on-signal/);
  assert.doesNotMatch(
    withHeartbeatPreload(withoutNodeDumpOptions(base), dir).NODE_OPTIONS!,
    /--report-on-signal/,
  );
});

test("an already present heartbeat preload is not added twice", () => {
  const dir = "/var/tmp/beats";
  for (const present of [`--require=${HEARTBEAT_PRELOAD}`, `--require ${HEARTBEAT_PRELOAD}`]) {
    const nodeOptions = `--max-old-space-size=512 ${present}`;
    assert.equal(
      withHeartbeatPreload({ NODE_OPTIONS: nodeOptions }, dir).NODE_OPTIONS,
      nodeOptions,
    );
  }
  // A bare path without a preceding --require is not a preload.
  assert.equal(
    withHeartbeatPreload({ NODE_OPTIONS: HEARTBEAT_PRELOAD }, dir).NODE_OPTIONS,
    `${HEARTBEAT_PRELOAD} --require ${HEARTBEAT_PRELOAD}`,
  );
});

test("a preload path that NODE_OPTIONS cannot carry is rejected", () => {
  for (const preload of ["/opt/my harness/p.cjs", '/opt/"q"/p.cjs', "/opt/it's/p.cjs"]) {
    assert.throws(
      () => withHeartbeatPreload({}, "/var/tmp/beats", preload),
      /heartbeat preload path must not contain whitespace, quotes or backslashes/,
      preload,
    );
  }
  assert.throws(() => withHeartbeatPreload({}, "beats"), /must be absolute/);
  // The directory travels in its own variable and may carry any character.
  const env = withHeartbeatPreload({}, "/var/tmp/my beats/it's");
  assert.equal(env[HEARTBEAT_DIR_VARIABLE], "/var/tmp/my beats/it's");
});
