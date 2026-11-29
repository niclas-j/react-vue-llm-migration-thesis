import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { matchableFiles } from "./resource-files.js";

test("nimmt importierbare JSON-Ressourcen in das Vorher-Matching auf", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-resources-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "dependency"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "component.ts"), "export const value = 1;\n");
  fs.writeFileSync(path.join(root, "src", "messages.json"), "{}\n");
  fs.writeFileSync(path.join(root, "node_modules", "dependency", "package.json"), "{}\n");

  try {
    assert.deepEqual(matchableFiles(root).sort(), ["src/component.ts", "src/messages.json"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
