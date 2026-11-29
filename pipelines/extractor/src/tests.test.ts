import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { matchMaterializationSymbols } from "./materialize.js";
import { addRepoFiles, loadRepo } from "./repo.js";
import type { SymbolRecord } from "./types.js";
import { buildTestLinks, directTests, filterSubjectTests } from "./tests.js";

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-subject-test-"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ dependencies: { react: "18.3.1" } }),
  );
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function matchingTests(root: string, entryFile: string, symbolName: string): string[] {
  const repo = loadRepo(root);
  const entry = repo.project.getSourceFileOrThrow(path.join(root, entryFile));
  const direct = directTests(repo, buildTestLinks(repo), entry, symbolName, "S2");
  return filterSubjectTests(repo, "S2", entry, direct).map((source) =>
    path.relative(root, source.getFilePath()),
  );
}

test("lädt für die Materialisierung nur die angeforderte Closure und erweitert sie inkrementell", () => {
  const root = fixture({
    "src/Included.ts": "export const included = true;\n",
    "src/Excluded.ts": "export const excluded = true;\n",
  });
  try {
    const repo = loadRepo(root, ["src/Included.ts"], "react");
    assert.ok(repo.project.getSourceFile(path.join(root, "src/Included.ts")));
    assert.equal(repo.project.getSourceFile(path.join(root, "src/Excluded.ts")), undefined);

    addRepoFiles(repo, ["src/Excluded.ts"]);
    assert.ok(repo.project.getSourceFile(path.join(root, "src/Excluded.ts")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bevorzugt bei Materialisierung eine exakte ID vor längeren Teiltreffern", () => {
  const symbols = [
    { id: "S2:src/Alert.tsx#AlertHeading" },
    { id: "S2:src/Alert.tsx#Alert" },
  ] as SymbolRecord[];

  assert.deepEqual(
    matchMaterializationSymbols(symbols, "S2:src/Alert.tsx#Alert").map((symbol) => symbol.id),
    ["S2:src/Alert.tsx#Alert"],
  );
});

test("erkennt das Entry unter einem Third-Party-Provider als Subject", () => {
  const root = fixture({
    "src/Target.tsx": "export function Target() { return <main />; }\n",
    "tests/Target.test.tsx": [
      "import { render } from '@testing-library/react';",
      "import { MockedProvider } from '@apollo/client/testing';",
      "import { Target } from '../src/Target';",
      "test('target', () => render(<MockedProvider><Target /></MockedProvider>));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.tsx", "Target"), ["tests/Target.test.tsx"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("durchläuft lokale Test-Provider, aber nicht reguläre Parent-Komponenten", () => {
  const root = fixture({
    "src/Target.tsx": "export function Target() { return <span />; }\n",
    "src/Parent.tsx":
      "export function Parent(props: { children: unknown }) { return <section>{props.children}</section>; }\n",
    "helpers/SessionProviderWrapper.tsx":
      "export function SessionProviderWrapper(props: { children: unknown }) { return <>{props.children}</>; }\n",
    "tests/provider.test.tsx": [
      "import { render } from '@testing-library/react';",
      "import { Target } from '../src/Target';",
      "import { SessionProviderWrapper } from '../helpers/SessionProviderWrapper';",
      "test('target', () => render(<SessionProviderWrapper><Target /></SessionProviderWrapper>));",
    ].join("\n"),
    "tests/parent.test.tsx": [
      "import { render } from '@testing-library/react';",
      "import { Target } from '../src/Target';",
      "import { Parent } from '../src/Parent';",
      "test('parent', () => render(<Parent><Target /></Parent>));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.tsx", "Target"), ["tests/provider.test.tsx"]);
    assert.deepEqual(matchingTests(root, "src/Parent.tsx", "Parent"), ["tests/parent.test.tsx"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verfolgt einen exportierten Parameter durch einen lokalen Render-Helper", () => {
  const root = fixture({
    "src/Target.tsx": "export default function Target() { return <article />; }\n",
    "test-utils/createSnapshotTest.tsx": [
      "import { render } from '@testing-library/react';",
      "export default (element: unknown) => {",
      "  const { container } = render(element);",
      "  expect(container).toMatchSnapshot();",
      "};",
    ].join("\n"),
    "tests/Target.test.tsx": [
      "import createSnapshotTest from '../test-utils/createSnapshotTest';",
      "import Target from '../src/Target';",
      "test('snapshot', () => createSnapshotTest(<Target />));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.tsx", "Target"), ["tests/Target.test.tsx"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verfolgt ein Entry durch eine inline deklarierte Host-Komponente", () => {
  const root = fixture({
    "src/Target.tsx": "export function Target() { return <article />; }\n",
    "tests/Target.test.tsx": [
      "import { render } from '@testing-library/react';",
      "import { Target } from '../src/Target';",
      "const TestHost = () => <Target />;",
      "test('host', () => render(<TestHost />));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.tsx", "Target"), ["tests/Target.test.tsx"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt ein gecastetes Subjektargument", () => {
  const root = fixture({
    "src/Comp.tsx": "export function Comp() { return <article />; }\n",
    "tests/Comp.test.tsx": [
      "import { mount } from '@vue/test-utils';",
      "import { Comp } from '../src/Comp';",
      "test('mount', () => mount(Comp as unknown as VueConstructor));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Comp.tsx", "Comp"), ["tests/Comp.test.tsx"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behandelt einen beliebigen lokalen JSX-Helper nicht als Renderer", () => {
  const root = fixture({
    "src/Target.tsx": "export function Target() { return <article />; }\n",
    "test-utils/inspectElement.ts":
      "export function inspectElement(element: unknown) { return Boolean(element); }\n",
    "tests/Target.test.tsx": [
      "import { inspectElement } from '../test-utils/inspectElement';",
      "import { Target } from '../src/Target';",
      "test('inspect', () => expect(inspectElement(<Target />)).toBe(true));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.tsx", "Target"), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function vueFixture(files: Record<string, string>): string {
  return fixture({
    "package.json": JSON.stringify({ dependencies: { vue: "2.7.16" } }),
    ...files,
  });
}

const VUE_TARGET = "export default { name: 'Target', render(h) { return h('div'); } };\n";

test("erkennt Vue-2-Mounts über new Vue({ render }) und Vue.extend", () => {
  const root = vueFixture({
    "src/Target.js": VUE_TARGET,
    "tests/render.spec.js": [
      "import Vue from 'vue';",
      "import Target from '../src/Target';",
      "test('render', () => new Vue({ render: (h) => h(Target, { props: {} }) }).$mount());",
    ].join("\n"),
    "tests/render-method.spec.js": [
      "import Vue from 'vue';",
      "import Target from '../src/Target';",
      "test('render', () => new Vue({ render(createElement) { return createElement(Target); } }));",
    ].join("\n"),
    "tests/extend.spec.js": [
      "import Vue from 'vue';",
      "import Target from '../src/Target';",
      "test('extend', () => new (Vue.extend(Target))().$mount());",
    ].join("\n"),
    "tests/ctor.spec.js": [
      "import Vue from 'vue';",
      "import Target from '../src/Target';",
      "const Ctor = Vue.extend(Target);",
      "test('ctor', () => new Ctor({ propsData: {} }).$mount());",
    ].join("\n"),
    "tests/template.spec.js": [
      "import Vue from 'vue';",
      "import Target from '../src/Target';",
      "test('tpl', () => new Vue({ components: { Target }, template: '<target />' }).$mount());",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.js", "Target").sort(), [
      "tests/ctor.spec.js",
      "tests/extend.spec.js",
      "tests/render-method.spec.js",
      "tests/render.spec.js",
      "tests/template.spec.js",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("zählt in einer Render-Funktion nur die Wurzel, nicht Kindkomponenten", () => {
  const root = vueFixture({
    "src/Target.js": VUE_TARGET,
    "src/Slide.js": "export default { name: 'Slide', render(h) { return h('li'); } };\n",
    "tests/Slide.spec.js": [
      "import Vue from 'vue';",
      "import Target from '../src/Target';",
      "import Slide from '../src/Slide';",
      "test('child', () => new Vue({ render: (h) => h(Target, [h(Slide)]) }).$mount());",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Slide.js", "Slide"), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("erkennt Helfer, die selbst eine feste First-Party-Komponente mounten", () => {
  const root = vueFixture({
    "src/Target.js": VUE_TARGET,
    "src/__fixtures__/helpers.js": [
      "import { mount } from '@vue/test-utils';",
      "import Target from '../Target';",
      "export function mountFromProps(propsData) { return mount(Target, { propsData }); }",
    ].join("\n"),
    "tests/Target.spec.js": [
      "import { mountFromProps } from '../src/__fixtures__/helpers';",
      "import Target from '../src/Target';",
      "test('props', () => expect(mountFromProps({}).is(Target)).toBe(true));",
    ].join("\n"),
    "tests/local.spec.js": [
      "import { mount } from '@vue/test-utils';",
      "import Target from '../src/Target';",
      "function mountWith(component) { return mount(component); }",
      "test('local', () => mountWith(Target));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.js", "Target").sort(), [
      "tests/Target.spec.js",
      "tests/local.spec.js",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("löst Template-Tags gegen importierte und registrierte First-Party-Komponenten auf", () => {
  const root = vueFixture({
    "src/Target.js": VUE_TARGET,
    "tests/imported.spec.js": [
      "import { mount } from '@vue/test-utils';",
      "import Target from '../src/Target';",
      "test('tpl', () => mount({ template: '<div><Target :a=\"1\" /></div>' }));",
    ].join("\n"),
    "tests/registered.spec.js": [
      "import Vue from 'vue';",
      "import { mount } from '@vue/test-utils';",
      "import Target from '../src/Target';",
      "Vue.component('x-target', Target);",
      "const App = { template: `<x-target></x-target>` };",
      "test('tpl', () => mount(App));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.js", "Target").sort(), [
      "tests/imported.spec.js",
      "tests/registered.spec.js",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("löst Template-Tags über ein installiertes First-Party-Plugin auf", () => {
  const root = vueFixture({
    "src/Target.js": VUE_TARGET,
    "src/index.js": [
      "import Target from './Target';",
      "export default { install(Vue) { Vue.component('Target', Target); } };",
      "export { Target };",
    ].join("\n"),
    "tests/plugin.spec.js": [
      "import { createLocalVue, mount } from '@vue/test-utils';",
      "import Plugin, { Target } from '../src/index';",
      "const localVue = createLocalVue();",
      "localVue.use(Plugin);",
      "test('tpl', () => mount({ template: '<div><span>x</span><target /></div>' }, { localVue }));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.js", "Target"), ["tests/plugin.spec.js"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("zählt Template-Tags nur bei exaktem Treffer auf First-Party-Komponenten", () => {
  const root = vueFixture({
    "src/Target.js": VUE_TARGET,
    "tests/third-party.spec.js": [
      "import { mount } from '@vue/test-utils';",
      "import { Target } from 'ui-library';",
      "import Local from '../src/Target';",
      "test('tpl', () => mount({ template: '<target />', components: { Target } }));",
    ].join("\n"),
    "tests/prefix.spec.js": [
      "import { mount } from '@vue/test-utils';",
      "import Target from '../src/Target';",
      "test('tpl', () => mount({ template: '<target-card /><button>x</button>' }));",
    ].join("\n"),
  });
  try {
    assert.deepEqual(matchingTests(root, "src/Target.js", "Target"), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
