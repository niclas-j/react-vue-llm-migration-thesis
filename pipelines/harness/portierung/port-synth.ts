/**
 * Synth-Port auf bestehende Seals: portiert ausschließlich einen auf der Quellseite synthetisierten
 * Zusatztest ins Ziel-Framework. Originaltests und Helfer des Seals bleiben unverändert, der Seal
 * im Datensatzbündel wird nie beschrieben; gearbeitet wird auf einer Kopie unter --work.
 *
 * Usage: tsx portierung/port-synth.ts --bundle=<datensatzbündel> --synthesis=<wurzel> --work=<dir>
 *        --out=<dir> [--tasks=<datei mit sealIds>] [--cache=<root>] [--config=<pfad>]
 *        [--provider=…] [--model=…] [--thinking=…] [--reasoning-effort=…] [--maxout=n]
 *        [--capN=20] [--capM=10] [--concurrency=3] [--resume] [--min-free-gb=25] [--keep-work]
 *        [--fixture-port=<datei|verzeichnis>]   (Smoke ohne Modell: Datei bzw. <dir>/<sealId>.txt
 *                                                ist die „Antwort“ des Modells)
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { flag, hasFlag, numFlag, requiredFlag } from "../../experiment-core/src/cli-args.js";
import { llmOptionsFromConfig } from "../../experiment-core/src/config.js";
import { researchDataRoot } from "../../experiment-core/src/data-paths.js";
import { sha256Bytes, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { prepareHarnessTempEnvironment } from "../../experiment-core/src/infrastructure.js";
import type { ProviderId, ReasoningEffort } from "../../experiment-core/src/llm.js";
import { codeSha256, type TestArtifactRecord } from "../../experiment-core/src/test-synthesis.js";
import {
  prepareFrameworkWorkspaceTree,
  safeId,
} from "../../experiment-container/src/task-compilers.js";
import {
  copyBundleTree,
  loadBundle,
  migrateTargets,
  portTargets,
  type BundleContext,
  type PortPair,
} from "../shared/bundle.js";
import { loadPortierungConfig, type PortierungConfig } from "../shared/config.js";
import { setupNodeModules } from "../shared/deps.js";
import { gitState } from "../shared/git.js";
import { Logger } from "../shared/io.js";
import {
  createLlm,
  LLM_DEFAULTS,
  LlmProviderTerminalError,
  type Llm,
  type LlmUsageTotals,
} from "../shared/llm.js";
import { typecheckAsync } from "../shared/runner.js";
import { writeStubTree } from "../shared/scaffold.js";
import {
  applyTestTransforms,
  STANDARD_TEST_TRANSFORMS,
  SYNTH_TEST_TRANSFORMS,
  TestTransformInvariantError,
  type TestTransformKind,
  type TestTransformResult,
} from "../shared/test-transforms.js";
import {
  OPTIONAL_TESTCODE_SIGNATURES,
  type OptionalTestcodeSignature,
} from "../shared/testcode-signatures.js";
import { transformContextFor } from "../shared/testport-lint.js";
import { approximateTokens } from "../synthese/prompt.js";
import type { FixedHelper } from "./helper-cache.js";
import { entryImportNames } from "./contract-gates.js";
import { importMuster, zielimporteOf } from "./synth-importe.js";
import { pflichtmeldungBlock, type NichtPortierbar } from "./nicht-portierbar.js";
import { gapPflicht, interfaceGaps, providerPflicht, type InterfaceGap } from "./synth-vertrag.js";
import {
  c2StubFail,
  c3StructurePreserved,
  c4ContractPreserved,
  c5SnapshotReference,
  FRAMEWORK_PORT_GATE_VERSION,
  FRAMEWORK_PORT_PROMPT_VERSION,
  nichtPortierbarIn,
  portTests,
  testcodeMusterIn,
  type BudgetAResult,
  type C2Result,
  type C3Result,
  type C4Options,
  type C4Result,
  type C5Result,
  type PflichtmeldungenOf,
  type ReferencePort,
  type Zusatzmuster,
} from "./port.js";
import { bewerteTypecheck, type TypecheckVorbedingung } from "./typecheck-vorbedingung.js";

export const SYNTH_PORT_RESULT_SCHEMA = "synth-port-result-v1";
export const SYNTH_PORT_RESULT_FILE = "synth-port-result.json";
export const SYNTH_PORT_LABEL = "portierung-syn";
export const SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA = "test-synthesis-candidate-manifest-v1";

export const SYNTH_PORT_PROMPT_VERSION = "framework-synth-port-prompt-v4";
export const REFERENCE_PORT_TOKEN_BUDGET = 30_000;
/** Nur im Synth-Port gewertet; der Original-Port kennt diese Signaturen nicht. */
export const SYNTH_TESTCODE_SIGNATURES: readonly OptionalTestcodeSignature[] =
  OPTIONAL_TESTCODE_SIGNATURES;
/** C4-Erweiterungen, die nur der Synth-Port einschaltet. */
export const SYNTH_C4_OPTIONS: C4Options = { propsData: true, slots: true, setProps: true };
/** Transformationen des Synth-Ports: die des Reseals und die nur hier eingeschalteten. */
export const SYNTH_PORT_TRANSFORMS: readonly TestTransformKind[] = [
  ...STANDARD_TEST_TRANSFORMS,
  ...SYNTH_TEST_TRANSFORMS,
];

const VUE_TARGET_RULES = [
  "Vue-Ziel: React-`children` ist immer der Default-Slot (`slots: { default: … }`), auch wenn kein " +
    "Referenzport einen Slot-Fall zeigt; nie als Prop `children`, es sei denn, ein Referenzport " +
    "übergibt `children` selbst als Prop.",
  "Vue-Ziel: `container` der React Testing Library ist das Elternelement der Wurzel. " +
    "`container.querySelector(X)` wird zu `wrapper.find(X)` (schließt die Wurzel ein), " +
    "`container.firstChild` zu `wrapper.element`; `getByText` meint das Element mit eigenem " +
    "Textknoten, nicht den ersten Vorfahren. Wrapper-Methoden (`text`, `classes`, `isVisible`, " +
    "`find`, `attributes`) nie auf `.element` aufrufen.",
  "Vue-Ziel: Wartet der Quelltest oder prüft er Effekte nach dem Mounten, nach `mount` asynchrone " +
    "Effekte mit `await nextTick()` bzw. `await flushPromises()` abwarten.",
  "Vue-Ziel: Löst der Test native Aktionen aus (`element.click()`, `dispatchEvent`, `focus()`) oder " +
    "prüft er `document.activeElement` bzw. `scrollIntoView`, mit " +
    "`mount(…, { attachTo: document.body })` mounten, danach `await nextTick()`, am Testende " +
    "`wrapper.unmount()`, sofern nicht `enableAutoUnmount(afterEach)` gesetzt ist.",
  "Vue-Ziel: `toHaveStyle` über einzelne Stilwerte prüfen (`el.style.<eigenschaft>` bzw. " +
    "`getComputedStyle(el)`), nie über einen exakten Stringvergleich von `el.style` oder " +
    "`getAttribute('style')`. Farbwerte nie als Literal vergleichen; den erwarteten Wert über " +
    "dasselbe Verfahren normalisieren wie den gelesenen: `const probe = " +
    "document.createElement('div'); probe.style.color = '<erwartet>'; " +
    "expect(el.style.color).toBe(probe.style.color)`.",
  "Vue-Ziel: `toHaveBeenCalled*` nur auf nachweislichen `vi.fn()`/`vi.spyOn`-Objekten; liefert die " +
    "`vi.mock`-Factory eine Wrapper-Funktion, den inneren Spy prüfen.",
  "Vue-Ziel: Test-Hilfskomponenten, die einen React-Consumer ersetzen, lesen den bereitgestellten " +
    "Wert reaktiv (im Template oder über `computed`), nicht einmalig in `onMounted`.",
  "Vue-Ziel: Entsprechungen von `getByText` treffen das innerste Element mit diesem Text, auch bei " +
    "`.find`/`.some`/`.filter` über `findAll('*')`. Maßgeblich ist der Eigentext: die verketteten " +
    "direkten Textknoten, Leerraum normalisiert (`replace(/\\s+/g, ' ').trim()`); exakte " +
    "Textvergleiche nie ohne diese Normalisierung.",
  "Vue-Ziel: Entsprechungen von `getByRole(…, { name })` bestimmen den Namen in der Reihenfolge " +
    "`aria-labelledby`-Text, `aria-label`, Textinhalt, `title`; nie nur über eine dieser Quellen.",
];

const REACT_TARGET_RULES = [
  "React-Ziel: `act`, `render`, `renderHook`, `fireEvent`, `waitFor` und `screen` ausschließlich aus " +
    "`@testing-library/react` importieren (bzw. wie in den Referenzports), nie aus `vitest`.",
  "React-Ziel: Ereignisse über `fireEvent`/`userEvent` auslösen, nicht über " +
    "`dispatchEvent(new Event(...))` ohne `bubbles: true`.",
  "React-Ziel: Jedes `await` des Quelltests nach einer Aktion wird zu `await waitFor(...)` oder " +
    "`await act(async …)`; kein einzelner starrer Flush.",
  "React-Ziel: `container.firstElementChild` nur, wenn die Quellkomponente ein Element als Wurzel " +
    "rendert; sonst `container.textContent`. Test-Helfer nicht mit literalem `undefined` auf einem " +
    "Parameter mit Default aufrufen.",
  "React-Ziel: `setValue(x)` auf Texteingaben wird zu `fireEvent.input(el, { target: { value: x } })`; " +
    "`fireEvent.change` nur, wenn der Quelltest `trigger('change')` aufruft oder die Referenzports " +
    "für dieselbe Eingabe `fireEvent.change` zeigen.",
  "React-Ziel: `wrapper.classes()` über `classList` abbilden (`Array.from(el.classList)`, " +
    "`toHaveClass`), nie über `className.split(' ')`.",
  "React-Ziel: Ein Vue-Ereignis ohne Argument über `toHaveBeenCalledTimes` prüfen, nicht über einen " +
    "gesammelten Wert.",
  "React-Ziel: `wrapper.element` einer Komponente mit mehreren Wurzeln oder Fragment ist " +
    "`container`, nicht dessen erstes Kind.",
  "React-Ziel: Den Default-Slot so abbilden wie die Referenzports (Knoten oder Funktion); ohne " +
    "Vorbild als Knoten-`children`. Ein Scoped Slot ohne Vorbild ist nicht portierbar " +
    "(`kein-vorbild-slot`).",
];

const NICHT_PORTIERBAR_RULE =
  "Nicht portierbar: Nutzt ein Quelltest ein Schnittstellenelement, für das weder das Gerüst noch " +
  "die Referenzports ein Vorbild zeigen, wird er NICHT geraten, sondern weggelassen und gemeldet. " +
  "Das gilt ausschließlich für diese Fälle (Grund-Code in Klammern): Name eines Ereignis-Callbacks " +
  "oder emittierten Ereignisses (`kein-vorbild-ereignis`); Rückgabe eines Composables/Hooks als " +
  "Ref-Objekt oder schlichter Wert (`kein-vorbild-rueckgabe`); Setter eines schreibbaren Computeds " +
  "(`kein-vorbild-setter`); Schreibweise von Attributschlüsseln in Bindungsobjekten " +
  "(`kein-vorbild-attribut`); Typ des Ereignisobjekts (`kein-vorbild-ereignisobjekt`); " +
  "Direktzuweisung an Store-Felder (`kein-vorbild-store`); benannter Slot oder Scoped Slot " +
  "(`kein-vorbild-slot`); erneutes Rendern eines " +
  "Hooks/Composables mit geänderten Argumenten oder Dependency-Arrays, wenn die Referenzports " +
  "keine reaktiven Eingaben oder Rückgaben zeigen (`rerender-nicht-reaktiv`); Provider/Kontext " +
  "ohne dokumentierte Zielentsprechung (`provider-ohne-entsprechung`). Für jeden solchen Test " +
  "steht am Anfang der Zieldatei genau eine Kommentarzeile " +
  '`// NICHT-PORTIERBAR: "<exakter Testtitel der Quelle>" — <grund-code>`; der Test selbst ' +
  "entfällt, alle übrigen Tests bleiben 1:1 erhalten. Sind alle Tests betroffen, besteht die Datei " +
  "nur aus den Meldezeilen. Tests, die nur schwer zu portieren sind, nicht kompilieren oder " +
  "werfen, fallen nicht darunter und werden portiert.";

/** Zusatzregeln des Synth-Ports: Es gibt keine Zielimplementierung, gegen die der portierte Test
 *  laufen könnte; die Konventionen der Ziel-API stehen allein in den Referenzports des Seals. */
export function synthPortRules(targetFw: string): string[] {
  return [
    ...synthPortBaseRules(targetFw),
    "Eingaben des Quelltests (Props, Slots/children, Scoped Slots, Provider/Kontext, provide-Werte) " +
      "nie stillschweigend weglassen. Aktionen des Quelltests nie durch eine andere Funktion ersetzen.",
    "Globale Mocks, die das Test-Setup des Zielprojekts oder die Referenzports bereits stellen, " +
      "nicht überschreiben; ist es unvermeidbar, alle dort definierten Schlüssel erhalten.",
    "Wartepunkte des Quelltests zwischen Aktionen (`await`, `nextTick`, `flushPromises`, `waitFor`, " +
      "`act`) in gleicher Zahl und Reihenfolge erhalten; keine zusammenlegen oder streichen.",
    ...(targetFw === "vue" ? VUE_TARGET_RULES : REACT_TARGET_RULES),
    NICHT_PORTIERBAR_RULE,
  ];
}

function synthPortBaseRules(targetFw: string): string[] {
  return [
    "Bilde die Komponenten-API exakt so ab wie die Referenzports dieses Seals (Slots↔Props/children, " +
      "Events↔Callbacks, Render- und Mount-Helfer, Wrapper). Weichen Quelltest-API und Ziel-API ab, " +
      "gilt die Abbildung der Referenzports.",
    "Verwende nur Matcher, die in den Referenzports oder im Test-Setup des Zielprojekts nachweislich " +
      "verfügbar sind; jest-dom-Matcher (`toHaveAttribute`, `toHaveValue`, `toHaveStyle`, " +
      "`toBeInTheDocument`, …) nur, wenn die Referenzports sie verwenden oder die Datei " +
      "`@testing-library/jest-dom` selbst importiert und das Paket im Zielprojekt installiert ist; " +
      "sonst DOM-Eigenschaften direkt prüfen (`getAttribute`, `.value`, `.style`).",
    targetFw === "vue"
      ? "Vue-Ziel: Refs in Renderfunktionen und Templates der Test-Hilfskomponenten immer entpacken " +
        "(`ref.value`); Slots sind Funktionen, die VNodes zurückgeben (`h(...)`), nie rohe DOM-Elemente."
      : "React-Ziel: Jede zustandsändernde Aktion (Aufrufe auf `result.current`, Events, Timer) in " +
        "`act(...)` kapseln; asynchrone Wirkungen mit `await act(async …)` bzw. `waitFor` abwarten.",
  ];
}

/** Füllt die Referenzports in Bündelreihenfolge bis zum Token-Deckel auf; der erste immer. */
export function selectReferencePorts(
  ports: readonly ReferencePort[],
  tokenBudget = REFERENCE_PORT_TOKEN_BUDGET,
): { shown: ReferencePort[]; omitted: string[] } {
  const shown: ReferencePort[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const port of ports) {
    const cost = approximateTokens(port.source) + approximateTokens(port.ported);
    if (shown.length && used + cost > tokenBudget) {
      omitted.push(port.rel);
      continue;
    }
    shown.push(port);
    used += cost;
  }
  return { shown, omitted };
}

export const SYNTH_PORT_STATUSES = [
  "ported",
  "nothing-portable",
  "port-budget-exhausted",
  "testcode-rejected",
  "c2-failed",
  "c3-failed",
  "c4-failed",
  "c5-failed",
  "typecheck-failed",
  "scaffold-drift",
  "provider-filter",
  "error",
] as const;
export type SynthPortStatus = (typeof SYNTH_PORT_STATUSES)[number];

const SYNTH_NAME = /\.synth\.(?:test|spec)\.[mc]?[jt]sx?$/;

/** Dateien, die der Harness selbst im Gerüst ablegt und die kein Teil des Arbeitsbaums sind. */
const RUNNER_ARTIFACTS = new Set(["node_modules", ".vitest-report.json"]);

const SILENT_LOGGER = Object.assign(new Logger(), { log: () => undefined });

export type TreeSnapshot = Map<string, string>;

/** Inhalts-Hash je Datei eines Baums (relativer POSIX-Pfad); Symlinks zählen mit ihrem Ziel. */
export function snapshotTree(root: string, skip: ReadonlySet<string> = new Set()): TreeSnapshot {
  const snapshot: TreeSnapshot = new Map();
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const absolute = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) snapshot.set(rel, `link:${fs.readlinkSync(absolute)}`);
      else if (entry.isDirectory()) walk(absolute, rel);
      else snapshot.set(rel, sha256Bytes(fs.readFileSync(absolute)));
    }
  };
  if (fs.existsSync(root)) walk(root, "");
  return snapshot;
}

export function snapshotSha256(snapshot: TreeSnapshot): string {
  return sha256Bytes(
    [...snapshot]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([rel, hash]) => `${rel}\0${hash}`)
      .join("\n"),
  );
}

export interface TreeDeviation {
  file: string;
  change: "geändert" | "neu" | "entfernt";
}

export function diffSnapshots(
  before: TreeSnapshot,
  after: TreeSnapshot,
  allowed: ReadonlySet<string> = new Set(),
): TreeDeviation[] {
  const deviations: TreeDeviation[] = [];
  for (const [file, hash] of after) {
    if (allowed.has(file)) continue;
    if (!before.has(file)) deviations.push({ file, change: "neu" });
    else if (before.get(file) !== hash) deviations.push({ file, change: "geändert" });
  }
  for (const file of before.keys())
    if (!allowed.has(file) && !after.has(file)) deviations.push({ file, change: "entfernt" });
  return deviations.sort((left, right) => (left.file < right.file ? -1 : 1));
}

/** `.ts`/`.tsx`-Zwilling: Vite löst extensionslose Importe auf `.ts` vor `.tsx` auf, zwei
 *  Testdateien desselben Stamms verdecken sich also gegenseitig. */
export function twinPath(rel: string): string | null {
  if (/\.tsx$/.test(rel)) return rel.slice(0, -1);
  if (/\.ts$/.test(rel)) return `${rel}x`;
  return null;
}

export interface SynthInput {
  sealId: string;
  /** Pfad des Synth-Quelltests relativ zur Paketwurzel (= relativ zu `tests/` im Seal). */
  sourceRel: string;
  content: string;
  manifestPath: string;
  manifestSha256: string;
  generator: unknown;
}

export type SynthInputLookup =
  | { kind: "input"; input: SynthInput }
  | { kind: "skipped"; reason: string };

function portableRel(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * Liest `<synthesis>/<sealId>/manifest.json` samt aufgenommener Testdatei. Nur Kandidaten mit
 * Status `passed` werden portiert. `sourceTestPath` ist ein Zusatzfeld der Seal-Synthese; fehlt
 * es, gilt `candidate.executionPath` (relativ zur Repo-Wurzel, daher um die Paketwurzel gekürzt).
 */
export function readSynthesisInput(
  synthesisRoot: string,
  sealId: string,
  packageRoot = ".",
): SynthInputLookup {
  const manifestPath = path.join(synthesisRoot, sealId, "manifest.json");
  if (!fs.existsSync(manifestPath)) return { kind: "skipped", reason: "kein Synthese-Manifest" };
  const raw = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(raw.toString("utf8"));
  if (manifest?.schemaVersion !== SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA)
    throw new Error(`Unbekanntes Synthese-Manifest: ${manifestPath}`);
  if (manifest.sealId !== undefined && manifest.sealId !== sealId)
    throw new Error(`Synthese-Manifest gehört zu ${manifest.sealId}, nicht zu ${sealId}`);
  if (manifest.status !== "passed")
    return { kind: "skipped", reason: `Synthese-Status ${manifest.status}` };
  const candidate = manifest.candidate;
  if (!candidate) throw new Error(`Synthese-Manifest ohne Kandidat: ${manifestPath}`);

  let sourceRel: string;
  if (typeof manifest.sourceTestPath === "string" && manifest.sourceTestPath) {
    sourceRel = portableRel(manifest.sourceTestPath);
  } else {
    sourceRel = portableRel(String(candidate.executionPath ?? ""));
    const root = portableRel(packageRoot).replace(/\/+$/, "");
    if (root && root !== "." && sourceRel.startsWith(`${root}/`))
      sourceRel = sourceRel.slice(root.length + 1);
  }
  if (!sourceRel || path.posix.isAbsolute(sourceRel) || sourceRel.split("/").includes(".."))
    throw new Error(`Synth-Testpfad verlässt die Paketwurzel: ${sourceRel}`);
  if (!SYNTH_NAME.test(sourceRel))
    throw new Error(
      `Synth-Testpfad folgt nicht dem Muster <name>.synth.(test|spec).*: ${sourceRel}`,
    );

  const artifactName = path.basename(String(candidate.artifact ?? path.posix.basename(sourceRel)));
  const artifactPath = path.join(synthesisRoot, sealId, artifactName);
  if (!fs.existsSync(artifactPath)) throw new Error(`Synth-Testdatei fehlt: ${artifactPath}`);
  const bytes = fs.readFileSync(artifactPath);
  const content = bytes.toString("utf8");
  if (
    typeof candidate.sha256 === "string" &&
    candidate.sha256 !== sha256Bytes(bytes) &&
    candidate.sha256 !== codeSha256(content)
  )
    throw new Error(`Synth-Testdatei weicht vom Manifest-Hash ab: ${artifactPath}`);
  return {
    kind: "input",
    input: {
      sealId,
      sourceRel,
      content,
      manifestPath,
      manifestSha256: sha256Bytes(raw),
      generator: manifest.generator ?? null,
    },
  };
}

/** Source-Record des Synth-Tests; trägt `origin: "synthesized"`, damit `ctx.testOrigin` greift. */
export function synthSourceRecord(
  contract: { records: TestArtifactRecord[] },
  sourceRel: string,
  content: string,
): TestArtifactRecord {
  const template = contract.records.find((record) => record.side === "source");
  if (!template) throw new Error("Testvertrag ohne Source-Eintrag");
  const ordinal =
    contract.records.filter((r) => r.side === "source" && r.origin === "synthesized").length + 1;
  const lineageId = `syn:${template.benchmarkId}:${String(ordinal).padStart(3, "0")}`;
  return {
    testId: `${lineageId}:source`,
    lineageId,
    benchmarkId: template.benchmarkId,
    origin: "synthesized",
    side: "source",
    transformation: "none",
    parentTestId: null,
    focalSymbolId: template.focalSymbolId,
    artifact: `tests/${sourceRel}`,
    testSha256: codeSha256(content),
    visibilityToMigration: "hidden",
  };
}

function synthTargetRecord(
  source: TestArtifactRecord,
  targetRel: string,
  code: string,
): TestArtifactRecord {
  return {
    ...source,
    testId: source.testId.replace(/:source$/, ":target"),
    side: "target",
    transformation: "framework-ported",
    parentTestId: source.testId,
    artifact: `target_scaffold/${targetRel}`,
    testSha256: codeSha256(code),
    visibilityToMigration: "hidden",
  };
}

export interface SynthPortDeps {
  setupNodeModules: typeof setupNodeModules;
  portTests: typeof portTests;
  c2StubFail: typeof c2StubFail;
  typecheck: typeof typecheckAsync;
}

const DEFAULT_DEPS: SynthPortDeps = {
  setupNodeModules,
  portTests,
  c2StubFail,
  typecheck: typecheckAsync,
};

export interface SynthPortTaskOptions {
  sealDir: string;
  synth: SynthInput;
  workRoot: string;
  outRoot: string;
  cacheRoot: string;
  llm: Llm;
  logger: Logger;
  capN: number;
  capM: number;
  provenance: { provider: string; model: string; config: unknown };
  keepWork?: boolean;
  deps?: Partial<SynthPortDeps>;
}

export interface SynthPortResult {
  schemaVersion: typeof SYNTH_PORT_RESULT_SCHEMA;
  sealId: string;
  taskId: string;
  status: SynthPortStatus;
  note: string | null;
  direction: string | null;
  sourceFramework: string | null;
  targetFramework: string | null;
  gateVersion: string;
  promptVersion: string;
  synthPromptVersion: string;
  sealGateVersion: string | null;
  sourceTestRel: string;
  targetTestRel: string | null;
  budget:
    | (Omit<BudgetAResult, "typecheckVorbedingung"> & {
        capN: number;
        capM: number;
        usage: LlmUsageTotals;
      })
    | null;
  gates: {
    c2: C2Result | null;
    c3: C3Result | null;
    c4: C4Result | null;
    c5: C5Result | null;
    typecheck: TypecheckVorbedingung | null;
    testcodeMuster: Array<{
      file: string;
      line: number;
      signature: string;
      title?: string;
    }> | null;
    scaffoldInvariance: {
      ok: boolean;
      deviations: TreeDeviation[];
      /** Abweichungen, die das erneute Schreiben der Neutral-Stubs am vorbereiteten Gerüst erzeugt. */
      stubTreeChanges: TreeDeviation[];
    } | null;
  };
  /** Je Test der Synth-Datei: rot gegen den Neutral-Stub und damit sensitiv? */
  c2Sensitivity: C2Result["perTestSensitivity"];
  /** Quelltests, die der Port mangels Vorbild der Zielschnittstelle gemeldet und weggelassen hat. */
  notPortable: NichtPortierbar[];
  /** Mehr als die Hälfte der Quelltests gemeldet (Kennzeichen zur Sichtung, keine Ablehnung). */
  notPortableShareHigh: boolean;
  /** Tests mit Ereignis oder Slot ohne Vorbild der Zielschnittstelle (deterministisch aus Quelltest,
   *  Referenzports und deklarierter Schnittstelle); der Port muss sie melden. */
  interfaceGaps: InterfaceGap[];
  testTransforms: TestTransformResult["applied"];
  fixedHelpers: string[];
  /** Originaltests des Seals (Quellpfad), die der Port als Referenz sah bzw. die dem Token-Deckel
   *  zum Opfer fielen. */
  referencePorts: { shown: string[]; omitted: string[] };
  /** Reparaturen, die der Task-Compiler am Gerüst vornimmt (wie im Arbeitsbaum der Messung). */
  workspaceRepairs: Record<string, unknown[]>;
  hashes: {
    sealTreeBefore: string;
    sealTreeAfter: string | null;
    scaffoldBaseline: string | null;
    sourceTestSha256: string;
    portedTestSha256: string | null;
  };
  provenance: {
    provider: string;
    model: string;
    config: unknown;
    promptSha256: { system: string; firstPrompt: string } | null;
    synthesisManifestPath: string;
    synthesisManifestSha256: string;
    synthesisGenerator: unknown;
    harnessGit: ReturnType<typeof gitState>;
    portedAt: string;
  };
  contractRecords: { source: TestArtifactRecord; target: TestArtifactRecord } | null;
}

function recordPrompts(llm: Llm): {
  llm: Llm;
  first: () => { system: string; firstPrompt: string } | null;
} {
  let first: { system: string; firstPrompt: string } | null = null;
  const proxy = new Proxy(llm, {
    apply(target, _thisArg, args: [string, string, string]) {
      first ??= { system: sha256Bytes(args[0]), firstPrompt: sha256Bytes(args[1]) };
      return target(...args);
    },
  });
  return { llm: proxy, first: () => first };
}

function samePorts(left: PortPair[], right: PortPair[]): boolean {
  const key = (ports: PortPair[]) => ports.map((port) => `${port.rel}\0${port.target}`).join("\n");
  return key(left) === key(right);
}

export async function portSynthTask(options: SynthPortTaskOptions): Promise<SynthPortResult> {
  const deps = { ...DEFAULT_DEPS, ...options.deps };
  const { logger, synth } = options;
  const sealDir = path.resolve(options.sealDir);
  const freeze = JSON.parse(fs.readFileSync(path.join(sealDir, "freeze.json"), "utf8"));
  const sealId = String(freeze.sealId ?? path.basename(sealDir));
  const taskId = safeId(sealId);
  const outDir = path.join(path.resolve(options.outRoot), taskId);
  const work = path.join(path.resolve(options.workRoot), taskId);
  const sealTreeBefore = snapshotSha256(snapshotTree(sealDir));
  const recorded = recordPrompts(options.llm);

  const result: SynthPortResult = {
    schemaVersion: SYNTH_PORT_RESULT_SCHEMA,
    sealId,
    taskId,
    status: "error",
    note: null,
    direction: null,
    sourceFramework: null,
    targetFramework: null,
    gateVersion: FRAMEWORK_PORT_GATE_VERSION,
    promptVersion: FRAMEWORK_PORT_PROMPT_VERSION,
    synthPromptVersion: SYNTH_PORT_PROMPT_VERSION,
    sealGateVersion: typeof freeze.gateVersion === "string" ? freeze.gateVersion : null,
    sourceTestRel: synth.sourceRel,
    targetTestRel: null,
    budget: null,
    gates: {
      c2: null,
      c3: null,
      c4: null,
      c5: null,
      typecheck: null,
      testcodeMuster: null,
      scaffoldInvariance: null,
    },
    c2Sensitivity: [],
    notPortable: [],
    notPortableShareHigh: false,
    interfaceGaps: [],
    testTransforms: [],
    fixedHelpers: [],
    referencePorts: { shown: [], omitted: [] },
    workspaceRepairs: {},
    hashes: {
      sealTreeBefore,
      sealTreeAfter: null,
      scaffoldBaseline: null,
      sourceTestSha256: codeSha256(synth.content),
      portedTestSha256: null,
    },
    provenance: {
      ...options.provenance,
      promptSha256: null,
      synthesisManifestPath: synth.manifestPath,
      synthesisManifestSha256: synth.manifestSha256,
      synthesisGenerator: synth.generator,
      harnessGit: gitState(),
      portedAt: new Date().toISOString(),
    },
    contractRecords: null,
  };
  const settle = (status: SynthPortStatus, note: string | null = null): void => {
    result.status = status;
    result.note = note;
  };

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  options.llm.setRawDir(path.join(outDir, "raw", "portierung"));

  const run = async (): Promise<void> => {
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });
    copyBundleTree(sealDir, work, new Set(["raw"]));

    const sealCtx = loadBundle(work);
    result.direction = sealCtx.meta?.direction ?? null;
    result.sourceFramework = sealCtx.sourceFw;
    result.targetFramework = sealCtx.targetFw;
    if (!sealCtx.testContract) throw new Error("Seal ohne Testherkunftsvertrag");
    if (sealCtx.testsBundle.some((file) => portableRel(file.rel) === synth.sourceRel))
      throw new Error(`Synth-Quelltest kollidiert mit vorhandener Datei: tests/${synth.sourceRel}`);
    const targetRel = portableRel(sealCtx.targetTestRel(synth.sourceRel));
    result.targetTestRel = targetRel;
    for (const candidate of [targetRel, twinPath(targetRel)])
      if (candidate && fs.existsSync(path.join(sealCtx.scaffold, candidate)))
        throw new Error(`Synth-Zieltest kollidiert mit vorhandener Gerüstdatei: ${candidate}`);

    logger.log(`\n=== Synth-Port ${sealId} · ${sealCtx.sourceFw} -> ${sealCtx.targetFw} ===`);
    logger.log(`  ${synth.sourceRel} -> ${targetRel}`);
    if (!deps.setupNodeModules(sealCtx.scaffold, sealCtx.targetFw, options.cacheRoot, logger))
      throw new Error("node_modules nicht bereitstellbar (Gerüst-Abhängigkeiten)");
    // Messung und Nachprüfung laufen nicht im rohen `target_scaffold`, sondern in dem Stand, den
    // der Task-Compiler daraus ableitet; der Zusatztest muss in genau diesem Stand bestehen.
    const repairs = prepareFrameworkWorkspaceTree(sealCtx, sealCtx.scaffold);
    result.workspaceRepairs = Object.fromEntries(
      Object.entries(repairs).filter(([, entries]) => entries.length > 0),
    );

    const sourceRecord = synthSourceRecord(sealCtx.testContract, synth.sourceRel, synth.content);
    const sourceFile = path.join(work, "tests", synth.sourceRel);
    fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
    fs.writeFileSync(sourceFile, synth.content);
    fs.writeFileSync(
      path.join(work, "test-contract.json"),
      JSON.stringify(
        { ...sealCtx.testContract, records: [...sealCtx.testContract.records, sourceRecord] },
        null,
        2,
      ) + "\n",
    );

    const ctx = loadBundle(work);
    const ports = portTargets(ctx);
    const synthPorts = ports.filter((port) => ctx.testOrigin(port.rel) === "synthesized");
    const sealPorts = ports.filter((port) => ctx.testOrigin(port.rel) !== "synthesized");
    // Der Zusatztest fließt in die Endungsabbildung des Bündels ein (explizite `.ts`-Importe);
    // verschiebt er einen Zielpfad des Seals, passen Gerüst und Kontext nicht mehr zusammen.
    if (
      !samePorts(sealPorts, portTargets(sealCtx)) ||
      !samePorts(migrateTargets(ctx), migrateTargets(sealCtx))
    )
      throw new Error("Zusatztest verschiebt die Zielpfadabbildung des Seals");
    if (synthPorts.length !== 1 || synthPorts[0].target !== targetRel)
      throw new Error(`Erwartet genau einen Synth-Port nach ${targetRel}`);

    const sealScaffold = snapshotTree(ctx.scaffold, RUNNER_ARTIFACTS);
    writeStubTree(ctx);
    const baseline = snapshotTree(ctx.scaffold, RUNNER_ARTIFACTS);
    result.hashes.scaffoldBaseline = snapshotSha256(baseline);
    const stubTreeChanges = diffSnapshots(sealScaffold, baseline);

    const fixedHelpers: FixedHelper[] = sealCtx.helperBundle
      .map((file) => sealCtx.srcToTarget(file.rel))
      .filter((target) => fs.existsSync(path.join(ctx.scaffold, target)))
      .map((target) => ({
        target,
        content: fs.readFileSync(path.join(ctx.scaffold, target), "utf8"),
        cacheKey: `seal:${sealId}`,
        portedBy: sealId,
      }));
    result.fixedHelpers = fixedHelpers.map((helper) => helper.target);

    const references = selectReferencePorts(
      sealPorts
        .filter(
          (port) => ctx.isTestRel(port.rel) && fs.existsSync(path.join(ctx.scaffold, port.target)),
        )
        .map((port) => ({
          rel: port.rel,
          target: port.target,
          source: port.content,
          ported: fs.readFileSync(path.join(ctx.scaffold, port.target), "utf8"),
        })),
    );
    result.referencePorts = {
      shown: references.shown.map((port) => port.rel),
      omitted: references.omitted,
    };
    const synthTests = [targetRel];
    const synthSource = synthPorts[0];
    const sourceNames = entryImportNames(ctx, synthSource.rel, synthSource.content);
    result.interfaceGaps = interfaceGaps(
      ctx,
      { rel: synthSource.rel, content: synthSource.content, names: sourceNames },
      references.shown,
    );
    const lueckenPflicht = gapPflicht(result.interfaceGaps);
    const pflichtmeldungen: PflichtmeldungenOf = (port, ported) => [
      ...lueckenPflicht,
      ...providerPflicht(
        ctx.sourceFw,
        ctx.targetFw,
        { content: port.content, names: sourceNames },
        { content: ported, names: entryImportNames(ctx, port.target, ported) },
      ),
    ];
    const sealTests = sealPorts
      .filter(
        (port) => ctx.isTestRel(port.rel) && fs.existsSync(path.join(ctx.scaffold, port.target)),
      )
      .map((port) => ({
        target: port.target,
        ported: fs.readFileSync(path.join(ctx.scaffold, port.target), "utf8"),
      }));
    const zielimporte = zielimporteOf(ctx, sealTests);
    const zusatzmuster: Zusatzmuster = (target, code) =>
      target === targetRel
        ? importMuster(
            code,
            target,
            synthSource.content,
            sealTests.map((port) => port.ported),
            zielimporte,
          )
        : [];
    const musterOf = () =>
      testcodeMusterIn(
        ctx.scaffold,
        synthTests,
        ctx.targetFw,
        transformContextFor(ctx),
        SYNTH_TESTCODE_SIGNATURES,
        references.shown.map((port) => port.ported),
        new Map([[targetRel, synthSource.content]]),
        zusatzmuster,
      ).map((hit) => ({
        file: hit.file,
        line: hit.line,
        signature: hit.signature,
        ...("title" in hit && hit.title !== undefined ? { title: hit.title } : {}),
      }));

    let ba: BudgetAResult;
    try {
      ba = await deps.portTests(
        ctx,
        recorded.llm,
        logger,
        options.capN,
        options.capM,
        synthPorts,
        SYNTH_PORT_LABEL,
        fixedHelpers,
        sealPorts.map((port) => port.target),
        {
          referencePorts: references.shown,
          extraRules: synthPortRules(ctx.targetFw),
          testcodeSignatures: SYNTH_TESTCODE_SIGNATURES,
          zusatzmuster,
          nichtPortierbar: true,
          pflichtmeldungen,
          ...(lueckenPflicht.length ? { meldevorgabe: pflichtmeldungBlock(lueckenPflicht) } : {}),
          c4: SYNTH_C4_OPTIONS,
          geruestFest: true,
        },
      );
    } catch (error) {
      if (!(error instanceof LlmProviderTerminalError)) throw error;
      settle("provider-filter", error.message);
      return;
    }
    const { typecheckVorbedingung, ...budget } = ba;
    result.budget = {
      ...budget,
      capN: options.capN,
      capM: options.capM,
      usage: options.llm.usage,
    };
    result.gates.typecheck = typecheckVorbedingung ?? null;
    const targetFile = path.join(ctx.scaffold, targetRel);
    const persistPort = (): void => {
      if (!fs.existsSync(targetFile)) return;
      const bytes = fs.readFileSync(targetFile);
      result.hashes.portedTestSha256 = sha256Bytes(bytes);
      const copy = path.join(outDir, targetRel);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.writeFileSync(copy, bytes);
    };
    const invariance = (): boolean => {
      const deviations = diffSnapshots(
        baseline,
        snapshotTree(ctx.scaffold, RUNNER_ARTIFACTS),
        new Set([targetRel]),
      );
      result.gates.scaffoldInvariance = {
        ok: deviations.length === 0,
        deviations,
        stubTreeChanges,
      };
      return deviations.length === 0;
    };
    const driftNote = (): string =>
      result.gates
        .scaffoldInvariance!.deviations.map((entry) => `${entry.file} (${entry.change})`)
        .join(", ")
        .slice(0, 1000);
    const gemeldet = nichtPortierbarIn(ctx, synthPorts, pflichtmeldungen);
    const meldung = gemeldet.meldungen.get(targetRel);
    result.notPortable = meldung?.entries ?? [];
    result.notPortableShareHigh = meldung?.shareHigh ?? false;
    if (ba.ported && meldung?.errors.length) {
      persistPort();
      result.gates.testcodeMuster = musterOf();
      invariance();
      settle(
        "testcode-rejected",
        `Ungültige Meldung „nicht portierbar“: ${meldung.errors.join("; ")}`.slice(0, 1000),
      );
      return;
    }
    if (ba.ported && meldung && meldung.entries.length > 0 && meldung.remainingTests === 0) {
      persistPort();
      if (invariance())
        settle(
          "nothing-portable",
          `Alle ${meldung.sourceTests} Quelltest(s) als nicht portierbar gemeldet`,
        );
      else settle("scaffold-drift", driftNote());
      return;
    }
    if (!ba.ported) {
      persistPort();
      result.gates.testcodeMuster = musterOf();
      invariance();
      settle(
        "port-budget-exhausted",
        ba.lastError ?? "Budget erschöpft: Synth-Testcode nicht ausführbar",
      );
      return;
    }

    try {
      const transformed = applyTestTransforms(
        fs.readFileSync(targetFile, "utf8"),
        SYNTH_PORT_TRANSFORMS,
        {
          ...transformContextFor(ctx)(targetRel),
          autoUnmountBeleg: sealTests.some((port) => /\benableAutoUnmount\s*\(/.test(port.ported)),
        },
      );
      if (transformed.applied.length) {
        fs.writeFileSync(targetFile, transformed.code);
        result.testTransforms = transformed.applied;
        logger.log(
          `  Testtransformation ${targetRel}: ${transformed.applied.map((a) => `${a.kind}×${a.count}`).join(", ")}`,
        );
      }
    } catch (error) {
      if (!(error instanceof TestTransformInvariantError)) throw error;
      persistPort();
      invariance();
      settle("testcode-rejected", `Testtransformation abgelehnt: ${error.message}`);
      return;
    }
    persistPort();

    const muster = musterOf();
    result.gates.testcodeMuster = muster;
    logger.log("\n[2] C2 Stub-Fail (Synth) …");
    const c2 = deps.c2StubFail(ctx, logger, synthTests, SYNTH_TESTCODE_SIGNATURES);
    result.gates.c2 = c2;
    result.c2Sensitivity = c2.perTestSensitivity;
    logger.log("\n[3] C3 Strukturerhalt (Synth) …");
    const c3 = c3StructurePreserved(ctx, logger, gemeldet.ports);
    result.gates.c3 = c3;
    logger.log("\n[3b] C4 Vertragstreue (Synth) …");
    const c4 = c4ContractPreserved(ctx, logger, gemeldet.ports, SYNTH_C4_OPTIONS);
    result.gates.c4 = c4;
    // Der Beipack trägt nur die Testdatei; eine Snapshot-Referenz kann nicht mitkommen.
    logger.log("\n[3c] C5 Snapshot-Referenz (Synth) …");
    const c5All = c5SnapshotReference(ctx, SILENT_LOGGER);
    const c5Missing = c5All.missing.filter((entry) => portableRel(entry.file) === targetRel);
    const c5: C5Result = { ok: c5Missing.length === 0, missing: c5Missing, checked: 1 };
    result.gates.c5 = c5;
    logger.log(`  C5 Snapshot-Referenz: ${c5.ok ? "OK" : `fehlt (${c5Missing[0].reference})`}`);
    logger.log("\n[3d] Typecheck (Stub-Arbeitsbereich mit Synth-Port) …");
    writeStubTree(ctx);
    const typecheck = bewerteTypecheck(
      ctx,
      await deps.typecheck(ctx.scaffold, ctx.targetFw),
      ports.map((port) => port.target),
    );
    result.gates.typecheck = typecheck;
    const synthDiagnostics = typecheck.tests.sonstige.filter(
      (diagnostic) => portableRel(diagnostic.file) === targetRel,
    );
    const invariant = invariance();

    result.contractRecords = {
      source: sourceRecord,
      target: synthTargetRecord(sourceRecord, targetRel, fs.readFileSync(targetFile, "utf8")),
    };
    if (muster.length)
      settle(
        "testcode-rejected",
        `Unbestehbare Testmuster: ${muster.map((hit) => `${hit.file}:${hit.line}${hit.title ? ` „${hit.title}“` : ""} [${hit.signature}]`).join(", ")}`.slice(
          0,
          2000,
        ),
      );
    else if (!c2.ok) settle("c2-failed", c2.failureReason ?? "C2 verletzt");
    else if (!c3.ok) settle("c3-failed", c3.mismatches.join("; ").slice(0, 1000));
    else if (!c4.ok) settle("c4-failed", c4.violations.join("; ").slice(0, 1000));
    else if (!c5.ok) settle("c5-failed", `Snapshot-Referenz fehlt: ${c5Missing[0].reference}`);
    else if (typecheck.unstrukturiert || !typecheck.ok || synthDiagnostics.length)
      settle(
        "typecheck-failed",
        typecheck.unstrukturiert
          ? "Typecheck ohne zuordenbare Diagnosen gescheitert"
          : `${typecheck.echt.length} Diagnose(n) außerhalb der Tests, ${synthDiagnostics.length} im Synth-Port`,
      );
    else if (!invariant) settle("scaffold-drift", driftNote());
    else if (c2.testcodeFailures.length)
      settle(
        "testcode-rejected",
        `Testcode-Fehler gegen den Stub: ${c2.testcodeFailures
          .map((failure) => `${failure.title} [${failure.signature}]`)
          .join("; ")}`.slice(0, 1000),
      );
    else settle("ported");
  };

  try {
    await run();
  } catch (error) {
    settle("error", error instanceof Error ? error.message : String(error));
  }
  result.provenance.promptSha256 = recorded.first();
  result.hashes.sealTreeAfter = snapshotSha256(snapshotTree(sealDir));
  if (result.hashes.sealTreeAfter !== sealTreeBefore)
    settle("error", `Seal im Bündel wurde verändert: ${sealDir}`);
  if (!options.keepWork) fs.rmSync(work, { recursive: true, force: true });
  logger.log(
    `\n=== Synth-Port ${sealId}: ${result.status}${result.note ? ` — ${result.note}` : ""} ===`,
  );
  writeJsonAtomic(path.join(outDir, SYNTH_PORT_RESULT_FILE), result);
  fs.writeFileSync(path.join(outDir, "port-log.txt"), logger.text());
  return result;
}

/** Modellfreier Smoke: die Datei ist die vollständige „Antwort“ des Modells. */
export function fixtureLlm(response: string): Llm {
  const usage: LlmUsageTotals = {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    cachedInputTokens: 0,
    visibleOutputTokens: 0,
  };
  const call = async (): Promise<string> => {
    usage.calls++;
    return response;
  };
  return Object.assign(call, {
    modelId: "fixture",
    options: LLM_DEFAULTS,
    callLog: [],
    failedCallLog: [],
    usage,
    setRawDir: () => undefined,
  }) as Llm;
}

export function readTaskList(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function assertFreeDisk(directory: string, minFreeGb: number): void {
  fs.mkdirSync(directory, { recursive: true });
  const stat = fs.statfsSync(directory, { bigint: true });
  const freeGb = Number(stat.bavail * stat.bsize) / 1024 ** 3;
  if (freeGb < minFreeGb)
    throw new Error(
      `Plattenschutz: ${freeGb.toFixed(1)} GiB frei unter ${directory}, verlangt sind ${minFreeGb} GiB`,
    );
}

const USAGE =
  "Usage: tsx portierung/port-synth.ts --bundle=<datensatzbündel> --synthesis=<wurzel> --work=<dir> --out=<dir> " +
  "[--tasks=<datei>] [--cache=<root>] [--config=<pfad>] [--provider=…] [--model=…] [--thinking=enabled|disabled] " +
  "[--reasoning-effort=…] [--maxout=n] [--capN=20] [--capM=10] [--concurrency=3] [--resume] [--min-free-gb=25] " +
  "[--keep-work] [--fixture-port=<datei|verzeichnis>]";

function loadConfig(): PortierungConfig {
  return loadPortierungConfig(
    {
      provider: flag("provider") as ProviderId | undefined,
      model: flag("model"),
      thinking: flag("thinking") as "enabled" | "disabled" | undefined,
      reasoningEffort: flag("reasoning-effort") as ReasoningEffort | undefined,
      maxOutputTokens: numFlag("maxout"),
      budgetN: numFlag("capN"),
      budgetM: numFlag("capM"),
    },
    flag("config") ?? path.join(import.meta.dirname, "port-synth.config.json"),
  );
}

function fixtureResponse(fixture: string, sealId: string): string {
  const resolved = path.resolve(fixture);
  return fs.readFileSync(
    fs.statSync(resolved).isDirectory() ? path.join(resolved, `${sealId}.txt`) : resolved,
    "utf8",
  );
}

async function runSingle(sealId: string): Promise<void> {
  prepareHarnessTempEnvironment();
  const bundle = path.resolve(requiredFlag("bundle"));
  const sealDir = path.join(bundle, "seals", sealId);
  const outRoot = path.resolve(requiredFlag("out"));
  const logger = new Logger();
  const meta = JSON.parse(fs.readFileSync(path.join(sealDir, "meta.json"), "utf8"));
  const lookup = readSynthesisInput(
    path.resolve(requiredFlag("synthesis")),
    sealId,
    meta?.provenance?.packageRoot ?? ".",
  );
  if (lookup.kind === "skipped") {
    console.error(`[übersprungen] ${sealId}: ${lookup.reason}`);
    return;
  }
  const cfg = loadConfig();
  const fixture = flag("fixture-port");
  const llm = fixture
    ? fixtureLlm(fixtureResponse(fixture, sealId))
    : createLlm(cfg.model, logger, llmOptionsFromConfig(cfg));
  await portSynthTask({
    sealDir,
    synth: lookup.input,
    workRoot: path.resolve(requiredFlag("work")),
    outRoot,
    cacheRoot: path.resolve(
      flag("cache") ?? path.join(researchDataRoot(), "cache", "framework-harness"),
    ),
    llm,
    logger,
    capN: cfg.budgetN,
    capM: cfg.budgetM,
    provenance: fixture
      ? { provider: "fixture", model: "fixture", config: { fixture: path.resolve(fixture) } }
      : { provider: cfg.provider, model: cfg.model, config: cfg },
    keepWork: hasFlag("keep-work"),
  });
}

function readStatus(outRoot: string, sealId: string): SynthPortStatus | null {
  const file = path.join(outRoot, safeId(sealId), SYNTH_PORT_RESULT_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).status ?? null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const only = flag("only");
  if (only) return runSingle(only);

  const bundle = path.resolve(requiredFlag("bundle"));
  const outRoot = path.resolve(requiredFlag("out"));
  const workRoot = path.resolve(requiredFlag("work"));
  requiredFlag("synthesis");
  if (/^\/tmp(\/|$)/.test(workRoot)) throw new Error("--work darf nicht unter /tmp liegen");
  const minFreeGb = numFlag("min-free-gb") ?? 25;
  const concurrency = Math.max(1, numFlag("concurrency") ?? 3);
  const tasksFile = flag("tasks");
  const sealIds = tasksFile
    ? readTaskList(path.resolve(tasksFile))
    : fs
        .readdirSync(path.resolve(requiredFlag("synthesis")))
        .filter((name) => fs.existsSync(path.join(bundle, "seals", name, "freeze.json")));
  const missing = sealIds.filter((id) => !fs.existsSync(path.join(bundle, "seals", id)));
  if (missing.length) throw new Error(`Seal fehlt im Bündel: ${missing.join(", ")}`);
  loadConfig();

  const resume = hasFlag("resume");
  const queue = sealIds.filter((id) => {
    const status = resume ? readStatus(outRoot, id) : null;
    if (status && status !== "error") console.error(`[resume] ${id}: ${status}`);
    return !status || status === "error";
  });
  const childArgs = process.argv.slice(2).filter((arg) => !arg.startsWith("--only="));
  // Je Task ein eigener Prozess: Vitest läuft im Harness synchron und würde im selben Prozess
  // die Streams und Timeouts der parallel laufenden Provider-Aufrufe anhalten.
  const worker = async (): Promise<void> => {
    for (let sealId = queue.shift(); sealId; sealId = queue.shift()) {
      assertFreeDisk(workRoot, minFreeGb);
      const id = sealId;
      await new Promise<void>((resolve) => {
        const child = spawn(
          process.execPath,
          [...process.execArgv, process.argv[1], ...childArgs, `--only=${id}`],
          { stdio: "inherit" },
        );
        child.on("error", (error) => {
          console.error(`[fehler] ${id}: ${error.message}`);
          resolve();
        });
        child.on("exit", (code, signal) => {
          if (code !== 0) console.error(`[fehler] ${id}: Prozessende ${code ?? signal}`);
          resolve();
        });
      });
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  const counts: Record<string, number> = {};
  const tasks = sealIds.map((sealId) => {
    const status = readStatus(outRoot, sealId) ?? "ohne-ergebnis";
    counts[status] = (counts[status] ?? 0) + 1;
    return { sealId, status };
  });
  writeJsonAtomic(path.join(outRoot, "synth-port-summary.json"), {
    schemaVersion: "synth-port-summary-v1",
    createdAt: new Date().toISOString(),
    bundle,
    counts,
    tasks,
  });
  console.error(
    `\n${sealIds.length} Task(s): ` +
      Object.entries(counts)
        .map(([status, count]) => `${status}=${count}`)
        .join(", "),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exit(1);
  });
}
