import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { scanSeal } from "./testport-scan.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const REACT_TO_VUE = {
  "meta.json": JSON.stringify({
    artifactId: "acme__ui__useSnap",
    sourceFramework: "react",
    targetFramework: "vue",
    stufe: "S1",
    aliases: [{ prefix: "@/", target: "src" }],
  }),
  "entry.json": JSON.stringify({ file: "src/useSnap.ts", symbol: "useSnap" }),
  "target_scaffold/package.json": JSON.stringify({
    devDependencies: { vue: "^3.5.0", "@testing-library/jest-dom": "^6.0.0" },
  }),
  "target_scaffold/src/__harness__/jest-dom-setup.ts":
    "import '@testing-library/jest-dom/vitest';\n",
};

const VUE_TO_REACT = {
  "meta.json": JSON.stringify({
    artifactId: "acme__app__Login",
    sourceFramework: "vue",
    targetFramework: "react",
    stufe: "S2",
    aliases: [],
  }),
  "entry.json": JSON.stringify({ file: "src/Login.vue", symbol: "Login" }),
  "target_scaffold/package.json": JSON.stringify({
    devDependencies: { react: "^19.0.0", "@testing-library/jest-dom": "^6.0.0" },
  }),
  "target_scaffold/src/__harness__/jest-dom-setup.ts":
    "import '@testing-library/jest-dom/vitest';\n",
};

function seal(name: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "testport-vertraege-"));
  roots.push(dir);
  const sealDir = path.join(dir, name);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(sealDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return sealDir;
}

const jotaiClosure = {
  "closure/src/useSnap.ts":
    "import { useEffect } from 'react';\nimport { useStore } from 'jotai';\n" +
    "export const useSnap = () => { useEffect(() => {}); return useStore(); };\n",
};

test("Regeln A und B: testeigener Schlüssel und Nachbau eines mit dem Produkt geteilten Pakets", () => {
  const dir = seal("acme__ui__useSnap__react-to-vue", {
    ...REACT_TO_VUE,
    ...jotaiClosure,
    "tests/src/useSnap.test.tsx":
      "import { Provider, useAtom } from 'jotai/react';\nimport { atom } from 'jotai/vanilla';\n" +
      "import { useSnap } from './useSnap';\nit('a', () => expect(useSnap()).toBeTruthy());\n",
    "target_scaffold/src/useSnap.test.ts": [
      "import { provide, inject, defineComponent } from 'vue';",
      "import { useSnap } from './useSnap';",
      "const atom = (init: unknown) => ({ init });",
      "class DevStore { values = new Map(); }",
      "const storeKey = Symbol('store');",
      "const Provider = defineComponent({ setup() { provide(storeKey, new DevStore()); } });",
      "const useAtom = (a: unknown) => inject(storeKey);",
      "it('a', () => expect(useSnap()).toBeTruthy());",
    ].join("\n"),
  });

  const result = scanSeal(dir);

  assert.deepEqual(result.belege["test-eigener-schluessel"], [
    "src/useSnap.test.ts:5 storeKey = Symbol(), als Provide-Schlüssel genutzt in Z. 6",
  ]);
  assert.equal(result.belege["nachbau-geteilter-zustand"]?.length, 2);
  assert.match(
    result.belege["nachbau-geteilter-zustand"]![0],
    /^src\/useSnap\.test\.ts:6 lokaler Nachbau von 'jotai\/react' \(Provider Z\. 6, useAtom Z\. 7\).*im Ziel nicht installiert, Produktcode nutzt dasselbe Paket$/,
  );
  assert.equal(result.schwere, "blockierend");
});

test("Regeln A und B: Schlüssel aus dem Original und zustandslose Nachbauten sind kein Befund", () => {
  const dir = seal("acme__ui__useSnap__react-to-vue", {
    ...REACT_TO_VUE,
    "closure/src/useSnap.ts":
      "import { useEffect } from 'react';\nimport { BellIcon } from '@heroicons/react/outline';\n" +
      "export const useSnap = () => { useEffect(() => {}); return BellIcon; };\n",
    "tests/src/useSnap.test.tsx":
      "import { createContext } from 'react';\nimport { BellIcon } from '@heroicons/react/outline';\n" +
      "const Ctx = createContext(1);\nit('a', () => <Ctx.Provider value={2}><BellIcon /></Ctx.Provider>);\n",
    "target_scaffold/src/useSnap.test.ts": [
      "import { provide, type InjectionKey } from 'vue';",
      "const Ctx: InjectionKey<number> = Symbol('ctx');",
      "const BellIcon = () => null;",
      "it('a', () => provide(Ctx, 2));",
    ].join("\n"),
  });

  const result = scanSeal(dir);

  assert.equal(result.belege["test-eigener-schluessel"], undefined);
  assert.equal(result.belege["nachbau-geteilter-zustand"], undefined);
  assert.equal(result.belege["nachbau-statt-import-heuristisch"]?.length, 1);
  assert.equal(result.schwere, "hinweis");
});

const toolkitClosure = {
  "closure/src/useSnap.ts":
    "import { useEffect } from 'react';\nimport { slice } from './state/slice';\n" +
    "export const useSnap = () => { useEffect(() => {}); return slice; };\n",
  "closure/src/utils/toolkit.tsx":
    "import React from 'react';\nexport const createSlice = (o: unknown) => o;\n" +
    "export const useSelector = () => React;\n",
};

test("Regel C: unvollständiger Modul-Mock, den ein festes Modul beim Laden auswertet", () => {
  const fest =
    "import { createSlice } from '../utils/toolkit';\nexport const slice = createSlice({});\n";
  const dir = seal("acme__ui__useSnap__react-to-vue", {
    ...REACT_TO_VUE,
    ...toolkitClosure,
    "closure/src/state/slice.ts": fest,
    "target_scaffold/src/state/slice.ts": fest,
    "tests/src/useSnap.test.tsx": "import { useSnap } from './useSnap';\nit('a', () => {});\n",
    "target_scaffold/src/useSnap.test.ts": [
      "import { useSnap } from './useSnap';",
      "import { slice } from './state/slice';",
      "vi.mock('./utils/toolkit.vue', () => ({ useSelector: vi.fn() }));",
      "it('a', () => expect(slice).toBeTruthy());",
    ].join("\n"),
  });

  const result = scanSeal(dir);

  assert.deepEqual(result.belege["modul-mock-unvollstaendig"], [
    "src/useSnap.test.ts:3 vi.mock('./utils/toolkit.vue', Lösungsmodul) ohne createSlice (src/state/slice.ts:2); feste Datei wertet den Namen beim Laden aus",
  ]);
  assert.equal(result.schwere, "blockierend");
});

test("Regel C: Auswertung erst im Funktionsrumpf bzw. nur in Lösungsmodulen", () => {
  const spaet =
    "import { createSlice } from '../utils/toolkit';\nexport const slice = () => createSlice({});\n";
  const spaeteDatei = seal("acme__ui__useSnap__react-to-vue", {
    ...REACT_TO_VUE,
    ...toolkitClosure,
    "closure/src/state/slice.ts": spaet,
    "target_scaffold/src/state/slice.ts": spaet,
    "tests/src/useSnap.test.tsx": "it('a', () => {});\n",
    "target_scaffold/src/useSnap.test.ts":
      "import { slice } from './state/slice';\n" +
      "vi.mock('./utils/toolkit.vue', () => ({ useSelector: vi.fn() }));\nit('a', () => {});\n",
  });
  assert.equal(scanSeal(spaeteDatei).belege["modul-mock-unvollstaendig"], undefined);

  const loesung = seal("acme__ui__useSnap__react-to-vue", {
    ...REACT_TO_VUE,
    ...toolkitClosure,
    "closure/src/state/slice.ts":
      "import { useEffect } from 'react';\nimport { createSlice } from '../utils/toolkit';\n" +
      "export const slice = createSlice({ useEffect });\n",
    "tests/src/useSnap.test.tsx": "it('a', () => {});\n",
    "target_scaffold/src/useSnap.test.ts":
      "import { useSnap } from './useSnap';\n" +
      "vi.mock('./utils/toolkit.vue', () => ({ useSelector: vi.fn() }));\nit('a', () => {});\n",
  });
  const result = scanSeal(loesung);
  assert.equal(result.belege["modul-mock-unvollstaendig"], undefined);
  assert.deepEqual(result.belege["modul-mock-erzwingt-umbau"], [
    "src/useSnap.test.ts:2 vi.mock('./utils/toolkit.vue', Lösungsmodul) ohne createSlice (Quelle src/state/slice.ts:3); Lösungsmodule der Quelle werten den Namen beim Laden aus",
  ]);
  assert.equal(result.schwere, "verdacht");
});

const loginClosure = {
  "closure/src/Login.vue":
    "<script setup lang='ts'>import { useUserStore } from './store/user'</script>\n",
  "closure/src/store/user.ts":
    "import { defineStore } from 'pinia';\nimport { ref } from 'vue';\n" +
    "export const useUserStore = defineStore('user', () => ({ updateUser: (u: unknown) => ref(u) }));\n",
};

function loginSeal(port: string, originalHelper: string): string {
  return seal("acme__app__Login__vue-to-react", {
    ...VUE_TO_REACT,
    ...loginClosure,
    "tests/src/Login.spec.ts":
      "import { useUserStore } from 'src/store/user'\nimport { renderOptions } from './utils/test.utils'\n" +
      "it('a', () => { const store = useUserStore(); expect(store.updateUser).toHaveBeenCalled() })\n",
    "tests/src/utils/test.utils.ts": originalHelper,
    "target_scaffold/src/utils/test.utils.ts": "export const renderOptions = () => ({})\n",
    "target_scaffold/src/Login.spec.tsx": port,
  });
}

test("Regel D: Spy-Erwartung auf eine Store-Aktion ohne Spy-Setup", () => {
  const port =
    "import { useUserStore } from 'src/store/user'\n" +
    "it('a', () => {\n  const store = useUserStore()\n  expect(store.updateUser).toHaveBeenCalledWith(1)\n})\n";

  const mitOriginalSpy = scanSeal(
    loginSeal(
      port,
      "import { createTestingPinia } from '@pinia/testing'\nexport const renderOptions = () => createTestingPinia()\n",
    ),
  );
  assert.deepEqual(mitOriginalSpy.belege["spy-ohne-setup"], [
    "src/Login.spec.tsx:4 expect(store.updateUser).toHaveBeenCalledWith ohne Spy (useUserStore() aus 'src/store/user'); Original kapselt per Spy-Mechanismus",
  ]);
  assert.equal(mitOriginalSpy.schwere, "blockierend");

  const ohneOriginalSpy = scanSeal(loginSeal(port, "export const renderOptions = () => ({})\n"));
  assert.equal(ohneOriginalSpy.belege["spy-ohne-setup"], undefined);
  assert.equal(ohneOriginalSpy.belege["spy-ohne-setup-heuristisch"]?.length, 1);
});

test("Regel D: gekapselte Spies und lokale vi.fn sind kein Befund", () => {
  const port =
    "import { useUserStore } from 'src/store/user'\n" +
    "it('a', () => {\n  const store = useUserStore()\n  vi.spyOn(store, 'updateUser')\n" +
    "  const onClick = vi.fn()\n  expect(onClick).toHaveBeenCalled()\n" +
    "  expect(store.updateUser).toHaveBeenCalled()\n})\n";
  const result = scanSeal(loginSeal(port, "export const renderOptions = () => ({})\n"));
  assert.equal(result.belege["spy-ohne-setup"], undefined);
  assert.equal(result.belege["spy-ohne-setup-heuristisch"], undefined);
});

test("Regel E: setProps ohne await direkt vor einer Assertion (Vue-Ziel)", () => {
  const dir = seal("acme__ui__useSnap__react-to-vue", {
    ...REACT_TO_VUE,
    ...jotaiClosure,
    "tests/src/useSnap.test.tsx": "it('a', () => {});\n",
    "target_scaffold/src/useSnap.test.ts": [
      "it('a', async () => {",
      "  wrapper.setProps({ show: false });",
      "  expect(spy).toHaveBeenCalled();",
      "  await wrapper.setProps({ show: true });",
      "  expect(spy).toHaveBeenCalled();",
      "  wrapper.find('a').trigger('click');",
      "  expect(spy).toHaveBeenCalled();",
      "});",
    ].join("\n"),
  });
  assert.deepEqual(scanSeal(dir).belege["vue-aktualisierung-ohne-await"], [
    "src/useSnap.test.ts:2 setProps(…) ohne await, Assertion in Z. 3",
  ]);
});

test("findBy-Hinweis: synchrone Prüfung, wo der Quelltest wartet", () => {
  const files = (port: string) => ({
    ...REACT_TO_VUE,
    ...jotaiClosure,
    "tests/src/useSnap.test.tsx":
      "it('a', async () => {\n  expect(await screen.findByText('x')).toBeInTheDocument();\n});\n",
    "target_scaffold/src/useSnap.test.ts": port,
  });
  const synchron = scanSeal(
    seal(
      "acme__ui__useSnap__react-to-vue",
      files("it('a', async () => {\n  expect(screen.getByText('x')).toBeInTheDocument();\n});\n"),
    ),
  );
  assert.deepEqual(synchron.belege["findby-synchron-heuristisch"], [
    "src/useSnap.test.ts:2 synchrone Abfrage, wo der Quelltest per findBy/waitFor wartet (1×)",
  ]);

  const wartend = scanSeal(
    seal(
      "acme__ui__useSnap__react-to-vue",
      files(
        "it('a', async () => {\n  expect(\n    await screen.findByText('x'),\n  ).toBeInTheDocument();\n});\n",
      ),
    ),
  );
  assert.equal(wartend.belege["findby-synchron-heuristisch"], undefined);
});

test("Regel B: Platzhalter ohne Initialisierer für dynamischen Import ist kein Nachbau", () => {
  const dir = seal("acme__app__Login__vue-to-react", {
    ...VUE_TO_REACT,
    ...loginClosure,
    "tests/src/Login.spec.ts":
      "import { useUserStore } from 'src/store/user'\nit('a', () => expect(useUserStore()).toBeTruthy())\n",
    "target_scaffold/src/Login.spec.tsx": [
      "let useUserStore!: typeof import('src/store/user')['useUserStore']",
      "beforeEach(async () => {",
      "  vi.resetModules()",
      "  ;({ useUserStore } = await import('src/store/user'))",
      "})",
      "it('a', () => expect(useUserStore()).toBeTruthy())",
    ].join("\n"),
  });
  const result = scanSeal(dir);
  assert.equal(result.belege["nachbau-statt-import-heuristisch"], undefined);
  assert.equal(result.belege["nachbau-geteilter-zustand"], undefined);
});

test("Regel B: Umbenennung eines echten Imports ist kein Nachbau", () => {
  const dir = seal("acme__ui__useSnap__react-to-vue", {
    ...REACT_TO_VUE,
    ...jotaiClosure,
    "tests/src/useSnap.test.tsx":
      "import { useStore } from 'jotai';\nit('a', () => expect(useStore).toBeTruthy());\n",
    "target_scaffold/src/useSnap.test.ts": [
      "import * as Jotai from 'jotai';",
      "const useStore = (Jotai as any).useStore ?? Jotai.default;",
      "it('a', () => expect(useStore).toBeTruthy());",
    ].join("\n"),
  });
  const result = scanSeal(dir);
  assert.equal(result.belege["nachbau-geteilter-zustand"], undefined);
  assert.equal(result.belege["nachbau-statt-import-heuristisch"], undefined);
});
