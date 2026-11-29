import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  datasetBundleSha256,
  verifyDatasetBundle,
  type DatasetBundleManifest,
} from "../../../experiment-core/src/dataset-bundle.js";
import { inventoryFiles } from "../../../experiment-core/src/bundle-contract.js";
import { hashFile, readJsonFile, writeJsonAtomic } from "../../../experiment-core/src/fs.js";
import {
  OVERLAY_MANIFEST_FILE,
  TEST_SYNTHESIS_OVERLAY_SCHEMA,
  addCorpusTestFile,
  buildOverlayManifest,
  indexCorpusSymbols,
  insertTestFile,
  reserveWorkspaceTarget,
  loadBundleVersionCorpora,
  resealDatasetBundle,
  symbolKey,
  workspaceTarget,
  writeCorpusPatch,
  writeOverlayManifest,
  type OverlayEntry,
  type VersionCorpusDocument,
} from "./overlay.js";
import { uniqueCandidateTestPath } from "./placement.js";

const REPO = "rancher/dashboard";
const SLUG = "rancher__dashboard";
const SYMBOL_ID = "S2:shell/components/AsyncButton.vue#AsyncButton";
const CORPUS_DATASET = "vue-2-to-3-active-v2";
const CORPUS_PATH = `corpus/version-corpus/${CORPUS_DATASET}.json`;
const ORIGINAL_TEST = "shell/components/__tests__/AsyncButton.test.ts";
const SIBLING_ID = "S2:shell/components/AsyncButton.vue#AsyncButtonLabel";
const SYNTH_PATH = "shell/components/__tests__/AsyncButton.synth.test.ts";

/** Auszug eines Versionskorpus (`version-corpus-v4`), wie er im Bundle unter corpus/ liegt. */
function corpusDocument(): VersionCorpusDocument & Record<string, unknown> {
  return {
    schemaVersion: "version-corpus-v4",
    migration: { from: "vue@2", to: "vue@3" },
    aggregateSha256: "0".repeat(64),
    symbols: [
      {
        framework: "vue",
        repo: REPO,
        symbolId: SYMBOL_ID,
        stufe: "S2",
        afterFiles: ["shell/components/AsyncButton.vue"],
        testFiles: [ORIGINAL_TEST, "shell/components/__tests__/AsyncButton.zusatz.test.ts"],
        eligibility: { artifactPath: "x.json", artifactSha256: "a".repeat(64) },
      } as any,
      // Zweites Symbol derselben Quelldatei — teilt sich die Original-Testdatei und damit den
      // abgeleiteten Kandidatenpfad.
      {
        framework: "vue",
        repo: REPO,
        symbolId: SIBLING_ID,
        stufe: "S2",
        afterFiles: ["shell/components/AsyncButton.vue"],
        testFiles: [ORIGINAL_TEST],
        eligibility: { artifactPath: "y.json", artifactSha256: "b".repeat(64) },
      } as any,
    ],
  };
}

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "overlay-"));
}

/** Minimales, aber schemakonformes Bundle: manifest.json + corpus/ + workspaces/. */
function fixtureBundle(root: string): void {
  fs.mkdirSync(path.join(root, "corpus", "version-corpus"), { recursive: true });
  fs.mkdirSync(path.join(root, "workspaces", SLUG, "after", "shell/components/__tests__"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(root, "workspaces", SLUG, "before"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "workspaces", SLUG, "after", ORIGINAL_TEST),
    "it('original', () => {});\n",
  );
  fs.writeFileSync(path.join(root, "workspaces", SLUG, "before", ".keep"), "");
  writeJsonAtomic(path.join(root, CORPUS_PATH), corpusDocument());
  const files = inventoryFiles(root, new Set(["manifest.json"]));
  const manifest: DatasetBundleManifest = {
    schemaVersion: "dataset-bundle-v1",
    datasetId: "versionen-vue20-20260821-v1",
    strand: "version",
    createdAt: "2026-08-24T00:00:00.000Z",
    corpus: {
      corpusPath: "corpus/corpus.json",
      inventoryPath: "corpus/inventory.json",
      registryPath: "corpus/registry.json",
      corpusSha256: "0".repeat(64),
      inventorySha256: "0".repeat(64),
      registrySha256: "0".repeat(64),
      directions: ["vue@2->vue@3"],
      seed: "seed",
      taskCount: 2,
    },
    seals: [],
    versionCorpora: [
      {
        datasetId: CORPUS_DATASET,
        artifactPath: "version-migrations/vue-2-to-3/corpus.json",
        artifactSha256: "c".repeat(64),
        path: CORPUS_PATH,
      },
    ],
    workspaces: [
      {
        repo: REPO,
        slug: SLUG,
        beforeSha: "1".repeat(40),
        afterSha: "2".repeat(40),
        packageRoot: ".",
        afterPath: `workspaces/${SLUG}/after`,
        beforePath: `workspaces/${SLUG}/before`,
      },
    ],
    eligibility: [],
    dependencyInputs: { path: "dependency-inputs", evidenceSha256: "0".repeat(64) },
    files,
    datasetBundleSha256: datasetBundleSha256(files),
  };
  writeJsonAtomic(path.join(root, "manifest.json"), manifest);
}

test("insertTestFile fügt sortiert ein und weist Dubletten zurück", () => {
  assert.deepEqual(insertTestFile(["a/x.test.ts", "a/z.test.ts"], "a/y.test.ts"), [
    "a/x.test.ts",
    "a/y.test.ts",
    "a/z.test.ts",
  ]);
  // Unsortierte Originalreihenfolge bleibt erhalten, der Zugang landet hinten.
  assert.deepEqual(insertTestFile(["b.test.ts", "a.test.ts"], "c.test.ts"), [
    "b.test.ts",
    "a.test.ts",
    "c.test.ts",
  ]);
  assert.throws(() => insertTestFile(["a.test.ts"], "a.test.ts"), /bereits/);
});

test("Korpus-Patch ergänzt testFiles genau am Zielsymbol", () => {
  const root = temporaryDirectory();
  try {
    fixtureBundle(root);
    const bundle = verifyDatasetBundle(root);
    const corpora = loadBundleVersionCorpora(root, bundle);
    assert.equal(corpora.length, 1);
    assert.equal(corpora[0].originalArtifactSha256, "c".repeat(64));
    assert.equal(corpora[0].sha256Before, hashFile(path.join(root, CORPUS_PATH)));

    const index = indexCorpusSymbols(corpora);
    const reference = index.get(symbolKey(REPO, SYMBOL_ID));
    assert.ok(reference);
    addCorpusTestFile(reference, SYNTH_PATH);
    const patch = writeCorpusPatch(reference.corpus, [
      { repo: REPO, symbolId: SYMBOL_ID, testFile: SYNTH_PATH },
    ]);

    const written = readJsonFile<VersionCorpusDocument>(path.join(root, CORPUS_PATH));
    assert.deepEqual(written.symbols![0].testFiles, [
      SYNTH_PATH,
      ORIGINAL_TEST,
      "shell/components/__tests__/AsyncButton.zusatz.test.ts",
    ]);
    assert.deepEqual(written.symbols![1].testFiles, [ORIGINAL_TEST]);
    assert.equal(patch.originalArtifactSha256, "c".repeat(64));
    assert.notEqual(patch.sha256After, patch.sha256Before);
    assert.equal(patch.sha256After, hashFile(path.join(root, CORPUS_PATH)));
    // Das Bundle-Manifest behält die Provenienz auf das Originalartefakt.
    assert.equal(
      readJsonFile<DatasetBundleManifest>(path.join(root, "manifest.json")).versionCorpora[0]
        .artifactSha256,
      "c".repeat(64),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("workspaceTarget legt die Datei im After-Baum des Repositories ab", () => {
  const root = temporaryDirectory();
  try {
    fixtureBundle(root);
    const bundle = verifyDatasetBundle(root);
    const target = workspaceTarget(root, bundle, REPO, SYNTH_PATH);
    assert.equal(target.bundlePath, `workspaces/${SLUG}/after/${SYNTH_PATH}`);
    assert.equal(target.absolutePath, path.join(root, target.bundlePath));
    assert.throws(() => workspaceTarget(root, bundle, "fremd/repo", SYNTH_PATH), /ohne Workspace/);
    assert.throws(() => workspaceTarget(root, bundle, REPO, "../../etc/passwd"), /Kandidatendatei/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resealDatasetBundle zieht Inventar und Bundle-Hash nach dem Overlay nach", () => {
  const root = temporaryDirectory();
  try {
    fixtureBundle(root);
    const before = verifyDatasetBundle(root);
    const code = "it('synthetisch', () => {});\n";
    const target = workspaceTarget(root, before, REPO, SYNTH_PATH);
    fs.writeFileSync(target.absolutePath, code);
    assert.throws(() => verifyDatasetBundle(root), /Unerwartete Datei/);

    const corpora = loadBundleVersionCorpora(root, before);
    addCorpusTestFile(indexCorpusSymbols(corpora).get(symbolKey(REPO, SYMBOL_ID))!, SYNTH_PATH);
    writeCorpusPatch(corpora[0], [{ repo: REPO, symbolId: SYMBOL_ID, testFile: SYNTH_PATH }]);

    const resealed = resealDatasetBundle(root);
    assert.notEqual(resealed.datasetBundleSha256, before.datasetBundleSha256);
    assert.doesNotThrow(() => verifyDatasetBundle(root));
    assert.ok(resealed.files.some((file) => file.path === target.bundlePath));
    assert.equal(
      resealed.files.find((file) => file.path === CORPUS_PATH)?.sha256,
      hashFile(path.join(root, CORPUS_PATH)),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function entry(status: OverlayEntry["status"], addedTests: number | null): OverlayEntry {
  return {
    repo: REPO,
    symbolId: SYMBOL_ID,
    status,
    reason: null,
    addedFile: status === "augmented" ? SYNTH_PATH : null,
    bundlePath: status === "augmented" ? `workspaces/${SLUG}/after/${SYNTH_PATH}` : null,
    addedTests,
    t2Demand: 4,
    candidateSha256: status === "augmented" ? "e".repeat(64) : null,
    corpusDatasetId: status === "augmented" ? CORPUS_DATASET : null,
    trim: null,
    verification: null,
    generator: {
      provider: "opencode-go",
      model: "deepseek-v4-flash",
      responseModel: null,
      promptVersion: "test-synthesis-v1",
      promptSha256: "f".repeat(64),
      samplingSeed: 20260824,
      temperature: 0.6,
      generatedAt: "2026-08-24T00:00:00.000Z",
    },
  };
}

test("Overlay-Manifest trägt Schema, Zählwerte, Korpus-Provenienz und Generator", () => {
  const root = temporaryDirectory();
  try {
    const overlay = buildOverlayManifest({
      datasetId: "versionen-vue20-20260821-v1",
      synthesisRoot: "/outbox/test-synthesis/versionen-vue20-20260821-v1",
      baseDatasetBundleSha256: "9".repeat(64),
      appliedAt: "2026-08-24T12:00:00.000Z",
      dryRun: false,
      corpora: [
        {
          datasetId: CORPUS_DATASET,
          path: CORPUS_PATH,
          originalArtifactPath: "version-migrations/vue-2-to-3/corpus.json",
          originalArtifactSha256: "c".repeat(64),
          sha256Before: "1".repeat(64),
          sha256After: "2".repeat(64),
          addedTestFiles: [{ repo: REPO, symbolId: SYMBOL_ID, testFile: SYNTH_PATH }],
        },
      ],
      entries: [
        entry("augmented", 4),
        entry("unaugmented", null),
        entry("cut-verification-failed", null),
      ],
    });
    assert.equal(overlay.schemaVersion, TEST_SYNTHESIS_OVERLAY_SCHEMA);
    assert.equal(overlay.variant, "T2");
    assert.deepEqual(overlay.counts, {
      symbols: 3,
      augmented: 1,
      unaugmented: 1,
      "cut-verification-failed": 1,
      addedTests: 4,
    });
    assert.equal(overlay.corpora[0].originalArtifactSha256, "c".repeat(64));
    assert.deepEqual(overlay.corpora[0].addedTestFiles, [
      { repo: REPO, symbolId: SYMBOL_ID, testFile: SYNTH_PATH },
    ]);
    assert.equal(overlay.entries[0].generator?.model, "deepseek-v4-flash");

    const file = writeOverlayManifest(root, overlay);
    assert.equal(path.basename(file), OVERLAY_MANIFEST_FILE);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), overlay);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("zwei Symbole derselben Quelldatei erhalten getrennte Kandidatendateien", () => {
  const root = temporaryDirectory();
  try {
    fixtureBundle(root);
    const bundle = verifyDatasetBundle(root);
    const corpora = loadBundleVersionCorpora(root, bundle);
    const index = indexCorpusSymbols(corpora);
    const taken = new Set<string>();
    const added: Array<{ repo: string; symbolId: string; testFile: string }> = [];

    for (const [symbolId, code] of [
      [SYMBOL_ID, "it('erstes Symbol', () => {});\n"],
      [SIBLING_ID, "it('zweites Symbol', () => {});\n"],
    ] as const) {
      const target = reserveWorkspaceTarget({
        bundleRoot: root,
        manifest: bundle,
        repo: REPO,
        symbolId,
        executionPath: SYNTH_PATH,
        taken,
      });
      taken.add(target.bundlePath);
      fs.writeFileSync(target.absolutePath, code);
      addCorpusTestFile(index.get(symbolKey(REPO, symbolId))!, target.candidatePath);
      added.push({ repo: REPO, symbolId, testFile: target.candidatePath });
    }

    // Erstes Symbol behält den abgeleiteten Namen, das zweite weicht auf den Fingerabdruck aus.
    assert.equal(added[0].testFile, SYNTH_PATH);
    assert.equal(added[1].testFile, uniqueCandidateTestPath(SYNTH_PATH, SIBLING_ID));
    assert.notEqual(added[0].testFile, added[1].testFile);
    assert.match(added[1].testFile, /\.synth-[0-9a-f]{12}\.test\.ts$/);

    writeCorpusPatch(corpora[0], added);
    const written = readJsonFile<VersionCorpusDocument>(path.join(root, CORPUS_PATH));
    assert.deepEqual(written.symbols![0].testFiles, [
      SYNTH_PATH,
      ORIGINAL_TEST,
      "shell/components/__tests__/AsyncButton.zusatz.test.ts",
    ]);
    assert.deepEqual(written.symbols![1].testFiles, [added[1].testFile, ORIGINAL_TEST]);

    const after = path.join(root, "workspaces", SLUG, "after");
    assert.equal(
      fs.readFileSync(path.join(after, SYNTH_PATH), "utf8"),
      "it('erstes Symbol', () => {});\n",
    );
    assert.equal(
      fs.readFileSync(path.join(after, added[1].testFile), "utf8"),
      "it('zweites Symbol', () => {});\n",
    );
    assert.doesNotThrow(() => resealDatasetBundle(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reserveWorkspaceTarget weicht auch einer bereits im Bundle liegenden Datei aus", () => {
  const root = temporaryDirectory();
  try {
    fixtureBundle(root);
    const bundle = verifyDatasetBundle(root);
    fs.writeFileSync(path.join(root, "workspaces", SLUG, "after", SYNTH_PATH), "");
    const target = reserveWorkspaceTarget({
      bundleRoot: root,
      manifest: bundle,
      repo: REPO,
      symbolId: SYMBOL_ID,
      executionPath: SYNTH_PATH,
      taken: new Set(),
    });
    assert.equal(target.candidatePath, uniqueCandidateTestPath(SYNTH_PATH, SYMBOL_ID));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
