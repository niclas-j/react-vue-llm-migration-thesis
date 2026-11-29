import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendStackFrames } from "../../experiment-core/src/index.js";
import { runScopedAsync } from "../../version-harness/src/run.js";
import { FailureContextState, failureContextBlock } from "./failure-context.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const FILES: Record<string, string> = {
  "package.json": `${JSON.stringify({ name: "frames", private: true, type: "module" })}\n`,
  "src/lib/count.ts": [
    "export interface Box {",
    "  items?: string[];",
    "}",
    "",
    "export function countItems(box: Box): number {",
    "  return box.items!.length;",
    "}",
    "",
  ].join("\n"),
  "src/useThing.ts": [
    'import { countItems, type Box } from "./lib/count";',
    "",
    "export function useThing(box: Box) {",
    "  const total = countItems(box);",
    "  return { total };",
    "}",
    "",
  ].join("\n"),
  "tests/helper.ts": [
    'import { useThing } from "../src/useThing";',
    "export function callThrough(box: any) {",
    "  return useThing(box);",
    "}",
    "",
  ].join("\n"),
  "tests/thing.test.ts": [
    'import { expect, test } from "vitest";',
    'import { callThrough } from "./helper";',
    "",
    'test("runtime error in module", () => {',
    "  expect(callThrough({}).total).toBe(0);",
    "});",
    'test("plain assertion", () => {',
    "  expect(1).toBe(2);",
    "});",
    "",
  ].join("\n"),
};

/** Working tree with the real vitest of this package, so the report is the runner's own. */
function workspace(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "frames-vitest-")));
  roots.push(root);
  for (const [file, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  fs.symlinkSync(path.resolve(import.meta.dirname, "..", "node_modules"), `${root}/node_modules`);
  return root;
}

const PLAN = { runner: "vitest", scriptName: "test", reportScriptName: "test", directScoped: true };
const TESTS = ["tests/thing.test.ts"];
const RUNTIME_FAILURE =
  "runtime error in module: TypeError: Cannot read properties of undefined (reading 'length')";

describe("stack frames from a real vitest JSON report", () => {
  it("names the source-mapped frames of working-tree files, never the test files", async () => {
    const ws = workspace();
    // `tests/helper.ts` stands in for a sealed test helper of the task.
    const feedback = { stackFrames: { excluded: new Set([...TESTS, "tests/helper.ts"]) } };
    const run = await runScopedAsync(
      ws,
      PLAN as any,
      TESTS,
      120_000,
      ".",
      undefined,
      undefined,
      {},
      feedback,
    );

    expect(run.execError).toBe(false);
    expect(run.numFailed).toBe(2);
    expect(run.assertionFailures[0].split("\n")[0]).toBe(RUNTIME_FAILURE);
    expect(run.failureStackFrames).toEqual([
      ["    at countItems (src/lib/count.ts:6:21)", "    at useThing (src/useThing.ts:4:17)"],
      [],
    ]);
  }, 180_000);

  it("reports as before without the option", async () => {
    const ws = workspace();
    const run = await runScopedAsync(ws, PLAN as any, TESTS, 120_000);

    expect(run.numFailed).toBe(2);
    expect("failureStackFrames" in run).toBe(false);
    expect(run.assertionFailures.join("\n")).not.toMatch(/src\/lib\/count\.ts/);
  }, 180_000);
});

describe("failureContextFiles reads the appended frames", () => {
  it("shows the file a frame points to and skips files the model already has", () => {
    const ws = workspace();
    const text = appendStackFrames(RUNTIME_FAILURE, [
      "    at countItems (src/lib/count.ts:6:21)",
      "    at useThing (src/useThing.ts:4:17)",
    ]);
    const block = failureContextBlock({
      text,
      workspace: ws,
      packageRoot: ".",
      excluded: new Set(["src/useThing.ts", ...TESTS]),
      state: new FailureContextState(),
    });

    expect(block.files).toEqual([{ path: "src/lib/count.ts", from: 1, to: 7 }]);
    expect(block.text).toContain("6|   return box.items!.length;");
    expect(block.text).not.toContain("useThing.ts");
  });
});
