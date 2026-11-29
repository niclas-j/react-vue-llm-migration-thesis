/**
 * Liest die versiegelten Cross-Framework-Tasks eines Datensatzbündels als Eingabe der
 * Quellseiten-Synthese. Rein lesend: Seals und Bündel werden nie verändert.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonFile } from "../../experiment-core/src/fs.js";

export interface SynthFile {
  /** Relativ zur Paketwurzel des Quell-Repositories. */
  path: string;
  content: string;
}

export interface FrameworkSynthTask {
  datasetId: string;
  sealId: string;
  sealDir: string;
  symbolId: string;
  repo: string;
  repoCommit: string;
  packageRoot: string;
  direction: string;
  sourceFramework: string;
  entryFile: string;
  entrySymbol: string;
  sourceTests: SynthFile[];
  helperFiles: SynthFile[];
  /** Entry-Datei zuerst, danach alphabetisch. */
  closureFiles: SynthFile[];
  numOriginalTests: number;
  /** Relativ zur Repository-Wurzel. */
  sourceFileHashes: Array<{ path: string; sha256: string }>;
  /** Node-Major, unter der die Qualifikation die Quell-Suite ausgeführt hat; `null` ohne Angabe. */
  qualificationNodeMajor: number | null;
  /** Ob die Qualifikation die Quell-Suite unter dieser Node-Version grün gesehen hat. */
  qualificationSuiteGreen: boolean;
}

interface SealMeta {
  artifactId: string;
  direction: string;
  sourceFramework: string;
  entry: { file: string; symbol: string };
  kovariaten?: { numTests?: number };
  provenance: { repo: string; repoCommit: string; packageRoot?: string };
}

interface SealEligibility {
  input?: { packageRoot?: string; sourceFiles?: Array<{ path: string; sha256: string }> };
  evidence?: {
    directTests?: number;
    sourceSuite?: { nodeVersion?: string | null; green?: boolean };
  };
  provenance?: { nodeVersion?: string | null };
}

export function nodeMajorOf(version: string | null | undefined): number | null {
  const match = /^v?(\d+)\./.exec(version ?? "");
  return match ? Number(match[1]) : null;
}

interface SealContract {
  records: Array<{ origin: string; side: string; artifact: string }>;
}

function listFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

function readFiles(root: string, files: string[]): SynthFile[] {
  return files.map((file) => ({
    path: file,
    content: fs.readFileSync(path.join(root, file), "utf8"),
  }));
}

export function loadFrameworkSynthTask(
  bundleRoot: string,
  sealId: string,
  datasetId: string,
): FrameworkSynthTask {
  if (!sealId || sealId !== path.basename(sealId)) throw new Error(`Ungültige Seal-ID: ${sealId}`);
  const sealDir = path.join(bundleRoot, "seals", sealId);
  if (!fs.existsSync(path.join(sealDir, "meta.json"))) {
    throw new Error(`Seal fehlt im Bündel: ${sealId}`);
  }
  const meta = readJsonFile<SealMeta>(path.join(sealDir, "meta.json"));
  const eligibility = readJsonFile<SealEligibility>(path.join(sealDir, "source-eligibility.json"));
  const contract = readJsonFile<SealContract>(path.join(sealDir, "test-contract.json"));

  const testsDir = path.join(sealDir, "tests");
  const sourceTestPaths = contract.records
    .filter((record) => record.origin === "original" && record.side === "source")
    .map((record) => record.artifact.replace(/^tests\//, ""));
  if (!sourceTestPaths.length) throw new Error(`Seal ohne Quelltest im Testvertrag: ${sealId}`);
  const sourceTestSet = new Set(sourceTestPaths);
  const helperPaths = listFiles(testsDir).filter((file) => !sourceTestSet.has(file));

  const closureDir = path.join(sealDir, "closure");
  const closurePaths = listFiles(closureDir);
  const entryFile = meta.entry.file;
  const orderedClosure = [
    ...closurePaths.filter((file) => file === entryFile),
    ...closurePaths.filter((file) => file !== entryFile),
  ];

  return {
    datasetId,
    sealId,
    sealDir,
    symbolId: meta.artifactId,
    repo: meta.provenance.repo,
    repoCommit: meta.provenance.repoCommit,
    packageRoot: eligibility.input?.packageRoot ?? meta.provenance.packageRoot ?? ".",
    direction: meta.direction,
    sourceFramework: meta.sourceFramework,
    entryFile,
    entrySymbol: meta.entry.symbol,
    sourceTests: readFiles(testsDir, sourceTestPaths),
    helperFiles: readFiles(testsDir, helperPaths),
    closureFiles: readFiles(closureDir, orderedClosure),
    numOriginalTests: eligibility.evidence?.directTests ?? meta.kovariaten?.numTests ?? 0,
    sourceFileHashes: eligibility.input?.sourceFiles ?? [],
    qualificationNodeMajor: nodeMajorOf(
      eligibility.evidence?.sourceSuite?.nodeVersion ?? eligibility.provenance?.nodeVersion,
    ),
    qualificationSuiteGreen: eligibility.evidence?.sourceSuite?.green === true,
  };
}

export function loadFrameworkSynthTasks(
  bundleRoot: string,
  options: { sealIds?: string[] } = {},
): FrameworkSynthTask[] {
  const manifest = readJsonFile<{ datasetId?: string }>(path.join(bundleRoot, "manifest.json"));
  const datasetId = manifest.datasetId ?? path.basename(bundleRoot);
  const sealIds =
    options.sealIds ??
    fs
      .readdirSync(path.join(bundleRoot, "seals"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  return sealIds.map((sealId) => loadFrameworkSynthTask(bundleRoot, sealId, datasetId));
}
