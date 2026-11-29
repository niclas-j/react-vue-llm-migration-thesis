import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { planPostPassChecks, runPostPassValidation } from "./post-pass-validation.js";

function fixture(scripts: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-post-pass-"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts }, null, 2));
  fs.writeFileSync(path.join(root, "package-lock.json"), "{}");
  return root;
}

test("plant separaten Typecheck vor dem Build", () => {
  const root = fixture({ "test:types": "tsc --noEmit", build: "unbuild" });
  try {
    assert.deepEqual(planPostPassChecks(root), [
      { stage: "typecheck", scriptName: "test:types" },
      { stage: "build", scriptName: "build" },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("führt einen bereits im Build enthaltenen Typecheck nicht doppelt aus", () => {
  const root = fixture({
    "type-check": "vue-tsc --noEmit",
    build: 'run-p type-check "build-only {@}" --',
  });
  try {
    assert.deepEqual(planPostPassChecks(root), [{ stage: "build", scriptName: "build" }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("klassifiziert einen nativen Typecheck-Fehler und stoppt vor dem Build", () => {
  const root = fixture({ typecheck: "tsc --noEmit", build: "vite build" });
  const calls: string[] = [];
  try {
    const result = runPostPassValidation({
      tree: root,
      packageRoot: ".",
      round: 2,
      logDir: root,
      timeout: 1000,
      run(command, args) {
        calls.push([command, ...args].join(" "));
        return {
          pid: 1,
          output: [],
          stdout: "",
          stderr: "TS2322: Type 'string' is not assignable",
          status: 2,
          signal: null,
          error: undefined,
        };
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure?.errorKind, "typecheck-failed");
    assert.equal(result.failure?.infrastructureKind, null);
    assert.equal(calls.length, 1);
    assert.match(fs.readFileSync(path.join(root, "post-pass-r2-typecheck.log"), "utf8"), /TS2322/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("führt Typecheck und Build bei Erfolg jeweils genau einmal aus", () => {
  const root = fixture({ typecheck: "tsc --noEmit", build: "vite build" });
  const calls: string[] = [];
  try {
    const result = runPostPassValidation({
      tree: root,
      packageRoot: ".",
      round: 1,
      logDir: root,
      timeout: 1000,
      run(command, args) {
        calls.push([command, ...args].join(" "));
        return {
          pid: 1,
          output: [],
          stdout: "ok",
          stderr: "",
          status: 0,
          signal: null,
          error: undefined,
        };
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.checks.map((check) => check.stage),
      ["typecheck", "build"],
    );
    assert.equal(calls.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt einen TypeScript-Fehler innerhalb eines kombinierten Buildskripts", () => {
  const root = fixture({ build: "tsc && vite build" });
  try {
    const result = runPostPassValidation({
      tree: root,
      packageRoot: ".",
      round: 1,
      logDir: root,
      timeout: 1000,
      run() {
        return {
          pid: 1,
          output: [],
          stdout: "src/a.ts(1,1): error TS2322: falscher Typ",
          stderr: "",
          status: 2,
          signal: null,
          error: undefined,
        };
      },
    });
    assert.equal(result.failure?.stage, "build");
    assert.equal(result.failure?.errorKind, "typecheck-failed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("das npm-Echo des Buildskripts macht einen Rollup-Resolve-Fehler nicht zum Typecheck-Fehler", () => {
  const root = fixture({ build: "vite build && vue-tsc --emitDeclarationOnly" });
  try {
    const result = runPostPassValidation({
      tree: root,
      packageRoot: ".",
      round: 1,
      logDir: root,
      timeout: 1000,
      run() {
        return {
          pid: 1,
          output: [],
          stdout:
            "\n> paket@1.0.0 build\n> vite build && vue-tsc --emitDeclarationOnly\n\n" +
            '[rpt2] "ensureElementInViewport" is not exported by "src/shared.ts", ' +
            'imported by "src/SelectSingle.vue"\n',
          stderr: "",
          status: 1,
          signal: null,
          error: undefined,
        };
      },
    });
    assert.equal(result.failure?.stage, "build");
    assert.equal(result.failure?.errorKind, "build-failed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("eine echte TS-Diagnose neben dem npm-Echo bleibt typecheck-failed", () => {
  const root = fixture({ build: "vite build && vue-tsc --emitDeclarationOnly" });
  try {
    const result = runPostPassValidation({
      tree: root,
      packageRoot: ".",
      round: 1,
      logDir: root,
      timeout: 1000,
      run() {
        return {
          pid: 1,
          output: [],
          stdout:
            "\n> paket@1.0.0 build\n> vite build && vue-tsc --emitDeclarationOnly\n\n" +
            "src/SelectMulti.vue(12,5): error TS2322: falscher Typ\n",
          stderr: "",
          status: 1,
          signal: null,
          error: undefined,
        };
      },
    });
    assert.equal(result.failure?.stage, "build");
    assert.equal(result.failure?.errorKind, "typecheck-failed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("wiederholt einen OpenSSL-3-Buildabbruch einmal mit Legacy-Provider", () => {
  const root = fixture({ build: "vue-cli-service build" });
  fs.writeFileSync(path.join(root, ".vh-installed"), JSON.stringify({ node: "node@18 (npx)" }));
  const nodeOptions: Array<string | undefined> = [];
  try {
    const result = runPostPassValidation({
      tree: root,
      packageRoot: ".",
      round: 1,
      logDir: root,
      timeout: 1000,
      run(_command, _args, options) {
        nodeOptions.push(options.env?.NODE_OPTIONS);
        const repaired = options.env?.NODE_OPTIONS?.includes("--openssl-legacy-provider");
        return {
          pid: 1,
          output: [],
          stdout: "",
          stderr: repaired ? "" : "Error: error:0308010C:digital envelope routines::unsupported",
          status: repaired ? 0 : 1,
          signal: null,
          error: undefined,
        };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(nodeOptions.length, 2);
    assert.deepEqual(result.checks[0].environmentRepairs, ["openssl-legacy-provider"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("wiederholt den OpenSSL-Abbruch unter Node 16 nicht (Flag dort unzulässig)", () => {
  const root = fixture({ build: "vue-cli-service build" });
  fs.writeFileSync(path.join(root, ".vh-installed"), JSON.stringify({ node: "node@16 (npx)" }));
  let calls = 0;
  try {
    const result = runPostPassValidation({
      tree: root,
      packageRoot: ".",
      round: 1,
      logDir: root,
      timeout: 1000,
      run() {
        calls += 1;
        return {
          pid: 1,
          output: [],
          stdout: "",
          stderr: "Error: error:0308010C:digital envelope routines::unsupported",
          status: 1,
          signal: null,
          error: undefined,
        };
      },
    });
    assert.equal(result.ok, false);
    assert.equal(calls, 1);
    assert.equal(result.checks[0].environmentRepairs, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
