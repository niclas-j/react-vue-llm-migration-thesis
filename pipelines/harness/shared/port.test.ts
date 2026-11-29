import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  attributeTypecheckDiagnostics,
  c5SnapshotPrecheck,
  c5SnapshotReference,
  compareTestLineages,
  testcodeMusterIn,
  extractTestLineages,
  unsupportedFrameworkTestRunner,
  typecheckOnlyOutsideWritableFiles,
  verboteneDirektiven,
  writableDiagnosticsOnly,
} from "../portierung/port.js";
import { sdkVersions } from "../portierung/seal.js";
import { Logger } from "./io.js";
import type { BundleContext } from "./bundle.js";

const TEST_REL = "src/chat/__tests__/button.test.tsx";

/** Minimaler Kontext: C5 liest ausschliesslich specBundle, targetTestRel und das Scaffold. */
function c5Kontext(testCode: string, weitereDateien: Record<string, string> = {}) {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "c4-scaffold-"));
  const target = TEST_REL.replace(/\.tsx$/, ".ts");
  for (const [rel, inhalt] of Object.entries({ [target]: testCode, ...weitereDateien })) {
    const datei = path.join(scaffold, rel);
    fs.mkdirSync(path.dirname(datei), { recursive: true });
    fs.writeFileSync(datei, inhalt);
  }
  const ctx = {
    scaffold,
    specBundle: [{ rel: TEST_REL, content: testCode }],
    targetTestRel: (rel: string) => rel.replace(/\.tsx$/, ".ts"),
  } as unknown as BundleContext;
  return { ctx, target };
}

test("erkennt ausschliesslich nicht beschreibbare tsc-Diagnosen", () => {
  const stderr = [
    "lib/validation/rules/required.ts(11,35): error TS7053: Index fehlt.",
    "lib/validation/validators/month.ts:2:37 - error TS18046: unknown.",
  ].join("\n");

  assert.equal(
    typecheckOnlyOutsideWritableFiles(stderr, ["tests/composables/Data.spec.tsx"]),
    true,
  );
});

test("C3 weist zusätzliche und entfernte Assertions sowie Testfälle zurück", () => {
  const source = [
    { file: "a.spec.ts", ordinal: 1, title: "a", assertions: 1 },
    { file: "a.spec.ts", ordinal: 2, title: "b", assertions: 2 },
  ];

  assert.deepEqual(compareTestLineages(source, source), []);
  assert.deepEqual(
    compareTestLineages(source, [
      { ...source[0], assertions: 2 },
      source[1],
      { file: "a.spec.ts", ordinal: 3, title: "c", assertions: 1 },
    ]),
    ["a.spec.ts: Testzahl Quelle=2, Port=3", "a.spec.ts#1 (a): Assertions Quelle=1, Port=2"],
  );
  assert.deepEqual(compareTestLineages(source, [source[0]]), [
    "a.spec.ts: Testzahl Quelle=2, Port=1",
  ]);
});

test("liest die OpenAI-SDK-Version aus dem Workspace", () => {
  assert.match(sdkVersions().openai, /^\d+\.\d+\.\d+/);
});

test("weist Cypress-/Playwright-only-Bündel vor dem Provider-Call zurück", () => {
  assert.equal(
    unsupportedFrameworkTestRunner({
      specBundle: [],
      testsBundle: [{ rel: "cypress/e2e/app.cy.ts", content: "it('x', () => {})" }],
      e2eBundle: [],
    }),
    "keine Vitest-kompatible Spec erkannt (cypress/e2e/app.cy.ts)",
  );
  assert.equal(
    unsupportedFrameworkTestRunner({
      specBundle: [{ rel: "src/app.spec.ts", content: "" }],
      testsBundle: [{ rel: "src/app.spec.ts", content: "" }],
      e2eBundle: [],
    }),
    null,
  );
});

test("laesst Diagnosen in modellbeschreibbaren Dateien weiter reparieren", () => {
  const stderr = "/tmp/scaffold/tests/composables/Data.spec.tsx(8,3): error TS2304: Name fehlt.";

  assert.equal(
    typecheckOnlyOutsideWritableFiles(stderr, ["tests/composables/Data.spec.tsx"]),
    false,
  );
});

test("bricht bei nicht strukturierten tsc-Ausgaben nicht vorschnell ab", () => {
  assert.equal(
    typecheckOnlyOutsideWritableFiles("TypeScript ist fehlgeschlagen", ["tests/a.spec.ts"]),
    false,
  );
});

test("klassifiziert gemischte Typecheck-Diagnosen und stabilisiert die Outside-Signatur", () => {
  const result = attributeTypecheckDiagnostics(
    [
      "lib/validation/rule.ts(1,1): error TS1001: extern.",
      "/tmp/scaffold/tests/Data.spec.tsx(2,2): error TS1002: reparierbar.",
      "lib/validation/rule.ts(9,9): error TS1003: extern.",
    ].join("\n"),
    ["tests/Data.spec.tsx"],
  );

  assert.equal(result.kind, "mixed");
  assert.equal(result.outsideSignature, "lib/validation/rule.ts");
});

test("Methodenaufruf `.test(…)` in semikolonlosem Code zählt nicht als Testfall", () => {
  const lineages = extractTestLineages(
    "tests/home.spec.ts",
    [
      "const byName = (options) => {",
      "  const name = 'x'",
      "  return options.name.test(name)",
      "}",
      "const filter = (nodes) => nodes.filter((node) => pattern. test(node.id))",
      "test('eins', () => {",
      "  expect(byName({ name: /x/ })).toBe(true)",
      "})",
      "it.each([1])('zwei %s', (value) => {",
      "  expect(value).toBe(1)",
      "})",
      "",
    ].join("\n"),
  );
  assert.deepEqual(
    lineages.map(({ title, assertions }) => ({ title, assertions })),
    [
      { title: "eins", assertions: 1 },
      { title: "zwei %s", assertions: 1 },
    ],
  );
});

test("extrahiert exakte Assertionzahlen je Datei und Testordinal", () => {
  const lineages = extractTestLineages(
    "tests/example.spec.tsx",
    `
      describe("suite", () => {
        it("eins", () => { expect(1).toBe(1); });
        test.each([[1], [2]])("param %s", (value) => {
          expect(value).toBeTruthy();
          expect(value).not.toBe(3);
        });
        it("expression", () => expect(true).toBe(true));
      });
    `,
  );

  assert.deepEqual(
    lineages.map(({ ordinal, title, assertions }) => ({ ordinal, title, assertions })),
    [
      { ordinal: 1, title: "eins", assertions: 1 },
      { ordinal: 2, title: "param %s", assertions: 2 },
      { ordinal: 3, title: "expression", assertions: 1 },
    ],
  );
});

test("writableDiagnosticsOnly behält nur Diagnosen der Allowlist samt Code-Frame", () => {
  const stderr = [
    "lib/validation/rules/required.ts(11,35): error TS7053: Index fehlt.",
    "  11   const rule = rules[name];",
    "                          ~~~~",
    "tests/composables/Data.spec.tsx(4,7): error TS2304: Cannot find name 'foo'.",
    "  4   foo();",
    "      ~~~",
  ].join("\n");

  assert.equal(
    writableDiagnosticsOnly(stderr, ["tests/composables/Data.spec.tsx"]),
    [
      "tests/composables/Data.spec.tsx(4,7): error TS2304: Cannot find name 'foo'.",
      "  4   foo();",
      "      ~~~",
    ].join("\n"),
  );
});

test("writableDiagnosticsOnly reicht unstrukturierte stderr unverändert durch", () => {
  assert.equal(
    writableDiagnosticsOnly("TypeScript ist fehlgeschlagen", ["tests/a.spec.ts"]),
    "TypeScript ist fehlgeschlagen",
  );
});

test("writableDiagnosticsOnly liefert leeren String, wenn alle Diagnosen ausserhalb liegen", () => {
  const stderr = [
    "lib/validation/rules/required.ts(11,35): error TS7053: Index fehlt.",
    "  11   const rule = rules[name];",
    "lib/validation/validators/month.ts:2:37 - error TS18046: unknown.",
  ].join("\n");

  assert.equal(writableDiagnosticsOnly(stderr, ["tests/a.spec.ts"]), "");
});

test("writableDiagnosticsOnly normalisiert Backslashes und führendes ./", () => {
  const stderr = [
    "src\\tests\\composables\\Data.spec.tsx(4,7): error TS2304: Cannot find name 'foo'.",
    "vendor/legacy.ts(1,1): error TS7016: keine Typen.",
  ].join("\n");

  assert.equal(
    writableDiagnosticsOnly(stderr, ["./tests/composables/Data.spec.tsx"]),
    "src\\tests\\composables\\Data.spec.tsx(4,7): error TS2304: Cannot find name 'foo'.",
  );
});

test("C5-Vorabcheck sagt die fehlende Referenz aus dem Quelltest voraus", () => {
  const code = "it('x', () => { expect(wrapper.html()).toMatchSnapshot(); });";
  const { ctx, target } = c5Kontext(code);
  fs.rmSync(path.join(ctx.scaffold, target));

  const result = c5SnapshotPrecheck(ctx);

  assert.equal(result.ok, false);
  assert.equal(result.checked, 1);
  assert.deepEqual(result.missing, [
    { file: target, reference: "src/chat/__tests__/__snapshots__/button.test.ts.snap" },
  ]);
});

test("C5-Vorabcheck akzeptiert Quelltests ohne Snapshot-Assertion", () => {
  const { ctx, target } = c5Kontext("it('x', () => { expect(1).toBe(1); });");
  fs.rmSync(path.join(ctx.scaffold, target));

  const result = c5SnapshotPrecheck(ctx);

  assert.equal(result.ok, true);
  assert.equal(result.checked, 1);
});

test("C5 meldet eine Snapshot-Assertion ohne Referenzdatei", () => {
  const { ctx, target } = c5Kontext(
    "it('x', () => { expect(wrapper.html()).toMatchSnapshot(); });",
  );

  const result = c5SnapshotReference(ctx, new Logger());

  assert.equal(result.ok, false);
  assert.equal(result.checked, 1);
  assert.deepEqual(result.missing, [
    { file: target, reference: "src/chat/__tests__/__snapshots__/button.test.ts.snap" },
  ]);
});

test("C5 akzeptiert eine Snapshot-Assertion mit vorliegender .snap-Datei", () => {
  const { ctx } = c5Kontext("it('x', () => { expect(wrapper.html()).toMatchSnapshot(); });", {
    "src/chat/__tests__/__snapshots__/button.test.ts.snap": "exports[`x 1`] = `<div />`;\n",
  });

  const result = c5SnapshotReference(ctx, new Logger());

  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
});

test("C5 laesst Inline-Snapshots unberuehrt", () => {
  const { ctx } = c5Kontext(
    "it('x', () => { expect(wrapper.html()).toMatchInlineSnapshot(`\"<div />\"`); });",
  );

  const result = c5SnapshotReference(ctx, new Logger());

  assert.equal(result.ok, true);
  assert.equal(result.checked, 1);
});

test("C5 loest die Referenz von toMatchFileSnapshot relativ zur Testdatei auf", () => {
  const code = "it('x', () => { expect(html).toMatchFileSnapshot('./fixtures/out.html'); });";
  const fehlend = c5SnapshotReference(c5Kontext(code).ctx, new Logger());

  assert.equal(fehlend.ok, false);
  assert.deepEqual(fehlend.missing, [
    {
      file: "src/chat/__tests__/button.test.ts",
      reference: "src/chat/__tests__/fixtures/out.html",
    },
  ]);

  const vorhanden = c5SnapshotReference(
    c5Kontext(code, { "src/chat/__tests__/fixtures/out.html": "<div />" }).ctx,
    new Logger(),
  );

  assert.equal(vorhanden.ok, true);
});

function c5HelferKontext(testCode: string, weitereDateien: Record<string, string> = {}) {
  const { ctx, target } = c5Kontext(testCode, weitereDateien);
  const helper = {
    rel: "src/test-utils/createSnapshotTest.tsx",
    content:
      "import { render } from '@testing-library/react';\n" +
      "export default (el) => { const { container } = render(el); expect(container).toMatchSnapshot(); };\n",
  };
  const wrapper = {
    rel: "src/test-utils/index.ts",
    content: "export { default as createSnapshotTest } from './createSnapshotTest';\n",
  };
  const targets = new Set([
    "src/test-utils/createSnapshotTest.vue",
    "src/test-utils/index.ts",
    target,
  ]);
  Object.assign(ctx, {
    closureBundle: [helper, wrapper],
    helperBundle: [],
    specBundle: [{ rel: TEST_REL, content: testCode.replace(".vue", "") }],
    srcToTarget: (rel: string) => rel.replace(/\.tsx$/, ".vue"),
    resolveTargetRel: (spec: string, fromRel: string) => {
      const base = spec.startsWith("@/")
        ? `src/${spec.slice(2)}`
        : path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
      const noExt = base.replace(/\.(vue|tsx?)$/, "");
      return (
        [base, `${noExt}.ts`, `${noExt}.vue`, `${noExt}/index.ts`].find((c) => targets.has(c)) ??
        null
      );
    },
  });
  return { ctx, target };
}

test("C5 erkennt toMatchSnapshot in einem mitportierten Test-Helfer", () => {
  const code =
    "import createSnapshotTest from '@/test-utils/createSnapshotTest.vue';\n" +
    "it('x', () => createSnapshotTest(Nav));\n";
  const { ctx, target } = c5HelferKontext(code);

  const result = c5SnapshotReference(ctx, new Logger());

  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, [
    {
      file: target,
      reference: "src/chat/__tests__/__snapshots__/button.test.ts.snap",
      helper: "src/test-utils/createSnapshotTest.vue",
    },
  ]);

  const mitSnap = c5HelferKontext(code, {
    "src/chat/__tests__/__snapshots__/button.test.ts.snap": "exports[`x 1`] = `<div />`;\n",
  });
  assert.equal(c5SnapshotReference(mitSnap.ctx, new Logger()).ok, true);
});

test("C5 folgt dem Snapshot-Helfer über ein Re-Export-Modul", () => {
  const code =
    "import { createSnapshotTest } from '@/test-utils';\nit('x', () => createSnapshotTest(Nav));\n";
  const result = c5SnapshotReference(c5HelferKontext(code).ctx, new Logger());

  assert.equal(result.ok, false);
  assert.equal(result.missing[0].helper, "src/test-utils/index.ts");
});

test("C5 ignoriert Helfer ohne Import durch die Testdatei und meldet leere Inline-Snapshots", () => {
  const ohneImport = c5HelferKontext("it('x', () => { expect(1).toBe(1); });\n");
  assert.equal(c5SnapshotReference(ohneImport.ctx, new Logger()).ok, true);

  const leer = c5Kontext("it('x', () => { expect(html).toMatchInlineSnapshot(); });");
  assert.deepEqual(c5SnapshotReference(leer.ctx, new Logger()).missing, [
    { file: leer.target, reference: "<inline-ohne-wert>" },
  ]);
});

test("testcodeMusterIn meldet unbestehbare Muster in portierten Zieldateien", () => {
  const { ctx, target } = c5Kontext(
    "it('a', (done) => { done(); });\nit('b', () => { mount(C, { attrs: { ref: r } }); });\n",
  );

  const hits = testcodeMusterIn(ctx.scaffold, [target, "src/fehlt.ts"], "vue");

  assert.deepEqual(
    hits.map((hit) => [hit.file, hit.line, hit.signature]),
    [
      [target, 1, "done-callback"],
      [target, 2, "vue-mount-ref"],
    ],
  );
});

test("verboteneDirektiven findet @ts-expect-error/@ts-ignore in Kommentaren", () => {
  const hits = verboteneDirektiven(
    new Map([
      [
        "src/a.test.tsx",
        [
          "// @ts-expect-error - Laufzeit-Export",
          "import { A } from './x.vue';",
          "/* @ts-ignore */",
          "const b = 1; // @ts-expect-error",
          "const c = 'ts-expect-error ohne Kommentar';",
        ].join("\n"),
      ],
    ]),
  );
  assert.deepEqual(hits, [
    { file: "src/a.test.tsx", line: 1, directive: "@ts-expect-error" },
    { file: "src/a.test.tsx", line: 3, directive: "@ts-ignore" },
    { file: "src/a.test.tsx", line: 4, directive: "@ts-expect-error" },
  ]);
});

test("verboteneDirektiven akzeptiert auch eine rel/content-Liste", () => {
  assert.deepEqual(verboteneDirektiven([{ rel: "src/b.test.tsx", content: "const a = 1;\n" }]), []);
});
