import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { discoverEntries } from "./classify.js";
import { loadRepo } from "./repo.js";
import { exportedVueComponentName, exportedVueComponentNames } from "./vue-component.js";

test("erkennt Vue-3-Funktionskomponenten mit h aus vue", () => {
  assert.deepEqual(
    exportedVueComponentNames(
      [
        "import { h } from 'vue';",
        "export const Icon = (props) => h('svg', { class: props.name });",
        "export function Label(props, { slots }) { return h('span', slots.default?.()); }",
        "const Hidden = () => h('i');",
      ].join("\n"),
      "index",
    ),
    ["Icon", "Label"],
  );
});

test("erkennt Funktionskomponenten über X.props und Default-Exporte", () => {
  assert.equal(
    exportedVueComponentName(
      [
        "import { h as createElement } from 'vue';",
        "const PdfPage = (props) => null;",
        "PdfPage.props = ['page'];",
        "export default PdfPage;",
      ].join("\n"),
      "index",
    ),
    "PdfPage",
  );
  assert.equal(
    exportedVueComponentName(
      "import { h } from 'vue';\nexport default (props) => h('div', props.text);\n",
      "Badge",
    ),
    "Badge",
  );
});

test("wertet h aus fremden Modulen und Funktionen ohne h nicht als Komponente", () => {
  assert.equal(
    exportedVueComponentName(
      "import { h } from 'preact';\nexport const Icon = () => h('svg');\n",
      "index",
    ),
    null,
  );
  assert.equal(
    exportedVueComponentName(
      "import { h } from 'vue';\nexport const Format = (value) => String(value);\n",
      "index",
    ),
    null,
  );
});

test("erkennt Komponentenfabriken aus einem Vue-Modul", () => {
  assert.deepEqual(
    exportedVueComponentNames(
      [
        "import { defineAsyncComponent } from 'vue';",
        "export const LazyChart = defineAsyncComponent(() => import('./Chart.vue'));",
      ].join("\n"),
      "index",
    ),
    ["LazyChart"],
  );
  assert.deepEqual(
    exportedVueComponentNames(
      [
        "import { defineContainer } from './vue-component-lib/utils';",
        "export const MyButton = defineContainer('my-button', undefined, ['size']);",
        "export const MyInput = defineContainer('my-input', undefined);",
      ].join("\n"),
      "proxies",
      { isVueModule: (specifier) => specifier === "./vue-component-lib/utils" },
    ),
    ["MyButton", "MyInput"],
  );
});

test("behandelt beliebige Fabriken nicht als Komponenten", () => {
  assert.equal(
    exportedVueComponentName(
      [
        "import { defineContainer } from 'some-container-lib';",
        "export const Store = defineContainer('store');",
      ].join("\n"),
      "index",
    ),
    null,
  );
  assert.equal(
    exportedVueComponentName(
      "import { createStore } from 'vue';\nexport const Store = createStore({});\n",
      "index",
    ),
    null,
  );
});

test("klassifiziert Stencil-Proxies über ein lokales Fabrikmodul als S2-Komponenten", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-vue-component-"));
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ dependencies: { vue: "3.4.0" } }),
    "src/vue-component-lib/utils.ts": [
      "import { defineComponent, h } from 'vue';",
      "export const defineContainer = (name: string, _el: unknown, props: string[] = []) =>",
      "  defineComponent({ props, setup: () => () => h(name) });",
    ].join("\n"),
    "src/proxies.ts": [
      "import { defineContainer } from './vue-component-lib/utils';",
      "export const MyButton = defineContainer('my-button', undefined, ['size']);",
    ].join("\n"),
    "src/factories.ts": [
      "import { defineContainer } from './containers';",
      "export const Registry = defineContainer('registry');",
    ].join("\n"),
    "src/containers.ts": "export const defineContainer = (name: string) => ({ name });\n",
  };
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  }
  try {
    const entries = discoverEntries(loadRepo(root))
      .filter((entry) => entry.stufe === "S2")
      .map((entry) => `${path.relative(root, entry.entrySf.getFilePath())}#${entry.symbolName}`);
    assert.deepEqual(entries, ["src/proxies.ts#MyButton"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
