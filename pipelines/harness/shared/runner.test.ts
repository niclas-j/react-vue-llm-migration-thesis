import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { knownClosureDefect, runVitest, typecheckAsync } from "./runner.js";

const roots: string[] = [];

function executable(scaffold: string, name: string, source: string): string {
  const target = path.join(scaffold, "node_modules", ".bin", name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 });
  return target;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("Runner verwenden die verlinkten lokalen Binaries ohne npx-Zwischenprozess", async () => {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "framework-runner-bin-"));
  roots.push(scaffold);
  const vitest = executable(
    scaffold,
    "vitest",
    `const fs = require("node:fs");
const output = process.argv.find((value) => value.startsWith("--outputFile="))?.slice(13);
fs.writeFileSync(output, JSON.stringify({
  success: true,
  numTotalTests: 1,
  numPassedTests: 1,
  numFailedTests: 0,
  testResults: [],
}));`,
  );
  executable(scaffold, "tsc", "process.exit(0);");

  const run = runVitest(scaffold);
  assert.equal(run.ok, true);
  assert.equal(run.telemetry.command, vitest);
  assert.equal((await typecheckAsync(scaffold, "react")).ok, true);
});

test("typecheckAsync behandelt einen normalen tsc-Exitcode als statischen Fehler", async () => {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "framework-runner-tsc-exit-"));
  roots.push(scaffold);
  executable(
    scaffold,
    "tsc",
    `process.stderr.write("src/example.ts(1,1): error TS1003: Identifier expected.\\n");
process.exit(2);`,
  );

  const result = await typecheckAsync(scaffold, "react");

  assert.equal(result.ok, false);
  assert.match(result.stderr, /TS1003/);
});

test("runVitest gibt den Status jedes Testfalls für C2-Telemetrie zurück", () => {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "framework-runner-test-cases-"));
  roots.push(scaffold);
  executable(
    scaffold,
    "vitest",
    `const fs = require("node:fs");
const output = process.argv.find((value) => value.startsWith("--outputFile="))?.slice(13);
fs.writeFileSync(output, JSON.stringify({
  success: false,
  numTotalTests: 2,
  numPassedTests: 1,
  numFailedTests: 1,
  testResults: [{
    name: "/tmp/example.spec.ts",
    status: "failed",
    assertionResults: [
      { title: "sensitiv", status: "failed", failureMessages: ["Expected 1"] },
      { title: "insensitiv", status: "passed", failureMessages: [] }
    ]
  }]
}));`,
  );

  const run = runVitest(scaffold);

  assert.deepEqual(run.testCases, [
    {
      file: "/tmp/example.spec.ts",
      title: "sensitiv",
      status: "failed",
      failureMessage: "Expected 1",
    },
    { file: "/tmp/example.spec.ts", title: "insensitiv", status: "passed" },
  ]);
});

test("knownClosureDefect wertet Assets mit Vite-Query als Asset", () => {
  assert.equal(knownClosureDefect({ unresolvedImports: ["../assets/Logo.svg?react"] }), null);
  assert.equal(
    knownClosureDefect({ unresolvedImports: ["../assets/Logo.svg?react", "./missing"] }),
    "./missing",
  );
});
