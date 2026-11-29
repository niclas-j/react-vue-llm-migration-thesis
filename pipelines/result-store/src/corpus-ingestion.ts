import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { hashFile } from "../../experiment-core/src/index.js";
import type { ImportRoot } from "./discovery";
import type { ImportSummary } from "./importer";
import type { ResultStorePaths } from "./paths";

export interface CorpusInputSummary {
  root: string;
  slug: string;
  corpusFile: string | null;
  corpusFileSha256: string | null;
  corpusAggregateSha256: string | null;
}

export interface CorpusIngestionReceipt {
  schemaVersion: "result-store-corpus-ingestion-receipt-v1";
  receiptId: string;
  completedAt: string;
  git: {
    sha: string | null;
    dirty: boolean | null;
  };
  inputs: CorpusInputSummary[];
  datasetIndex: {
    path: string;
    sha256: string;
    aggregateSha256: string | null;
  } | null;
  import: ImportSummary;
  database: string;
  artifactRoot: string;
}

function safeSlug(root: string): string {
  const slug = path.basename(root).replace(/[^a-zA-Z0-9._-]+/g, "-");
  if (!slug || slug === "." || slug === "..") {
    throw new Error(`Corpus-Wurzel hat keinen verwendbaren Namen: ${root}`);
  }
  return slug;
}

function assertDirectory(root: string): string {
  const resolved = path.resolve(root);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Corpus-Wurzel fehlt oder ist kein Verzeichnis: ${resolved}`);
  }
  return resolved;
}

function assertFile(file: string): string {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`Dataset-Index fehlt oder ist keine Datei: ${resolved}`);
  }
  return resolved;
}

export function corpusImportRoots(
  corpusRoots: string[],
  datasetIndex?: string,
): { roots: ImportRoot[]; inputs: CorpusInputSummary[]; index: string | null } {
  if (!corpusRoots.length) throw new Error("ingest-corpus benötigt mindestens ein --root.");
  const uniqueRoots = [...new Set(corpusRoots.map(assertDirectory))].sort();
  const inputs = uniqueRoots.map((root): CorpusInputSummary => {
    const slug = safeSlug(root);
    const corpusFile = path.join(root, "corpus.json");
    if (!fs.existsSync(corpusFile)) {
      return {
        root,
        slug,
        corpusFile: null,
        corpusFileSha256: null,
        corpusAggregateSha256: null,
      };
    }
    const payload = JSON.parse(fs.readFileSync(corpusFile, "utf8")) as {
      aggregateSha256?: unknown;
    };
    return {
      root,
      slug,
      corpusFile,
      corpusFileSha256: hashFile(corpusFile),
      corpusAggregateSha256:
        typeof payload.aggregateSha256 === "string" ? payload.aggregateSha256 : null,
    };
  });
  const roots: ImportRoot[] = inputs.map((input) => ({
    origin: `corpus-refresh-${input.slug}`,
    root: input.root,
    logicalPrefix: path.join("candidates", "version-migrations", input.slug),
    mode: "tree",
  }));
  const index = datasetIndex ? assertFile(datasetIndex) : null;
  if (index) {
    roots.push({
      origin: "corpus-refresh-index",
      root: index,
      logicalPrefix: path.join("candidates", "version-migrations"),
      mode: "file",
    });
  }
  return { roots, inputs, index };
}

function receiptId(
  completedAt: string,
  summary: ImportSummary,
  inputs: CorpusInputSummary[],
  indexSha256: string | null,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        batchId: summary.batchId,
        inputs: inputs.map((input) => ({
          root: input.root,
          corpusFileSha256: input.corpusFileSha256,
          corpusAggregateSha256: input.corpusAggregateSha256,
        })),
        indexSha256,
      }),
    )
    .digest("hex")
    .slice(0, 16);
  return `${completedAt.replaceAll(":", "-")}-${digest}`;
}

export function writeCorpusIngestionReceipt(options: {
  paths: ResultStorePaths;
  inputs: CorpusInputSummary[];
  datasetIndex: string | null;
  summary: ImportSummary;
  gitSha?: string;
  gitDirty?: boolean;
}): { path: string; receipt: CorpusIngestionReceipt } {
  const completedAt = new Date().toISOString();
  const indexPayload = options.datasetIndex
    ? (JSON.parse(fs.readFileSync(options.datasetIndex, "utf8")) as {
        aggregateSha256?: unknown;
      })
    : null;
  const indexSha256 = options.datasetIndex ? hashFile(options.datasetIndex) : null;
  const id = receiptId(completedAt, options.summary, options.inputs, indexSha256);
  const receipt: CorpusIngestionReceipt = {
    schemaVersion: "result-store-corpus-ingestion-receipt-v1",
    receiptId: id,
    completedAt,
    git: {
      sha: options.gitSha ?? null,
      dirty: options.gitDirty ?? null,
    },
    inputs: options.inputs,
    datasetIndex:
      options.datasetIndex && indexSha256
        ? {
            path: options.datasetIndex,
            sha256: indexSha256,
            aggregateSha256:
              typeof indexPayload?.aggregateSha256 === "string"
                ? indexPayload.aggregateSha256
                : null,
          }
        : null,
    import: options.summary,
    database: options.paths.database,
    artifactRoot: options.paths.artifacts,
  };
  const target = path.join(options.paths.receipts, "corpora", `${id}.json`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return { path: target, receipt };
}
