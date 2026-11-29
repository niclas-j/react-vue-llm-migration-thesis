import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadBundle } from "../shared/bundle.js";
import {
  deriveTargetForm,
  isTsModuleSource,
  retargetImports,
  writeTargetForm,
} from "./zielform.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("Reine TS-Module in .tsx erfüllen das Kriterium", () => {
  assert.equal(isTsModuleSource("a.tsx", "export type T = number;\n"), true);
  assert.equal(
    isTsModuleSource(
      "ctx.tsx",
      "import { createContext, useContext } from 'react';\nexport const C = createContext(1);\nexport const useC = () => useContext(C);\n",
    ),
    true,
  );
  assert.equal(
    isTsModuleSource(
      "hook.tsx",
      "import * as React from 'react';\nexport function useScript() { const s = document.createElement('script'); return s; }\n",
    ),
    true,
  );
  assert.equal(
    isTsModuleSource("index.tsx", "export * from './a';\nexport { default } from './B';\n"),
    true,
  );
});

test("JSX, Elementfabriken, styled, Klassen- und renderlose Komponenten sind Komponenten", () => {
  assert.equal(isTsModuleSource("a.tsx", "export const A = () => <div />;\n"), false);
  assert.equal(isTsModuleSource("a.tsx", "export const A = () => <></>;\n"), false);
  assert.equal(
    isTsModuleSource(
      "a.tsx",
      "import React from 'react';\nexport const A = () => React.createElement('div');\n",
    ),
    false,
  );
  assert.equal(
    isTsModuleSource(
      "a.tsx",
      "import { cloneElement } from 'react';\nexport const A = (p: any) => cloneElement(p.children);\n",
    ),
    false,
  );
  assert.equal(
    isTsModuleSource(
      "a.tsx",
      "import * as React from 'react';\nexport const A = (p: any) => React.Children.only(p.children);\n",
    ),
    false,
  );
  assert.equal(
    isTsModuleSource(
      "a.tsx",
      "import { memo } from 'react';\nexport default memo(function A() { return null as any; });\n",
    ),
    false,
  );
  assert.equal(
    isTsModuleSource(
      "a.tsx",
      "import styled from '../theme';\nexport default styled('div')`a: b;`;\n",
    ),
    false,
  );
  assert.equal(
    isTsModuleSource(
      "a.tsx",
      "import styled from 'styled-components';\nexport const A = styled.div`a: b;`;\n",
    ),
    false,
  );
  assert.equal(
    isTsModuleSource(
      "a.tsx",
      "import React from 'react';\nexport class A extends React.Component { render() { return null; } }\n",
    ),
    false,
  );
  assert.equal(
    isTsModuleSource(
      "a.tsx",
      "import { useEffect } from 'react';\nexport function Head(): null { useEffect(() => {}); return null; }\n",
    ),
    false,
  );
  assert.equal(
    isTsModuleSource(
      "a.tsx",
      "export const Provider = ({ children }: any) => { return children; };\n",
    ),
    false,
  );
});

function bundle(
  closure: Record<string, string>,
  tests: Record<string, string>,
  scaffold: Record<string, string>,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zielform-"));
  roots.push(root);
  const put = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  };
  put(
    "meta.json",
    JSON.stringify({ sourceFramework: "react", targetFramework: "vue", stufe: "S2" }),
  );
  put("entry.json", JSON.stringify({ file: "src/Sheet.tsx", symbol: "Sheet" }));
  for (const [rel, content] of Object.entries(closure)) put(`closure/${rel}`, content);
  for (const [rel, content] of Object.entries(tests)) put(`tests/${rel}`, content);
  for (const [rel, content] of Object.entries(scaffold)) put(`target_scaffold/${rel}`, content);
  return root;
}

test("deriveTargetForm listet nur kollisionsfreie reine Module; retargetImports zieht Importe nach", () => {
  const root = bundle(
    {
      "src/Sheet.tsx": "import { T } from './types';\nexport const Sheet = () => <div />;\n",
      "src/types.tsx": "export type T = number;\n",
      "src/util.tsx": "export const u = 1;\n",
      "src/util.ts": "export const v = 1;\n",
      "src/snap.ts": "import type { T } from '~/types';\nexport const s: T = 1;\n",
    },
    { "src/Sheet.test.tsx": "import { T } from './types'\nimport { Sheet } from './Sheet'\n" },
    {},
  );
  const prev = loadBundle(root);
  const form = deriveTargetForm(prev);
  assert.deepEqual(form?.modules, ["src/types.tsx"]);
  writeTargetForm(root, form);
  const next = loadBundle(root);

  const test = retargetImports(
    prev,
    next,
    "src/Sheet.test.ts",
    "import type { T } from './types.vue'\nimport Sheet from './Sheet.vue'\nvi.mock('./types.vue')\n",
    "import { T } from './types'\nimport { Sheet } from './Sheet'\n",
  );
  assert.equal(
    test.content,
    "import type { T } from './types'\nimport Sheet from './Sheet.vue'\nvi.mock('./types')\n",
  );
  assert.deepEqual(
    test.changes.map((c) => [c.from, c.to, c.basis]),
    [
      ["./types.vue", "./types", "quelle"],
      ["./types.vue", "./types", "quelle"],
    ],
  );
  const alias = retargetImports(prev, next, "src/x.ts", "import type { T } from './types.vue'\n");
  assert.deepEqual(
    alias.changes.map((c) => c.basis),
    ["zielform"],
  );
  assert.equal(alias.content, "import type { T } from './types'\n");
});
