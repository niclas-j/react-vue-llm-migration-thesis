import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import {
  RESULT_BUNDLE_SCHEMA_V3,
  hashFile,
  readJsonFile,
  validateResultBundle,
  writeJsonAtomic,
  type ExperimentResultBundleManifest,
} from "../../experiment-core/src/index.js";
import { categorizeStoredRuns } from "./fault-classification-service";
import { importLegacyData, type ImportSummary } from "./importer";
import { applyRunSupersession, type RunSupersessionSummary } from "./run-supersession";
import { readBundleProvenance, type BundleProvenance } from "./normalize";
import type { ResultStorePaths } from "./paths";

export const RESULT_BUNDLE_RECEIPT_SCHEMA = "result-bundle-ingest-receipt-v1";
export const EXPERIMENT_INGEST_MARKER_SCHEMA = "experiment-ingested-v1";

export interface ResultBundleIngestion {
  experimentId: string;
  resultManifestSha256: string;
  receiptPath: string;
  receiptReused: boolean;
  /** Nur bei v3 gesetzt: das bei der Ingestion materialisierte `outbox/runs/<experimentId>/`. */
  experimentOutboxPath: string | null;
  provenance: BundleProvenance | null;
  importSummary: ImportSummary;
  supersession: RunSupersessionSummary;
  classification: ReturnType<typeof categorizeStoredRuns>;
}

function isV3(manifest: ExperimentResultBundleManifest): boolean {
  return manifest.schemaVersion === RESULT_BUNDLE_SCHEMA_V3;
}

/**
 * Zwei verschiedene Läufe derselben `experiment.json` haben in v3 denselben
 * `runBundleContentSha256` (er ist die zeitstempelfreie Identität der Konfiguration). Erst der
 * Hash des Result-Manifests trennt sie; ohne ihn im Schlüssel hielte die Ingestion den zweiten
 * Lauf für einen Widerspruch zum ersten.
 */
function receiptKey(manifest: ExperimentResultBundleManifest, manifestSha256: string): string {
  return isV3(manifest)
    ? path.join(manifest.runBundleContentSha256, `${manifestSha256.slice(0, 12)}.json`)
    : `${manifest.runBundleContentSha256}.json`;
}

function artifactPrefix(manifest: ExperimentResultBundleManifest, manifestSha256: string): string {
  const base = path.join("result-bundles", manifest.experimentId, manifest.runBundleContentSha256);
  return isV3(manifest) ? path.join(base, manifestSha256.slice(0, 12)) : base;
}

function assertExpectedConfig(
  manifest: ExperimentResultBundleManifest,
  expectConfigPath: string,
): void {
  if (!isV3(manifest)) {
    throw new Error("--expect-config ist nur für Result-Bundles v3 definiert");
  }
  const observed = hashFile(path.resolve(expectConfigPath));
  if (observed !== manifest.experimentConfigSha256) {
    throw new Error(
      `experiment.json passt nicht zum Result-Bundle: erwartet ${manifest.experimentConfigSha256}, ` +
        `gelesen ${observed} (${expectConfigPath})`,
    );
  }
}

function copyBundleFile(source: string, target: string, expectedSha256: string): void {
  if (fs.existsSync(target)) {
    if (hashFile(target) !== expectedSha256) {
      throw new Error(`Vorhandene Outbox-Datei widerspricht dem Result-Bundle: ${target}`);
    }
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  if (hashFile(target) !== expectedSha256) {
    throw new Error(`Datei wurde bei der Übernahme in die Outbox verändert: ${target}`);
  }
}

/**
 * Der Plan entsteht im Container, nicht mehr vor dem Lauf. `outbox/runs/<experimentId>/` wird
 * deshalb hier aus dem Result-Bundle materialisiert — Dateien sind die Wahrheit, die Datenbank
 * bleibt Index. Bestehende Verzeichnisse werden nie überschrieben, nur gegengeprüft.
 */
function materializeExperimentOutbox(
  paths: ResultStorePaths,
  bundleRoot: string,
  manifest: ExperimentResultBundleManifest,
  manifestSha256: string,
  ingestedAt: string,
): string {
  const experimentRoot = path.join(paths.outbox, "runs", manifest.experimentId);
  const bundleTarget = manifest.resume
    ? path.join(experimentRoot, "resume", manifestSha256.slice(0, 12))
    : experimentRoot;
  for (const entry of manifest.files) {
    if (!entry.path.startsWith("bundle/")) continue;
    copyBundleFile(
      path.join(bundleRoot, ...entry.path.split("/")),
      path.join(bundleTarget, ...entry.path.split("/")),
      entry.sha256,
    );
  }
  const markerPath = path.join(experimentRoot, "experiment.json");
  const marker = {
    schemaVersion: EXPERIMENT_INGEST_MARKER_SCHEMA,
    experimentId: manifest.experimentId,
    experimentConfigSha256: manifest.experimentConfigSha256,
    datasetBundleSha256: manifest.datasetBundleSha256,
    harnessGitSha: manifest.runtime.harnessGitSha,
    ingestedAt,
  };
  if (fs.existsSync(markerPath)) {
    const existing = readJsonFile<Record<string, unknown>>(markerPath);
    // Ein Fortsetzungslauf läuft absichtlich auf einem neueren Harness (Infrastruktur-Fix); sein
    // Harness-Commit steht im Receipt und in den Laufzeilen, der Marker bleibt der des Vollaufs.
    const tolerated = new Set<keyof typeof marker>(
      manifest.resume ? ["ingestedAt", "harnessGitSha"] : ["ingestedAt"],
    );
    const differing = (Object.keys(marker) as Array<keyof typeof marker>).filter(
      (key) => !tolerated.has(key) && existing[key] !== marker[key],
    );
    if (differing.length) {
      throw new Error(
        `Vorhandener Outbox-Marker widerspricht dem Result-Bundle (${differing.join(", ")}): ${markerPath}`,
      );
    }
    return bundleTarget;
  }
  // Ein Fortsetzungslauf ergänzt einen bereits eingespielten Vollauf; sein Marker bleibt der des
  // Vollaufs und wird nur gegengeprüft.
  if (manifest.resume) {
    throw new Error(
      `Fortsetzungsbundle ohne eingespielten Vollauf: Outbox-Marker fehlt: ${markerPath}`,
    );
  }
  writeJsonAtomic(markerPath, marker);
  return bundleTarget;
}

type ResumeManifest = NonNullable<ExperimentResultBundleManifest["resume"]>;

/**
 * Ein Fortsetzungslauf darf nur einspielen, was er auch ersetzen kann: der Quelllauf muss als
 * Receipt belegt sein und jedes wiederholte Paar muss im Store genau als ein noch nicht ersetzter,
 * nicht auswertbarer Lauf liegen. Sonst zeigt die Supersession später ins Leere.
 */
function assertResumeSourceReceipt(paths: ResultStorePaths, resume: ResumeManifest): void {
  const sourceReceipt = path.join(
    paths.receipts,
    "result-bundles",
    resume.sourceRunBundleContentSha256,
    `${resume.sourceResultManifestSha256.slice(0, 12)}.json`,
  );
  if (!fs.existsSync(sourceReceipt)) {
    throw new Error(
      `Quelllauf des Fortsetzungsbundles ist nicht eingespielt: ${sourceReceipt} fehlt ` +
        `(Experiment ${resume.sourceExperimentId})`,
    );
  }
  const existing = readJsonFile<Record<string, unknown>>(sourceReceipt);
  if (existing.resultManifestSha256 !== resume.sourceResultManifestSha256) {
    throw new Error(
      `Receipt des Quelllaufs widerspricht dem Fortsetzungsbundle: erwartet ` +
        `${resume.sourceResultManifestSha256}, gelesen ${String(existing.resultManifestSha256)} ` +
        `(${sourceReceipt})`,
    );
  }
}

function assertResumeTargets(
  sqlite: Database,
  manifest: ExperimentResultBundleManifest,
  resume: ResumeManifest,
): void {
  const zaehlen = sqlite.query(
    `SELECT COUNT(*) AS treffer
     FROM runs
     WHERE experiment_id = ?
       AND artifact_id = ?
       AND COALESCE(replicate, 1) = ?
       AND terminal_outcome = 'not-evaluable'
       AND superseded_by_run_id IS NULL`,
  );
  const fehler: string[] = [];
  for (const run of resume.runs) {
    const { treffer } = zaehlen.get(manifest.experimentId, run.taskId, run.replicate) as {
      treffer: number;
    };
    if (treffer !== 1) {
      fehler.push(`${run.taskId}#${run.replicate}: ${treffer} ersetzbare Zeilen`);
    }
  }
  if (fehler.length) {
    throw new Error(
      `Fortsetzungsbundle passt nicht zum Store (${manifest.experimentId}): erwartet genau eine ` +
        `nicht auswertbare, noch nicht ersetzte Zeile je Lauf — ${fehler.join("; ")}`,
    );
  }
}

export async function ingestResultBundle(options: {
  sqlite: Database;
  paths: ResultStorePaths;
  repoRoot: string;
  bundleRoot: string;
  /** Lokal eingereichte `experiment.json`; ihr Hash muss `experimentConfigSha256` entsprechen. */
  expectConfigPath?: string;
}): Promise<ResultBundleIngestion> {
  const bundleRoot = path.resolve(options.bundleRoot);
  const checked = validateResultBundle(bundleRoot);
  const manifest = checked.manifest;
  if (options.expectConfigPath) assertExpectedConfig(manifest, options.expectConfigPath);
  const receiptPath = path.join(
    options.paths.receipts,
    "result-bundles",
    receiptKey(manifest, checked.manifestSha256),
  );
  // Beim erneuten Einspielen desselben Fortsetzungsbundles sind seine Läufe bereits ersetzt;
  // die Vorprüfung gilt deshalb nur für die erste Ingestion.
  if (manifest.resume && !fs.existsSync(receiptPath)) {
    assertResumeSourceReceipt(options.paths, manifest.resume);
    assertResumeTargets(options.sqlite, manifest, manifest.resume);
  }
  const ingestedAt = new Date().toISOString();
  const provenance = isV3(manifest) ? readBundleProvenance(bundleRoot, manifest) : null;
  const experimentOutboxPath = isV3(manifest)
    ? materializeExperimentOutbox(
        options.paths,
        bundleRoot,
        manifest,
        checked.manifestSha256,
        ingestedAt,
      )
    : null;
  const importSummary = await importLegacyData({
    sqlite: options.sqlite,
    paths: options.paths,
    repoRoot: options.repoRoot,
    roots: [
      {
        origin: "result-bundle",
        root: bundleRoot,
        logicalPrefix: artifactPrefix(manifest, checked.manifestSha256),
        mode: "tree",
        ...(provenance ? { provenance } : {}),
      },
    ],
    mode: "live-run",
  });
  const supersession = applyRunSupersession(options.sqlite, {
    experimentId: manifest.experimentId,
  });
  const classification = categorizeStoredRuns(options.sqlite, {
    experimentId: manifest.experimentId,
    artifactRoot: options.paths.artifacts,
  });
  const receipt = {
    schemaVersion: RESULT_BUNDLE_RECEIPT_SCHEMA,
    experimentId: manifest.experimentId,
    runBundleContentSha256: manifest.runBundleContentSha256,
    resultManifestSha256: checked.manifestSha256,
    bundleSchemaVersion: manifest.schemaVersion,
    datasetId: manifest.datasetId ?? null,
    datasetBundleSha256: manifest.datasetBundleSha256 ?? null,
    experimentConfigSha256: manifest.experimentConfigSha256 ?? null,
    promptSha256: manifest.promptSha256 ?? null,
    bundlePlanSha256: manifest.bundlePlanSha256 ?? null,
    imageDigest: manifest.imageDigest ?? null,
    experimentOutboxPath,
    ingestedAt,
    database: options.paths.database,
    resume: manifest.resume
      ? {
          sourceExperimentId: manifest.resume.sourceExperimentId,
          sourceResultManifestSha256: manifest.resume.sourceResultManifestSha256,
          sourceRunBundleContentSha256: manifest.resume.sourceRunBundleContentSha256,
          selectionSha256: manifest.resume.selectionSha256,
          runs: manifest.resume.runs.length,
        }
      : null,
    executionOverride: manifest.executionOverride ?? null,
    supersession,
    importSummary,
    classification,
  };
  let receiptReused = false;
  if (fs.existsSync(receiptPath)) {
    const existing = readJsonFile<Record<string, unknown>>(receiptPath);
    if (
      existing.schemaVersion !== RESULT_BUNDLE_RECEIPT_SCHEMA ||
      existing.experimentId !== manifest.experimentId ||
      existing.runBundleContentSha256 !== manifest.runBundleContentSha256 ||
      existing.resultManifestSha256 !== checked.manifestSha256
    ) {
      throw new Error(`Vorhandenes Result-Bundle-Receipt widerspricht dem Bundle: ${receiptPath}`);
    }
    receiptReused = true;
  } else {
    writeJsonAtomic(receiptPath, receipt);
  }
  return {
    experimentId: manifest.experimentId,
    resultManifestSha256: checked.manifestSha256,
    receiptPath,
    receiptReused,
    experimentOutboxPath,
    provenance,
    importSummary,
    supersession,
    classification,
  };
}
