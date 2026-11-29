import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { researchDataRoot } from "../../experiment-core/src/data-paths.js";
import {
  hashFileWithSize,
  readJsonFile,
  sha256Bytes,
  writeJsonAtomic,
} from "../../experiment-core/src/fs.js";
import { repoSlug } from "./config.js";
import { frameworkSpec } from "./framework-spec.js";

type PromotionKind = "experiment-task" | "qualification-evidence";

interface PlannedFile {
  sourcePath?: string;
  content?: Buffer;
  sha256: string;
  bytes: number;
  contentEncoding?: "gzip";
  sourceSha256?: string;
  sourceBytes?: number;
}

interface PromotionUnit {
  kind: PromotionKind;
  targetDir: string;
  targetRelative: string;
  identity: Record<string, unknown>;
  sources: Set<string>;
  provenance: Record<string, unknown>;
  files: Map<string, PlannedFile>;
  missing: Set<string>;
}

export interface PromotionPlan {
  repoRoot: string;
  workRoots: string[];
  units: PromotionUnit[];
  warnings: string[];
  counts: {
    experimentTasks: number;
    qualificationSnapshots: number;
    files: number;
    bytes: number;
    recoveredLegacySnapshots: number;
    missingExpectedFiles: number;
  };
}

export interface PromotionApplyResult {
  created: string[];
  unchanged: string[];
  refreshedManifests: string[];
}

interface JsonDocument {
  file: string;
  name: "validation.json" | "preflight-symbols.json" | "symbols.json";
  value: any;
  repo: string;
  framework: "vue" | "react";
  beforeSha: string | null;
  afterSha: string | null;
  policyVersion: number | null;
}

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const COMMIT_PATTERN = /^[a-f0-9]{40}$/;
const GZIP_THRESHOLD_BYTES = 90 * 1024 * 1024;
const PROMOTED_FRAMEWORKS = ["vue", "react"] as const;

function isRepoName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value);
}

const fileDigest = hashFileWithSize;

function readJson(file: string): any {
  try {
    return readJsonFile(file);
  } catch (error) {
    throw new Error(`JSON-Artefakt ist unlesbar (${file}): ${(error as Error).message}`);
  }
}

function safeRelative(relative: string, label: string): string {
  const normalized = relative.split(path.sep).join("/");
  if (
    !normalized ||
    path.posix.isAbsolute(normalized) ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    throw new Error(`${label} enthaelt einen unsicheren Pfad: ${relative}`);
  }
  return normalized;
}

function resolveInside(root: string, relative: string, label: string): string {
  const safe = safeRelative(relative, label);
  const resolved = path.resolve(root, safe);
  if (resolved === root || !resolved.startsWith(root + path.sep)) {
    throw new Error(`${label} verlaesst den Zielbaum: ${relative}`);
  }
  return resolved;
}

function assertExistingPathInside(root: string, candidate: string, label: string): void {
  const realRoot = fs.realpathSync(root);
  const realCandidate = fs.realpathSync(candidate);
  if (realCandidate === realRoot || !realCandidate.startsWith(realRoot + path.sep)) {
    throw new Error(`${label} verlaesst den realen Wurzelpfad: ${candidate}`);
  }
}

function assertNoSymlinkParents(root: string, candidate: string, label: string): void {
  const relative = path.relative(root, candidate);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error(`${label} verlaesst den Wurzelpfad: ${candidate}`);
  }
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) break;
    if (fs.lstatSync(current).isSymbolicLink()) {
      throw new Error(`${label} enthaelt einen Symlink-Elternpfad: ${current}`);
    }
  }
}

function walkFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      const relative = prefix ? path.join(prefix, entry.name) : entry.name;
      if (entry.isSymbolicLink()) {
        throw new Error(`Symlink wird nicht als Artefakt uebernommen: ${absolute}`);
      }
      if (entry.isDirectory()) visit(absolute, relative);
      else if (entry.isFile()) out.push(relative.split(path.sep).join("/"));
    }
  };
  visit(root, "");
  return out.sort();
}

function isRepoWorkDir(dir: string): boolean {
  return ["runs", "logs", "validation.json", "preflight-symbols.json", "symbols.json"].some(
    (entry) => fs.existsSync(path.join(dir, entry)),
  );
}

function discoverRepoWorkDirs(workRoot: string): string[] {
  if (!fs.existsSync(workRoot)) throw new Error(`Work-Wurzel fehlt: ${workRoot}`);
  const out = new Set<string>();
  for (const entry of fs.readdirSync(workRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const direct = path.join(workRoot, entry.name);
    if (isRepoWorkDir(direct)) {
      out.add(direct);
      continue;
    }
    for (const nested of fs.readdirSync(direct, { withFileTypes: true })) {
      const candidate = path.join(direct, nested.name);
      if (nested.isDirectory() && isRepoWorkDir(candidate)) out.add(candidate);
    }
  }
  return [...out].sort();
}

function sourceLabel(workRoot: string, absolute: string): string {
  return path.relative(workRoot, absolute).split(path.sep).join("/");
}

function taskName(symbolId: string, identity: Record<string, unknown>): string {
  const readable = symbolId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return `${readable.slice(0, 96) || "symbol"}--${sha256Bytes(JSON.stringify(identity)).slice(0, 16)}`;
}

function makeUnit(
  units: Map<string, PromotionUnit>,
  kind: PromotionKind,
  repoRoot: string,
  targetRelative: string,
  identity: Record<string, unknown>,
): PromotionUnit {
  const safeTarget = safeRelative(targetRelative, "Promotion-Ziel");
  const targetDir = resolveInside(repoRoot, safeTarget, "Promotion-Ziel");
  assertNoSymlinkParents(repoRoot, path.dirname(targetDir), "Promotion-Ziel");
  const existing = units.get(targetDir);
  if (existing) {
    if (existing.kind !== kind || JSON.stringify(existing.identity) !== JSON.stringify(identity)) {
      throw new Error(`Mehrdeutiges Promotion-Ziel: ${safeTarget}`);
    }
    return existing;
  }
  const unit: PromotionUnit = {
    kind,
    targetDir,
    targetRelative: safeTarget,
    identity,
    sources: new Set(),
    provenance: {},
    files: new Map(),
    missing: new Set(),
  };
  units.set(targetDir, unit);
  return unit;
}

function addFile(unit: PromotionUnit, targetRelative: string, planned: PlannedFile): void {
  const safeTarget = safeRelative(targetRelative, "Artefakt-Zielpfad");
  if (safeTarget === "promotion-manifest.json") {
    throw new Error("promotion-manifest.json ist fuer den Promoter reserviert");
  }
  const existing = unit.files.get(safeTarget);
  if (existing) {
    if (existing.sha256 !== planned.sha256 || existing.bytes !== planned.bytes) {
      throw new Error(`Abweichende Artefakte kollidieren bei ${unit.targetRelative}/${safeTarget}`);
    }
    return;
  }
  unit.files.set(safeTarget, planned);
}

function addSourceFile(unit: PromotionUnit, targetRelative: string, sourcePath: string): void {
  assertNoSymlinkParents(path.parse(sourcePath).root, sourcePath, "Artefaktquelle");
  const stat = fs.lstatSync(sourcePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Artefaktquelle ist keine regulaere Datei: ${sourcePath}`);
  }
  // Die Groesse steht bereits aus dem lstat fest; nur der GZIP-Pfad braucht den vollen Puffer.
  if (stat.size < GZIP_THRESHOLD_BYTES) {
    const digest = hashFileWithSize(sourcePath);
    addFile(unit, targetRelative, {
      sourcePath,
      sha256: digest.sha256,
      bytes: digest.bytes,
    });
    return;
  }
  const source = fs.readFileSync(sourcePath);
  const content = gzipSync(source, { level: 9 });
  addFile(unit, `${targetRelative}.gz`, {
    sourcePath,
    content,
    sha256: sha256Bytes(content),
    bytes: content.length,
    contentEncoding: "gzip",
    sourceSha256: sha256Bytes(source),
    sourceBytes: source.length,
  });
}

function addGeneratedFile(unit: PromotionUnit, targetRelative: string, value: unknown): void {
  const content = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  addFile(unit, targetRelative, { content, sha256: sha256Bytes(content), bytes: content.length });
}

function addDirectory(unit: PromotionUnit, targetPrefix: string, sourceDir: string): void {
  for (const relative of walkFiles(sourceDir)) {
    addSourceFile(unit, path.posix.join(targetPrefix, relative), path.join(sourceDir, relative));
  }
}

function verifySourceArtifactManifest(runDir: string, result: any): void {
  const manifestFile = path.join(runDir, "artifacts", "manifest.json");
  if (!fs.existsSync(manifestFile)) return;
  const manifest = readJson(manifestFile);
  if (manifest.schemaVersion !== "version-run-artifacts-v1" || !Array.isArray(manifest.files)) {
    throw new Error(`Ungueltiges Run-Artefaktmanifest: ${manifestFile}`);
  }
  const digest = fileDigest(manifestFile);
  const expectedManifestHash = result.artifacts?.manifestSha256;
  if (expectedManifestHash && expectedManifestHash !== digest.sha256) {
    throw new Error(`Run-Artefaktmanifest-Hash weicht ab: ${manifestFile}`);
  }
  for (const entry of manifest.files) {
    if (
      typeof entry?.path !== "string" ||
      !HASH_PATTERN.test(String(entry.sha256)) ||
      !Number.isInteger(entry.bytes)
    ) {
      throw new Error(`Ungueltiger Eintrag im Run-Artefaktmanifest: ${manifestFile}`);
    }
    const artifact = resolveInside(path.join(runDir, "artifacts"), entry.path, "Run-Artefakt");
    if (!fs.existsSync(artifact)) throw new Error(`Run-Artefakt fehlt: ${artifact}`);
    assertExistingPathInside(path.join(runDir, "artifacts"), artifact, "Run-Artefakt");
    const actual = fileDigest(artifact);
    if (actual.sha256 !== entry.sha256 || actual.bytes !== entry.bytes) {
      throw new Error(`Run-Artefakt stimmt nicht mit Manifest ueberein: ${artifact}`);
    }
  }
}

function promptPayload(file: string): { systemSha256: string; initialSha256: string } | null {
  const content = fs.readFileSync(file, "utf8");
  const systemMarker = "=== SYSTEM ===\n";
  const userMarker = "\n\n=== USER ===\n";
  if (!content.startsWith(systemMarker)) return null;
  const userOffset = content.indexOf(userMarker, systemMarker.length);
  if (userOffset < 0) return null;
  const system = content.slice(systemMarker.length, userOffset);
  const rawUser = content.slice(userOffset + userMarker.length);
  const user = rawUser.endsWith("\n") ? rawUser.slice(0, -1) : rawUser;
  return { systemSha256: sha256Bytes(system), initialSha256: sha256Bytes(user) };
}

/** Der Index kostet einen Hash je Prompt-Datei und wird nur ohne direkte prompt.txt gebraucht. */
function lazyPromptIndex(runsDir: string): () => Map<string, string> {
  let index: Map<string, string> | null = null;
  return () => (index ??= buildPromptIndex(runsDir));
}

function buildPromptIndex(runsDir: string): Map<string, string> {
  const index = new Map<string, string>();
  if (!fs.existsSync(runsDir)) return index;
  for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const prompt = path.join(runsDir, entry.name, "prompt.txt");
    if (!fs.existsSync(prompt)) continue;
    const payload = promptPayload(prompt);
    if (!payload) continue;
    const key = `${payload.systemSha256}:${payload.initialSha256}`;
    const existing = index.get(key);
    if (existing && fileDigest(existing).sha256 !== fileDigest(prompt).sha256) {
      throw new Error(`Mehrdeutige Prompt-Artefakte fuer denselben Prompt-Hash: ${prompt}`);
    }
    index.set(key, prompt);
  }
  return index;
}

function recoverLegacyArtifacts(
  unit: PromotionUnit,
  repoWorkDir: string,
  runDir: string,
  result: any,
): boolean {
  const symbolsFile = path.join(repoWorkDir, "symbols.json");
  const treeDir = path.join(runDir, "tree");
  if (!fs.existsSync(symbolsFile) || !fs.existsSync(treeDir)) return false;
  const symbol = (readJson(symbolsFile).symbols ?? []).find(
    (entry: any) => entry?.id === result.symbol?.id,
  );
  if (!symbol) return false;
  const runTestFiles = [...new Set<string>(result.runtime?.testFiles ?? [])].sort();
  const symbolTestFiles = [...new Set<string>(symbol.testFiles ?? [])].sort();
  if (JSON.stringify(runTestFiles) !== JSON.stringify(symbolTestFiles)) {
    throw new Error(
      `Legacy-Testvertrag passt nicht zur aktuellen Symboldefinition: ${result.symbol?.id}`,
    );
  }
  unit.provenance.legacyRecovery = {
    commitPairBinding: "unverified",
    symbolBinding: "matched-by-id",
    testContractBinding: "matches-run-result",
    missingModelFiles: [] as string[],
  };
  const beforeDir = fs.existsSync(path.join(repoWorkDir, "before"))
    ? path.join(repoWorkDir, "before")
    : path.join(repoWorkDir, "repo", "before");
  const entries: Array<{
    path: string;
    sourcePath: string;
    category: "source" | "model" | "test";
    sha256: string;
    bytes: number;
  }> = [];
  const recover = (
    sourceRoot: string,
    relative: string,
    target: string,
    category: "source" | "model" | "test",
  ): void => {
    const source = resolveInside(sourceRoot, relative, "Legacy-Artefaktquelle");
    if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
      if (category === "model") {
        (unit.provenance.legacyRecovery as { missingModelFiles: string[] }).missingModelFiles.push(
          relative,
        );
        return;
      }
      throw new Error(`Erwartetes Legacy-Artefakt fehlt: ${source}`);
    }
    const digest = fileDigest(source);
    addSourceFile(unit, path.posix.join("artifacts", target), source);
    entries.push({
      path: target,
      sourcePath: relative.split(path.sep).join("/"),
      category,
      ...digest,
    });
  };
  for (const pair of symbol.filePairs ?? []) {
    if (pair.before) recover(beforeDir, pair.before, `code/before/${pair.before}`, "source");
    recover(treeDir, pair.after, `code/after/${pair.after}`, "model");
  }
  for (const testFile of [...new Set<string>(symbol.testFiles ?? [])].sort()) {
    recover(treeDir, testFile, `tests/${testFile}`, "test");
  }
  if (entries.length === 0) return false;
  entries.sort((a, b) => a.path.localeCompare(b.path));
  addGeneratedFile(unit, "artifacts/manifest.json", {
    schemaVersion: "version-promoted-run-artifacts-v1",
    source: "legacy-run-tree",
    files: entries,
  });
  return true;
}

function addReproducibleInputs(unit: PromotionUnit, repoWorkDir: string, result: any): boolean {
  const symbolsFile = path.join(repoWorkDir, "symbols.json");
  if (!fs.existsSync(symbolsFile)) return false;
  const symbols = readJson(symbolsFile);
  const symbol = (symbols.symbols ?? []).find((entry: any) => entry?.id === result.symbol?.id);
  if (!symbol) return false;
  unit.provenance.reproducibleInputs = "current-workdir-symbol-and-package-files";
  addGeneratedFile(unit, "inputs/symbol.json", {
    schemaVersion: "version-promoted-run-input-v1",
    sourceSchemaVersion: symbols.schemaVersion ?? null,
    policyVersion: symbols.policyVersion ?? null,
    pair: symbols.pair ?? null,
    packageRoot: symbol.packageRoot ?? symbols.packageRoot ?? ".",
    symbol,
  });
  const packageRoot = symbol.packageRoot ?? symbols.packageRoot ?? ".";
  const beforeDir = fs.existsSync(path.join(repoWorkDir, "before"))
    ? path.join(repoWorkDir, "before")
    : path.join(repoWorkDir, "repo", "before");
  const afterDir = fs.existsSync(path.join(repoWorkDir, "after"))
    ? path.join(repoWorkDir, "after")
    : path.join(repoWorkDir, "repo", "after");
  for (const [side, root] of [
    ["before", beforeDir],
    ["after", afterDir],
  ] as const) {
    const packageFile = resolveInside(root, path.join(packageRoot, "package.json"), "Paketinput");
    if (fs.existsSync(packageFile)) {
      addSourceFile(unit, `inputs/package/${side}/package.json`, packageFile);
    }
  }
  return true;
}

function planRun(
  units: Map<string, PromotionUnit>,
  warnings: string[],
  repoRoot: string,
  workRoot: string,
  repoWorkDir: string,
  runDir: string,
  promptIndex: () => Map<string, string>,
): boolean {
  const resultFile = path.join(runDir, "run-result.json");
  const result = readJson(resultFile);
  const repo = result.repo;
  const symbolId = result.symbol?.id;
  if (!isRepoName(repo) || typeof symbolId !== "string" || !symbolId.trim()) {
    throw new Error(`Run besitzt keine eindeutige Repo-/Symbolidentitaet: ${resultFile}`);
  }
  if (repoSlug(repo) !== path.basename(repoWorkDir)) {
    throw new Error(`Run-Repo passt nicht zum Work-Verzeichnis: ${resultFile}`);
  }
  const schema = result.schemaVersion;
  if (schema !== undefined && !/^version-run-result-v\d+$/.test(schema)) {
    throw new Error(`Unbekanntes Versions-Run-Schema in ${resultFile}: ${String(schema)}`);
  }
  if (schema === undefined) warnings.push(`Legacy-Run ohne schemaVersion: ${resultFile}`);
  const explicitExperiment = result.experiment?.id;
  const experimentId =
    typeof explicitExperiment === "string" && explicitExperiment.trim()
      ? explicitExperiment.trim()
      : `version-${repoSlug(repo)}`;
  if (!/^[A-Za-z0-9._-]+$/.test(experimentId)) {
    throw new Error(`Ungueltige Experiment-ID in ${resultFile}: ${experimentId}`);
  }
  const identity = {
    experimentId,
    repo,
    symbolId,
    matrixCellId: result.matrix?.cellId ?? null,
    replicate: result.config?.replicate ?? 1,
  };
  let targetRelative = path.posix.join(
    "runs",
    experimentId,
    "tasks",
    repoSlug(repo),
    taskName(symbolId, identity),
  );
  const resultDigest = fileDigest(resultFile);
  const plannedTarget = resolveInside(repoRoot, targetRelative, "Promotion-Ziel");
  const plannedResult = units.get(plannedTarget)?.files.get("run-result.json");
  const existingResult = path.join(plannedTarget, "run-result.json");
  const collides =
    (plannedResult && plannedResult.sha256 !== resultDigest.sha256) ||
    (fs.existsSync(existingResult) && fileDigest(existingResult).sha256 !== resultDigest.sha256);
  const resolvedIdentity = collides
    ? { ...identity, runFingerprintSha256: resultDigest.sha256 }
    : identity;
  if (collides) {
    targetRelative = path.posix.join(
      "runs",
      experimentId,
      "tasks",
      repoSlug(repo),
      taskName(symbolId, resolvedIdentity),
    );
  }
  const unit = makeUnit(units, "experiment-task", repoRoot, targetRelative, resolvedIdentity);
  unit.sources.add(sourceLabel(workRoot, runDir));
  addSourceFile(unit, "run-result.json", resultFile);
  const hasReproducibleInputs = addReproducibleInputs(unit, repoWorkDir, result);
  const log = path.join(runDir, "run-log.txt");
  if (fs.existsSync(log)) addSourceFile(unit, "run-log.txt", log);
  else throw new Error(`Finalisierter Run besitzt kein run-log.txt: ${runDir}`);
  const directPrompt = path.join(runDir, "prompt.txt");
  const promptKey = `${result.prompt?.systemSha256 ?? ""}:${result.prompt?.initialSha256 ?? ""}`;
  const prompt = fs.existsSync(directPrompt) ? directPrompt : promptIndex().get(promptKey);
  if (prompt && result.prompt?.systemSha256 && result.prompt?.initialSha256) {
    const payload = promptPayload(prompt);
    if (
      !payload ||
      payload.systemSha256 !== result.prompt.systemSha256 ||
      payload.initialSha256 !== result.prompt.initialSha256
    ) {
      throw new Error(`Prompt stimmt nicht mit run-result.json ueberein: ${prompt}`);
    }
  }
  if (prompt) addSourceFile(unit, "prompt.txt", prompt);
  else if (hasReproducibleInputs) {
    addGeneratedFile(unit, "inputs/prompt-availability.json", {
      schemaVersion: "version-promoted-prompt-availability-v1",
      exactPromptAvailable: false,
      reason: "legacy-run-without-prompt-hash",
      replacement: "Immutable symbol, package, source, model-output and test inputs are preserved.",
    });
  } else unit.missing.add("prompt.txt");
  const artifactsDir = path.join(runDir, "artifacts");
  let recovered = false;
  if (fs.existsSync(artifactsDir)) {
    verifySourceArtifactManifest(runDir, result);
    unit.provenance.runArtifacts = "verified-by-source-manifest";
    addDirectory(unit, "artifacts", artifactsDir);
  } else {
    recovered = recoverLegacyArtifacts(unit, repoWorkDir, runDir, result);
    if (!recovered) unit.missing.add("artifacts/");
  }
  const rawDir = path.join(runDir, "raw");
  if (fs.existsSync(rawDir)) addDirectory(unit, "raw", rawDir);
  const manifestPath = path.join(repoRoot, "runs", experimentId, "experiment.json");
  if (explicitExperiment && !fs.existsSync(manifestPath)) {
    warnings.push(`Experiment-Manifest fehlt fuer ${experimentId}: ${manifestPath}`);
  }
  return recovered;
}

function frameworkOf(value: any): "vue" | "react" | null {
  if (value?.framework === "vue" || value?.framework === "react") return value.framework;
  if (typeof value?.direction === "string") {
    if (value.direction.toLowerCase().startsWith("vue")) return "vue";
    if (value.direction.toLowerCase().startsWith("react")) return "react";
  }
  return null;
}

function qualificationDocument(file: string): JsonDocument {
  const value = readJson(file);
  const repo = value.repo ?? value.candidate;
  const framework = frameworkOf(value);
  if (!isRepoName(repo) || !framework) {
    throw new Error(`Qualification-Artefakt ohne Repo/Framework: ${file}`);
  }
  const beforeSha = value.before?.sha ?? value.pair?.beforeSha ?? null;
  const afterSha = value.after?.sha ?? value.pair?.afterSha ?? null;
  return {
    file,
    name: path.basename(file) as JsonDocument["name"],
    value,
    repo,
    framework,
    beforeSha: COMMIT_PATTERN.test(String(beforeSha)) ? beforeSha : null,
    afterSha: COMMIT_PATTERN.test(String(afterSha)) ? afterSha : null,
    policyVersion: Number.isInteger(value.policyVersion) ? value.policyVersion : null,
  };
}

function evidenceKey(document: JsonDocument, documents: JsonDocument[]): string {
  if (!document.beforeSha || !document.afterSha) {
    return `legacy-${fileDigest(document.file).sha256.slice(0, 16)}`;
  }
  const matchingPolicies = documents
    .filter(
      (entry) =>
        entry.beforeSha === document.beforeSha &&
        entry.afterSha === document.afterSha &&
        entry.policyVersion !== null,
    )
    .map((entry) => entry.policyVersion!);
  const policy =
    document.policyVersion ?? (matchingPolicies.length ? Math.max(...matchingPolicies) : null);
  return `${document.beforeSha}--${document.afterSha}--${policy === null ? "policy-unversioned" : `policy-v${policy}`}`;
}

function planQualification(
  units: Map<string, PromotionUnit>,
  repoRoot: string,
  workRoot: string,
  repoWorkDir: string,
): void {
  const documents = (["validation.json", "preflight-symbols.json", "symbols.json"] as const)
    .map((name) => path.join(repoWorkDir, name))
    .filter((file) => fs.existsSync(file))
    .map(qualificationDocument);
  if (documents.length === 0) return;
  const documentUnits = new Map<JsonDocument, PromotionUnit>();
  for (const document of documents) {
    if (repoSlug(document.repo) !== path.basename(repoWorkDir)) {
      throw new Error(`Qualification-Repo passt nicht zum Work-Verzeichnis: ${document.file}`);
    }
    const dataDir = frameworkSpec(document.framework).slug;
    const key = evidenceKey(document, documents);
    const targetRelative = path.posix.join(
      "decisions/candidates/version-migrations",
      dataDir,
      "evidence",
      repoSlug(document.repo),
      key,
    );
    const unit = makeUnit(units, "qualification-evidence", repoRoot, targetRelative, {
      repo: document.repo,
      framework: document.framework,
      beforeSha: document.beforeSha,
      afterSha: document.afterSha,
      policy: key.split("--").at(-1),
    });
    unit.sources.add(sourceLabel(workRoot, repoWorkDir));
    addSourceFile(unit, document.name, document.file);
    documentUnits.set(document, unit);
  }
  const logsDir = path.join(repoWorkDir, "logs");
  if (!fs.existsSync(logsDir)) return;
  const validation = documents.find((document) => document.name === "validation.json");
  const preferred =
    validation ??
    [...documents].sort((a, b) => (b.policyVersion ?? -1) - (a.policyVersion ?? -1))[0];
  documentUnits.get(preferred)!.provenance.reports = "unverified-workdir-association";
  addDirectory(documentUnits.get(preferred)!, "reports", logsDir);
}

function promotionManifest(unit: PromotionUnit): Buffer {
  const files = [...unit.files.entries()]
    .map(([filePath, file]) => ({
      path: filePath,
      sha256: file.sha256,
      bytes: file.bytes,
      ...(file.contentEncoding
        ? {
            contentEncoding: file.contentEncoding,
            sourceSha256: file.sourceSha256,
            sourceBytes: file.sourceBytes,
          }
        : {}),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return Buffer.from(
    `${JSON.stringify(
      {
        schemaVersion: "version-artifact-promotion-v1",
        kind: unit.kind,
        identity: unit.identity,
        sources: [...unit.sources].sort(),
        provenance: unit.provenance,
        missing: [...unit.missing].sort(),
        files,
        aggregateSha256: sha256Bytes(JSON.stringify(files)),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

function expectedFiles(unit: PromotionUnit): Map<string, PlannedFile> {
  const files = new Map(unit.files);
  const manifest = promotionManifest(unit);
  files.set("promotion-manifest.json", {
    content: manifest,
    sha256: sha256Bytes(manifest),
    bytes: manifest.length,
  });
  return files;
}

type ExistingTarget = "absent" | "unchanged" | "manifest-only";

function validateExistingTarget(unit: PromotionUnit): ExistingTarget {
  if (!fs.existsSync(unit.targetDir)) return "absent";
  if (!fs.statSync(unit.targetDir).isDirectory()) {
    throw new Error(`Promotion-Ziel ist kein Verzeichnis: ${unit.targetDir}`);
  }
  const expected = expectedFiles(unit);
  const actualPaths = walkFiles(unit.targetDir);
  const expectedPaths = [...expected.keys()].sort();
  if (JSON.stringify(actualPaths) !== JSON.stringify(expectedPaths)) {
    throw new Error(`Vorhandenes Promotion-Ziel weicht im Dateisatz ab: ${unit.targetRelative}`);
  }
  let manifestOnly = false;
  for (const [relative, file] of expected) {
    const actual = fileDigest(path.join(unit.targetDir, relative));
    if (actual.sha256 !== file.sha256 || actual.bytes !== file.bytes) {
      if (relative === "promotion-manifest.json") {
        manifestOnly = true;
        continue;
      }
      throw new Error(`Vorhandenes Promotion-Ziel kollidiert: ${unit.targetRelative}/${relative}`);
    }
  }
  return manifestOnly ? "manifest-only" : "unchanged";
}

function validateSources(units: PromotionUnit[]): void {
  for (const unit of units) {
    for (const file of unit.files.values()) {
      if (!file.sourcePath) continue;
      const current = fileDigest(file.sourcePath);
      const expectedSha256 = file.sourceSha256 ?? file.sha256;
      const expectedBytes = file.sourceBytes ?? file.bytes;
      if (current.sha256 !== expectedSha256 || current.bytes !== expectedBytes) {
        throw new Error(`Artefaktquelle wurde seit der Planung veraendert: ${file.sourcePath}`);
      }
    }
  }
}

function stageUnit(unit: PromotionUnit): string {
  const parent = path.dirname(unit.targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const staging = `${unit.targetDir}.tmp-${process.pid}-${sha256Bytes(unit.targetRelative).slice(0, 8)}`;
  if (fs.existsSync(staging)) throw new Error(`Staging-Ziel existiert bereits: ${staging}`);
  fs.mkdirSync(staging, { recursive: true });
  try {
    for (const [relative, file] of expectedFiles(unit)) {
      const target = resolveInside(staging, relative, "Staging-Ziel");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (file.content) {
        fs.writeFileSync(target, file.content);
      } else if (file.sourcePath) {
        fs.copyFileSync(file.sourcePath, target);
      } else {
        throw new Error(`Geplantes Artefakt besitzt weder Quelle noch Inhalt: ${relative}`);
      }
      const written = fileDigest(target);
      if (written.sha256 !== file.sha256 || written.bytes !== file.bytes) {
        throw new Error(`Gestagtes Artefakt stimmt nicht mit dem Plan ueberein: ${target}`);
      }
    }
    return staging;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function refreshManifest(unit: PromotionUnit): void {
  const target = path.join(unit.targetDir, "promotion-manifest.json");
  const temporary = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, promotionManifest(unit));
  fs.renameSync(temporary, target);
}

/** Der Promotion-Index ist Laufdatum, nicht Code: er gehört in die externe Datenwurzel. */
export function promotionIndexPath(): string {
  return path.join(researchDataRoot(), "artifact-promotion-index.json");
}

function rebuildIndexes(repoRoot: string): void {
  const manifests: string[] = [];
  const visit = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    const manifest = path.join(dir, "promotion-manifest.json");
    if (fs.existsSync(manifest)) {
      manifests.push(path.relative(repoRoot, manifest).split(path.sep).join("/"));
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".cache-"))
        continue;
      visit(path.join(dir, entry.name));
    }
  };
  visit(path.join(repoRoot, "runs"));
  for (const framework of PROMOTED_FRAMEWORKS) {
    visit(
      path.join(
        repoRoot,
        "decisions",
        "candidates",
        "version-migrations",
        frameworkSpec(framework).slug,
        "evidence",
      ),
    );
  }
  manifests.sort();
  const entries = manifests.map((relative) => {
    const absolute = path.join(repoRoot, relative);
    const value = readJson(absolute);
    return {
      kind: value.kind,
      path: relative,
      manifestSha256: fileDigest(absolute).sha256,
      aggregateSha256: value.aggregateSha256,
      identity: value.identity,
    };
  });
  writeJsonAtomic(promotionIndexPath(), {
    schemaVersion: "version-artifact-promotion-index-v1",
    entries,
    aggregateSha256: sha256Bytes(JSON.stringify(entries)),
  });
}

export function buildPromotionPlan(options: {
  repoRoot: string;
  workRoots: string[];
}): PromotionPlan {
  const repoRoot = path.resolve(options.repoRoot);
  const workRoots = [...new Set(options.workRoots.map((root) => path.resolve(root)))];
  if (workRoots.length === 0) throw new Error("Mindestens eine --work-Wurzel ist erforderlich");
  const units = new Map<string, PromotionUnit>();
  const warnings: string[] = [];
  let recoveredLegacySnapshots = 0;
  for (const workRoot of workRoots) {
    for (const repoWorkDir of discoverRepoWorkDirs(workRoot)) {
      const runsDir = path.join(repoWorkDir, "runs");
      if (fs.existsSync(runsDir)) {
        const promptIndex = lazyPromptIndex(runsDir);
        for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
          const runDir = path.join(runsDir, entry.name);
          if (!entry.isDirectory() || !fs.existsSync(path.join(runDir, "run-result.json")))
            continue;
          if (planRun(units, warnings, repoRoot, workRoot, repoWorkDir, runDir, promptIndex)) {
            recoveredLegacySnapshots += 1;
          }
        }
      }
      planQualification(units, repoRoot, workRoot, repoWorkDir);
    }
  }
  const plannedUnits = [...units.values()].sort((a, b) =>
    a.targetRelative.localeCompare(b.targetRelative),
  );
  return {
    repoRoot,
    workRoots,
    units: plannedUnits,
    warnings: [...new Set(warnings)].sort(),
    counts: {
      experimentTasks: plannedUnits.filter((unit) => unit.kind === "experiment-task").length,
      qualificationSnapshots: plannedUnits.filter((unit) => unit.kind === "qualification-evidence")
        .length,
      files: plannedUnits.reduce((sum, unit) => sum + unit.files.size + 1, 0),
      bytes: plannedUnits.reduce(
        (sum, unit) =>
          sum +
          [...unit.files.values()].reduce((fileSum, file) => fileSum + file.bytes, 0) +
          promotionManifest(unit).length,
        0,
      ),
      recoveredLegacySnapshots,
      missingExpectedFiles: plannedUnits.reduce((sum, unit) => sum + unit.missing.size, 0),
    },
  };
}

export function applyPromotionPlan(
  plan: PromotionPlan,
  options: { rebuildIndex?: boolean } = {},
): PromotionApplyResult {
  const useLock = options.rebuildIndex !== false;
  const lockDir = path.join(plan.repoRoot, ".artifact-promotion.lock");
  if (useLock) {
    try {
      fs.mkdirSync(lockDir);
    } catch {
      throw new Error(`Eine andere Artefakt-Promotion ist aktiv: ${lockDir}`);
    }
  }
  const staged = new Map<PromotionUnit, string>();
  try {
    const existing = new Map<PromotionUnit, ExistingTarget>();
    for (const unit of plan.units) existing.set(unit, validateExistingTarget(unit));
    validateSources(plan.units);
    for (const unit of plan.units) {
      if (existing.get(unit) === "absent") staged.set(unit, stageUnit(unit));
    }

    const created: string[] = [];
    const unchanged: string[] = [];
    const refreshedManifests: string[] = [];
    for (const unit of plan.units) {
      const state = existing.get(unit);
      if (state === "unchanged") unchanged.push(unit.targetRelative);
      else if (state === "manifest-only") {
        refreshManifest(unit);
        refreshedManifests.push(unit.targetRelative);
      } else {
        fs.renameSync(staged.get(unit)!, unit.targetDir);
        staged.delete(unit);
        created.push(unit.targetRelative);
      }
    }
    if (options.rebuildIndex !== false) rebuildIndexes(plan.repoRoot);
    return { created, unchanged, refreshedManifests };
  } finally {
    for (const staging of staged.values()) fs.rmSync(staging, { recursive: true, force: true });
    if (useLock) fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

export function promoteCompletedRun(options: {
  repoRoot: string;
  workRoot: string;
  repoWorkDir: string;
  runDir: string;
}): string {
  const units = new Map<string, PromotionUnit>();
  planRun(
    units,
    [],
    path.resolve(options.repoRoot),
    path.resolve(options.workRoot),
    path.resolve(options.repoWorkDir),
    path.resolve(options.runDir),
    lazyPromptIndex(path.join(path.resolve(options.repoWorkDir), "runs")),
  );
  const plan: PromotionPlan = {
    repoRoot: path.resolve(options.repoRoot),
    workRoots: [path.resolve(options.workRoot)],
    units: [...units.values()],
    warnings: [],
    counts: {
      experimentTasks: 1,
      qualificationSnapshots: 0,
      files: 0,
      bytes: 0,
      recoveredLegacySnapshots: 0,
      missingExpectedFiles: 0,
    },
  };
  const result = applyPromotionPlan(plan, { rebuildIndex: false });
  return result.created[0] ?? result.unchanged[0] ?? result.refreshedManifests[0];
}
