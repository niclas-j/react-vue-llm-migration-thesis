import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { isYarnBerry } from "./yarn-runtime.js";

test("erkennt Yarn Berry ohne packageManager-Deklaration", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-yarn-berry-"));
  try {
    fs.writeFileSync(path.join(root, "package.json"), "{}\n");
    fs.writeFileSync(path.join(root, "yarn.lock"), "__metadata:\n  version: 6\n");
    assert.equal(isYarnBerry(root), true);
    fs.writeFileSync(path.join(root, "yarn.lock"), "# yarn lockfile v1\n");
    assert.equal(isYarnBerry(root), false);
    fs.writeFileSync(path.join(root, ".yarnrc.yml"), "nodeLinker: node-modules\n");
    assert.equal(isYarnBerry(root), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
