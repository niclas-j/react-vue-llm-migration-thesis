import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { hashFile, readJsonFile, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { stableJson } from "../../experiment-core/src/matrix.js";
import type { DiscoveryOutput, SymbolRecord } from "./types.js";

export const FRAMEWORK_ELIGIBILITY_SCHEMA = "framework-source-eligibility-v1";
export const FRAMEWORK_QUALIFICATION_SCHEMA = "framework-repository-qualification-v1";
export const FRAMEWORK_QUALIFICATION_INDEX_SCHEMA = "framework-qualification-index-v1";
export const FRAMEWORK_ELIGIBILITY_POLICY =
  "direct-subject-test-entry-executed-source-suite-green-v1";
export const FRAMEWORK_ELIGIBILITY_POLICY_K1B =
  "direct-subject-test-entry-executed-source-suite-green-or-k1b-disjunkt-v2";
export const FRAMEWORK_ELIGIBILITY_POLICY_K1C =
  "direct-subject-test-entry-executed-source-suite-green-or-symbol-tests-green-v3";

export const K1B_AUSNAHMEN_PFAD = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "config",
  "k1b-ausnahmen.json",
);

export type FrameworkEligibilityStatus = "eligible" | "excluded" | "setup-error";

export interface FrameworkEligibilityArtifact {
  schemaVersion: typeof FRAMEWORK_ELIGIBILITY_SCHEMA;
  generatedAt: string;
  runId: string;
  task: {
    repo: string;
    repoCommit: string;
    framework: "react" | "vue";
    direction: string;
    symbolId: string;
    stufe: string;
  };
  status: FrameworkEligibilityStatus;
  eligibility: {
    eligible: boolean | null;
    reasons: string[];
  };
  input: {
    policy:
      | typeof FRAMEWORK_ELIGIBILITY_POLICY
      | typeof FRAMEWORK_ELIGIBILITY_POLICY_K1B
      | typeof FRAMEWORK_ELIGIBILITY_POLICY_K1C;
    packageRoot: string;
    cacheKey: string;
    discoverySha256: string;
    summarySha256: string;
    symbolDefinitionSha256: string;
    sourceFiles: Array<{ path: string; sha256: string }>;
    fingerprintSha256: string;
  };
  evidence: {
    sourceSuite: {
      command: string | null;
      nodeVersion: string | null;
      exitCode: number | null;
      green: boolean;
      passed: number | null;
      failed: number | null;
      total: number | null;
      durationSec: number | null;
    };
    directTests: number;
    assertions: number;
    coverageEntryPct: number | null;
    coverageEntryBranchesPct: number | null;
    coverageStatus: "measured" | "not-supported";
    gates: SymbolRecord["gates"];
    k1b?: {
      angewendet: boolean;
      roteTestdateien: string[];
      defekteModule: string[];
      disjunkt: boolean;
    } | null;
    k1c?: {
      angewendet: boolean;
      direkteTestdateien: string[];
      coverageEntryPct: number | null;
    } | null;
  };
  provenance: {
    deepCheckVersion: string;
    qualificationGitSha: string;
    qualificationGitDirty: boolean;
    nodeVersion: string;
  };
}

export interface FrameworkRepositoryQualification {
  schemaVersion: typeof FRAMEWORK_QUALIFICATION_SCHEMA;
  generatedAt: string;
  runId: string;
  repo: string;
  repoCommit: string;
  framework: "react" | "vue";
  direction: string;
  packageRoot: string;
  cacheKey: string;
  discoveryArtifact: string;
  summaryArtifact: string;
  counts: {
    total: number;
    eligible: number;
    excluded: number;
    setupError: number;
  };
  symbols: Array<{
    symbolId: string;
    stufe: string;
    status: FrameworkEligibilityStatus;
    artifact: string;
    fingerprintSha256: string;
  }>;
}

interface SourceSuiteSummary {
  command?: string;
  nodeVersion?: string | null;
  exitCode?: number | null;
  gruen?: boolean;
  passed?: number | null;
  failed?: number | null;
  total?: number | null;
  durationSec?: number | null;
}

export interface K1bAusnahme {
  repo: string;
  repoCommit: string;
  roteTestdateien: string[];
  defekteModule: string[];
  begruendung: string;
}

interface DeepCheckSummary {
  deepCheckVersion?: string;
  repoCommit?: string | null;
  testsuite?: SourceSuiteSummary;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeSegment(value: string): string {
  const readable = value
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 72);
  return `${readable || "symbol"}--${sha256(value).slice(0, 12)}`;
}

function symbolDefinition(symbol: SymbolRecord): Record<string, unknown> {
  return {
    id: symbol.id,
    stufe: symbol.stufe,
    symbolName: symbol.symbolName,
    entryFile: symbol.entryFile,
    closureFiles: [...symbol.closureFiles].sort(),
    tests: {
      files: [...symbol.tests.files].sort(),
      supportFiles: [...(symbol.tests.supportFiles ?? [])].sort(),
      numTests: symbol.tests.numTests,
      numAssertions: symbol.tests.numAssertions,
      portierungsdistanz: symbol.tests.portierungsdistanz,
      mocksOnClosure: [...symbol.tests.mocksOnClosure].sort(),
      coverageEntryPct: symbol.tests.coverageEntryPct ?? null,
    },
    flags: symbol.flags,
    gates: symbol.gates,
    duplikatVon: symbol.duplikatVon ?? null,
  };
}

function ladeK1bAusnahmen(datei: string): K1bAusnahme[] {
  if (!fs.existsSync(datei)) return [];
  return readJsonFile<{ ausnahmen?: K1bAusnahme[] }>(datei).ausnahmen ?? [];
}

function normalisierterPfad(wert: string): string {
  return wert.replaceAll("\\", "/").replace(/^\.\//, "");
}

function pfadTrifft(kandidat: string, eintrag: string): boolean {
  const links = normalisierterPfad(kandidat);
  const rechts = normalisierterPfad(eintrag);
  return links === rechts || links.endsWith(`/${rechts}`);
}

function k1bDisjunkt(
  symbol: SymbolRecord,
  sourceFiles: Array<{ path: string; sha256: string }>,
  eintrag: K1bAusnahme,
): boolean {
  const testdateien = [...symbol.tests.files, ...(symbol.tests.supportFiles ?? [])];
  if (eintrag.roteTestdateien.some((rot) => testdateien.some((datei) => pfadTrifft(datei, rot)))) {
    return false;
  }
  return ![...eintrag.roteTestdateien, ...eintrag.defekteModule].some((rot) =>
    sourceFiles.some((datei) => pfadTrifft(datei.path, rot)),
  );
}

function eligibilityReasons(symbol: SymbolRecord, sourceSuiteGreen: boolean): string[] {
  const reasons: string[] = [];
  if (!sourceSuiteGreen) reasons.push("source-tests-red");
  if (!symbol.gates.minLocEntry) reasons.push("entry-loc-gate");
  if (!symbol.gates.tokenBudget) reasons.push("token-budget-gate");
  if (!symbol.gates.hasDirectTest) reasons.push("direct-test-gate");
  if (symbol.gates.coverageVerified === false) reasons.push("entry-not-executed");
  if (symbol.gates.eigenstaendig === false || symbol.duplikatVon)
    reasons.push("non-independent-duplicate");
  return reasons;
}

function relevantSourceFiles(
  repoRoot: string,
  packageRoot: string,
  symbol: SymbolRecord,
): Array<{ path: string; sha256: string }> {
  const packageBase = packageRoot === "." ? "" : packageRoot;
  const packageRelative = (file: string): string =>
    path.posix.join(packageBase.replaceAll("\\", "/"), file.replaceAll("\\", "/"));
  const candidates = new Set<string>([
    ...symbol.closureFiles.map(packageRelative),
    ...symbol.tests.files.map(packageRelative),
    ...(symbol.tests.supportFiles ?? []).map(packageRelative),
    packageRelative("package.json"),
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
  ]);
  const files: Array<{ path: string; sha256: string }> = [];
  for (const relative of [...candidates].sort()) {
    const absolute = path.resolve(repoRoot, relative);
    if (
      absolute !== path.resolve(repoRoot) &&
      !absolute.startsWith(path.resolve(repoRoot) + path.sep)
    ) {
      throw new Error(`Eligibility-Quelldatei verlässt das Repo: ${relative}`);
    }
    if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) {
      files.push({ path: relative, sha256: hashFile(absolute) });
    }
  }
  return files;
}

export function writeFrameworkQualification(options: {
  runId: string;
  repoRoot: string;
  repoOutputDir: string;
  cacheKey: string;
  discoveryPath: string;
  summaryPath: string;
  qualificationGitSha: string;
  qualificationGitDirty: boolean;
  k1bAusnahmenPfad?: string;
}): FrameworkRepositoryQualification {
  const discovery = readJsonFile<DiscoveryOutput>(options.discoveryPath);
  const summary = readJsonFile<DeepCheckSummary>(options.summaryPath);
  // Identität aus dem Clone-Verzeichnis (owner__name), nicht aus discovery.meta.repo —
  // Letzteres trug bei --package-root den Paketnamen (Kollision, z. B. zweimal "frontend").
  const repoName = path.basename(path.resolve(options.repoRoot));
  const repoCommit = summary.repoCommit ?? discovery.meta.repoCommit;
  if (!repoCommit) throw new Error("Deep-Check besitzt keinen repoCommit-Pin");
  if (discovery.meta.repoCommit && discovery.meta.repoCommit !== repoCommit) {
    throw new Error("Discovery- und Summary-Commit stimmen nicht überein");
  }
  const packageRoot = discovery.meta.packageRoot ?? ".";
  const discoverySha256 = hashFile(options.discoveryPath);
  const summarySha256 = hashFile(options.summaryPath);
  const sourceSuite = summary.testsuite ?? {};
  const sourceSuiteGreen = sourceSuite.gruen === true && sourceSuite.exitCode === 0;
  // Eine abgestuerzte Suite (total: null) hat die roten Tests nie vollstaendig
  // bestimmt und belegt daher keine Disjunktheit; K1-B bleibt dort gesperrt.
  const sourceSuiteVollstaendig =
    typeof sourceSuite.total === "number" &&
    sourceSuite.total > 0 &&
    typeof sourceSuite.failed === "number";
  const k1bEintrag =
    sourceSuiteGreen || !sourceSuiteVollstaendig
      ? null
      : (ladeK1bAusnahmen(options.k1bAusnahmenPfad ?? K1B_AUSNAHMEN_PFAD).find(
          (eintrag) => eintrag.repo === repoName && eintrag.repoCommit === repoCommit,
        ) ?? null);
  const generatedAt = new Date().toISOString();
  const eligibilityDir = path.join(options.repoOutputDir, "eligibility");
  fs.mkdirSync(eligibilityDir, { recursive: true });

  const entries: FrameworkRepositoryQualification["symbols"] = [];
  for (const symbol of discovery.symbols) {
    let status: FrameworkEligibilityStatus = "excluded";
    let reasons: string[] = [];
    let sourceFiles: Array<{ path: string; sha256: string }> = [];
    let k1b: FrameworkEligibilityArtifact["evidence"]["k1b"];
    let k1c: FrameworkEligibilityArtifact["evidence"]["k1c"];
    let policy: FrameworkEligibilityArtifact["input"]["policy"] = FRAMEWORK_ELIGIBILITY_POLICY;
    try {
      sourceFiles = relevantSourceFiles(options.repoRoot, packageRoot, symbol);
      if (sourceFiles.length === 0) throw new Error("keine hashbaren Quelldateien");
      let suiteGreenFuerSymbol = sourceSuiteGreen;
      if (k1bEintrag) {
        const disjunkt = k1bDisjunkt(symbol, sourceFiles, k1bEintrag);
        k1b = {
          angewendet: disjunkt,
          roteTestdateien: [...k1bEintrag.roteTestdateien],
          defekteModule: [...k1bEintrag.defekteModule],
          disjunkt,
        };
        if (disjunkt) {
          suiteGreenFuerSymbol = true;
          policy = FRAMEWORK_ELIGIBILITY_POLICY_K1B;
        }
      }
      if (!suiteGreenFuerSymbol && symbol.gates.coverageVerified === true) {
        k1c = {
          angewendet: true,
          direkteTestdateien: [...symbol.tests.files].sort(),
          coverageEntryPct: symbol.tests.coverageEntryPct ?? null,
        };
        suiteGreenFuerSymbol = true;
        policy = FRAMEWORK_ELIGIBILITY_POLICY_K1C;
      }
      reasons = eligibilityReasons(symbol, suiteGreenFuerSymbol);
      if (reasons.length === 0) status = "eligible";
    } catch (error) {
      status = "setup-error";
      reasons = [`source-artifact-error: ${String(error)}`];
    }
    const definitionSha256 = sha256(stableJson(symbolDefinition(symbol)));
    const inputWithoutFingerprint: Omit<
      FrameworkEligibilityArtifact["input"],
      "fingerprintSha256"
    > = {
      policy,
      packageRoot,
      cacheKey: options.cacheKey,
      discoverySha256,
      summarySha256,
      symbolDefinitionSha256: definitionSha256,
      sourceFiles,
    };
    const fingerprintSha256 = sha256(stableJson(inputWithoutFingerprint));
    const artifact: FrameworkEligibilityArtifact = {
      schemaVersion: FRAMEWORK_ELIGIBILITY_SCHEMA,
      generatedAt,
      runId: options.runId,
      task: {
        repo: repoName,
        repoCommit,
        framework: discovery.meta.framework,
        direction: discovery.meta.direction,
        symbolId: symbol.id,
        stufe: symbol.stufe,
      },
      status,
      eligibility: {
        eligible: status === "eligible" ? true : status === "excluded" ? false : null,
        reasons,
      },
      input: { ...inputWithoutFingerprint, fingerprintSha256 },
      evidence: {
        sourceSuite: {
          command: sourceSuite.command ?? null,
          nodeVersion: sourceSuite.nodeVersion ?? null,
          exitCode: sourceSuite.exitCode ?? null,
          green: sourceSuiteGreen,
          passed: sourceSuite.passed ?? null,
          failed: sourceSuite.failed ?? null,
          total: sourceSuite.total ?? null,
          durationSec: sourceSuite.durationSec ?? null,
        },
        directTests: symbol.tests.numTests,
        assertions: symbol.tests.numAssertions,
        coverageEntryPct: symbol.tests.coverageEntryPct ?? null,
        coverageEntryBranchesPct: symbol.tests.coverageEntryBranchesPct ?? null,
        coverageStatus: symbol.tests.coverageEntryPct == null ? "not-supported" : "measured",
        gates: symbol.gates,
        ...(k1b ? { k1b } : {}),
        ...(k1c ? { k1c } : {}),
      },
      provenance: {
        deepCheckVersion: summary.deepCheckVersion ?? "unknown",
        qualificationGitSha: options.qualificationGitSha,
        qualificationGitDirty: options.qualificationGitDirty,
        nodeVersion: process.version,
      },
    };
    const artifactName = `${safeSegment(symbol.id)}.json`;
    writeJsonAtomic(path.join(eligibilityDir, artifactName), artifact);
    entries.push({
      symbolId: symbol.id,
      stufe: symbol.stufe,
      status,
      artifact: path.posix.join("eligibility", artifactName),
      fingerprintSha256,
    });
  }

  const qualification: FrameworkRepositoryQualification = {
    schemaVersion: FRAMEWORK_QUALIFICATION_SCHEMA,
    generatedAt,
    runId: options.runId,
    repo: repoName,
    repoCommit,
    framework: discovery.meta.framework,
    direction: discovery.meta.direction,
    packageRoot,
    cacheKey: options.cacheKey,
    discoveryArtifact: path.basename(options.discoveryPath),
    summaryArtifact: path.basename(options.summaryPath),
    counts: {
      total: entries.length,
      eligible: entries.filter((entry) => entry.status === "eligible").length,
      excluded: entries.filter((entry) => entry.status === "excluded").length,
      setupError: entries.filter((entry) => entry.status === "setup-error").length,
    },
    symbols: entries,
  };
  writeJsonAtomic(path.join(options.repoOutputDir, "qualification.json"), qualification);
  return qualification;
}

export function verifyFrameworkEligibility(options: {
  artifact: FrameworkEligibilityArtifact;
  repoRoot: string;
  discoveryPath: string;
  summaryPath: string;
  hashPath?: (file: string) => string;
}): void {
  const artifact = options.artifact;
  const hashPath = options.hashPath ?? hashFile;
  if (artifact.schemaVersion !== FRAMEWORK_ELIGIBILITY_SCHEMA) {
    throw new Error(`Unbekanntes Framework-Eligibility-Schema: ${artifact.schemaVersion}`);
  }
  if (artifact.status !== "eligible" || artifact.eligibility.eligible !== true) {
    throw new Error(`Symbol ist nicht source-qualified: ${artifact.task.symbolId}`);
  }
  if (hashPath(options.discoveryPath) !== artifact.input.discoverySha256) {
    throw new Error(`Discovery-Hash weicht ab: ${artifact.task.symbolId}`);
  }
  if (hashPath(options.summaryPath) !== artifact.input.summarySha256) {
    throw new Error(`Summary-Hash weicht ab: ${artifact.task.symbolId}`);
  }
  for (const source of artifact.input.sourceFiles) {
    const absolute = path.resolve(options.repoRoot, source.path);
    if (
      absolute !== path.resolve(options.repoRoot) &&
      !absolute.startsWith(path.resolve(options.repoRoot) + path.sep)
    ) {
      throw new Error(`Eligibility-Pfad verlässt das Repo: ${source.path}`);
    }
    if (!fs.existsSync(absolute) || hashPath(absolute) !== source.sha256) {
      throw new Error(`Eligibility-Quelldatei weicht ab: ${source.path}`);
    }
  }
  const { fingerprintSha256: _fingerprint, ...inputWithoutFingerprint } = artifact.input;
  if (sha256(stableJson(inputWithoutFingerprint)) !== artifact.input.fingerprintSha256) {
    throw new Error(`Eligibility-Fingerprint ist ungültig: ${artifact.task.symbolId}`);
  }
}

export function writeFrameworkQualificationIndex(options: {
  runId: string;
  qualificationRoot: string;
  shortlistPath: string;
  cacheRoot: string;
}): void {
  const repositories: Array<{
    directory: string;
    qualification: FrameworkRepositoryQualification;
  }> = [];
  const openRepositories: Array<{
    repo: string;
    status: string;
    error: string | null;
  }> = [];
  for (const entry of fs.readdirSync(options.qualificationRoot, {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory()) continue;
    const summaryPath = path.join(options.qualificationRoot, entry.name, "summary.json");
    const qualificationPath = path.join(
      options.qualificationRoot,
      entry.name,
      "qualification.json",
    );
    if (!fs.existsSync(qualificationPath)) {
      if (fs.existsSync(summaryPath)) {
        try {
          const summary = readJsonFile<{
            full_name?: string;
            status?: string;
            error?: string;
          }>(summaryPath);
          openRepositories.push({
            repo: summary.full_name ?? entry.name.replace("__", "/"),
            status: summary.status ?? "setup-error",
            error: summary.error ?? null,
          });
        } catch (error) {
          openRepositories.push({
            repo: entry.name.replace("__", "/"),
            status: "malformed-summary",
            error: `summary.json ungültig: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      continue;
    }
    const qualification = readJsonFile<FrameworkRepositoryQualification>(qualificationPath);
    if (qualification.runId === options.runId) {
      repositories.push({ directory: entry.name, qualification });
    }
  }
  repositories.sort((left, right) =>
    left.qualification.repo.localeCompare(right.qualification.repo),
  );
  writeJsonAtomic(path.join(options.qualificationRoot, "qualification-index.json"), {
    schemaVersion: FRAMEWORK_QUALIFICATION_INDEX_SCHEMA,
    generatedAt: new Date().toISOString(),
    runId: options.runId,
    shortlist: options.shortlistPath,
    cacheRoot: options.cacheRoot,
    counts: {
      repositories: repositories.length,
      openRepositories: openRepositories.length,
      symbols: repositories.reduce((sum, entry) => sum + entry.qualification.counts.total, 0),
      eligible: repositories.reduce((sum, entry) => sum + entry.qualification.counts.eligible, 0),
      excluded: repositories.reduce((sum, entry) => sum + entry.qualification.counts.excluded, 0),
      setupError: repositories.reduce(
        (sum, entry) => sum + entry.qualification.counts.setupError,
        0,
      ),
    },
    openRepositories: openRepositories.sort((left, right) => left.repo.localeCompare(right.repo)),
    repositories: repositories.map(({ directory, qualification }) => ({
      repo: qualification.repo,
      repoCommit: qualification.repoCommit,
      framework: qualification.framework,
      direction: qualification.direction,
      cacheKey: qualification.cacheKey,
      // discovery.meta.repo kann bei Monorepos den Paketnamen statt owner/repo enthalten.
      // Der Indexpfad muss deshalb an das tatsächlich eingelesene Artefaktverzeichnis gebunden sein.
      qualification: path.posix.join(directory, "qualification.json"),
      counts: qualification.counts,
    })),
  });
}
