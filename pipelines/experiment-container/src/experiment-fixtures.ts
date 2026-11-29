import * as fs from "node:fs";
import * as path from "node:path";
import {
  inventoryFiles,
  parseMigrationCorpus,
  sha256,
  stableJsonSha256,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import {
  DATASET_BUNDLE_SCHEMA,
  datasetBundleSha256,
  type DatasetBundleManifest,
} from "../../experiment-core/src/dataset-bundle.js";

/**
 * Fixtures für die Containerpfade: ein Datensatz-Bundle und eine `experiment.json` rein aus
 * Dateien — ohne git, npm und ohne `ma dataset bundle`. Geteilt von Plan- und Runner-Tests.
 */
export const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
export const catalogPath = path.join(repoRoot, "pipelines", "config", "model-parameters.json");
export const promptSource = path.join(
  repoRoot,
  "pipelines",
  "experiment-configs",
  "_archiv",
  "version-migration-baseline-v1",
  "prompt.json",
);

function write(root: string, relative: string, content: string): string {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

export const AFTER_SHA = "a".repeat(40);
export const BEFORE_SHA = "b".repeat(40);
export const RAW_SYMBOL_ID = "S1:src/useCounter.ts#useCounter";
export const DATASET_ID = "fixture-bundle-version";
export const SOURCE_DATASET_ID = "fixture-vue-2-to-3";

export function datasetBundle(
  root: string,
  options: { typescript?: boolean } = {},
): DatasetBundleManifest {
  const eligibilityText = `${JSON.stringify({
    schemaVersion: "version-symbol-eligibility-v2",
    task: { framework: "vue", repo: "acme/counter", symbolId: RAW_SYMBOL_ID },
    status: "eligible",
    eligibility: { eligible: true, reason: "baseline-failed" },
    input: {
      fingerprintSha256: "c".repeat(64),
      testPlan: { runner: "vitest", directScoped: true },
      timeoutMs: 60_000,
    },
    goldCanary: { pass: true, execError: false },
    baseline: { pass: false, execError: false, numFailed: 1 },
  })}\n`;
  const eligibilitySha256 = sha256(eligibilityText);
  write(root, `eligibility/${eligibilitySha256}.json`, eligibilityText);

  write(
    root,
    "workspaces/acme__counter/before/package.json",
    '{"name":"counter","dependencies":{"vue":"2.7.16"}}\n',
  );
  write(
    root,
    "workspaces/acme__counter/before/src/useCounter.ts",
    "export const useCounter = () => 1;\n",
  );
  write(
    root,
    "workspaces/acme__counter/after/package.json",
    options.typescript
      ? '{"name":"counter","dependencies":{"vue":"3.5.0"},"devDependencies":{"typescript":"5.4.5"}}\n'
      : '{"name":"counter","dependencies":{"vue":"3.5.0"}}\n',
  );
  if (options.typescript) {
    write(root, "workspaces/acme__counter/after/tsconfig.json", '{"compilerOptions":{}}\n');
  }
  write(
    root,
    "workspaces/acme__counter/after/package-lock.json",
    '{"name":"counter","lockfileVersion":3,"packages":{}}\n',
  );
  write(
    root,
    "workspaces/acme__counter/after/src/useCounter.ts",
    "export const useCounter = () => 2;\n",
  );
  write(
    root,
    "workspaces/acme__counter/after/src/useCounter.test.ts",
    'import { expect, test } from "vitest";\ntest("counter", () => expect(true).toBe(true));\n',
  );
  write(
    root,
    "workspaces/acme__counter/after/.vh-installed",
    `${JSON.stringify({ node: "node@20 (npx)", policyVersion: "version-validation-policy-v15", packageManagerRoot: "" })}\n`,
  );

  const versionCorpusPath = write(
    root,
    `corpus/version-corpus/${SOURCE_DATASET_ID}.json`,
    `${JSON.stringify({
      schemaVersion: "version-corpus-v4",
      symbols: [
        {
          framework: "vue",
          repo: "acme/counter",
          symbolId: RAW_SYMBOL_ID,
          stufe: "S1",
          before: { sha: BEFORE_SHA, version: "2.7.16" },
          after: { sha: AFTER_SHA, version: "3.5.0" },
          beforeFiles: ["src/useCounter.ts"],
          afterFiles: ["src/useCounter.ts"],
          filePairs: [{ before: "src/useCounter.ts", after: "src/useCounter.ts" }],
          testFiles: ["src/useCounter.test.ts"],
          eligibility: {
            status: "eligible",
            artifactPath: "artifacts/eligibility/acme__counter.json",
            artifactSha256: eligibilitySha256,
            inputFingerprintSha256: "c".repeat(64),
            qualifiedAt: "2026-07-29T12:00:00.000Z",
          },
        },
      ],
    })}\n`,
  );

  const registrySha256 = "d".repeat(64);
  const inventorySha256 = "e".repeat(64);
  writeJsonAtomic(path.join(root, "corpus", "registry.json"), {
    schemaVersion: "migration-dataset-registry-v1",
    createdAt: "2026-08-21T09:00:00.000Z",
    datasets: [],
  });
  const inventory = {
    schemaVersion: "migration-symbol-inventory-v1",
    createdAt: "2026-08-21T09:30:00.000Z",
    registrySha256,
    symbols: [
      {
        symbolId: "sym-1",
        direction: "vue@2->vue@3",
        datasetId: SOURCE_DATASET_ID,
        datasetRole: "active",
        identity: {
          repository: "acme/counter",
          path: "src/useCounter.ts",
          symbol: "useCounter",
          stage: "S1",
        },
        provenance: {
          adapter: "version-corpus-v4",
          artifactPath: "version-migrations/vue-2-to-3/corpus.json",
          artifactSha256: null,
        },
        qualification: "eligible",
        readiness: "unprepared",
        experiment: "unplanned",
        sizeGate: { status: "safe", measured: 12, limit: 400 },
        sealId: null,
      },
    ],
  };
  writeJsonAtomic(path.join(root, "corpus", "inventory.json"), inventory);
  const corpus = {
    schemaVersion: "migration-corpus-v1",
    corpusId: DATASET_ID,
    createdAt: "2026-08-21T09:45:00.000Z",
    seed: DATASET_ID,
    registrySha256,
    inventorySha256,
    directions: ["vue@2->vue@3"],
    requirements: { qualification: "eligible", frameworkReadiness: "sealed", sizeGate: "safe" },
    sampling: {
      repositorySelection: "highest-yield",
      repositoriesPerDirection: 1,
      maxSelectedPerRepository: 1,
    },
    selected: [
      {
        symbolId: "sym-1",
        direction: "vue@2->vue@3",
        datasetId: SOURCE_DATASET_ID,
        evidenceSha256: "f".repeat(64),
        sealId: null,
      },
    ],
    reserve: [],
  };
  writeJsonAtomic(path.join(root, "corpus", "corpus.json"), corpus);
  const corpusSha256 = stableJsonSha256(parseMigrationCorpus(corpus));

  const files = inventoryFiles(root, new Set(["manifest.json"]));
  const manifest: DatasetBundleManifest = {
    schemaVersion: DATASET_BUNDLE_SCHEMA,
    datasetId: DATASET_ID,
    strand: "version",
    createdAt: "2026-08-21T10:00:00.000Z",
    corpus: {
      corpusPath: "corpus/corpus.json",
      inventoryPath: "corpus/inventory.json",
      registryPath: "corpus/registry.json",
      corpusSha256,
      inventorySha256,
      registrySha256,
      directions: ["vue@2->vue@3"],
      seed: DATASET_ID,
      taskCount: 1,
    },
    seals: [],
    versionCorpora: [
      {
        datasetId: SOURCE_DATASET_ID,
        artifactPath: "version-migrations/vue-2-to-3/corpus.json",
        artifactSha256: sha256(fs.readFileSync(versionCorpusPath, "utf8")),
        path: `corpus/version-corpus/${SOURCE_DATASET_ID}.json`,
      },
    ],
    workspaces: [
      {
        repo: "acme/counter",
        slug: "acme__counter",
        beforeSha: BEFORE_SHA,
        afterSha: AFTER_SHA,
        packageRoot: ".",
        afterPath: "workspaces/acme__counter/after",
        beforePath: "workspaces/acme__counter/before",
      },
    ],
    eligibility: [{ sha256: eligibilitySha256, path: `eligibility/${eligibilitySha256}.json` }],
    dependencyInputs: { path: "dependency-inputs", evidenceSha256: "1".repeat(64) },
    files,
    datasetBundleSha256: datasetBundleSha256(files),
  };
  writeJsonAtomic(path.join(root, "manifest.json"), manifest);
  return manifest;
}

export function experimentConfig(
  root: string,
  overrides: {
    datasetId?: string;
    bundleSha256?: string | null;
    taskSubset?: readonly string[];
    excludedTasks?: readonly string[];
    repetitions?: number;
    scheduling?: string;
    harness?: Record<string, unknown>;
    schemaVersion?: string;
    /** An das initial-Template angehängt, etwa um einen Platzhalter verfügbar zu machen. */
    promptInitialSuffix?: string;
    /** Prompt profile to copy instead of the v1 version profile. */
    promptPath?: string;
  } = {},
): string {
  const promptTarget = path.join(root, "prompt.json");
  fs.mkdirSync(root, { recursive: true });
  fs.copyFileSync(overrides.promptPath ?? promptSource, promptTarget);
  if (overrides.promptInitialSuffix !== undefined) {
    const profile = JSON.parse(fs.readFileSync(promptTarget, "utf8")) as { initial: string };
    writeJsonAtomic(promptTarget, {
      ...profile,
      initial: `${profile.initial}${overrides.promptInitialSuffix}`,
    });
  }
  const configPath = path.join(root, "experiment.json");
  writeJsonAtomic(configPath, {
    schemaVersion: overrides.schemaVersion ?? "experiment-config-v1",
    name: "fixture-container-plan",
    description: "Kompilierprobe im Container",
    dataset: {
      id: overrides.datasetId ?? DATASET_ID,
      bundleSha256: overrides.bundleSha256 ?? null,
    },
    prompt: { path: "prompt.json", sha256: sha256(fs.readFileSync(promptTarget, "utf8")) },
    treatment: { provider: "openai-compatible", model: "Qwen/Qwen3.6-27B:256k" },
    tuning: {
      temperature: 0,
      thinking: "enabled",
      reasoningEffort: "low",
      maxOutputTokens: 32768,
      budgetN: 2,
      budgetM: 3,
    },
    execution: {
      repetitions: overrides.repetitions ?? 1,
      concurrency: 4,
      ordering: "task-major-rotating",
      seed: DATASET_ID,
      requestTimeoutMs: 600_000,
      llmMaxAttempts: 3,
      llmBackoffBaseMs: 1_000,
      ...(overrides.taskSubset === undefined ? {} : { taskSubset: overrides.taskSubset }),
      ...(overrides.excludedTasks === undefined ? {} : { excludedTasks: overrides.excludedTasks }),
      ...(overrides.scheduling === undefined ? {} : { scheduling: overrides.scheduling }),
    },
    ...(overrides.harness === undefined ? {} : { harness: overrides.harness }),
  });
  return configPath;
}
