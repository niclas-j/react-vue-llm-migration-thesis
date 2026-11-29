/**
 * Testsynthese Stufe 3: Dataset-Bundle-Overlay (decisions/testsynthese-20er.md, Parameter 4).
 *
 * Spielt die überlebenden Kandidatendateien (`status == "passed"`) in ein frisch gebautes
 * Datensatz-Bundle ein, damit sie im h200-Experiment-Container mitlaufen. Erzeugt wird die
 * Variante T2 = Original-Suite + min(⌈1,0·N⌉, 15) synthetische Tests; T1 folgt später.
 *
 * Das Bundle wird IN PLACE verändert und trägt danach ein anderes `datasetBundleSha256` — es ist
 * damit ein eigener eingefrorener Datensatz mit eigenem Image-Tag.
 *
 * Usage:
 *   npm run test-synthesis-overlay -- --bundle=<bundleVerzeichnis>
 *                                     --synthesis=<outbox>/<datasetId> [--dry-run]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { verifyDatasetBundle } from "../../../experiment-core/src/dataset-bundle.js";
import { readJsonFile, sha256Bytes } from "../../../experiment-core/src/fs.js";
import { flag, hasFlag, loadConfig, num } from "../config.js";
import {
  TEST_TIMEOUT_MS_DEFAULT,
  detectTestPlan,
  materializeTree,
  resolveWithin,
  runScoped,
  writeInto,
} from "../run.js";
import { loadDatasetTasks, type DatasetTask } from "./dataset.js";
import { TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA, type CandidateManifest } from "./manifest.js";
import {
  OVERLAY_MANIFEST_FILE,
  addCorpusTestFile,
  buildOverlayManifest,
  indexCorpusSymbols,
  loadBundleVersionCorpora,
  resealDatasetBundle,
  reserveWorkspaceTarget,
  symbolKey,
  writeCorpusPatch,
  writeOverlayManifest,
  type BundleVersionCorpus,
  type OverlayCorpusPatch,
  type OverlayEntry,
  type OverlayVerification,
} from "./overlay.js";
import { countTestCases, trimToTestBudget, type TrimResult } from "./prune.js";
import { prepareSymbolWorkspace } from "./workspace.js";

const USAGE =
  "Usage: npm run test-synthesis-overlay -- --bundle=<bundleVerzeichnis> " +
  "--synthesis=<outbox>/<datasetId> [--dry-run]";

const LOG = "[overlay]";

function log(message: string): void {
  console.error(`${LOG} ${message}`);
}

interface SynthesisEntry {
  directory: string;
  manifest: CandidateManifest;
}

/** Alle Kandidaten-Manifeste eines Synthese-Verzeichnisses, nach Symbol indiziert. */
function readSynthesisManifests(synthesisRoot: string): Map<string, SynthesisEntry> {
  if (!fs.existsSync(synthesisRoot)) {
    throw new Error(`Synthese-Verzeichnis fehlt: ${synthesisRoot}`);
  }
  const index = new Map<string, SynthesisEntry>();
  for (const entry of fs.readdirSync(synthesisRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(synthesisRoot, entry.name);
    const file = path.join(directory, "manifest.json");
    if (!fs.existsSync(file)) continue;
    const manifest = readJsonFile<CandidateManifest>(file);
    if (manifest.schemaVersion !== TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA) {
      throw new Error(`Unerwartetes Kandidatenschema in ${file}: ${manifest.schemaVersion}`);
    }
    const key = symbolKey(manifest.repo, manifest.symbolId);
    if (index.has(key)) throw new Error(`Zwei Kandidaten-Manifeste für ${key}`);
    index.set(key, { directory, manifest });
  }
  return index;
}

function unaugmented(task: DatasetTask, reason: string): OverlayEntry {
  return {
    repo: task.symbol.repo,
    symbolId: task.symbol.symbolId,
    status: "unaugmented",
    reason,
    addedFile: null,
    bundlePath: null,
    addedTests: null,
    t2Demand: null,
    candidateSha256: null,
    corpusDatasetId: null,
    trim: null,
    verification: null,
    generator: null,
  };
}

/**
 * Führt den Zuschnitt einmal auf dem Gold-Stand aus. Der Kandidat war vor dem Zuschnitt fünfmal
 * grün; entfernte Tests können jedoch geteilten Setup-Code getragen haben.
 */
function verifyCut(options: {
  task: DatasetTask;
  workRoot: string;
  timeoutMs: number;
  candidatePath: string;
  code: string;
}): OverlayVerification {
  const context = prepareSymbolWorkspace(options.task, options.workRoot);
  const plan = detectTestPlan(
    resolveWithin(context.afterDir, context.packageRoot, "Test-Paketroot"),
    context.document.runner as any,
  );
  if (plan.runner === "unknown") {
    throw new Error(`Kein strukturierter Test-Runner für ${options.task.symbol.repo} ermittelbar`);
  }
  const treeDir = path.join(
    context.workdir,
    "test-synthesis-overlay",
    sha256Bytes(options.candidatePath).slice(0, 12),
    "tree",
  );
  fs.rmSync(path.dirname(treeDir), { recursive: true, force: true });
  try {
    materializeTree(context.afterDir, treeDir);
    if (!writeInto(treeDir, options.candidatePath, options.code)) {
      throw new Error(`Unsicherer Zielpfad der Kandidatendatei: ${options.candidatePath}`);
    }
    const run = runScoped(
      treeDir,
      plan,
      [options.candidatePath],
      options.timeoutMs,
      context.packageRoot,
    );
    return {
      numTests: run.numTests,
      numPassed: run.numPassed,
      numFailed: run.numFailed,
      execError: run.execError,
      execErrorKind: run.execErrorKind ?? null,
    };
  } finally {
    fs.rmSync(path.dirname(treeDir), { recursive: true, force: true });
  }
}

function verificationGreen(verification: OverlayVerification): boolean {
  return !verification.execError && verification.numFailed === 0 && verification.numTests > 0;
}

interface PreparedCandidate {
  code: string;
  tests: number;
  trim: TrimResult | null;
  verification: OverlayVerification | null;
  failure: string | null;
}

function prepareCandidate(options: {
  code: string;
  task: DatasetTask;
  workRoot: string;
  timeoutMs: number;
  candidatePath: string;
  t2Demand: number;
}): PreparedCandidate {
  const present = countTestCases(options.code);
  if (present <= options.t2Demand) {
    return { code: options.code, tests: present, trim: null, verification: null, failure: null };
  }
  const trim = trimToTestBudget(options.code, options.t2Demand);
  let verification: OverlayVerification;
  try {
    verification = verifyCut({
      task: options.task,
      workRoot: options.workRoot,
      timeoutMs: options.timeoutMs,
      candidatePath: options.candidatePath,
      code: trim.code,
    });
  } catch (error) {
    return {
      code: trim.code,
      tests: trim.after,
      trim,
      verification: null,
      failure: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    code: trim.code,
    tests: trim.after,
    trim,
    verification,
    failure: verificationGreen(verification)
      ? null
      : `Verifikationslauf nach Zuschnitt nicht grün (${
          verification.execError
            ? (verification.execErrorKind ?? "Ausführungsfehler")
            : `${verification.numFailed} rot / ${verification.numTests} Tests`
        })`,
  };
}

async function main(): Promise<void> {
  const bundleFlag = flag("bundle");
  const synthesisFlag = flag("synthesis");
  if (hasFlag("help") || hasFlag("h") || !bundleFlag || !synthesisFlag) {
    console.log(USAGE);
    if (!hasFlag("help") && !hasFlag("h")) process.exitCode = 1;
    return;
  }
  const dryRun = hasFlag("dry-run");
  const bundleRoot = path.resolve(bundleFlag);
  const synthesisRoot = path.resolve(synthesisFlag);
  const cfg = loadConfig({ workRoot: flag("work") });
  const timeoutMs = num("test-timeout") ?? TEST_TIMEOUT_MS_DEFAULT;

  const bundle = verifyDatasetBundle(bundleRoot);
  log(`Bundle ${bundle.datasetId} · ${bundle.datasetBundleSha256} · ${bundleRoot}`);
  if (dryRun) {
    log("Dry-Run: es wird nichts geschrieben.");
  } else {
    log(
      "ACHTUNG: das Bundle wird IN PLACE verändert und trägt danach ein anderes " +
        "datasetBundleSha256 — Datensatz-Image und Pläne müssen neu gebaut werden.",
    );
  }

  const corpora = loadBundleVersionCorpora(bundleRoot, bundle);
  const corpusIndex = indexCorpusSymbols(corpora);
  const synthesis = readSynthesisManifests(synthesisRoot);
  for (const { manifest } of synthesis.values()) {
    if (manifest.dataset !== bundle.datasetId) {
      throw new Error(
        `Synthese-Manifest gehört zu ${manifest.dataset}, das Bundle zu ${bundle.datasetId}`,
      );
    }
  }

  // Zuordnungsfehler dürfen nicht still durchrutschen: jedes Datensatzsymbol braucht seine
  // Korpuszeile im Bundle, jedes passed-Symbol zusätzlich einen Workspace.
  const tasks = loadDatasetTasks(bundle.datasetId);
  for (const task of tasks) {
    if (!corpusIndex.has(symbolKey(task.symbol.repo, task.symbol.symbolId))) {
      throw new Error(
        `Kein Versionskorpus-Eintrag im Bundle für ${task.symbol.repo} :: ${task.symbol.symbolId} — ` +
          `Bundle und Datensatz passen nicht zusammen`,
      );
    }
  }

  const entries: OverlayEntry[] = [];
  const written: Array<{ file: string; content: string }> = [];
  // Die Dateien entstehen erst nach der Schleife; ohne diese Reservierung würde ein zweites Symbol
  // derselben Quelldatei die Datei des ersten überschreiben.
  const taken = new Set<string>();
  const additions = new Map<BundleVersionCorpus, OverlayCorpusPatch["addedTestFiles"]>();
  for (const task of tasks) {
    const key = symbolKey(task.symbol.repo, task.symbol.symbolId);
    const found = synthesis.get(key);
    if (!found) {
      entries.push(unaugmented(task, "kein Synthese-Manifest vorhanden"));
      continue;
    }
    const { manifest } = found;
    if (manifest.status !== "passed" || !manifest.candidate) {
      entries.push(
        unaugmented(
          task,
          `Synthese-Status ${manifest.status}${manifest.reason ? `: ${manifest.reason}` : ""}`,
        ),
      );
      continue;
    }
    const artifact = path.join(found.directory, manifest.candidate.artifact);
    if (!fs.existsSync(artifact)) throw new Error(`Kandidatendatei fehlt: ${artifact}`);
    const target = reserveWorkspaceTarget({
      bundleRoot,
      manifest: bundle,
      repo: task.symbol.repo,
      symbolId: task.symbol.symbolId,
      executionPath: manifest.candidate.executionPath,
      taken,
    });
    const candidatePath = target.candidatePath;
    if (candidatePath !== manifest.candidate.executionPath) {
      log(
        `${key}: Zielpfad ${manifest.candidate.executionPath} belegt — ` +
          `weiche auf ${candidatePath} aus`,
      );
    }
    const prepared = prepareCandidate({
      code: fs.readFileSync(artifact, "utf8"),
      task,
      workRoot: cfg.workRoot,
      timeoutMs,
      candidatePath,
      t2Demand: manifest.candidate.t2Demand,
    });
    if (prepared.failure) {
      entries.push({
        repo: task.symbol.repo,
        symbolId: task.symbol.symbolId,
        status: "cut-verification-failed",
        reason: prepared.failure,
        addedFile: null,
        bundlePath: null,
        addedTests: null,
        t2Demand: manifest.candidate.t2Demand,
        candidateSha256: null,
        corpusDatasetId: null,
        trim: prepared.trim,
        verification: prepared.verification,
        generator: manifest.generator,
      });
      log(`${key}: cut-verification-failed (${prepared.failure})`);
      continue;
    }

    taken.add(target.bundlePath);
    const reference = corpusIndex.get(key)!;
    addCorpusTestFile(reference, candidatePath);
    written.push({ file: target.absolutePath, content: prepared.code });
    const added = additions.get(reference.corpus) ?? [];
    added.push({
      repo: task.symbol.repo,
      symbolId: task.symbol.symbolId,
      testFile: candidatePath,
    });
    additions.set(reference.corpus, added);
    entries.push({
      repo: task.symbol.repo,
      symbolId: task.symbol.symbolId,
      status: "augmented",
      reason: null,
      addedFile: candidatePath,
      bundlePath: target.bundlePath,
      addedTests: prepared.tests,
      t2Demand: manifest.candidate.t2Demand,
      candidateSha256: sha256Bytes(prepared.code),
      corpusDatasetId: reference.corpus.datasetId,
      trim: prepared.trim,
      verification: prepared.verification,
      generator: manifest.generator,
    });
    log(
      `${key}: augmented (+${prepared.tests} Tests, T2=${manifest.candidate.t2Demand}` +
        `${prepared.trim ? `, zugeschnitten von ${prepared.trim.before}` : ""}) ${candidatePath}`,
    );
  }

  const summarize = (counts: {
    augmented: number;
    unaugmented: number;
    "cut-verification-failed": number;
    addedTests: number;
  }): string =>
    `augmented=${counts.augmented} unaugmented=${counts.unaugmented} ` +
    `cut-verification-failed=${counts["cut-verification-failed"]} ` +
    `zusätzliche Tests=${counts.addedTests}`;

  if (dryRun) {
    const overlay = buildOverlayManifest({
      datasetId: bundle.datasetId,
      synthesisRoot,
      baseDatasetBundleSha256: bundle.datasetBundleSha256,
      appliedAt: new Date().toISOString(),
      dryRun,
      corpora: [...additions].map(([corpus, addedTestFiles]) => ({
        datasetId: corpus.datasetId,
        path: corpus.path,
        originalArtifactPath: corpus.originalArtifactPath,
        originalArtifactSha256: corpus.originalArtifactSha256,
        sha256Before: corpus.sha256Before,
        sha256After: null,
        addedTestFiles,
      })),
      entries,
    });
    log(`Dry-Run: ${summarize(overlay.counts)}`);
    console.log(JSON.stringify(overlay, null, 2));
    return;
  }

  for (const file of written) {
    fs.mkdirSync(path.dirname(file.file), { recursive: true });
    fs.writeFileSync(file.file, file.content);
  }
  const patches = [...additions].map(([corpus, addedTestFiles]) =>
    writeCorpusPatch(corpus, addedTestFiles),
  );
  const overlay = buildOverlayManifest({
    datasetId: bundle.datasetId,
    synthesisRoot,
    baseDatasetBundleSha256: bundle.datasetBundleSha256,
    appliedAt: new Date().toISOString(),
    dryRun,
    corpora: patches,
    entries,
  });
  writeOverlayManifest(bundleRoot, overlay);
  const resealed = resealDatasetBundle(bundleRoot);
  log(summarize(overlay.counts));
  for (const patch of patches) {
    log(`Korpus ${patch.path}: ${patch.sha256Before} -> ${patch.sha256After}`);
  }
  log(`Overlay-Manifest: ${path.join(bundleRoot, OVERLAY_MANIFEST_FILE)}`);
  log(
    `datasetBundleSha256: ${bundle.datasetBundleSha256} -> ${resealed.datasetBundleSha256} ` +
      `(Datensatz-Image neu bauen)`,
  );
}

main().catch((error) => {
  console.error(`${LOG} ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
