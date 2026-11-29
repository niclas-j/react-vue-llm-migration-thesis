import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  bewerteTypecheck,
  diagnoseZeilen,
  haengtAnStubSymbol,
  noCheckKandidaten,
  parseTypecheckDiagnostics,
  pruefeMitReparatur,
  stammtAusStub,
  vorbedingungNote,
  vorbedingungNoteMitReparatur,
} from "../portierung/typecheck-vorbedingung.js";
import { loadBundle } from "./bundle.js";
import { Logger } from "./io.js";
import { writeAgnostic, writeStubTree } from "./scaffold.js";
import { attributeTypecheckDiagnostics, FRAMEWORK_PORT_GATE_VERSION } from "../portierung/port.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const FILES = {
  // Stubs der gekoppelten Module (vom Löser zu schreiben).
  "src/Field.tsx": "export default null as any;\nexport type FieldProps = any;\n",
  "src/hooks/useThing.ts": "export const useThing: any = () => undefined;\n",
  "src/Player/Player.ts": "export default ((..._a: any[]) => undefined) as any;\n",
  // Wörtlich übernommene Dateien.
  "src/Player/index.ts":
    "export { default as Player } from './Player';\nexport * from './Statuses';\n",
  "src/Player/Statuses.ts": "export const Statuses = { a: 1 };\n",
  "src/types.ts":
    "import type { FieldProps } from './Field';\n" +
    "import { useThing } from './hooks/useThing';\n" +
    "import { Player, Statuses } from './Player';\n" +
    "export type A = FieldProps<string>;\n" +
    "export const b = useThing<number>('x');\n" +
    "export type C = Player;\n" +
    "export type D = Statuses;\n" +
    "export const e: GeoJSON.Point = null as never;\n",
  "src/barrel.ts":
    "import { missing } from './hooks/useThing';\nexport { gone } from './Player';\n",
  "tests/unit.spec.ts":
    "import type { FieldProps } from '../src/Field';\n" +
    "const p: FieldProps<number> = {};\n" +
    "const n: number = 'x';\n",
};

function makeContext() {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "tc-vorbedingung-"));
  roots.push(scaffold);
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(scaffold, rel)), { recursive: true });
    fs.writeFileSync(path.join(scaffold, rel), content);
  }
  const known = Object.keys(FILES);
  return {
    scaffold,
    coupledFiles: ["src/Field.tsx", "src/hooks/useThing.ts", "src/Player/Player.ts"].map((rel) => ({
      rel,
      content: "",
    })),
    srcToTarget: (rel: string) => rel,
    resolveTargetRel: (spec: string, fromRel: string) => {
      if (!spec.startsWith(".")) return null;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
      return (
        [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((c) => known.includes(c)) ??
        null
      );
    },
  };
}

const zeile = (file: string, line: number, column: number, code: number, message = "m") =>
  `${file}(${line},${column}): error TS${code}: ${message}`;

test("parseTypecheckDiagnostics liest beide tsc-Formate und kürzt den Scaffold-Pfad", () => {
  const diagnostics = parseTypecheckDiagnostics(
    [
      "/work/sc/src/a.ts(3,7): error TS2304: Cannot find name 'x'.",
      "  Folgezeile ohne Kopf",
      "src\\b.vue:10:2 - error TS2322: Type 'string' is not assignable.",
    ].join("\n"),
    "/work/sc",
  );
  assert.deepEqual(diagnostics, [
    { file: "src/a.ts", line: 3, column: 7, code: 2304, message: "Cannot find name 'x'." },
    {
      file: "src/b.vue",
      line: 10,
      column: 2,
      code: 2322,
      message: "Type 'string' is not assignable.",
    },
  ]);
});

test("stub-bedingt: Generik-Arität, untypisierter Aufruf und Wert-als-Typ am Stub-Import", () => {
  const ctx = makeContext();
  const result = bewerteTypecheck(
    ctx,
    {
      ok: false,
      stderr: [
        zeile("src/types.ts", 4, 17, 2315, "Type 'FieldProps' is not generic."),
        zeile("src/types.ts", 5, 27, 2347, "Untyped function calls may not accept type arguments."),
        zeile("src/types.ts", 6, 17, 2749, "'Player' refers to a value"),
      ].join("\n"),
    },
    [],
  );
  assert.equal(result.ok, true);
  assert.equal(result.echt.length, 0);
  assert.deepEqual(
    result.stubBedingt.map((d) => d.code),
    [2315, 2347, 2749],
  );
});

test("echt: Diagnose ohne Stub-Bezug, fremder Code oder Name aus wörtlicher Datei", () => {
  const ctx = makeContext();
  const result = bewerteTypecheck(
    ctx,
    {
      ok: false,
      stderr: [
        // Statuses kommt über dasselbe Barrel, aber aus einer wörtlich übernommenen Datei.
        zeile("src/types.ts", 7, 17, 2749, "'Statuses' refers to a value"),
        zeile("src/types.ts", 8, 17, 2503, "Cannot find namespace 'GeoJSON'."),
        // Code ausserhalb der Liste, obwohl die Stelle ein Stub-Symbol ist.
        zeile("src/types.ts", 5, 18, 2345, "Argument of type"),
        // Das wörtliche Barrel führt den Namen nicht: Barrel-Defekt, nicht Stub.
        zeile("src/barrel.ts", 2, 10, 2305, "Module './Player' has no exported member 'gone'."),
      ].join("\n"),
    },
    [],
  );
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.echt.map((d) => d.code),
    [2749, 2503, 2345, 2305],
  );
  assert.equal(result.stubBedingt.length, 0);
  assert.match(
    vorbedingungNote(result),
    /^typecheck-vorbedingung: 4 Diagnose\(n\) in nicht schreibbaren Dateien: src\/types\.ts\(7,17\) TS2749/,
  );
});

test("fehlender Export direkt am Stub-Modul ist stub-bedingt", () => {
  const ctx = makeContext();
  const result = bewerteTypecheck(
    ctx,
    { ok: false, stderr: zeile("src/barrel.ts", 1, 10, 2305, "no exported member 'missing'") },
    [],
  );
  assert.equal(result.ok, true);
  assert.equal(result.stubBedingt.length, 1);
});

test("Diagnosen in Stubs und portierten Tests zählen nicht zur Vorbedingung", () => {
  const ctx = makeContext();
  const stderr = [
    zeile("src/Field.tsx", 1, 1, 2322),
    zeile("tests/unit.spec.ts", 2, 10, 2315, "Type 'FieldProps' is not generic."),
    zeile("tests/unit.spec.ts", 3, 7, 2322, "Type 'string' is not assignable to type 'number'."),
  ].join("\n");
  const result = bewerteTypecheck(ctx, { ok: false, stderr }, ["tests/unit.spec.ts"]);
  assert.equal(result.ok, true);
  assert.equal(result.stubDateien.length, 1);
  assert.deepEqual(
    result.tests.stubBedingt.map((d) => d.code),
    [2315],
  );
  assert.deepEqual(
    result.tests.sonstige.map((d) => d.code),
    [2322],
  );
  assert.equal(
    diagnoseZeilen(stderr, result.tests.sonstige),
    zeile("tests/unit.spec.ts", 3, 7, 2322, "Type 'string' is not assignable to type 'number'."),
  );
  // Ohne Kenntnis der Testpfade ist dieselbe Datei eine nicht schreibbare Datei.
  assert.equal(bewerteTypecheck(ctx, { ok: false, stderr }, []).ok, false);
});

test("unstrukturierter Fehlschlag ist nicht ok, ein grüner Lauf ist ok", () => {
  const ctx = makeContext();
  const kaputt = bewerteTypecheck(ctx, { ok: false, stderr: "tsc: command failed" }, []);
  assert.equal(kaputt.ok, false);
  assert.equal(kaputt.unstrukturiert, true);
  assert.match(vorbedingungNote(kaputt), /^typecheck-vorbedingung: /);
  assert.equal(bewerteTypecheck(ctx, { ok: true, stderr: "" }, []).ok, true);
});

test("die reine Bewertung lehnt ab, was v6 als outside-only durchliess", () => {
  const ctx = makeContext();
  const stderr = zeile("src/types.ts", 8, 17, 2503, "Cannot find namespace 'GeoJSON'.");
  assert.equal(attributeTypecheckDiagnostics(stderr, ["tests/unit.spec.ts"]).kind, "outside-only");
  assert.equal(bewerteTypecheck(ctx, { ok: false, stderr }, ["tests/unit.spec.ts"]).ok, false);
  assert.equal(FRAMEWORK_PORT_GATE_VERSION, "framework-port-gates-v9");
});

test("haengtAnStubSymbol: Namespace-Import, qualifizierter Name und Nicht-TS-Datei", () => {
  const isStub = (spec: string) => spec === "./stub";
  const content =
    "import * as S from './stub';\nimport { x } from './echt';\n" +
    "type A = S.Inner<string>;\ntype B = x<string>;\n";
  assert.equal(
    haengtAnStubSymbol(content, "a.ts", { line: 3, column: 10, code: 2315 }, isStub),
    true,
  );
  assert.equal(
    haengtAnStubSymbol(content, "a.ts", { line: 4, column: 10, code: 2315 }, isStub),
    false,
  );
  assert.equal(
    haengtAnStubSymbol(content, "a.vue", { line: 3, column: 10, code: 2315 }, isStub),
    false,
  );
  assert.equal(
    haengtAnStubSymbol(content, "a.ts", { line: 99, column: 1, code: 2315 }, isStub),
    false,
  );
});

test("stammtAusStub folgt Import-plus-Exportliste und bricht an Zyklen ab", () => {
  const files: Record<string, string> = {
    "a/index.ts":
      "import Impl from './impl';\nimport { y } from './lit';\nexport { Impl as Thing, y };\n",
    "a/lit.ts": "export const y = 1;\n",
    "z/one.ts": "export * from './two';\n",
    "z/two.ts": "export * from './one';\n",
  };
  const resolve = (spec: string, from: string) => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    if (base === "a/impl") return "a/impl.ts";
    return [`${base}.ts`, `${base}/index.ts`].find((c) => c in files) ?? null;
  };
  const isStub = (target: string) => target === "a/impl.ts";
  const read = (target: string) => files[target] ?? null;
  assert.equal(stammtAusStub("user.ts", "./a", "Thing", resolve, isStub, read), true);
  assert.equal(stammtAusStub("user.ts", "./a", "y", resolve, isStub, read), false);
  assert.equal(stammtAusStub("user.ts", "./a", "fehlt", resolve, isStub, read), false);
  assert.equal(stammtAusStub("user.ts", "./z/one", "x", resolve, isStub, read), false);
});

test("noCheckKandidaten: nur echte Diagnosen, eindeutig und sortiert", () => {
  const ctx = makeContext();
  const result = bewerteTypecheck(
    ctx,
    {
      ok: false,
      stderr: [
        zeile("src/types.ts", 8, 17, 2503, "Cannot find namespace 'GeoJSON'."),
        zeile("src/barrel.ts", 2, 10, 2305, "Module './Player' has no exported member 'gone'."),
        zeile("src/types.ts", 7, 17, 2749, "'Statuses' refers to a value"),
        // Stub-bedingt und in einem Stub: beides gehört nicht auf die Liste.
        zeile("src/Player/index.ts", 1, 10, 2305, "no exported member"),
        zeile("src/Field.tsx", 1, 1, 2322),
      ].join("\n"),
    },
    [],
  );
  assert.deepEqual(noCheckKandidaten(result), ["src/barrel.ts", "src/types.ts"]);
});

test("noCheckKandidaten: Nicht-TypeScript-Datei und unstrukturierter Lauf sind nicht reparierbar", () => {
  const ctx = makeContext();
  const gemischt = bewerteTypecheck(
    ctx,
    {
      ok: false,
      stderr: [zeile("src/types.ts", 8, 17, 2503), zeile("src/App.vue", 3, 1, 2322)].join("\n"),
    },
    [],
  );
  assert.equal(noCheckKandidaten(gemischt), null);
  assert.equal(
    noCheckKandidaten(bewerteTypecheck(ctx, { ok: false, stderr: "tsc: command failed" }, [])),
    null,
  );
  const nurStub = bewerteTypecheck(
    ctx,
    { ok: false, stderr: zeile("src/types.ts", 4, 17, 2315, "Type 'FieldProps' is not generic.") },
    [],
  );
  assert.equal(nurStub.ok, true);
  assert.deepEqual(noCheckKandidaten(nurStub), []);
});

const CLOSURE = {
  "src/entry.ts": 'import { ref } from "vue";\nexport const entry = () => ref(0);\n',
  "src/present.ts": "export const present: number = 'x';\n",
  "src/other.ts": "export const other: string = 1;\n",
  "src/App.vue": "<template><div /></template>\n",
};

function makeBundle(meta: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tc-reparatur-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.mkdirSync(path.join(root, "target_scaffold"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify(
      { sourceFramework: "vue", targetFramework: "react", stufe: "S1", aliases: [], ...meta },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(root, "entry.json"),
    JSON.stringify({ file: "src/entry.ts", symbol: "entry" }),
  );
  for (const [rel, content] of Object.entries(CLOSURE)) {
    const abs = path.join(root, "closure", rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const ctx = loadBundle(root);
  writeAgnostic(ctx, new Logger());
  writeStubTree(ctx);
  return ctx;
}

/** Typecheck-Attrappe: meldet je Datei eine Diagnose, solange sie nicht stumm geschaltet ist. */
function typecheckFuer(scaffold: string, files: string[], immer: string[] = []) {
  const calls = { count: 0 };
  const run = async () => {
    calls.count++;
    const lines = [
      ...files.filter(
        (rel) => !fs.readFileSync(path.join(scaffold, rel), "utf8").startsWith("// @ts-nocheck\n"),
      ),
      ...immer,
    ].map((rel) => zeile(rel, 1, 14, 2322, "Type mismatch"));
    return { ok: lines.length === 0, stderr: lines.join("\n") };
  };
  return { run, calls };
}

const metaAufPlatte = (bundleDir: string) =>
  fs.readFileSync(path.join(bundleDir, "meta.json"), "utf8");

test("pruefeMitReparatur: ein grüner Lauf lässt meta.json und Dateien unverändert", async () => {
  const ctx = makeBundle();
  const vorher = metaAufPlatte(ctx.bundleDir);
  const typecheck = typecheckFuer(ctx.scaffold, []);
  const pruefung = await pruefeMitReparatur(ctx, ctx.bundleDir, typecheck.run);
  assert.equal(pruefung.ergebnis.ok, true);
  assert.deepEqual(pruefung.noCheckFiles, []);
  assert.equal(pruefung.vorReparatur, undefined);
  assert.equal(typecheck.calls.count, 1);
  assert.equal(metaAufPlatte(ctx.bundleDir), vorher);
  assert.equal(ctx.meta.scaffoldRepair, undefined);
});

test("pruefeMitReparatur: echte Diagnose in agnostischer Datei wird ohne Typprüfung bestanden", async () => {
  const ctx = makeBundle();
  const typecheck = typecheckFuer(ctx.scaffold, ["src/present.ts"]);
  const pruefung = await pruefeMitReparatur(ctx, ctx.bundleDir, typecheck.run);
  assert.equal(pruefung.ergebnis.ok, true);
  assert.equal(pruefung.vorReparatur?.ok, false);
  assert.deepEqual(pruefung.noCheckFiles, ["src/present.ts"]);
  assert.equal(typecheck.calls.count, 2);
  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "src/present.ts"), "utf8"),
    "// @ts-nocheck\nexport const present: number = 'x';\n",
  );
  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "src/other.ts"), "utf8"),
    CLOSURE["src/other.ts"],
  );
  const meta = JSON.parse(metaAufPlatte(ctx.bundleDir));
  assert.deepEqual(meta.scaffoldRepair, { noCheckFiles: ["src/present.ts"] });
  assert.equal(meta.sourceFramework, "vue");
  assert.equal(metaAufPlatte(ctx.bundleDir), JSON.stringify(meta, null, 2));
  assert.deepEqual(ctx.meta.scaffoldRepair, { noCheckFiles: ["src/present.ts"] });
});

test("pruefeMitReparatur: genügt die Reparatur nicht, bleibt das Ergebnis nicht ok", async () => {
  const ctx = makeBundle();
  const typecheck = typecheckFuer(ctx.scaffold, ["src/present.ts"], ["src/other.ts"]);
  const pruefung = await pruefeMitReparatur(ctx, ctx.bundleDir, typecheck.run);
  assert.equal(pruefung.ergebnis.ok, false);
  assert.equal(pruefung.vorReparatur?.echt.length, 2);
  assert.deepEqual(pruefung.noCheckFiles, ["src/other.ts", "src/present.ts"]);
  assert.deepEqual(
    pruefung.ergebnis.echt.map((d) => d.file),
    ["src/other.ts"],
  );
  assert.deepEqual(JSON.parse(metaAufPlatte(ctx.bundleDir)).scaffoldRepair.noCheckFiles, [
    "src/other.ts",
    "src/present.ts",
  ]);
  assert.match(
    vorbedingungNoteMitReparatur(pruefung),
    /^typecheck-vorbedingung: 1 Diagnose\(n\) .*; Reparatur ohne Typprüfung für 2 Datei\(en\) genügt nicht$/,
  );
});

test("pruefeMitReparatur: vorhandene Reparatur bleibt erhalten, noCheckFiles wird vereinigt", async () => {
  const ctx = makeBundle({
    scaffoldRepair: { runtimeStubs: ["virtual:icons"], noCheckFiles: ["src/present.ts"] },
  });
  const typecheck = typecheckFuer(ctx.scaffold, ["src/other.ts"]);
  const pruefung = await pruefeMitReparatur(ctx, ctx.bundleDir, typecheck.run);
  assert.equal(pruefung.ergebnis.ok, true);
  assert.deepEqual(pruefung.noCheckFiles, ["src/other.ts", "src/present.ts"]);
  assert.deepEqual(JSON.parse(metaAufPlatte(ctx.bundleDir)).scaffoldRepair, {
    runtimeStubs: ["virtual:icons"],
    noCheckFiles: ["src/other.ts", "src/present.ts"],
  });
  for (const rel of ["src/other.ts", "src/present.ts"])
    assert.ok(fs.readFileSync(path.join(ctx.scaffold, rel), "utf8").startsWith("// @ts-nocheck\n"));
});

test("pruefeMitReparatur: nicht reparierbare Befunde bleiben ein Ausschluss ohne Schreibzugriff", async () => {
  const ctx = makeBundle();
  const vorher = metaAufPlatte(ctx.bundleDir);
  for (const stderr of [
    zeile("src/App.vue", 1, 1, 2322),
    zeile("src/fehlt.ts", 1, 1, 2322),
    "tsc: command failed",
  ]) {
    const pruefung = await pruefeMitReparatur(ctx, ctx.bundleDir, async () => ({
      ok: false,
      stderr,
    }));
    assert.equal(pruefung.ergebnis.ok, false);
    assert.equal(pruefung.vorReparatur, undefined);
    assert.deepEqual(pruefung.noCheckFiles, []);
  }
  assert.equal(metaAufPlatte(ctx.bundleDir), vorher);
  assert.equal(ctx.meta.scaffoldRepair, undefined);
});
