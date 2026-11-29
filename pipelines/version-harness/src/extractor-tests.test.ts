import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { isTestFile, loadRepo, resolveSpecifier } from "../../extractor/src/repo.js";
import { discoverEntries } from "../../extractor/src/classify.js";
import { resolveSourceFileClosure, resolveSymbolClosure } from "../../extractor/src/closure.js";
import { buildTestLinks, directTests, filterSubjectTests } from "../../extractor/src/tests.js";

test("begrenzt die Closure eines Symbols auf tatsaechlich referenzierte Deklarationen", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-symbol-closure-"));
  fs.mkdirSync(path.join(root, "src", "composables"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "utils"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "wiring"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "modules"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"vue":"3"}}\n');
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    '{"compilerOptions":{"moduleResolution":"node","target":"ES2020"},"include":["src"]}\n',
  );
  fs.writeFileSync(
    path.join(root, "src", "composables", "use-debounce.ts"),
    [
      "import { onBeforeUnmount } from 'vue';",
      "import { debounce } from '../utils/debounce';",
      "import { DebounceOptions } from '../utils/types';",
      "export function useDebounce(fn: () => void, options: DebounceOptions = {}) {",
      "  const debounced = debounce(fn, options);",
      "  onBeforeUnmount(() => debounced.cancel());",
      "  return debounced;",
      "}",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(root, "src", "utils", "debounce.ts"),
    [
      "import { DebouncedFunction, DebounceOptions } from './types';",
      "export function debounce(fn: () => void, _options: DebounceOptions): DebouncedFunction {",
      "  const wrapped = Object.assign(fn, { cancel() {} });",
      "  return wrapped;",
      "}",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(root, "src", "utils", "types.ts"),
    [
      "import { GlobalEvents } from '../wiring/events.types';",
      "export interface DebounceOptions { leading?: boolean; }",
      "export interface DebouncedFunction { (): void; cancel(): void; }",
      "export type UnrelatedGlobalType = keyof GlobalEvents;",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(root, "src", "wiring", "events.types.ts"),
    "import { HugeModule } from '../modules/huge'; export interface GlobalEvents { huge: HugeModule; }\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "modules", "huge.ts"),
    "export interface HugeModule { values: string[]; }\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = repo.project.getSourceFileOrThrow(
      path.join(root, "src", "composables", "use-debounce.ts"),
    );
    const closure = resolveSymbolClosure(repo, entry, "useDebounce");
    assert.deepEqual(closure.files.map((file) => path.relative(root, file.getFilePath())).sort(), [
      "src/composables/use-debounce.ts",
      "src/utils/debounce.ts",
      "src/utils/types.ts",
    ]);
    assert.equal(closure.depth, 1);
    assert.deepEqual(
      resolveSourceFileClosure(repo, entry)
        .files.map((file) => path.relative(root, file.getFilePath()))
        .sort(),
      ["src/composables/use-debounce.ts", "src/utils/debounce.ts", "src/utils/types.ts"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("faellt bei einem unaufloesbaren lokalen Symbolverweis auf die Datei-Closure zurueck", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-symbol-closure-fallback-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"vue":"3"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "use-missing.ts"),
    "import { missing } from './missing'; export function useMissing() { return missing(); }\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = repo.project.getSourceFileOrThrow(path.join(root, "src", "use-missing.ts"));
    const closure = resolveSymbolClosure(repo, entry, "useMissing");
    assert.deepEqual(
      closure.files.map((file) => path.relative(root, file.getFilePath())),
      ["src/use-missing.ts"],
    );
    assert.deepEqual([...closure.unresolved], ["./missing"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt direkte Tests über mehrere eindeutige Re-Export-Stufen", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-test-links-"));
  fs.mkdirSync(path.join(root, "src", "api"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"react":"18"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "useValue.ts"),
    "export function useValue() { return 1; }\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "internal.ts"),
    "export { useValue } from './useValue';\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "api", "index.ts"),
    "export { useValue } from '../internal';\n",
  );
  fs.writeFileSync(
    path.join(root, "tests", "use-value.ts"),
    "import { useValue } from '../src/api/index'; test('value', () => expect(useValue()).toBe(1));\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = repo.project.getSourceFileOrThrow(path.join(root, "src", "useValue.ts"));
    const testSource = repo.project.getSourceFileOrThrow(path.join(root, "tests", "use-value.ts"));
    assert.equal(isTestFile(testSource), true);
    assert.ok(
      resolveSpecifier(repo, testSource.getFilePath(), "../src/api/index"),
      repo.project
        .getSourceFiles()
        .map((sourceFile) => sourceFile.getFilePath())
        .join("\n"),
    );
    const links = buildTestLinks(repo);
    assert.equal(links.length, 1);
    const tests = directTests(repo, links, entry, "useValue");
    assert.deepEqual(
      tests.map((sourceFile) => path.basename(sourceFile.getFilePath())),
      ["use-value.ts"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behält S2-Tests bei Import und Rendern über ein Barrel", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-barrel-subject-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"react":"18"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "Button.tsx"),
    "export function Button() { return <button />; }\n",
  );
  fs.writeFileSync(path.join(root, "src", "index.ts"), "export { Button } from './Button';\n");
  fs.writeFileSync(
    path.join(root, "src", "Button.test.tsx"),
    "import { Button } from './index'; test('button', () => render(<Button />));\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = repo.project.getSourceFileOrThrow(path.join(root, "src", "Button.tsx"));
    const direct = directTests(repo, buildTestLinks(repo), entry, "Button");
    assert.equal(direct.length, 1);
    assert.equal(filterSubjectTests(repo, "S2", entry, direct).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt Entry-JSX in projektspezifischen Render-Helfern", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-render-helper-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"react":"18"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "SideNav.tsx"),
    "export default function SideNav() { return <nav />; }\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "SideNav.test.tsx"),
    "import SideNav from './SideNav'; test('nav', () => renderWithRouter(<SideNav />));\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = repo.project.getSourceFileOrThrow(path.join(root, "src", "SideNav.tsx"));
    const direct = directTests(repo, buildTestLinks(repo), entry, "SideNav");
    assert.equal(filterSubjectTests(repo, "S2", entry, direct).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt Vue-Komponenten in mount-Hostobjekten", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-vue-host-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "specs"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"vue":"3"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "SelectSingle.vue"),
    "<template><select /></template><script>export default { name: 'SelectSingle' }</script>\n",
  );
  fs.writeFileSync(
    path.join(root, "specs", "SelectSingle.spec.js"),
    "import SelectSingle from '../src/SelectSingle.vue'; mount({ components: { SelectSingle }, template: '<SelectSingle />' });\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = repo.vueVirtual.get(path.join(root, "src", "SelectSingle.vue"));
    assert.ok(entry);
    const direct = directTests(repo, buildTestLinks(repo), entry, "SelectSingle");
    assert.equal(filterSubjectTests(repo, "S2", entry, direct).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("löst die verbreitete Tilde-src-Konvention in Tests auf", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-tilde-alias-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"vue":"3"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "Game.vue"),
    "<template><div /></template><script>export default { name: 'Game' }</script>\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "Game.spec.ts"),
    "import Game from '~/Game.vue'; test('game', () => mount(Game));\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = repo.vueVirtual.get(path.join(root, "src", "Game.vue"));
    assert.ok(entry);
    const direct = directTests(repo, buildTestLinks(repo), entry, "Game");
    assert.equal(filterSubjectTests(repo, "S2", entry, direct).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt framework-semantische S3-Barrels und ihre Runtime-Importverträge", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-semantic-s3-"));
  fs.mkdirSync(path.join(root, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "vue"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "utils"), { recursive: true });
  fs.mkdirSync(path.join(root, "test"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"vue":"3"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "index.ts"),
    "export * from './core/module'; export * from './vue/store';\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "core", "module.ts"),
    "export const createModule = () => ({ value: 1 });\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "vue", "store.ts"),
    "import { computed, ref } from 'vue'; export const createStore = () => { const state = ref(1); return computed(() => state.value); };\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "utils", "index.ts"),
    "export * from './a'; export * from './b';\n",
  );
  fs.writeFileSync(path.join(root, "src", "utils", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(root, "src", "utils", "b.ts"), "export const b = 2;\n");
  fs.writeFileSync(
    path.join(root, "test", "runtime.test.ts"),
    "import { createModule, createStore } from '../src'; test('module', () => createModule() && createStore());\n",
  );
  fs.writeFileSync(
    path.join(root, "test", "types.test.ts"),
    "import type { createModule } from '../src'; type Factory = typeof createModule;\n",
  );

  try {
    const repo = loadRepo(root);
    const entries = discoverEntries(repo);
    const s3 = entries.find(
      (entry) =>
        entry.stufe === "S3" && entry.entrySf.getFilePath() === path.join(root, "src", "index.ts"),
    );
    assert.ok(s3);
    assert.equal(
      entries.some(
        (entry) =>
          entry.stufe === "S3" &&
          entry.entrySf.getFilePath() === path.join(root, "src", "utils", "index.ts"),
      ),
      false,
    );
    const direct = directTests(repo, buildTestLinks(repo), s3.entrySf, s3.symbolName, "S3");
    assert.deepEqual(
      direct.map((file) => path.basename(file.getFilePath())),
      ["runtime.test.ts"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt CommonJS-Tests mit Destructuring als direkte S2-Verträge", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-commonjs-test-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"react":"18"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "Button.cjs"),
    "exports.Button = function Button(props) { return <button>{props.label}</button>; };\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "Button.test.cjs"),
    "const { Button: Subject } = require('./Button.cjs'); test('button', () => render(<Subject label='x' />));\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = repo.project.getSourceFileOrThrow(path.join(root, "src", "Button.cjs"));
    const direct = directTests(repo, buildTestLinks(repo), entry, "Button");
    assert.equal(filterSubjectTests(repo, "S2", entry, direct).length, 1);
    assert.ok(resolveSpecifier(repo, entry.getFilePath(), "./Button.cjs"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("klassifiziert React-Klassenkomponenten mit State als S2", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-react-class-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"react":"18"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "Counter.tsx"),
    "import React from 'react'; export class Counter extends React.Component { state = { count: 0 }; render() { return <button>{this.state.count}</button>; } }\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = discoverEntries(repo).find(
      (candidate) => candidate.stufe === "S2" && candidate.symbolName === "Counter",
    );
    assert.ok(entry);
    assert.ok(entry.markers.includes("reaktivitaet"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("klassifiziert eindeutig mit memo exportierte React-Komponenten als S2", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-react-memo-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"react":"18"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "Badge.tsx"),
    "import React, { memo } from 'react'; function BadgeView(props: { label: string }) { return <span>{props.label}</span>; } export const Badge = memo(BadgeView);\n",
  );

  try {
    const repo = loadRepo(root);
    const entry = discoverEntries(repo).find(
      (candidate) => candidate.stufe === "S2" && candidate.symbolName === "Badge",
    );
    assert.ok(entry);
    assert.ok(entry.markers.includes("props-events"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("klassifiziert markerlose Vue-SFCs als S2", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-vue-markerless-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"vue":"3"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "Logo.vue"),
    '<template><strong>Logo</strong></template><script setup lang="ts"></script>\n',
  );
  try {
    const entries = discoverEntries(loadRepo(root));
    assert.ok(entries.some((entry) => entry.stufe === "S2" && entry.symbolName === "Logo"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("klassifiziert Vue-defineComponent-Dateien als S2", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-vue-define-component-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"vue":"3"}}\n');
  fs.writeFileSync(
    path.join(root, "src", "Badge.ts"),
    "import { defineComponent } from 'vue'; export const Badge = defineComponent({ props: { label: String }, template: '<b>{{ label }}</b>' });\n",
  );
  try {
    const entry = discoverEntries(loadRepo(root)).find(
      (candidate) => candidate.stufe === "S2" && candidate.symbolName === "Badge",
    );
    assert.ok(entry);
    assert.ok(entry.markers.includes("props-events"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
