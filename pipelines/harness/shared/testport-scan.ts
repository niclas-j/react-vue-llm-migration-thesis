/**
 * Modellfreier Scan eingefrorener Seals auf portierte Testcode-Defekte, die für jede
 * Implementierung unbestehbar sind (Methodik-Doku, Datensatzausschlüsse). Nutzt dieselben
 * Erkennungen wie die Port-Gates (C5, Budget-A-Testmuster, jest-dom-Registrierung); die mit
 * „heuristisch" markierten Typen sind reine Hinweise ohne Gate.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "ts-parser";
import { loadBundle, type BundleContext } from "./bundle.js";
import { portedTestFiles, usesUnimportedJestDom } from "./deps.js";
import { Logger } from "./io.js";
import { JEST_DOM_SETUP_REL } from "./scaffold.js";
import { testSetupTransfer } from "./test-setup-transfer.js";
import { c5SnapshotReference } from "../portierung/port.js";
import { bereitstellungsMuster, provisioningPlan } from "./provisioning.js";
import {
  applyTestTransforms,
  STANDARD_TEST_TRANSFORMS,
  transformierbareTestmuster,
} from "./test-transforms.js";
import { transformContextFor } from "./testport-lint.js";
import { unbestehbareTestmuster } from "./testcode-signatures.js";
import {
  modulMockUnvollstaendig,
  nachbauStattImport,
  spyOhneSetup,
  testEigenerSchluessel,
  vueAktualisierungOhneAwait,
  type TestDatei,
  type VertragsTyp,
} from "./testport-vertraege.js";

export type Fehlertyp =
  | "jest-dom-ohne-registrierung"
  | "jest-dom-nicht-installiert"
  | "snapshot-ohne-referenz"
  | "done-callback"
  | "vue-mount-ref"
  | "vue-mount-ohne-attach"
  | "attribut-camelcase"
  | "html-formatiert"
  | "portal-wrapper-abfrage"
  | "mock-paket-fehlt"
  | "test-paket-fehlt"
  | "fixe-datei-paket-fehlt"
  | "praeprozessor-fehlt"
  | "transformation-abgewiesen"
  | "vue-attachto-leer-heuristisch"
  | "alias-ausserhalb-workspace-heuristisch"
  | "indexeddb-ohne-fake-heuristisch"
  | "browser-only-heuristisch"
  | "runtime-stub-then-heuristisch"
  | "vue-mount-detached-heuristisch"
  | "test-concurrent-rtl-heuristisch"
  | "vi-mock-ohne-export-heuristisch"
  | "farbliteral-computed-style-heuristisch"
  | "findby-synchron-heuristisch"
  | VertragsTyp;

/** blockierend: keine ordentliche Lösung kann bestehen; verdacht: wahrscheinlicher Defekt, Sichtung
 *  nötig; hinweis: Heuristik ohne Lösbarkeitsaussage. */
export type Schwere = "blockierend" | "verdacht" | "hinweis";

const VERDACHT: ReadonlySet<Fehlertyp> = new Set<Fehlertyp>([
  "jest-dom-ohne-registrierung",
  "vue-mount-ohne-attach",
  "attribut-camelcase",
  "html-formatiert",
  "portal-wrapper-abfrage",
  "transformation-abgewiesen",
  "test-eigener-schluessel",
  "modul-mock-erzwingt-umbau",
]);

export function schwereVon(typ: Fehlertyp): Schwere {
  if (typ.endsWith("-heuristisch")) return "hinweis";
  return VERDACHT.has(typ) ? "verdacht" : "blockierend";
}

const SCHWERE_RANG: Record<Schwere, number> = { blockierend: 3, verdacht: 2, hinweis: 1 };

export interface ScanOptionen {
  /** Zustand nach Reseal simulieren: Standard-Transformationen im Speicher anwenden und Pakete mit
   *  Versionsquelle (thirdparty.json, feste Tabelle) bzw. als Stub geplante als bereitgestellt
   *  werten. */
  nachTransformation?: boolean;
}

export interface ScanErgebnis {
  taskId: string;
  fehlertypen: Fehlertyp[];
  belege: Partial<Record<Fehlertyp | "scan-fehler", string[]>>;
  /** Höchste Schwere über alle Fehlertypen; null ohne Befund. */
  schwere: Schwere | null;
}

type Reparatur = { runtimeStubs?: string[] };

const JEST_DOM = "@testing-library/jest-dom";
const IMPORT_SPEC =
  /(?:from\s*|import\s*\(\s*|import\s+|export\s+\*\s+from\s*|export\s*\{[^}]*\}\s*from\s*)(['"])([^'"]+)\1/g;

function importSpecs(content: string): string[] {
  return [...content.matchAll(IMPORT_SPEC)].map((match) => match[2]);
}

function scaffoldDeps(scaffold: string): Record<string, string> {
  const pkgPath = path.join(scaffold, "package.json");
  if (!fs.existsSync(pkgPath)) return {};
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  return { ...pkg.dependencies, ...pkg.devDependencies };
}

function portedTargets(ctx: BundleContext): string[] {
  return [
    ...ctx.specBundle.map((file) => ctx.targetTestRel(file.rel)),
    ...ctx.helperBundle.map((file) => ctx.srcToTarget(file.rel)),
  ].filter((rel) => fs.existsSync(path.join(ctx.scaffold, rel)));
}

const AUFLOESUNG = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".vue", ".json"];

function resolvesOnDisk(base: string): boolean {
  return AUFLOESUNG.some(
    (ext) =>
      fs.existsSync(base + ext) || (ext !== "" && fs.existsSync(path.join(base, `index${ext}`))),
  );
}

function stubPattern(stub: string): RegExp {
  const escaped = stub.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

const IMPORT_BINDINGS = /import\s+(?!type\b)([^;]*?)\s+from\s*(['"])([^'"]+)\2/g;

/** `.then` auf einem Wert aus einem Laufzeit-Stub-Modul (direkt oder über eine Zwischenvariable);
 *  der Stub-Proxy liefert für `then` undefined. */
function thenOnStub(content: string, stubs: readonly RegExp[]): boolean {
  const names = new Set<string>();
  for (const match of content.matchAll(IMPORT_BINDINGS))
    if (stubs.some((stub) => stub.test(match[3])))
      for (const name of match[1].match(/[A-Za-z_$][\w$]*/g) ?? [])
        if (name !== "as" && name !== "type") names.add(name);
  if (names.size === 0) return false;
  const derived = new Set(names);
  for (const match of content.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]*)/g))
    if ([...names].some((name) => new RegExp(`\\b${name}\\b`).test(match[2])))
      derived.add(match[1]);
  return [...derived].some((name) =>
    new RegExp(`(?<![.\\w$])${name}\\b[^;{}]*?\\.then\\s*\\(`).test(content),
  );
}

const DETACHED_DOM_ASSERTION =
  /\.toBeInTheDocument\s*\(|\.toHaveFocus\s*\(|document\.activeElement/;
const CONCURRENT = /\b(?:it|test|describe)\s*\.\s*concurrent\b/;
const TESTING_LIBRARY_RENDER =
  /['"]@testing-library\/(?:react|vue|preact|react-hooks)['"]|\brenderHook\s*\(/;
const COLOR = String.raw`(?:#[0-9a-fA-F]{3,8}|red|green|blue|black|white|yellow|orange|purple|gray|grey|pink)`;
const COMPUTED_COLOR_COMPARE = new RegExp(
  String.raw`\.(?:toBe|toEqual|toStrictEqual)\(\s*['"]${COLOR}['"]`,
);
const OWN_TO_HAVE_STYLE = /\bexpect\s*\.\s*extend\s*\(\s*\{[\s\S]*?\btoHaveStyle\b/;
const STYLE_COLOR_ARG = new RegExp(
  String.raw`\.toHaveStyle\(\s*(?:\{[^}]*?:\s*['"]|['"][^'"]*?:\s*)${COLOR}\b`,
);

/** Farbliterale gegen berechnete Styles: jsdom normalisiert Farben immer zu rgb(). */
function literalColorCompare(content: string): boolean {
  if (/\bgetComputedStyle\s*\(/.test(content) && COMPUTED_COLOR_COMPARE.test(content)) return true;
  return OWN_TO_HAVE_STYLE.test(content) && STYLE_COLOR_ARG.test(content);
}

function stripModuleExtension(rel: string): string {
  return rel.replace(/\.(?:[cm]?[jt]sx?|vue)$/, "").replace(/\/index$/, "");
}

/** `vi.mock(spec, () => ({ … }))` ohne importOriginal und ohne Spread: Spec und Schlüssel. */
function closedMockFactories(
  content: string,
): Array<{ spec: string; keys: Set<string>; line: number }> {
  const source = ts.createSourceFile("t.ts", content, ts.ScriptTarget.Latest, true);
  const found: Array<{ spec: string; keys: Set<string>; line: number }> = [];
  const objectOf = (fn: ts.ArrowFunction | ts.FunctionExpression) => {
    let body: ts.Node | undefined = fn.body;
    if (body && ts.isBlock(body)) {
      const ret = body.statements.find(ts.isReturnStatement);
      body = ret?.expression;
    }
    while (body && ts.isParenthesizedExpression(body)) body = body.expression;
    return body && ts.isObjectLiteralExpression(body) ? body : null;
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "vi" &&
      ["mock", "doMock"].includes(node.expression.name.text) &&
      node.arguments.length >= 2 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const factory = node.arguments[1];
      if (
        (ts.isArrowFunction(factory) || ts.isFunctionExpression(factory)) &&
        factory.parameters.length === 0
      ) {
        const object = objectOf(factory);
        if (object && !object.properties.some(ts.isSpreadAssignment)) {
          const keys = new Set<string>();
          for (const property of object.properties)
            if (
              property.name &&
              (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
            )
              keys.add(property.name.text);
          found.push({
            spec: node.arguments[0].text,
            keys,
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const NAMED_IMPORT = /import\s+(?!type\b)(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2/g;

/** Erstmodul-Mocks, deren Factory Exporte weglässt, die andere Closure-Dateien vom selben Modul
 *  importieren (Original mockte oft ein Drittpaket, der Port ein Erstmodul). */
function mockWithoutExports(
  ctx: BundleContext,
  tests: ReadonlyArray<{ rel: string; content: string }>,
): string[] {
  const hits: string[] = [];
  for (const test of tests)
    for (const mock of closedMockFactories(test.content)) {
      let target: string | null = null;
      if (mock.spec.startsWith("."))
        target = path.posix.join(path.posix.dirname(test.rel), mock.spec);
      else if (mock.spec.startsWith("src/")) target = mock.spec;
      else {
        const alias = ctx.aliases.find((a) => a.prefix && mock.spec.startsWith(a.prefix));
        if (alias) target = path.posix.join(alias.target, mock.spec.slice(alias.prefix.length));
      }
      if (!target) continue;
      const module = stripModuleExtension(path.posix.normalize(target));
      const tail = module.replace(/^src\//, "");
      const original = ctx.closureBundle.find(
        (file) => stripModuleExtension(ctx.srcToTarget(file.rel)) === module,
      );
      const missing = new Set<string>();
      for (const file of ctx.closureBundle) {
        if (file === original) continue;
        for (const match of file.content.matchAll(NAMED_IMPORT)) {
          const spec = match[3];
          const resolved = spec.startsWith(".")
            ? stripModuleExtension(
                path.posix.normalize(
                  path.posix.join(path.posix.dirname(ctx.srcToTarget(file.rel)), spec),
                ),
              )
            : stripModuleExtension(spec);
          if (resolved !== module && resolved !== tail) continue;
          for (const part of match[1].split(",")) {
            const name = part
              .trim()
              .split(/\s+as\s+/)[0]
              .trim();
            if (name && !name.startsWith("type ") && !mock.keys.has(name)) missing.add(name);
          }
        }
      }
      if (missing.size)
        hits.push(`${test.rel}:${mock.line} ${mock.spec}: fehlt ${[...missing].sort().join(", ")}`);
    }
  return hits;
}

/** Erste durch eine Testtransformation geänderte Zeile; null, wenn sie nicht greift oder abweist. */
function ersteAenderung(
  code: string,
  kinds: Parameters<typeof applyTestTransforms>[1],
  context: Parameters<typeof applyTestTransforms>[2],
): { line: number; count: number } | null {
  let result: ReturnType<typeof applyTestTransforms>;
  try {
    result = applyTestTransforms(code, kinds, context);
  } catch {
    return null;
  }
  const count = result.applied.reduce((sum, step) => sum + step.count, 0);
  if (!count) return null;
  // Importzeilen bleiben außen vor: die Transformation ergänzt dort `vi` aus vitest.
  const rumpf = (text: string) =>
    text
      .split("\n")
      .map((zeile, index) => ({ zeile, nr: index + 1 }))
      .filter(({ zeile }) => !zeile.startsWith("import "));
  const before = rumpf(code);
  const after = rumpf(result.code);
  let i = 0;
  while (i < before.length && i < after.length && before[i].zeile === after[i].zeile) i++;
  return { line: before[Math.min(i, before.length - 1)]?.nr ?? 1, count };
}

/** Text der Anweisung, die in Zeile `line` beginnt (sonst die Zeile selbst). */
function anweisungAb(code: string, line: number): string {
  const source = ts.createSourceFile("t.ts", code, ts.ScriptTarget.Latest, true);
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isExpressionStatement(node) &&
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 === line
    )
      found = node;
    else ts.forEachChild(node, visit);
  };
  visit(source);
  return found ? found.getText(source) : (code.split("\n")[line - 1] ?? "");
}

/** Einen Seal scannen. `reparatur` ergänzt die Laufzeit-Stubs aus repair.json des Datensatzes. */
export function scanSeal(
  sealDir: string,
  reparatur: Reparatur = {},
  optionen: ScanOptionen = {},
): ScanErgebnis {
  const taskId = path.basename(sealDir);
  const belege: ScanErgebnis["belege"] = {};
  const add = (typ: Fehlertyp, beleg: string) => (belege[typ] ??= []).push(beleg);
  let ctx: BundleContext;
  try {
    ctx = loadBundle(sealDir);
  } catch (error) {
    return {
      taskId,
      fehlertypen: [],
      belege: { "scan-fehler": [error instanceof Error ? error.message : String(error)] },
      schwere: null,
    };
  }
  const ported = portedTestFiles(ctx);
  const tests = ctx.specBundle
    .map((file) => ctx.targetTestRel(file.rel))
    .filter((rel) => fs.existsSync(path.join(ctx.scaffold, rel)))
    .map((rel) => ({ rel, content: fs.readFileSync(path.join(ctx.scaffold, rel), "utf8") }));

  const registriert =
    fs.existsSync(path.join(ctx.scaffold, JEST_DOM_SETUP_REL)) ||
    testSetupTransfer({ meta: ctx.meta })?.jestDom === true;
  if (!registriert && usesUnimportedJestDom(ported)) {
    const dateien = ported.filter((file) => usesUnimportedJestDom([file])).map((f) => f.rel);
    add("jest-dom-ohne-registrierung", dateien.join(", ") || "über mehrere Dateien");
    if (!scaffoldDeps(ctx.scaffold)[JEST_DOM])
      add("jest-dom-nicht-installiert", `${JEST_DOM} fehlt in target_scaffold/package.json`);
  }

  const still = Object.assign(new Logger(), { log: () => undefined });
  for (const entry of c5SnapshotReference(ctx, still).missing)
    add(
      "snapshot-ohne-referenz",
      `${entry.file} -> ${entry.reference}${entry.helper ? ` (Helfer ${entry.helper})` : ""}`,
    );

  const transformContext = transformContextFor(ctx);
  for (const rel of portedTargets(ctx).filter((rel) => /\.[mc]?[jt]sx?$/.test(rel))) {
    let code = fs.readFileSync(path.join(ctx.scaffold, rel), "utf8");
    if (optionen.nachTransformation)
      try {
        code = applyTestTransforms(code, STANDARD_TEST_TRANSFORMS, transformContext(rel)).code;
      } catch (error) {
        add("transformation-abgewiesen", `${rel}: ${(error as Error).message}`);
      }
    for (const hit of [
      ...unbestehbareTestmuster(code, ctx.targetFw),
      ...transformierbareTestmuster(code, transformContext(rel)),
    ])
      add(hit.signature, `${rel}:${hit.line}`);
    const findBy = ersteAenderung(code, ["vue-findby-abwarten"], transformContext(rel));
    if (findBy && !/\bawait\b/.test(anweisungAb(code, findBy.line)))
      add(
        "findby-synchron-heuristisch",
        `${rel}:${findBy.line} synchrone Abfrage, wo der Quelltest per findBy/waitFor wartet (${findBy.count}×)`,
      );
  }

  if (reparatur.runtimeStubs?.length)
    ctx.meta = {
      ...ctx.meta,
      scaffoldRepair: {
        ...ctx.meta?.scaffoldRepair,
        runtimeStubs: [
          ...(ctx.meta?.scaffoldRepair?.runtimeStubs ?? []),
          ...reparatur.runtimeStubs,
        ],
      },
    };
  const geplant = optionen.nachTransformation ? provisioningPlan(ctx) : null;
  const bereitgestellt = new Set([
    ...(geplant?.install.map((entry) => entry.name) ?? []),
    ...(geplant?.stubs.map((entry) => entry.name) ?? []),
  ]);
  for (const hit of bereitstellungsMuster(ctx))
    if (!bereitgestellt.has(hit.paket)) add(hit.signature, `${hit.file}: ${hit.paket}`);

  if (ctx.targetFw === "vue")
    for (const file of tests)
      if (/\battachTo\s*:/.test(file.content) && /\.toBeEmptyDOMElement\s*\(/.test(file.content))
        add("vue-attachto-leer-heuristisch", file.rel);

  if (ctx.targetFw === "vue")
    for (const file of tests)
      if (
        /\bmount\s*\(/.test(file.content) &&
        !/\battachTo\s*:/.test(file.content) &&
        DETACHED_DOM_ASSERTION.test(file.content)
      )
        add("vue-mount-detached-heuristisch", file.rel);

  for (const file of tests) {
    if (CONCURRENT.test(file.content) && TESTING_LIBRARY_RENDER.test(file.content))
      add("test-concurrent-rtl-heuristisch", file.rel);
    if (literalColorCompare(file.content)) add("farbliteral-computed-style-heuristisch", file.rel);
  }
  for (const beleg of mockWithoutExports(ctx, tests)) add("vi-mock-ohne-export-heuristisch", beleg);

  const helferZiele = ctx.helperBundle
    .map((file) => ctx.srcToTarget(file.rel))
    .filter((rel) => fs.existsSync(path.join(ctx.scaffold, rel)));
  const portHelfer = helferZiele.map((rel) =>
    fs.readFileSync(path.join(ctx.scaffold, rel), "utf8"),
  );
  const originalHelfer = ctx.helperBundle.map((file) => file.content);
  const installiert = new Set(Object.keys(scaffoldDeps(ctx.scaffold)));
  const dateien: TestDatei[] = [
    ...ctx.specBundle.map((file) => ({ file, rel: ctx.targetTestRel(file.rel) })),
    ...ctx.helperBundle.map((file) => ({ file, rel: ctx.srcToTarget(file.rel) })),
  ]
    .filter(({ rel }) => /\.[mc]?[jt]sx?$/.test(rel) && fs.existsSync(path.join(ctx.scaffold, rel)))
    .map(({ file, rel }) => ({
      rel,
      content: fs.readFileSync(path.join(ctx.scaffold, rel), "utf8"),
      original: { rel: file.rel, content: file.content },
    }));
  for (const datei of dateien) {
    const treffer = [
      ...testEigenerSchluessel(datei),
      ...nachbauStattImport(ctx, datei, installiert),
      ...modulMockUnvollstaendig(ctx, datei),
      ...spyOhneSetup(ctx, datei, portHelfer, originalHelfer),
      ...(ctx.targetFw === "vue" ? vueAktualisierungOhneAwait(datei) : []),
    ];
    for (const hit of treffer) add(hit.typ, hit.beleg);
  }

  const bundleFiles = [...ctx.closureBundle, ...ctx.testsBundle];
  for (const alias of ctx.aliases) {
    const ziel = path.resolve(ctx.scaffold, alias.target);
    if (!path.relative(ctx.scaffold, ziel).startsWith("..")) continue;
    const specs = new Set(
      bundleFiles.flatMap((file) =>
        importSpecs(file.content).filter((spec) => spec.startsWith(alias.prefix)),
      ),
    );
    if (specs.size === 0) continue;
    const fehlend = [...specs].filter(
      (spec) => !resolvesOnDisk(path.join(ziel, spec.slice(alias.prefix.length))),
    );
    if (fehlend.length)
      add(
        "alias-ausserhalb-workspace-heuristisch",
        `${alias.prefix} -> ${alias.target}: ${fehlend.join(", ")}`,
      );
  }

  const deps = scaffoldDeps(ctx.scaffold);
  if (!deps["fake-indexeddb"]) {
    const idb = bundleFiles.filter(
      (file) =>
        /\bindexedDB\b|getRxStorageDexie/.test(file.content) ||
        importSpecs(file.content).some((spec) => /^(?:dexie|idb|idb-keyval)(?:\/|$)/.test(spec)),
    );
    const fake = bundleFiles.some((file) => /fake-indexeddb/.test(file.content));
    if (idb.length && !fake)
      add("indexeddb-ohne-fake-heuristisch", idb.map((file) => file.rel).join(", "));
  }

  for (const file of ctx.testsBundle)
    if (
      /(^|\/)browser\//.test(file.rel) ||
      importSpecs(file.content).some((spec) =>
        /^(?:@vitest\/browser(?:\/|$)|vitest\/browser$)/.test(spec),
      )
    )
      add("browser-only-heuristisch", file.rel);

  const stubs = [
    ...((ctx.meta?.scaffoldRepair?.runtimeStubs as string[] | undefined) ?? []),
    ...(reparatur.runtimeStubs ?? []),
  ].map(stubPattern);
  if (stubs.length)
    for (const file of [...ctx.closureBundle, ...ctx.helperBundle])
      if (thenOnStub(file.content, stubs)) add("runtime-stub-then-heuristisch", file.rel);

  const fehlertypen = Object.keys(belege) as Fehlertyp[];
  const schwere = fehlertypen
    .map(schwereVon)
    .reduce<Schwere | null>(
      (max, next) => (max && SCHWERE_RANG[max] >= SCHWERE_RANG[next] ? max : next),
      null,
    );
  return { taskId, fehlertypen, belege, schwere };
}

/** Alle Seals eines Datensatz-Bündels (Verzeichnis mit `seals/`) oder eines Seal-Verzeichnisses. */
export function scanDatasetBundle(root: string, optionen: ScanOptionen = {}): ScanErgebnis[] {
  const sealsDir = fs.existsSync(path.join(root, "seals")) ? path.join(root, "seals") : root;
  const repairPath = path.join(root, "repair.json");
  const repairs: Record<string, Reparatur> = fs.existsSync(repairPath)
    ? (JSON.parse(fs.readFileSync(repairPath, "utf8")).seals ?? {})
    : {};
  return fs
    .readdirSync(sealsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .filter((name) => fs.existsSync(path.join(sealsDir, name, "meta.json")))
    .map((name) => scanSeal(path.join(sealsDir, name), repairs[name], optionen));
}
