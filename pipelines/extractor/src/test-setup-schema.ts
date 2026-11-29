/** Bündelvertrag des Test-Setup-Transfers (Extraktor -> Harness), ohne Laufzeitabhängigkeiten. */
export const TEST_SETUP_TRANSFER_SCHEMA = "test-setup-transfer-v1";
/** Bündelordner für Setup-Dateien (repo-relativ) und Test-Assets (paket-relativ). */
export const TEST_SETUP_FILES_DIR = "test_setup/files";
export const TEST_SETUP_ASSETS_DIR = "test_setup/assets";

/** Werkzeuge ohne Testwirkung (Vorschau, Watch-Plugins), die unter Vitest nicht laufen. Der
 *  Extraktor wertet ihre Importe nicht als Blocker; der Harness ersetzt sie beim Kopieren durch
 *  No-ops. */
const INERT_TOOLING = /^(?:jest-preview|jest-watch-.*)$/;

export function isInertTooling(packageName: string): boolean {
  return INERT_TOOLING.test(packageName);
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface TestSetupTransfer {
  schemaVersion: typeof TEST_SETUP_TRANSFER_SCHEMA;
  /** Normalisierte Testumgebung des Originals; null = nicht erkannt. */
  environment: "jsdom" | "happy-dom" | "node" | null;
  /** Rohwert und Fundort der Umgebung (Nachvollziehbarkeit). */
  environmentSource: { value: string; file: string } | null;
  /** Dokument-URL der jsdom-Umgebung des Originals: explizit konfiguriert (`testURL`,
   *  `testEnvironmentOptions.url`, `environmentOptions.jsdom.url`) oder der Jest-Standard
   *  `http://localhost/`; fehlt bzw. undefined = Vitest-Standard. Alt-Bündel tragen das Feld nicht. */
  testUrl?: { value: string; file: string; quelle: "konfiguration" | "jest-standard" } | null;
  /** Ambiente Kurzdeklarationen des Quellprojekts (`declare module "x";` in einer .d.ts) für
   *  Module, die die Closure importiert; ohne sie scheitert eine quelltreue Portierung am
   *  Typecheck (TS7016), obwohl das Original typprüft. */
  ambientModules?: { spec: string; file: string }[];
  /** Jest `globals` bzw. Vite `define` mit statisch auswertbarem Wert (F4). */
  globals: Record<string, JsonValue>;
  globalsSources: string[];
  /** Wörtlich übernommene Setup-Dateien in Konfigurationsreihenfolge (repo-relativ). */
  setupFiles: string[];
  /** Alle kopierten Dateien unter test_setup/files/ (Setup-Dateien samt Import-Closure). */
  files: string[];
  /** Seiteneffekt-Importe framework-agnostischer Pakete (Paket-Einträge in setupFiles und aus
   *  nicht wörtlich übertragbaren Setup-Dateien), in Reihenfolge. */
  sideEffectImports: string[];
  /** jest-dom war im Original global registriert. */
  jestDom: boolean;
  /** Eine übernommene Setup-Datei nutzt das Jest-Global (`jest.fn()`). */
  jestGlobal: boolean;
  /** Quelltests konstruieren UI-Events mit `view: window` (unter Vitest-jsdom ungültig, F6). */
  eventViewShim: boolean;
  /** Test-Assets (paket-relativ) unter test_setup/assets/, die Tests per fs/`?raw` lesen (F7). */
  assets: string[];
  /** Literal-Optionen aus `configure({...})` von Testing Library (`@testing-library/dom`, `react`,
   *  `vue`, …), z. B. `testIdAttribute`. Framework-neutral: gilt für jede Testing-Library-Variante,
   *  auch wenn die Setup-Datei selbst wegen framework-spezifischer Importe nicht übernommen wird. */
  testingLibraryConfig: Record<string, JsonValue>;
  /** Gepinnte Versionen der Pakete, die übernommene Setup-Dateien bzw. Seiteneffekt-Importe brauchen. */
  packages: Record<string, string>;
  /** Nicht (wörtlich) übernommene Setup-Einträge mit Grund. */
  skipped: { entry: string; reason: string }[];
  sources: string[];
}
