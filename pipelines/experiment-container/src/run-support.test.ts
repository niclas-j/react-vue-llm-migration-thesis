import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, test } from "vitest";
import { cleanUpPrewarmedStoresAfterRun } from "./run-support.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function unpackedStore() {
  fs.mkdirSync("/var/tmp", { recursive: true });
  const root = fs.mkdtempSync(path.join("/var/tmp", "run-support-test-"));
  roots.push(root);
  const archive = path.join(root, "stores.tar.zst");
  fs.writeFileSync(archive, "x");
  const dependencyRoot = path.join(root, "work", "prewarmed", "migration-dependencies");
  fs.mkdirSync(dependencyRoot, { recursive: true });
  fs.mkdirSync(path.join(root, "work", "prewarmed", "migration-runtimes"));
  return {
    dependencyRoot,
    env: { MIGRATION_PREWARMED_ARCHIVE: archive, MIGRATION_DEPENDENCY_ROOT: dependencyRoot },
  };
}

test("removes the unpacked stores after the run by default", () => {
  const { dependencyRoot, env } = unpackedStore();
  cleanUpPrewarmedStoresAfterRun(env);
  expect(fs.existsSync(path.dirname(dependencyRoot))).toBe(false);
});

test("keeps the unpacked stores when the host asks for reuse", () => {
  const { dependencyRoot, env } = unpackedStore();
  cleanUpPrewarmedStoresAfterRun({ ...env, MIGRATION_PREWARMED_KEEP: "1" });
  expect(fs.existsSync(dependencyRoot)).toBe(true);
  expect(fs.existsSync(path.join(path.dirname(dependencyRoot), "migration-runtimes"))).toBe(true);
});
