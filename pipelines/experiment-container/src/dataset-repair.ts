#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  datasetBundleSha256,
  flag,
  hashFile,
  inventoryFiles,
  parseMigrationCorpus,
  readJsonFile,
  requiredFlag,
  researchCandidatesRoot,
  stableJsonSha256,
  verifyDatasetBundle,
  writeJsonAtomic,
  type DatasetBundleManifest,
} from "../../experiment-core/src/index.js";
import { verifySealedSourceEligibility } from "../../harness/shared/source-eligibility.js";
import { copyTree } from "./copy-tree.js";
import { FEASIBILITY_SCHEMA, type TaskFeasibility } from "./feasibility-check.js";
import { PackageLockStore } from "./package-lock-generation.js";
import { stageDependencyInputs } from "./stage-dependency-inputs.js";
import { frameworkDependencyKey, type CompiledTask } from "./task-compilers.js";

export const DATASET_REPAIR_SCHEMA = "framework-dataset-repair-v1";

export interface DatasetRepairSpec {
  schemaVersion: typeof DATASET_REPAIR_SCHEMA;
  datasetId: string;
  from: { datasetId: string; datasetBundleSha256: string };
  evidence: Array<{ report: string; sha256: string }>;
  seals: Record<string, SealRepair>;
  reseal?: ResealSwap;
}

/**
 * Tauscht Seals gegen modellfrei neu versiegelte Fassungen (gleiche Test-Hashes, neue Gates).
 * `root` ist relativ zur Kandidatenwurzel und gilt für alle Einträge ohne eigenes `root`;
 * `metaSha256` bindet jede eingetauschte Fassung.
 */
export interface ResealSwap {
  root: string;
  seals: Array<{ sealId: string; metaSha256: string; root?: string }>;
}

export type LockChoice = "keep-source" | "seal" | "generate";

/**
 * Bei unveränderter package.json bleibt das Lockfile der Quelle, damit sich keine
 * Abhängigkeitsversion verschiebt; neu versiegelte Seals tragen sonst frisch aufgelöste Locks.
 * Ein Seal-Lock, dessen Wurzeleintrag nicht zur package.json passt, würde `npm ci` brechen und
 * wird deshalb neu aufgelöst.
 */
export function chooseLock(options: {
  packageJsonUnchanged: boolean;
  sealHasLock: boolean;
}): LockChoice {
  if (options.packageJsonUnchanged) return "keep-source";
  return options.sealHasLock ? "seal" : "generate";
}

const LOCK_DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export function lockMatchesPackageJson(packageJsonPath: string, lockPath: string): boolean {
  if (!fs.existsSync(lockPath)) return false;
  const pkg = readJsonFile<Record<string, unknown>>(packageJsonPath);
  const lock = readJsonFile<{ packages?: Record<string, Record<string, unknown>> }>(lockPath);
  const root = lock.packages?.[""];
  if (!root) return false;
  return LOCK_DEP_FIELDS.every(
    (field) => stableJson(pkg[field] ?? {}) === stableJson(root[field] ?? {}),
  );
}

function stableJson(value: unknown): string {
  const record = value as Record<string, unknown>;
  return JSON.stringify(
    Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((k) => [k, record[k]]),
    ),
  );
}

export function validateResealSwap(swap: ResealSwap, sealIds: ReadonlySet<string>): void {
  const seen = new Set<string>();
  for (const { sealId, metaSha256, root } of swap.seals) {
    if (!sealIds.has(sealId)) throw new Error(`Tausch nennt unbekannten Seal: ${sealId}`);
    if (
      root !== undefined &&
      (!root || path.isAbsolute(root) || root.split(/[\\/]/).includes(".."))
    ) {
      throw new Error(`Ungültige Tausch-Wurzel: ${sealId} (${root})`);
    }
    if (seen.has(sealId)) throw new Error(`Seal doppelt im Tausch: ${sealId}`);
    if (!/^[0-9a-f]{64}$/.test(metaSha256)) throw new Error(`Ungültiger metaSha256: ${sealId}`);
    seen.add(sealId);
  }
}

export interface SealRepair {
  noCheckFiles?: string[];
  runtimeStubs?: string[];
  packageStubs?: string[];
  defines?: Record<string, string>;
  replacements?: Array<{ file: string; search: string; replace: string }>;
  aliases?: Array<{ prefix: string; target: string }>;
}

/** Reparatur des neu versiegelten Seals (z. B. Paket-Stubs der Bereitstellung) mit einer zweiten
 *  Reparatur vereinigen (Listen als Vereinigung); widersprüchliche `defines` sind ein Fehler. */
export function mergeSealRepairs(
  sealId: string,
  sealed: SealRepair | undefined,
  inherited: SealRepair | undefined,
): SealRepair | undefined {
  if (!sealed) return inherited;
  if (!inherited) return sealed;
  const union = (a?: string[], b?: string[]) =>
    a || b ? [...new Set([...(a ?? []), ...(b ?? [])])].sort() : undefined;
  const byJson = <T>(a?: T[], b?: T[]) => {
    if (!a && !b) return undefined;
    const seen = new Map<string, T>();
    for (const entry of [...(a ?? []), ...(b ?? [])]) seen.set(JSON.stringify(entry), entry);
    return [...seen.values()];
  };
  const defines = { ...sealed.defines };
  for (const [name, value] of Object.entries(inherited.defines ?? {})) {
    if (name in defines && defines[name] !== value)
      throw new Error(`Widersprüchliche Reparatur (defines.${name}): ${sealId}`);
    defines[name] = value;
  }
  const merged: SealRepair = {
    noCheckFiles: union(sealed.noCheckFiles, inherited.noCheckFiles),
    runtimeStubs: union(sealed.runtimeStubs, inherited.runtimeStubs),
    packageStubs: union(sealed.packageStubs, inherited.packageStubs),
    defines: Object.keys(defines).length ? defines : undefined,
    replacements: byJson(sealed.replacements, inherited.replacements),
    aliases: byJson(sealed.aliases, inherited.aliases),
  };
  return Object.fromEntries(
    Object.entries(merged).filter(([, value]) => value !== undefined),
  ) as SealRepair;
}

/** Reparatur eines getauschten (neu versiegelten) Seals. Ein Eintrag unter `spec.seals` ersetzt
 *  die aus dem Quell-Bündel übernommene Reparatur vollständig und kann deren Einträge damit auch
 *  entfernen (`{}` = keine geerbte Reparatur); ohne Eintrag wird die übernommene geerbt. Was der
 *  Reseal selbst in `scaffoldRepair` schreibt (Paket-Stubs der Bereitstellung), bleibt immer
 *  erhalten: Die Gates des neuen Seals liefen mit genau diesen Stubs. */
export function resealedRepair(
  sealId: string,
  sealed: SealRepair | undefined,
  specEntry: SealRepair | undefined,
  inherited: SealRepair | undefined,
): SealRepair | undefined {
  return mergeSealRepairs(sealId, sealed, specEntry ?? inherited);
}

interface FeasibilityReport {
  schemaVersion: string;
  tasks: TaskFeasibility[];
}

export function sealIdOfTask(taskId: string, sealIds: ReadonlySet<string>): string {
  if (sealIds.has(taskId)) return taskId;
  const withoutReplicate = taskId.replace(/__r\d+$/, "");
  if (sealIds.has(withoutReplicate)) return withoutReplicate;
  throw new Error(`Task ohne Seal im Bundle: ${taskId}`);
}

export function noCheckFilesFromReport(
  report: FeasibilityReport,
  sealIds: ReadonlySet<string>,
): Map<string, string[]> {
  if (report.schemaVersion !== FEASIBILITY_SCHEMA) {
    throw new Error(`Unbekanntes Machbarkeitsschema: ${report.schemaVersion}`);
  }
  const bySeal = new Map<string, Set<string>>();
  for (const task of report.tasks) {
    if (task.status === "deps-fehlen" || task.status === "infrastruktur") {
      throw new Error(`Task ${task.taskId} wurde nicht geprüft (${task.status})`);
    }
    const files = task.diagnostics.filter((d) => !d.editable).map((d) => d.file);
    if (!files.length) continue;
    const sealId = sealIdOfTask(task.taskId, sealIds);
    const entry = bySeal.get(sealId) ?? new Set<string>();
    for (const file of files) entry.add(file);
    bySeal.set(sealId, entry);
  }
  return new Map([...bySeal].map(([sealId, files]) => [sealId, [...files].sort()]));
}

export function mergeRepairSpec(
  base: DatasetRepairSpec,
  additions: Map<string, string[]>,
  evidence: { report: string; sha256: string },
): DatasetRepairSpec {
  const seals = structuredClone(base.seals);
  for (const [sealId, files] of additions) {
    const merged = new Set([...(seals[sealId]?.noCheckFiles ?? []), ...files]);
    seals[sealId] = { ...seals[sealId], noCheckFiles: [...merged].sort() };
  }
  return {
    ...base,
    evidence: [...base.evidence, evidence],
    seals: Object.fromEntries(Object.entries(seals).sort(([a], [b]) => a.localeCompare(b))),
  };
}

export async function deriveRepairedBundle(options: {
  fromRoot: string;
  spec: DatasetRepairSpec;
  outRoot: string;
  resealRoot?: string;
  packageLocks?: PackageLockStore;
}): Promise<DatasetBundleManifest> {
  const source = verifyDatasetBundle(options.fromRoot);
  const { spec } = options;
  if (spec.schemaVersion !== DATASET_REPAIR_SCHEMA) {
    throw new Error(`Unbekanntes Reparaturschema: ${spec.schemaVersion}`);
  }
  if (
    spec.from.datasetId !== source.datasetId ||
    spec.from.datasetBundleSha256 !== source.datasetBundleSha256
  ) {
    throw new Error(
      `Reparatur bindet ${spec.from.datasetId}@${spec.from.datasetBundleSha256}, Quelle ist ${source.datasetId}@${source.datasetBundleSha256}`,
    );
  }
  if (fs.existsSync(options.outRoot) && fs.readdirSync(options.outRoot).length) {
    throw new Error(`Zielverzeichnis ist nicht leer: ${options.outRoot}`);
  }
  const sealIds = new Set(source.seals.map((seal) => seal.sealId));
  for (const sealId of Object.keys(spec.seals)) {
    if (!sealIds.has(sealId)) throw new Error(`Reparatur nennt unbekannten Seal: ${sealId}`);
  }
  const swap = spec.reseal;
  const resealRoot = swap
    ? path.resolve(options.resealRoot ?? path.join(researchCandidatesRoot(), swap.root))
    : null;
  if (swap) validateResealSwap(swap, sealIds);
  const swapped = new Set(swap?.seals.map((entry) => entry.sealId) ?? []);
  fs.mkdirSync(options.outRoot, { recursive: true });
  for (const entry of fs.readdirSync(options.fromRoot)) {
    if (entry === "manifest.json") continue;
    if (swap && entry === source.dependencyInputs.path) continue;
    fs.cpSync(path.join(options.fromRoot, entry), path.join(options.outRoot, entry), {
      recursive: true,
    });
  }
  const seals = source.seals.map((seal) => ({ ...seal }));
  if (swap && resealRoot) {
    const bySeal = new Map(swap.seals.map((entry) => [entry.sealId, entry]));
    const packageLocks = options.packageLocks ?? new PackageLockStore();
    for (const seal of seals) {
      const entry = bySeal.get(seal.sealId);
      if (!entry) continue;
      const { metaSha256 } = entry;
      const sealedDir = path.join(
        entry.root ? path.resolve(researchCandidatesRoot(), entry.root) : resealRoot,
        seal.sealId,
      );
      const actual = hashFile(path.join(sealedDir, "meta.json"));
      if (actual !== metaSha256) {
        throw new Error(`Neu versiegelter Seal weicht ab: ${seal.sealId} (${actual})`);
      }
      if (!verifySealedSourceEligibility(sealedDir)) {
        throw new Error(`Neu versiegelter Seal ohne Quell-Eligibility: ${seal.sealId}`);
      }
      const target = path.join(options.outRoot, seal.path);
      const scaffold = path.join(target, "target_scaffold");
      const oldPackageJson = fs.readFileSync(path.join(scaffold, "package.json"));
      const oldLock = fs.readFileSync(path.join(scaffold, "package-lock.json"));
      const oldRepair = readJsonFile<{ scaffoldRepair?: SealRepair }>(
        path.join(target, "meta.json"),
      ).scaffoldRepair;
      fs.rmSync(target, { recursive: true, force: true });
      copyTree(sealedDir, target, {
        skipDirectories: new Set([".git", "node_modules"]),
        symlinks: "reject",
        label: "Neu versiegeltes Bündel",
      });
      const metaPath = path.join(target, "meta.json");
      const sealedMeta = readJsonFile<Record<string, unknown> & { scaffoldRepair?: SealRepair }>(
        metaPath,
      );
      const repair = resealedRepair(
        seal.sealId,
        sealedMeta.scaffoldRepair,
        spec.seals[seal.sealId],
        oldRepair,
      );
      if (repair !== undefined)
        writeJsonAtomic(metaPath, { ...sealedMeta, scaffoldRepair: repair });
      const packageJsonPath = path.join(scaffold, "package.json");
      const lockPath = path.join(scaffold, "package-lock.json");
      const choice = chooseLock({
        packageJsonUnchanged:
          Buffer.compare(oldPackageJson, fs.readFileSync(packageJsonPath)) === 0,
        sealHasLock: lockMatchesPackageJson(packageJsonPath, lockPath),
      });
      if (choice === "keep-source") {
        fs.writeFileSync(lockPath, oldLock);
      } else if (choice === "seal") {
        seal.packageLockSource = "seal";
      } else {
        const job = { sealId: seal.sealId, packageJsonPath };
        await packageLocks.prepare([job], { concurrency: 1 });
        fs.copyFileSync(packageLocks.resolve(job).lockfilePath, lockPath);
        seal.packageLockSource = "plan-generated";
      }
      seal.packageLockSha256 = hashFile(lockPath);
    }
  }
  for (const seal of source.seals) {
    const repair = spec.seals[seal.sealId];
    if (!repair || swapped.has(seal.sealId)) continue;
    const metaPath = path.join(options.outRoot, seal.path, "meta.json");
    const meta = readJsonFile<Record<string, unknown>>(metaPath);
    if (meta.scaffoldRepair !== undefined) {
      throw new Error(`Seal trägt bereits eine Reparatur: ${seal.sealId}`);
    }
    fs.chmodSync(metaPath, 0o644);
    writeJsonAtomic(metaPath, { ...meta, scaffoldRepair: repair });
  }
  let dependencyInputs = source.dependencyInputs;
  if (swap) {
    const compiled: CompiledTask[] = seals.map((seal) => {
      const meta = readJsonFile<Record<string, unknown>>(
        path.join(options.outRoot, seal.path, "meta.json"),
      );
      return {
        taskId: seal.sealId,
        taskPath: `tasks/${seal.sealId}/task.json`,
        workspaceLayerPath: `workspaces/${seal.sealId}/tree`,
        dependency: {
          key: frameworkDependencyKey(String(meta.targetFramework), seal.packageLockSha256),
          mode: "install",
          sourceRoot: path.join(options.outRoot, seal.path, "target_scaffold"),
          runtimeVersions: [],
        },
      };
    });
    dependencyInputs = {
      path: source.dependencyInputs.path,
      evidenceSha256: stageDependencyInputs(
        path.join(options.outRoot, source.dependencyInputs.path),
        compiled,
      ),
    };
  }
  const corpusPath = path.join(options.outRoot, source.corpus.corpusPath);
  const corpus = readJsonFile<Record<string, unknown>>(corpusPath);
  fs.chmodSync(corpusPath, 0o644);
  writeJsonAtomic(corpusPath, { ...corpus, corpusId: spec.datasetId });
  writeJsonAtomic(path.join(options.outRoot, "repair.json"), spec);

  const files = inventoryFiles(options.outRoot, new Set(["manifest.json"]));
  const manifest: DatasetBundleManifest = {
    ...source,
    datasetId: spec.datasetId,
    createdAt: new Date().toISOString(),
    corpus: {
      ...source.corpus,
      corpusSha256: stableJsonSha256(parseMigrationCorpus(readJsonFile(corpusPath))),
    },
    seals,
    dependencyInputs,
    files,
    datasetBundleSha256: datasetBundleSha256(files),
  };
  writeJsonAtomic(path.join(options.outRoot, "manifest.json"), manifest);
  return verifyDatasetBundle(options.outRoot);
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode === "spec") {
    const fromRoot = path.resolve(requiredFlag("from"));
    const reportPath = path.resolve(requiredFlag("report"));
    const out = path.resolve(requiredFlag("out"));
    const source = verifyDatasetBundle(fromRoot);
    const basePath = flag("merge");
    const base: DatasetRepairSpec = basePath
      ? readJsonFile<DatasetRepairSpec>(path.resolve(basePath))
      : {
          schemaVersion: DATASET_REPAIR_SCHEMA,
          datasetId: requiredFlag("dataset-id"),
          from: { datasetId: source.datasetId, datasetBundleSha256: source.datasetBundleSha256 },
          evidence: [],
          seals: {},
        };
    const additions = noCheckFilesFromReport(
      readJsonFile<FeasibilityReport>(reportPath),
      new Set(source.seals.map((seal) => seal.sealId)),
    );
    const spec = mergeRepairSpec(base, additions, {
      report: path.basename(path.dirname(reportPath)),
      sha256: hashFile(reportPath),
    });
    writeJsonAtomic(out, spec);
    console.log(`${Object.keys(spec.seals).length} Seals mit noCheckFiles -> ${out}`);
    return;
  }
  if (mode === "derive") {
    const lockCache = flag("lock-cache");
    const manifest = await deriveRepairedBundle({
      fromRoot: path.resolve(requiredFlag("from")),
      spec: readJsonFile<DatasetRepairSpec>(path.resolve(requiredFlag("spec"))),
      outRoot: path.resolve(requiredFlag("out")),
      packageLocks: lockCache ? new PackageLockStore({ root: path.resolve(lockCache) }) : undefined,
    });
    console.log(`${manifest.datasetId}\t${manifest.datasetBundleSha256}`);
    return;
  }
  throw new Error("Aufruf: dataset-repair.ts spec|derive …");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
