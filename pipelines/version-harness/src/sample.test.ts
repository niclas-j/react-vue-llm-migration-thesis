import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import {
  extractSymbolFeatures,
  symbolFeaturesSha256,
} from "../../experiment-core/src/symbol-features.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function sourceCorpus(): Record<string, unknown> {
  const features = extractSymbolFeatures({
    entryContent: "export const value = 1;",
    sourceFiles: [{ path: "src/value.ts", content: "export const value = 1;" }],
    testFiles: [],
    closureDepth: 0,
  });
  return {
    schemaVersion: "version-corpus-v4",
    migration: { framework: "vue" },
    sampling: {
      structurallyQualifiedPool: 1,
      eligibilityEvaluated: 1,
      excludedBaselinePassed: 0,
      excludedGoldCanaryFailed: 0,
    },
    symbols: [
      {
        repo: "owner/repo",
        symbolId: "S1:src/value.ts#value",
        languageClass: "ts",
        symbolFingerprintSha256: "a".repeat(64),
        before: { sha: "b".repeat(40) },
        after: { sha: "c".repeat(40) },
        eligibility: { artifactSha256: "d".repeat(64) },
        features,
        featureSha256: symbolFeaturesSha256(features),
      },
    ],
  };
}

function freeze(source: string, output: string, seed: string): void {
  const result = spawnSync(
    path.join(packageRoot, "node_modules", ".bin", "tsx"),
    [
      path.join(here, "sample.ts"),
      "--framework=vue",
      `--source-corpus=${source}`,
      `--output=${output}`,
      `--seed=${seed}`,
      "--target=1",
    ],
    { cwd: packageRoot, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
}

test("publiziert einen Re-Freeze auf neuem Inode und erhält alte Hardlink-Artefakte", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "version-sample-"));
  temporaryRoots.push(root);
  const source = path.join(root, "source-corpus.json");
  const corpus = path.join(root, "corpus.json");
  const hardlink = path.join(root, "artifact-store-corpus.json");
  fs.writeFileSync(source, `${JSON.stringify(sourceCorpus(), null, 2)}\n`);

  freeze(source, corpus, "first-freeze");
  fs.linkSync(corpus, hardlink);
  const oldContents = fs.readFileSync(hardlink, "utf8");
  const oldHash = sha256(hardlink);
  expect(fs.statSync(corpus).ino).toBe(fs.statSync(hardlink).ino);

  freeze(source, corpus, "second-freeze");

  expect(fs.readFileSync(hardlink, "utf8")).toBe(oldContents);
  expect(sha256(hardlink)).toBe(oldHash);
  expect(fs.statSync(corpus).ino).not.toBe(fs.statSync(hardlink).ino);
  expect(sha256(corpus)).not.toBe(oldHash);
  expect(JSON.parse(fs.readFileSync(corpus, "utf8")).sampling.seed).toBe("second-freeze");
});
