import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fremdimportZusatz,
  importMuster,
  laufzeitImporte,
  paketname,
  projektimportFehlt,
  wertverwendungen,
  zielimporteOf,
  type Zielimporte,
} from "./synth-importe.js";

const istProjekt = (spec: string) => spec.startsWith(".") || spec.startsWith("##/");

describe("laufzeitImporte", () => {
  it("liest Wertimporte, Re-Exporte und dynamische Importe, keine Typimporte", () => {
    const code = [
      "import React, { act as run, type Ref } from 'react';",
      "import type { Props } from './types';",
      "import * as utils from './utils';",
      "import './setup';",
      "import { type A } from './nur-typen';",
      "export * from './render';",
      "export type { B } from './b';",
      "const lazy = () => import('./lazy');",
    ].join("\n");
    expect(laufzeitImporte(code)).toEqual([
      {
        spec: "react",
        line: 1,
        bindings: [
          { imported: "default", local: "React" },
          { imported: "act", local: "run" },
        ],
      },
      { spec: "./utils", line: 3, bindings: [{ imported: "*", local: "utils" }] },
      { spec: "./setup", line: 4, bindings: [] },
      { spec: "./render", line: 6, bindings: [] },
      { spec: "./lazy", line: 8, bindings: [] },
    ]);
  });

  it("wertverwendungen: Titel des Tests bzw. null außerhalb, keine Typ- und Namenspositionen", () => {
    const code = [
      "import { useRefs } from './useRefs';",
      "type R = ReturnType<typeof useRefs>;",
      "const Host = () => { const refs = useRefs(2); return refs; };",
      "it('a', () => { expect(useRefs(1)).toHaveLength(1); });",
      "it('b', () => { expect(obj.useRefs).toBeUndefined(); const x = { useRefs: 1 }; });",
    ].join("\n");
    expect(wertverwendungen(code, "useRefs")).toEqual([null, "a"]);
    expect(wertverwendungen(code, "fehlt")).toEqual([]);
  });
});

describe("projektimport-fehlt", () => {
  // Belegfall consta useHover (react→vue): Quelltest und Referenzport bauen die Refs mit `useRefs`
  // aus dem Projekt, der Port ersetzt sie durch ein leeres Array.
  const quelltest = [
    "import { render } from '@testing-library/react';",
    "import { useRefs } from '##/hooks/useRefs';",
    "import { useHover, UseHoverProps } from '../useHover';",
    "const Host = (props) => { const refs = useRefs<HTMLDivElement>(2); useHover({ refs, ...props }); return null; };",
    "it('ruft onHover', () => { render(<Host />); expect(1).toBe(1); });",
  ].join("\n");
  const referenz = [
    "import { mount } from '@vue/test-utils';",
    "import { useRefs } from '##/hooks/useRefs';",
    "import { useHover, UseHoverProps } from '../useHover';",
    "it('x', () => { const refs = useRefs(2); useHover({ refs }); });",
  ].join("\n");
  const port = (importe: string, refs: string) =>
    [
      "import { mount } from '@vue/test-utils';",
      importe,
      "import { useHover, UseHoverProps } from '../useHover';",
      `const Host = defineComponent({ setup(props) { const refs = ${refs}; useHover({ refs, ...props }); return () => null; } });`,
      "it('ruft onHover', () => { mount(Host); expect(1).toBe(1); });",
    ].join("\n");
  const check = (code: string, referenzports = [referenz], quelle = quelltest) =>
    projektimportFehlt({ code, quelltest: quelle, referenzports, istProjekt });

  it("trifft, wenn der Port das Projektsymbol nicht importiert oder nicht verwendet", () => {
    const fehlt = check(port("", "[]"));
    expect(fehlt).toHaveLength(1);
    expect(fehlt[0]).toMatchObject({ signature: "projektimport-fehlt", line: 1 });
    expect(fehlt[0].hinweis).toContain("`useRefs`");
    expect(fehlt[0].hinweis).toContain("importiert es nicht");
    const unbenutzt = check(port("import { useRefs } from '##/hooks/useRefs';", "[]"));
    expect(unbenutzt).toHaveLength(1);
    expect(unbenutzt[0]).toMatchObject({ line: 2 });
    expect(unbenutzt[0].hinweis).toContain("verwendet es nicht");
  });

  it("kein Treffer, wenn der Port das Symbol importiert und verwendet (auch umbenannt)", () => {
    expect(check(port("import { useRefs } from '##/hooks/useRefs';", "useRefs(2)"))).toEqual([]);
    expect(
      check(port("import { useRefs as makeRefs } from '../../useRefs';", "makeRefs(2)")),
    ).toEqual([]);
  });

  it("kein Treffer ohne Vorbild in den Referenzports, bei Paketen, Typen und Default-Importen", () => {
    const code = port("", "[]");
    expect(check(code, [])).toEqual([]);
    expect(check(code, ["import { useHover } from '../useHover';"])).toEqual([]);
    expect(check(code, ["import type { useRefs } from '##/hooks/useRefs';"])).toEqual([]);
    expect(check(code, ["import { useRefs } from 'some-package';"])).toEqual([]);
    const nurTyp = quelltest.replace("{ useRefs }", "{ type useRefs }");
    expect(check(code, [referenz], nurTyp)).toEqual([]);
    const defaultImport = quelltest.replace("{ useRefs }", "useRefs");
    expect(check(code, [referenz], defaultImport)).toEqual([]);
    const paket = quelltest.replace("'##/hooks/useRefs'", "'use-refs'");
    expect(check(code, [referenz], paket)).toEqual([]);
  });

  it("kein Treffer, wenn der Quelltest das Symbol nur in nicht portierten Tests verwendet", () => {
    const quelle = [
      "import { useRefs } from '##/hooks/useRefs';",
      "import { useHover } from '../useHover';",
      "it('portiert', () => { expect(useHover).toBeDefined(); });",
      "it('gemeldet', () => { expect(useRefs(2)).toHaveLength(2); });",
    ].join("\n");
    const code = [
      "import { useHover } from '../useHover';",
      '// NICHT-PORTIERBAR: "gemeldet" — kein-vorbild-rueckgabe',
      "it('portiert', () => { expect(useHover).toBeDefined(); });",
    ].join("\n");
    expect(check(code, [referenz], quelle)).toEqual([]);
    expect(
      check(`${code}\nit('gemeldet', () => { expect([]).toHaveLength(2); });`, [referenz], quelle),
    ).toHaveLength(1);
    expect(check("import { useHover } from '../useHover';", [referenz], quelle)).toEqual([]);
  });
});

describe("fremdimport-zusatz", () => {
  // Belegfall Deadlink Modal (react→vue): der Port lädt `userEvent` über das Barrel `test-utils`,
  // das den modellgeschriebenen Render-Helfer `render.vue` nachlädt.
  const ziel: Zielimporte = {
    projektpfad: (spec, fromRel) =>
      spec.startsWith(".") ? path.posix.join(path.posix.dirname(fromRel), spec) : null,
    paketBekannt: (name) =>
      ["vue", "@vue/test-utils", "@testing-library/user-event", "vitest"].includes(name),
    modellgeschrieben: (base) =>
      base === "test-utils"
        ? ["test-utils/render.vue", "src/components/Modal/Modal.vue"]
        : base === "src/components/Modal/Modal"
          ? ["src/components/Modal/Modal.vue"]
          : [],
    belegt: new Set(["src/components/Modal/Modal.vue"]),
  };
  const rel = "src/components/Modal/Modal.synth.test.ts";

  it("trifft ein Projektmodul, das eine von keinem Originaltest geladene Lösungsdatei lädt", () => {
    const code = [
      "import { mount } from '@vue/test-utils';",
      "import { userEvent } from '../../../test-utils';",
      "import Modal from './Modal';",
    ].join("\n");
    const hits = fremdimportZusatz(code, rel, ziel);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ signature: "fremdimport-zusatz", line: 2 });
    expect(hits[0].hinweis).toContain("`test-utils/render.vue`");
    expect(hits[0].hinweis).not.toContain("Modal.vue");
  });

  it("trifft ein Paket außerhalb der Abhängigkeiten, auch als Unterpfad", () => {
    const code = [
      "import { faker } from '@faker-js/faker/locale/de';",
      "import userEvent from '@testing-library/user-event';",
      "import { h } from 'vue';",
      "import { readFileSync } from 'node:fs';",
      "import * as p from 'path';",
      "import type { Mock } from 'jest-mock';",
    ].join("\n");
    const hits = fremdimportZusatz(code, rel, ziel);
    expect(hits.map((hit) => hit.line)).toEqual([1]);
    expect(hits[0].hinweis).toContain("'@faker-js/faker'");
    expect(paketname("@a/b/c")).toBe("@a/b");
    expect(paketname("a/b")).toBe("a");
  });

  it("kein Treffer bei fokalem Modul, modellfreien Projektmodulen und belegten Dateien", () => {
    const code = [
      "import Modal from './Modal';",
      "import { theme } from '../../theme';",
      "import { mount } from '@vue/test-utils';",
    ].join("\n");
    expect(fremdimportZusatz(code, rel, ziel)).toEqual([]);
    const belegt = { ...ziel, belegt: new Set([...ziel.belegt, "test-utils/render.vue"]) };
    expect(
      fremdimportZusatz("import { userEvent } from '../../../test-utils';", rel, belegt),
    ).toEqual([]);
  });
});

describe("zielimporteOf", () => {
  let scaffold: string;
  beforeEach(() => {
    scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "synth-importe-"));
    fs.writeFileSync(
      path.join(scaffold, "package.json"),
      JSON.stringify({
        dependencies: { vue: "3" },
        devDependencies: { "@vue/test-utils": "2", "@testing-library/user-event": "14" },
      }),
    );
  });
  afterEach(() => fs.rmSync(scaffold, { recursive: true, force: true }));

  const ctxFor = () => {
    const resolve = (spec: string, fromRel: string): string | null =>
      spec.startsWith(".") ? path.posix.join(path.posix.dirname(fromRel), spec) : null;
    return {
      scaffold,
      entryRel: "src/Modal/Modal.tsx",
      closureBundle: [
        { rel: "src/Modal/Modal.tsx", content: "import { theme } from '../theme';\nexport {}" },
        { rel: "src/theme.ts", content: "export const theme = {}" },
      ],
      helperBundle: [
        {
          rel: "test-utils/index.ts",
          content:
            "export * from './render';\nexport { userEvent } from '@testing-library/user-event';",
        },
        { rel: "test-utils/render.tsx", content: "import { theme } from '../src/theme';" },
      ],
      coupledFiles: [
        { rel: "src/Modal/Modal.tsx", content: "" },
        { rel: "test-utils/render.tsx", content: "" },
      ],
      srcToTarget: (rel: string) => rel.replace(/\.tsx$/, ".vue"),
      resolveSourceBase: resolve,
    } as any;
  };
  const port = [
    "import { mount } from '@vue/test-utils';",
    "import { userEvent } from '../../test-utils';",
    "import Modal from './Modal';",
  ].join("\n");
  const rel = "src/Modal/Modal.synth.test.ts";

  it("Barrel mit modellgeschriebenem Helfer trifft, solange kein Originaltest ihn lädt", () => {
    const original = {
      target: "src/Modal/Modal.test.ts",
      ported:
        "import { mount } from '@vue/test-utils';\nimport dayjs from 'dayjs';\nimport Modal from './Modal';",
    };
    const ziel = zielimporteOf(ctxFor(), [original]);
    expect([...ziel.belegt]).toEqual(["src/Modal/Modal.vue"]);
    expect(ziel.paketBekannt("dayjs")).toBe(true);
    expect(ziel.paketBekannt("vue")).toBe(true);
    expect(ziel.paketBekannt("@faker-js/faker")).toBe(false);
    fs.mkdirSync(path.join(scaffold, "node_modules/@faker-js/faker"), { recursive: true });
    fs.writeFileSync(path.join(scaffold, "node_modules/@faker-js/faker/package.json"), "{}");
    expect(ziel.paketBekannt("@faker-js/faker")).toBe(true);
    fs.writeFileSync(path.join(scaffold, "package.json"), JSON.stringify({ name: "x" }));
    expect(zielimporteOf(ctxFor(), []).paketBekannt("irgendwas")).toBe(true);
    expect([...ziel.modellgeschrieben("test-utils")].sort()).toEqual(["test-utils/render.vue"]);
    const hits = fremdimportZusatz(port, rel, ziel);
    expect(hits.map((hit) => hit.line)).toEqual([2]);
    expect(
      importMuster(
        port,
        rel,
        "import { render } from '../../test-utils';",
        [original.ported],
        ziel,
      ),
    ).toEqual(hits);
  });

  it("kein Treffer, wenn ein Originaltest dasselbe Barrel lädt", () => {
    const original = {
      target: "src/Modal/Modal.test.ts",
      ported: "import { render } from '../../test-utils';\nimport Modal from './Modal';",
    };
    const ziel = zielimporteOf(ctxFor(), [original]);
    expect([...ziel.belegt].sort()).toEqual(["src/Modal/Modal.vue", "test-utils/render.vue"]);
    expect(fremdimportZusatz(port, rel, ziel)).toEqual([]);
  });
});
