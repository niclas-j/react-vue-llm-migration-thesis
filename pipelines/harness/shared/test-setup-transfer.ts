/**
 * Ziel-Scaffold-Seite des Test-Setup-Transfers (meta.testSetup.transfer, Extraktor
 * test-setup-transfer.ts): übernommene Setup-Dateien, Globals, Umgebung, Event-Shim und
 * Test-Assets des Originals. Das Setup ist Testinfrastruktur und kein Migrationsgegenstand; es
 * liegt unter src/__harness__/ und steht in keiner Port- oder Migrations-Allowlist.
 *
 * Rückwärtskompatibel: Bündel ohne `transfer` (alle vor dem Transfer extrahierten) liefern überall
 * leere Ergebnisse, die Vitest-Konfiguration bleibt byte-identisch.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonFile } from "../../experiment-core/src/fs.js";
import { Logger } from "./io.js";
import type { BundleContext } from "./bundle.js";
import {
  TEST_SETUP_ASSETS_DIR,
  TEST_SETUP_FILES_DIR,
  TEST_SETUP_TRANSFER_SCHEMA,
  isInertTooling,
  type TestSetupTransfer,
} from "../../extractor/src/test-setup-schema.js";

export const HARNESS_SETUP_REL = "src/__harness__/harness-setup.ts";
export const SETUP_IMPORTS_REL = "src/__harness__/setup-imports.ts";
export const TRANSFERRED_SETUP_DIR = "src/__harness__/setup";
/** Fester Pin statt Quell-Lockfile: happy-dom muss zum Vitest des Scaffolds (^2.1.8) passen, nicht
 *  zum Vitest/Jest des Quellrepos. 20.9.0 ist mit vitest 2.1.9 geprüft; unter 15.x wirft
 *  `Response.clone()` auf msw-Antworten `ReadableStream is locked`. */
export const HAPPY_DOM_RANGE = "~20.9.0";
/** Fallback, wenn das Scaffold keine Testing-Library-Variante enthält, das Original aber
 *  `configure({...})` setzt; passend zu jest-dom 6 des Scaffolds. */
export const TESTING_LIBRARY_DOM_RANGE = "^10.4.0";
const TESTING_LIBRARY_VARIANTS = [
  "@testing-library/react",
  "@testing-library/vue",
  "@testing-library/preact",
  "@testing-library/svelte",
  "@testing-library/dom",
];

const JEST_DOM_SIDE_EFFECT =
  /^[ \t]*(?:import\s+|require\s*\(\s*)(['"])@testing-library\/jest-dom(?:\/extend-expect)?\1\s*\)?;?[ \t]*$/gm;

const IMPORT_LINE = /^[ \t]*import\s+(?:([^'";]+?)\s+from\s+)?(['"])([^'"]+)\2;?[ \t]*$/gm;
const INERT_STUB = "(() => undefined)";

function packageOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** Import eines inerten Werkzeugs (jest-preview) -> No-op-Bindungen gleichen Namens. */
function inertStub(clause: string | undefined): string {
  if (!clause) return "// inertes Testwerkzeug entfernt (ohne Vitest-Pendant)";
  const locals: string[] = [];
  const named = /\{([^}]*)\}/.exec(clause);
  if (named)
    for (const part of named[1].split(",")) {
      const binding = part.trim().replace(/^type\s+/, "");
      if (binding)
        locals.push(
          binding
            .split(/\s+as\s+/)
            .pop()!
            .trim(),
        );
    }
  const rest = clause
    .replace(/\{[^}]*\}/, "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  for (const part of rest) locals.push(part.replace(/^\*\s+as\s+/, ""));
  return (
    locals.map((name) => `const ${name} = ${INERT_STUB};`).join(" ") +
    " // inertes Testwerkzeug durch No-op ersetzt"
  );
}

type TransferContext = Pick<BundleContext, "meta">;

/** Transfer-Block aus meta.json; null für Alt-Bündel ohne Transfer. */
export function testSetupTransfer(ctx: TransferContext): TestSetupTransfer | null {
  const transfer = (ctx.meta as { testSetup?: { transfer?: unknown } } | undefined)?.testSetup
    ?.transfer;
  if (transfer === undefined || transfer === null) return null;
  if ((transfer as { schemaVersion?: unknown }).schemaVersion !== TEST_SETUP_TRANSFER_SCHEMA)
    throw new Error("meta.testSetup.transfer hat ein unbekanntes Schema");
  return transfer as TestSetupTransfer;
}

function scaffoldPackage(scaffold: string): any | null {
  const pkgPath = path.join(scaffold, "package.json");
  return fs.existsSync(pkgPath) ? readJsonFile<any>(pkgPath) : null;
}

function hasDependency(pkg: any, name: string): boolean {
  return Boolean(pkg?.dependencies?.[name] || pkg?.devDependencies?.[name]);
}

/** Effektive Testumgebung: happy-dom nur, wenn das Original sie nutzt UND das Scaffold sie
 *  installiert; sonst der bisherige Default jsdom. */
export function transferEnvironment(ctx: Pick<BundleContext, "meta" | "scaffold">): string {
  const transfer = testSetupTransfer(ctx);
  if (transfer?.environment !== "happy-dom") return "jsdom";
  return hasDependency(scaffoldPackage(ctx.scaffold), "happy-dom") ? "happy-dom" : "jsdom";
}

/** Vitest-Standard der jsdom-Dokument-URL. */
export const VITEST_DEFAULT_TEST_URL = "http://localhost:3000/";

/** Dokument-URL des Originals für die jsdom-Umgebung (Jest-Standard bzw. konfiguriert); null =
 *  Vitest-Standard, happy-dom oder Alt-Bündel ohne Feld (Konfiguration bleibt byte-identisch). */
export function transferTestUrl(ctx: Pick<BundleContext, "meta" | "scaffold">): string | null {
  const url = testSetupTransfer(ctx)?.testUrl?.value;
  if (!url || transferEnvironment(ctx) !== "jsdom") return null;
  try {
    if (new URL(url).href === VITEST_DEFAULT_TEST_URL) return null;
  } catch {
    return null;
  }
  return url;
}

/** Scaffold-relativer Pfad einer übernommenen Setup-Datei (repo-relativ im Bündel). */
export function transferredSetupRel(repoRel: string): string {
  return `${TRANSFERRED_SETUP_DIR}/${repoRel}`;
}

/** Setup-Dateien des Transfers, die vor bzw. nach jest-dom geladen werden (nur vorhandene). */
export function transferSetupFiles(ctx: Pick<BundleContext, "meta" | "scaffold">): {
  before: string[];
  after: string[];
} {
  const transfer = testSetupTransfer(ctx);
  if (!transfer) return { before: [], after: [] };
  const exists = (rel: string) => fs.existsSync(path.join(ctx.scaffold, rel));
  return {
    before: [HARNESS_SETUP_REL].filter(exists),
    after: [SETUP_IMPORTS_REL, ...transfer.setupFiles.map(transferredSetupRel)].filter(exists),
  };
}

function eventViewShim(): string {
  // Vitest-jsdom setzt `window` auf globalThis, nicht auf das jsdom-Window; jsdom lehnt
  // `view: window` in UIEvent-Konstruktoren dann ab. Unter Jest ist `window` das jsdom-Window.
  return (
    "for (const name of ['UIEvent', 'MouseEvent', 'WheelEvent', 'KeyboardEvent', 'FocusEvent', 'InputEvent', 'PointerEvent', 'TouchEvent', 'DragEvent', 'CompositionEvent']) {\n" +
    "  const Original = (globalThis as any)[name];\n" +
    "  if (typeof Original !== 'function') continue;\n" +
    "  const Shim = class extends Original {\n" +
    "    constructor(type: string, init?: any) {\n" +
    "      super(type, init && init.view === globalThis ? { ...init, view: null } : init);\n" +
    "    }\n" +
    "    static [Symbol.hasInstance](value: unknown) {\n" +
    "      return value instanceof Original;\n" +
    "    }\n" +
    "  };\n" +
    "  Object.defineProperty(Shim, 'name', { value: name });\n" +
    "  (globalThis as any)[name] = Shim;\n" +
    "}\n"
  );
}

function testingLibraryConfig(transfer: TestSetupTransfer): Record<string, unknown> {
  return transfer.testingLibraryConfig ?? {};
}

/** Testing-Library-Variante des Scaffolds, über die `configure` läuft (sie re-exportiert
 *  `configure` von @testing-library/dom und teilt dessen Instanz). */
export function testingLibraryModule(pkg: any): string {
  return (
    TESTING_LIBRARY_VARIANTS.find((name) => hasDependency(pkg, name)) ?? "@testing-library/dom"
  );
}

/** Inhalt der Harness-Setup-Datei (jest-Shim, Testing-Library-Konfiguration, Globals, Event-Shim);
 *  null = nichts zu tun. */
export function harnessSetupContent(
  transfer: TestSetupTransfer,
  testingLibrary = "@testing-library/dom",
): string | null {
  const parts: string[] = [];
  const imports: string[] = [];
  // Auch ohne direkte jest-Nutzung: übernommene Setup-Pakete (jest-fetch-mock, …) greifen beim Import
  // auf das Jest-Global zu.
  const jestShim =
    transfer.jestGlobal || transfer.sideEffectImports.length > 0 || transfer.setupFiles.length > 0;
  if (jestShim)
    parts.push(
      "// Jest-Global für übernommene Setup-Dateien und Jest-Hilfspakete (jest-fetch-mock, …).\n" +
        "const jestShim: any = Object.create(vi);\n" +
        "jestShim.setTimeout = (ms: number) => vi.setConfig({ testTimeout: ms });\n" +
        "Object.assign(globalThis, { jest: jestShim });\n",
    );
  const tlConfig = testingLibraryConfig(transfer);
  if (Object.keys(tlConfig).length) {
    imports.push(`import { configure as configureTestingLibrary } from '${testingLibrary}';\n`);
    parts.push(
      `// Testing-Library-Konfiguration des Originals (z. B. testIdAttribute).\nconfigureTestingLibrary(${JSON.stringify(tlConfig)});\n`,
    );
  }
  if (Object.keys(transfer.globals).length)
    parts.push(
      `// Jest \`globals\` bzw. Vite \`define\` des Originals.\nObject.assign(globalThis, ${JSON.stringify(transfer.globals)});\n`,
    );
  if (transfer.eventViewShim && transfer.environment !== "happy-dom") parts.push(eventViewShim());
  if (parts.length === 0) return null;
  const header =
    "// @ts-nocheck\n// Vom Harness erzeugt aus meta.testSetup.transfer (Test-Setup des Originals).\n" +
    (jestShim ? "import { vi } from 'vitest';\n" : "") +
    imports.join("");
  return `${header}\n${parts.join("\n")}`;
}

function copyTree(from: string, to: string, transform: (rel: string, data: Buffer) => Buffer) {
  const written: string[] = [];
  const walk = (dir: string, prefix: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const src = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(src, rel);
      else if (entry.isFile()) {
        const dest = path.join(to, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, transform(rel, fs.readFileSync(src)));
        written.push(rel);
      }
    }
  };
  walk(from, "");
  return written;
}

/** Übernommene Setup-Datei fürs Scaffold: jest-dom-Seiteneffekt-Importe entfallen (die
 *  Registrierung übernimmt src/__harness__/jest-dom-setup.ts, `extend-expect` gibt es in jest-dom 6
 *  nicht mehr), TS-Dateien werden vom Typecheck ausgenommen (Infrastruktur, nicht bewertet). */
export function adaptSetupFile(rel: string, content: string): string {
  const adapted = content
    .replace(
      JEST_DOM_SIDE_EFFECT,
      "// jest-dom: registriert über src/__harness__/jest-dom-setup.ts",
    )
    .replace(IMPORT_LINE, (line, clause: string | undefined, _quote, spec: string) =>
      isInertTooling(packageOf(spec)) ? inertStub(clause) : line,
    );
  return /\.[mc]?tsx?$/.test(rel) ? `// @ts-nocheck\n${adapted}` : adapted;
}

/**
 * Transfer ins Scaffold schreiben: Setup-Dateien, Harness-Setup, Seiteneffekt-Importe, Assets und
 * devDependencies (Setup-Pakete, happy-dom). Idempotent; muss vor writeProjectConfig und vor der
 * node_modules-Bereitstellung laufen. Ohne Transfer ein No-op.
 */
export function writeTestSetupTransfer(ctx: BundleContext, logger?: Logger): string[] {
  const transfer = testSetupTransfer(ctx);
  if (!transfer) return [];
  const { scaffold, bundleDir } = ctx;
  const written: string[] = [];
  const harnessDir = path.join(scaffold, "src/__harness__");
  fs.rmSync(path.join(scaffold, TRANSFERRED_SETUP_DIR), { recursive: true, force: true });
  for (const rel of [HARNESS_SETUP_REL, SETUP_IMPORTS_REL])
    fs.rmSync(path.join(scaffold, rel), { force: true });

  for (const rel of copyTree(
    path.join(bundleDir, TEST_SETUP_FILES_DIR),
    path.join(scaffold, TRANSFERRED_SETUP_DIR),
    (fileRel, data) =>
      /\.(?:[mc]?[jt]sx?)$/.test(fileRel)
        ? Buffer.from(adaptSetupFile(fileRel, data.toString("utf8")))
        : data,
  ))
    written.push(transferredSetupRel(rel));

  const added = ensureTransferDependencies(ctx, transfer);
  const harness = harnessSetupContent(
    transfer,
    testingLibraryModule(scaffoldPackage(ctx.scaffold)),
  );
  if (harness !== null) {
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.writeFileSync(path.join(scaffold, HARNESS_SETUP_REL), harness);
    written.push(HARNESS_SETUP_REL);
  }
  if (transfer.sideEffectImports.length) {
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.writeFileSync(
      path.join(scaffold, SETUP_IMPORTS_REL),
      "// @ts-nocheck\n// Framework-agnostische Seiteneffekt-Importe aus dem Test-Setup des Originals.\n" +
        transfer.sideEffectImports.map((spec) => `import ${JSON.stringify(spec)};\n`).join(""),
    );
    written.push(SETUP_IMPORTS_REL);
  }

  // Assets liegen paket-relativ wie die Tests; vorhandene Scaffold-Dateien haben Vorrang.
  const assetRoot = path.join(bundleDir, TEST_SETUP_ASSETS_DIR);
  for (const rel of transfer.assets) {
    const src = path.join(assetRoot, rel);
    const dest = path.join(scaffold, rel);
    if (!fs.existsSync(src) || fs.existsSync(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    written.push(rel);
  }

  if (logger && (written.length || added.length))
    logger.log(
      `  Test-Setup des Originals übernommen: ${written.length} Datei(en)` +
        (added.length ? `, devDependencies ${added.join(", ")}` : "") +
        (transfer.skipped.length
          ? `; nicht übernommen: ${transfer.skipped.map((s) => `${s.entry} (${s.reason})`).join(", ")}`
          : "") +
        ".",
    );
  return written;
}

function ensureTransferDependencies(ctx: BundleContext, transfer: TestSetupTransfer): string[] {
  const pkgPath = path.join(ctx.scaffold, "package.json");
  const pkg = scaffoldPackage(ctx.scaffold);
  if (!pkg) return [];
  const wanted: Record<string, string> = { ...transfer.packages };
  if (transfer.environment === "happy-dom") wanted["happy-dom"] = HAPPY_DOM_RANGE;
  if (
    Object.keys(testingLibraryConfig(transfer)).length &&
    !TESTING_LIBRARY_VARIANTS.some((name) => hasDependency(pkg, name))
  )
    wanted["@testing-library/dom"] = TESTING_LIBRARY_DOM_RANGE;
  const dev: Record<string, string> = pkg.devDependencies ?? {};
  const added: string[] = [];
  const changed: string[] = [];
  if (transfer.environment === "happy-dom") {
    // Ein älterer Harness-Pin im Scaffold wird beim Neuversiegeln auf den aktuellen gehoben.
    for (const field of ["dependencies", "devDependencies"] as const) {
      const current = pkg[field]?.["happy-dom"];
      if (current === undefined || current === HAPPY_DOM_RANGE) continue;
      pkg[field]["happy-dom"] = HAPPY_DOM_RANGE;
      changed.push(`happy-dom@${HAPPY_DOM_RANGE} (vorher ${current})`);
    }
  }
  for (const [name, pinned] of Object.entries(wanted)) {
    if (hasDependency(pkg, name)) continue;
    // Vitest-Plugins (@vitest/web-worker) müssen zur Runner-Version des Scaffolds passen.
    const version = name.startsWith("@vitest/") && dev.vitest ? dev.vitest : pinned;
    dev[name] = version;
    added.push(`${name}@${version}`);
  }
  if (added.length) pkg.devDependencies = dev;
  if (added.length || changed.length)
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  return [...added, ...changed];
}
