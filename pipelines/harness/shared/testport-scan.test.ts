import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { scanDatasetBundle, scanSeal } from "./testport-scan.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function seal(dir: string, files: Record<string, string>): string {
  const all: Record<string, string> = {
    "meta.json": JSON.stringify({
      artifactId: "acme__ui__Nav",
      sourceFramework: "react",
      targetFramework: "vue",
      stufe: "S2",
      aliases: [{ prefix: "@/", target: "src" }],
    }),
    "entry.json": JSON.stringify({ file: "src/Nav.tsx", symbol: "Nav" }),
    "closure/src/Nav.tsx": "import React from 'react';\nexport const Nav = () => <nav />;\n",
    "target_scaffold/package.json": JSON.stringify({
      devDependencies: { "@testing-library/jest-dom": "^6.6.3" },
    }),
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

function root(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "testport-scan-"));
  roots.push(dir);
  return dir;
}

test("Scan meldet Snapshot-Helfer, done-Callback, mount-ref und jest-dom ohne Registrierung", () => {
  const dir = seal(path.join(root(), "acme__ui__Nav__react-to-vue"), {
    "closure/src/test-utils/snap.tsx":
      "import { render } from '@testing-library/react';\n" +
      "export default (C) => expect(render(<C />).container).toMatchSnapshot();\n",
    "tests/src/__tests__/Nav.test.tsx":
      "import snap from '@/test-utils/snap';\nimport { Nav } from '../Nav';\nit('a', () => snap(Nav));\n",
    "target_scaffold/src/__tests__/Nav.test.ts": [
      "import snap from '@/test-utils/snap.vue';",
      "import { Nav } from '../Nav.vue';",
      "it('a', () => snap(Nav));",
      "it('b', (done) => { expect(mount(Nav).element).toBeInTheDocument(); done(); });",
      "it('c', () => { mount(Nav, { attrs: { ref: vi.fn() } }); });",
    ].join("\n"),
  });

  const result = scanSeal(dir);

  assert.equal(result.taskId, "acme__ui__Nav__react-to-vue");
  assert.deepEqual(result.fehlertypen.sort(), [
    "done-callback",
    "jest-dom-ohne-registrierung",
    "snapshot-ohne-referenz",
    "vue-mount-detached-heuristisch",
    "vue-mount-ref",
  ]);
  assert.deepEqual(result.belege["done-callback"], ["src/__tests__/Nav.test.ts:4"]);
});

test("Scan eines Bündels listet saubere Seals ohne Fehlertypen", () => {
  const bundle = root();
  seal(path.join(bundle, "seals", "acme__ui__Nav__react-to-vue"), {
    "tests/src/__tests__/Nav.test.tsx": "it('a', () => expect(1).toBe(1));\n",
    "target_scaffold/src/__tests__/Nav.test.ts": "it('a', () => expect(1).toBe(1));\n",
    "target_scaffold/src/__harness__/jest-dom-setup.ts":
      "import '@testing-library/jest-dom/vitest';\n",
  });

  assert.deepEqual(scanDatasetBundle(bundle), [
    { taskId: "acme__ui__Nav__react-to-vue", fehlertypen: [], belege: {}, schwere: null },
  ]);
});

test("Scan meldet Mock ohne Export, concurrent-RTL, Farbliterale und losgelöste Mounts", () => {
  const dir = seal(path.join(root(), "acme__ui__Nav__react-to-vue"), {
    "closure/src/utils/toolkit.tsx": "export const createSlice = () => ({});\n",
    "closure/src/state/index.ts":
      "import { createSlice } from 'utils/toolkit';\nimport type { X } from 'utils/toolkit';\n" +
      "export const s = createSlice();\n",
    "tests/src/__tests__/Nav.test.tsx": "it('a', () => expect(1).toBe(1));\n",
    "target_scaffold/src/__tests__/Nav.test.ts": [
      "import { mount } from '@vue/test-utils';",
      "vi.mock('src/utils/toolkit.vue', () => ({ useSelector: vi.fn() }));",
      "vi.mock('../fremd', async (importOriginal) => ({ ...(await importOriginal()) }));",
      "it('a', () => { const w = mount(Nav); expect(w.find('input').element).toHaveFocus(); });",
      "it('b', () => expect(getComputedStyle(el).color).toBe('red'));",
    ].join("\n"),
  });
  const result = scanSeal(dir);
  assert.deepEqual(result.belege["vi-mock-ohne-export-heuristisch"], [
    "src/__tests__/Nav.test.ts:2 src/utils/toolkit.vue: fehlt createSlice",
  ]);
  assert.deepEqual(result.belege["vue-mount-detached-heuristisch"], ["src/__tests__/Nav.test.ts"]);
  assert.deepEqual(result.belege["farbliteral-computed-style-heuristisch"], [
    "src/__tests__/Nav.test.ts",
  ]);
  assert.equal(result.belege["test-concurrent-rtl-heuristisch"], undefined);

  const react = seal(path.join(root(), "acme__ui__useShow__vue-to-react"), {
    "meta.json": JSON.stringify({
      artifactId: "acme__ui__useShow",
      sourceFramework: "vue",
      targetFramework: "react",
      stufe: "S1",
      aliases: [],
    }),
    "entry.json": JSON.stringify({ file: "src/useShow.ts", symbol: "useShow" }),
    "closure/src/useShow.ts": "export const useShow = () => ({ show: true });\n",
    "tests/src/useShow.test.ts": "it('a', () => expect(1).toBe(1));\n",
    "target_scaffold/src/useShow.test.tsx": [
      "import { renderHook, act } from '@testing-library/react';",
      "test.concurrent('a', async () => { const { result } = renderHook(() => useShow()); });",
      "expect.extend({ toHaveStyle(el, css) { return { pass: true, message: () => '' }; } });",
      "expect(el).toHaveStyle({ background: '#f00' });",
    ].join("\n"),
  });
  const zweites = scanSeal(react);
  assert.deepEqual(zweites.belege["test-concurrent-rtl-heuristisch"], ["src/useShow.test.tsx"]);
  assert.deepEqual(zweites.belege["farbliteral-computed-style-heuristisch"], [
    "src/useShow.test.tsx",
  ]);
  assert.equal(zweites.belege["vue-mount-detached-heuristisch"], undefined);
});
