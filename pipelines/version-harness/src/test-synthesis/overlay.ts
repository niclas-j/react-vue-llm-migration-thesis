/**
 * Stufe 3 der Testsynthese (decisions/testsynthese-20er.md): Einspielen der überlebenden
 * Kandidatendateien in ein fertig gebautes Datensatz-Bundle.
 *
 * Ein Datensatz-Bundle enthält noch keine `task.json` — die entsteht erst beim Planen aus dem
 * mitgelieferten Versionskorpus (`experiment-plan.ts` `compileVersionTasks`, Quelle
 * `manifest.versionCorpora[].path`). Der Overlay greift deshalb genau zwei Stellen an:
 *
 *   1. die Kandidatendatei landet im After-Baum (`manifest.workspaces[].afterPath`),
 *   2. `testFiles` des Symbols im Versionskorpus des Bundles wird um ihren Pfad ergänzt.
 *
 * `tests.files` und `qualification.protectedFiles` erzeugt der Task-Compiler daraus von selbst
 * (`task-compilers.ts` Z. 643–650, 697). Danach werden Inventar und `datasetBundleSha256`
 * nachgezogen; das Bundle ist ein neuer eingefrorener Datensatz mit eigenem Hash.
 */
import { existsSync } from "node:fs";
import * as path from "node:path";
import {
  datasetBundleSha256,
  verifyDatasetBundle,
  type DatasetBundleManifest,
} from "../../../experiment-core/src/dataset-bundle.js";
import { inventoryFiles } from "../../../experiment-core/src/bundle-contract.js";
import {
  hashFile,
  readJsonFile,
  resolveInside,
  writeJsonAtomic,
} from "../../../experiment-core/src/fs.js";
import type { SynthesisGenerator } from "./manifest.js";
import { uniqueCandidateTestPath } from "./placement.js";

export const TEST_SYNTHESIS_OVERLAY_SCHEMA = "test-synthesis-overlay-v1" as const;
export const OVERLAY_MANIFEST_FILE = "test-synthesis-overlay.json";

/** T2 = Original-Suite + min(⌈1,0·N⌉, 15) synthetische Tests (Parameter 4). */
export const OVERLAY_VARIANT = "T2" as const;

export type OverlayStatus = "augmented" | "unaugmented" | "cut-verification-failed";

export interface OverlayTrim {
  before: number;
  after: number;
  removedTitles: Array<string | null>;
}

export interface OverlayVerification {
  numTests: number;
  numPassed: number;
  numFailed: number;
  execError: boolean;
  execErrorKind: string | null;
}

export interface OverlayEntry {
  repo: string;
  symbolId: string;
  status: OverlayStatus;
  reason: string | null;
  /** Pfad relativ zur Workspace-Wurzel — dieselbe Ebene wie `testFiles` im Versionskorpus. */
  addedFile: string | null;
  /** Bundle-relativer Ablageort derselben Datei. */
  bundlePath: string | null;
  addedTests: number | null;
  t2Demand: number | null;
  candidateSha256: string | null;
  corpusDatasetId: string | null;
  /** Null, wenn der Kandidat den T2-Bedarf nicht überschritt und deshalb nicht zugeschnitten wurde. */
  trim: OverlayTrim | null;
  /** Nur nach einem Zuschnitt erhoben — ungeschnittene Kandidaten sind bereits 5× gate-validiert. */
  verification: OverlayVerification | null;
  generator: SynthesisGenerator | null;
}

/**
 * Nachweis für eine geänderte Korpusdatei. `manifest.versionCorpora[].artifactSha256` bleibt
 * bewusst auf dem Original stehen (er wird beim Planen nicht geprüft und trägt die Provenienz);
 * die Kette Original → Overlay steht deshalb hier.
 */
export interface OverlayCorpusPatch {
  datasetId: string;
  /** Bundle-relativer Pfad der Korpusdatei. */
  path: string;
  originalArtifactPath: string;
  originalArtifactSha256: string;
  sha256Before: string;
  /** Null im Dry-Run — die Korpusdatei wurde dann nicht geschrieben. */
  sha256After: string | null;
  addedTestFiles: Array<{ repo: string; symbolId: string; testFile: string }>;
}

export interface OverlayManifest {
  schemaVersion: typeof TEST_SYNTHESIS_OVERLAY_SCHEMA;
  datasetId: string;
  variant: typeof OVERLAY_VARIANT;
  appliedAt: string;
  dryRun: boolean;
  source: { synthesisRoot: string };
  /** Bundle-Hash vor dem Overlay; nach dem Einspielen trägt das Bundle einen anderen. */
  baseDatasetBundleSha256: string;
  corpora: OverlayCorpusPatch[];
  counts: {
    symbols: number;
    augmented: number;
    unaugmented: number;
    "cut-verification-failed": number;
    addedTests: number;
  };
  entries: OverlayEntry[];
}

export function symbolKey(repo: string, symbolId: string): string {
  return `${repo} :: ${symbolId}`;
}

/** Nur die Felder des Versionskorpus, die der Overlay liest oder schreibt. */
export interface VersionCorpusSymbol {
  repo: string;
  symbolId: string;
  testFiles: string[];
}

export interface VersionCorpusDocument {
  symbols?: VersionCorpusSymbol[];
}

export interface BundleVersionCorpus {
  datasetId: string;
  /** Bundle-relativ, aus `manifest.versionCorpora[].path`. */
  path: string;
  absolutePath: string;
  originalArtifactPath: string;
  originalArtifactSha256: string;
  sha256Before: string;
  document: VersionCorpusDocument;
}

export function loadBundleVersionCorpora(
  bundleRoot: string,
  manifest: DatasetBundleManifest,
): BundleVersionCorpus[] {
  if (!manifest.versionCorpora.length) {
    throw new Error("Bundle führt keinen Versionskorpus — Overlay ist nur für den Versionsstrang");
  }
  return manifest.versionCorpora.map((corpus) => {
    const absolutePath = resolveInside(bundleRoot, corpus.path, "Versionskorpus");
    return {
      datasetId: corpus.datasetId,
      path: corpus.path,
      absolutePath,
      originalArtifactPath: corpus.artifactPath,
      originalArtifactSha256: corpus.artifactSha256,
      sha256Before: hashFile(absolutePath),
      document: readJsonFile<VersionCorpusDocument>(absolutePath),
    };
  });
}

export interface CorpusSymbolRef {
  corpus: BundleVersionCorpus;
  symbol: VersionCorpusSymbol;
}

/** Zuordnung Symbol → Korpuszeile über `repo`/`symbolId`; erster Treffer je Schlüssel. */
export function indexCorpusSymbols(
  corpora: readonly BundleVersionCorpus[],
): Map<string, CorpusSymbolRef> {
  const index = new Map<string, CorpusSymbolRef>();
  for (const corpus of corpora) {
    for (const symbol of corpus.document.symbols ?? []) {
      const key = symbolKey(symbol.repo, symbol.symbolId);
      if (!index.has(key)) index.set(key, { corpus, symbol });
    }
  }
  return index;
}

function isAscending(values: readonly string[]): boolean {
  return values.every((value, i) => i === 0 || values[i - 1].localeCompare(value) <= 0);
}

/**
 * Fügt sortiert ein, sofern die vorhandene Liste sortiert ist — sonst hinten an. Damit bleibt die
 * Reihenfolge des Originalkorpus erhalten, statt sie umzustellen.
 */
export function insertTestFile(files: readonly string[], file: string): string[] {
  if (files.includes(file)) throw new Error(`testFiles enthält ${file} bereits`);
  if (!isAscending(files)) return [...files, file];
  const at = files.findIndex((existing) => existing.localeCompare(file) > 0);
  const result = [...files];
  result.splice(at < 0 ? result.length : at, 0, file);
  return result;
}

/** Ergänzt `testFiles` der Korpuszeile in place — das Dokument wird als Ganzes zurückgeschrieben. */
export function addCorpusTestFile(reference: CorpusSymbolRef, testFile: string): void {
  reference.symbol.testFiles = insertTestFile(reference.symbol.testFiles ?? [], testFile);
}

export interface WorkspaceTarget {
  absolutePath: string;
  /** Bundle-relativer Pfad — geht so ins Inventar. */
  bundlePath: string;
}

/** Zielort der Kandidatendatei im After-Baum des Bundles. */
export function workspaceTarget(
  bundleRoot: string,
  manifest: DatasetBundleManifest,
  repo: string,
  relative: string,
): WorkspaceTarget {
  const workspace = manifest.workspaces.find((entry) => entry.repo === repo);
  if (!workspace) throw new Error(`Datensatz-Bundle ohne Workspace für ${repo}`);
  const afterRoot = resolveInside(bundleRoot, workspace.afterPath, "Workspace");
  const absolutePath = resolveInside(afterRoot, relative, "Kandidatendatei");
  return {
    absolutePath,
    bundlePath: path.relative(path.resolve(bundleRoot), absolutePath).split(path.sep).join("/"),
  };
}

export interface ReservedTarget extends WorkspaceTarget {
  /** Ablagepfad relativ zur Workspace-Wurzel — geht so in `testFiles` des Versionskorpus. */
  candidatePath: string;
}

/**
 * Belegt einen freien Zielpfad im After-Baum. Kollidiert der aus der Testdatei abgeleitete Pfad
 * mit einem bereits vergebenen oder vorhandenen (zwei Symbole derselben Quelldatei), weicht der
 * Overlay auf den symbolspezifischen Namen aus, statt die erste Datei zu überschreiben.
 *
 * `taken` wird erst beim erfolgreichen Einspielen gefüllt — verworfene Kandidaten dürfen keinen
 * Pfad blockieren.
 */
export function reserveWorkspaceTarget(options: {
  bundleRoot: string;
  manifest: DatasetBundleManifest;
  repo: string;
  symbolId: string;
  executionPath: string;
  taken: ReadonlySet<string>;
  exists?: (file: string) => boolean;
}): ReservedTarget {
  const exists = options.exists ?? ((file: string) => existsSync(file));
  const candidates = [
    options.executionPath,
    uniqueCandidateTestPath(options.executionPath, options.symbolId),
  ];
  for (const candidatePath of candidates) {
    const target = workspaceTarget(
      options.bundleRoot,
      options.manifest,
      options.repo,
      candidatePath,
    );
    if (!options.taken.has(target.bundlePath) && !exists(target.absolutePath)) {
      return { ...target, candidatePath };
    }
  }
  throw new Error(
    `Zielpfad im Bundle-Workspace bleibt auch mit Symbol-Fingerabdruck belegt: ${candidates[1]}`,
  );
}

export function buildOverlayManifest(options: {
  datasetId: string;
  synthesisRoot: string;
  baseDatasetBundleSha256: string;
  appliedAt: string;
  dryRun: boolean;
  corpora: OverlayCorpusPatch[];
  entries: OverlayEntry[];
}): OverlayManifest {
  const count = (status: OverlayStatus): number =>
    options.entries.filter((entry) => entry.status === status).length;
  return {
    schemaVersion: TEST_SYNTHESIS_OVERLAY_SCHEMA,
    datasetId: options.datasetId,
    variant: OVERLAY_VARIANT,
    appliedAt: options.appliedAt,
    dryRun: options.dryRun,
    source: { synthesisRoot: options.synthesisRoot },
    baseDatasetBundleSha256: options.baseDatasetBundleSha256,
    corpora: options.corpora,
    counts: {
      symbols: options.entries.length,
      augmented: count("augmented"),
      unaugmented: count("unaugmented"),
      "cut-verification-failed": count("cut-verification-failed"),
      addedTests: options.entries.reduce((sum, entry) => sum + (entry.addedTests ?? 0), 0),
    },
    entries: options.entries,
  };
}

export function writeOverlayManifest(bundleRoot: string, manifest: OverlayManifest): string {
  const file = path.join(bundleRoot, OVERLAY_MANIFEST_FILE);
  writeJsonAtomic(file, manifest);
  return file;
}

/** Schreibt das geänderte Korpusdokument und meldet den Hash davor/danach. */
export function writeCorpusPatch(
  corpus: BundleVersionCorpus,
  addedTestFiles: OverlayCorpusPatch["addedTestFiles"],
): OverlayCorpusPatch {
  writeJsonAtomic(corpus.absolutePath, corpus.document);
  return {
    datasetId: corpus.datasetId,
    path: corpus.path,
    originalArtifactPath: corpus.originalArtifactPath,
    originalArtifactSha256: corpus.originalArtifactSha256,
    sha256Before: corpus.sha256Before,
    sha256After: hashFile(corpus.absolutePath),
    addedTestFiles,
  };
}

/**
 * Zieht Dateiinventar und `datasetBundleSha256` des Bundles nach dem Overlay nach und prüft das
 * Ergebnis mit `verifyDatasetBundle`. Der Bundle-Hash ändert sich dadurch zwangsläufig.
 */
export function resealDatasetBundle(bundleRoot: string): DatasetBundleManifest {
  const manifestPath = path.join(bundleRoot, "manifest.json");
  const manifest = readJsonFile<DatasetBundleManifest>(manifestPath);
  const files = inventoryFiles(bundleRoot, new Set(["manifest.json"]));
  writeJsonAtomic(manifestPath, {
    ...manifest,
    files,
    datasetBundleSha256: datasetBundleSha256(files),
  });
  return verifyDatasetBundle(bundleRoot);
}
