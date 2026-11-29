import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "vitest";
import { spawnCollect } from "../../experiment-core/src/child-process.js";
import { resolveWithin, withoutCoreDumps } from "./run.js";

test("verwirft absolute und aus dem Worktree ausbrechende Artefaktpfade", () => {
  const root = path.resolve("/tmp/version-harness-tree");
  assert.equal(resolveWithin(root, "packages/ui", "Paketroot"), path.join(root, "packages/ui"));
  assert.throws(
    () => resolveWithin(root, "../../etc/passwd", "Datei"),
    /verlässt die erlaubte Wurzel/,
  );
  assert.throws(() => resolveWithin(root, "/etc/passwd", "Datei"), /absoluter/);
});

test("startet den Testrunner ohne Core-Dump und reicht Argumente unverändert durch", async () => {
  const [command, args] = withoutCoreDumps("/bin/sh", [
    "-c",
    'ulimit -c; printf "%s|" "$@"',
    "sh",
    "a b",
    "$HOME",
  ]);
  const result = await spawnCollect(command, args);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "0\na b|$HOME|");
});
