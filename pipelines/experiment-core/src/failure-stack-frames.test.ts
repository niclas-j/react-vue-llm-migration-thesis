import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "vitest";
import {
  FAILURE_STACK_FRAME_LIMIT,
  appendStackFrames,
  extractWorkspaceStackFrames,
  isTestPath,
} from "./failure-stack-frames.js";
import { renderMigrationPromptTemplate } from "./migration-task.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stack-frames-")));
  roots.push(root);
  return root;
}

const NONE: ReadonlySet<string> = new Set();
const HEAD = "TypeError: Cannot read properties of undefined (reading 'length')";

/** Shape of a `failureMessages` entry as vitest 4.1 writes it to the JSON report (absolute paths
 *  for transformed modules, `file://` URLs for the runner's own modules). */
function vitestMessage(ws: string, runner: string): string {
  return [
    HEAD,
    `    at countItems (${ws}/src/lib/count.ts:6:21)`,
    `    at ${ws}/src/useThing.ts:7:56`,
    "    at Array.map (<anonymous>)",
    `    at viaArrow (${ws}/src/useThing.ts:7:45)`,
    `    at callThrough (${ws}/tests/helper.ts:3:10)`,
    `    at ${ws}/tests/thing.test.ts:12:10`,
    `    at file://${runner}/node_modules/@vitest/runner/dist/chunk-artifact.js:302:11`,
    "    at new Promise (<anonymous>)",
    `    at runWithCancel (file://${runner}/node_modules/@vitest/runner/dist/chunk-artifact.js:2323:10)`,
    "    at processTicksAndRejections (node:internal/process/task_queues:104:5)",
  ].join("\n");
}

test("keeps symbol and no-symbol frames of working-tree files in order, relative to the root", () => {
  const ws = workspace();
  assert.deepEqual(
    extractWorkspaceStackFrames([vitestMessage(ws, "/opt/harness")], {
      workspace: ws,
      excluded: new Set(["tests/thing.test.ts", "tests/helper.ts"]),
    }),
    [
      "    at countItems (src/lib/count.ts:6:21)",
      "    at src/useThing.ts:7:56",
      "    at viaArrow (src/useThing.ts:7:45)",
    ],
  );
});

test("handles file:// URLs, including encoded characters and a query suffix", () => {
  const ws = workspace();
  const url = pathToFileURL(path.join(ws, "src", "my module.ts")).href;
  assert.match(url, /my%20module/);
  assert.deepEqual(
    extractWorkspaceStackFrames(
      [`${HEAD}\n    at load (${url}:3:9)\n    at file://${ws}/src/b.ts?v=123:4:1`],
      { workspace: ws, excluded: NONE },
    ),
    ["    at load (src/my module.ts:3:9)", "    at src/b.ts:4:1"],
  );
});

test("drops frames under node_modules, also inside the working tree", () => {
  const ws = workspace();
  assert.deepEqual(
    extractWorkspaceStackFrames(
      [
        `${HEAD}\n    at render (${ws}/node_modules/vue/dist/vue.cjs.js:10:2)\n    at x (${ws}/packages/a/node_modules/b/index.js:1:1)\n    at setup (${ws}/src/Comp.vue:12:5)`,
      ],
      { workspace: ws, excluded: NONE },
    ),
    ["    at setup (src/Comp.vue:12:5)"],
  );
});

test("never names a test file: listed files and test paths outside the list", () => {
  const ws = workspace();
  const message = [
    HEAD,
    `    at helper (${ws}/src/sealed-helper.ts:2:2)`,
    `    at ${ws}/src/__tests__/a.ts:1:1`,
    `    at ${ws}/src/Comp.spec.tsx:5:3`,
    `    at ${ws}/test/utils.ts:9:9`,
    `    at ${ws}/vitest.setup.ts:1:1`,
    `    at inner (${ws}/src/Comp.tsx:8:4)`,
  ].join("\n");
  assert.deepEqual(
    extractWorkspaceStackFrames([message], {
      workspace: ws,
      excluded: new Set(["src/sealed-helper.ts"]),
    }),
    ["    at inner (src/Comp.tsx:8:4)"],
  );
  assert.equal(isTestPath("src/contest/latest.ts"), false);
  assert.equal(isTestPath("src/testing.ts"), false);
});

test("drops files outside the working tree and frames without a file position", () => {
  const ws = workspace();
  assert.deepEqual(
    extractWorkspaceStackFrames(
      [
        `${HEAD}\n    at a (${ws}-other/src/a.ts:1:1)\n    at b (/opt/harness/src/run.ts:2:2)\n    at c (node:internal/x:3:3)\n    at d (src/relative.ts:4:4)\n    at new Promise (<anonymous>)`,
      ],
      { workspace: ws, excluded: NONE },
    ),
    [],
  );
});

test("caps at five frames after dropping duplicates", () => {
  const ws = workspace();
  const lines = [HEAD, `    at loop (${ws}/src/a.ts:1:1)`, `    at loop (${ws}/src/a.ts:1:1)`];
  for (let index = 2; index <= 9; index += 1) {
    lines.push(`    at f${index} (${ws}/src/a.ts:${index}:1)`);
  }
  const frames = extractWorkspaceStackFrames([lines.join("\n")], {
    workspace: ws,
    excluded: NONE,
  });
  assert.equal(FAILURE_STACK_FRAME_LIMIT, 5);
  assert.deepEqual(frames, [
    "    at loop (src/a.ts:1:1)",
    "    at f2 (src/a.ts:2:1)",
    "    at f3 (src/a.ts:3:1)",
    "    at f4 (src/a.ts:4:1)",
    "    at f5 (src/a.ts:5:1)",
  ]);
});

test("resolves a working tree reached through a symlink and strips ANSI codes", () => {
  const ws = workspace();
  const link = `${ws}-link`;
  fs.symlinkSync(ws, link);
  roots.push(link);
  assert.deepEqual(
    extractWorkspaceStackFrames([`${HEAD}\n\x1b[90m    at f (${ws}/src/a.ts:1:2)\x1b[39m`], {
      workspace: link,
      excluded: NONE,
    }),
    ["    at f (src/a.ts:1:2)"],
  );
});

test("appendStackFrames leaves the text untouched without frames", () => {
  const failure = `title: ${HEAD}`;
  assert.equal(appendStackFrames(failure, []), failure);
  assert.equal(appendStackFrames(failure, undefined), failure);
  assert.equal(
    appendStackFrames(failure, ["    at f (src/a.ts:1:2)", "    at src/b.ts:3:4"]),
    `${failure}\n    at f (src/a.ts:1:2)\n    at src/b.ts:3:4`,
  );
});

test("{{FAILURES}} carries the appended frames; without frames the prompt is unchanged", () => {
  const ws = workspace();
  const plain = [`runtime error in module: ${HEAD}`, "plain assertion: expected 1 to be 2"];
  const frames = [
    extractWorkspaceStackFrames([vitestMessage(ws, "/opt/harness")], {
      workspace: ws,
      excluded: new Set(["tests/thing.test.ts", "tests/helper.ts"]),
    }),
    extractWorkspaceStackFrames([`AssertionError: x\n    at ${ws}/tests/thing.test.ts:15:13`], {
      workspace: ws,
      excluded: new Set(["tests/thing.test.ts"]),
    }),
  ];
  const template = "Fehlgeschlagene Tests:\n{{FAILURES}}\nEnde";
  const off = renderMigrationPromptTemplate(template, { failures: plain });
  const unchanged = renderMigrationPromptTemplate(template, {
    failures: plain.map((failure) => appendStackFrames(failure, [])),
  });
  assert.equal(unchanged, off);
  const on = renderMigrationPromptTemplate(template, {
    failures: plain.map((failure, index) => appendStackFrames(failure, frames[index])),
  });
  assert.equal(
    on,
    [
      "Fehlgeschlagene Tests:",
      `runtime error in module: ${HEAD}`,
      "    at countItems (src/lib/count.ts:6:21)",
      "    at src/useThing.ts:7:56",
      "    at viaArrow (src/useThing.ts:7:45)",
      "",
      "plain assertion: expected 1 to be 2",
      "Ende",
    ].join("\n"),
  );
  assert.doesNotMatch(on, /thing\.test|helper\.ts/);
});
