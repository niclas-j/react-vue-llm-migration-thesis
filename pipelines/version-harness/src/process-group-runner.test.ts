import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const RUNNER = fileURLToPath(new URL("./process-group-runner.mjs", import.meta.url));

test("beendet bei Timeout auch Enkelprozesse der gestarteten Prozessgruppe", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-process-group-"));
  const marker = path.join(root, "orphan.txt");
  const grandchild = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "orphan"), 800)`;
  const parent = [
    'const { spawn } = require("node:child_process");',
    `spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });`,
    "setInterval(() => {}, 1000);",
  ].join("\n");

  const result = spawnSync(process.execPath, [RUNNER, "100", process.execPath, "-e", parent], {
    encoding: "utf8",
    timeout: 8_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 900));

  assert.equal(result.status, 124);
  assert.equal(fs.existsSync(marker), false);
  fs.rmSync(root, { recursive: true, force: true });
});
