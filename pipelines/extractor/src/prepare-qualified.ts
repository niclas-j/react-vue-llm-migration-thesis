/**
 * Schritt 2 der additiven Framework-v2-Pipeline.
 *
 * Verwendet ausschließlich hashgebundene source-qualified Artefakte aus Schritt 1,
 * revalidiert deren commitgebundenen Repo-Cache und materialisiert daraus die Bündel.
 * Quellrepo-Installation, Quelltests, Discovery und Coverage werden nicht wiederholt.
 *
 * Ohne --materialize-only führt der Befehl anschließend den bestehenden Portier-Harness
 * (Testportierung -> C2/C3 -> Freeze) aus. Dieser Pfad benötigt den managed systemd wrapper.
 *
 * --cap-per-repo=<n> spiegelt das Cap der späteren Korpusziehung: Die Reihenfolge wird
 * rundenweise (je Repository erst das rangbeste Symbol, dann das zweitbeste …), und eine
 * Aufgabe startet nur, solange ihr Repository weniger als <n> versiegelte oder laufende
 * Symbole hat. Gescheiterte Portierungen geben ihren Platz frei, sodass Nachrücker desselben
 * Repositories zum Zug kommen. Im Dry-Run und in --materialize-only greift nur die
 * Reihenfolge, nicht die Cap-Regel: dort werden alle Aufgaben bis --limit materialisiert.
 *
 * Nachversiegelung: --cap-exempt=<datei> nennt Aufgaben (Task-Key oder `repo<TAB>symbolId` je
 * Zeile), die das Cap nicht blockiert (ihre Seals zählen dennoch); --only-cap-exempt beschränkt
 * den Lauf auf sie. --min-free-gb=<n> startet keine neue Aufgabe, wenn das Ausgabe-Dateisystem
 * weniger frei hat; --cleanup-bundles löscht das Arbeits-Scaffold eines Bündels nach seinem
 * Abschluss (Protokolle und port-result.json bleiben).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  hashFile,
  readJsonFile,
  resolveInside,
  walkFiles,
  writeJsonAtomic,
} from "../../experiment-core/src/fs.js";
import { frameworkPreparationRank } from "../../experiment-core/src/migration-lifecycle.js";
import { flag, hasFlag, num } from "../../experiment-core/src/cli-args.js";
import {
  FRAMEWORK_ELIGIBILITY_SCHEMA,
  FRAMEWORK_QUALIFICATION_INDEX_SCHEMA,
  type FrameworkEligibilityArtifact,
  type FrameworkRepositoryQualification,
  verifyFrameworkEligibility,
} from "./framework-eligibility.js";
import { materializeBundle } from "./materialize.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const EXTRACTOR_ROOT = path.resolve(HERE, "..");
const HARNESS_ROOT = path.resolve(EXTRACTOR_ROOT, "..", "harness");
const PREPARE_STATE_SCHEMA = "framework-prepare-state-v1";

interface QualificationIndex {
  schemaVersion: typeof FRAMEWORK_QUALIFICATION_INDEX_SCHEMA;
  runId: string;
  cacheRoot: string;
  repositories: Array<{
    repo: string;
    repoCommit: string;
    framework: "react" | "vue";
    direction: string;
    cacheKey: string;
    qualification: string;
  }>;
}

type PrepareStatus = "pending" | "materialized" | "sealed" | "excluded" | "failed" | "setup-error";

interface PrepareEntry {
  key: string;
  repo: string;
  symbolId: string;
  direction: string;
  eligibilityArtifact: string;
  eligibilitySha256: string;
  fingerprintSha256: string;
  bundleSha256?: string;
  bundleDir: string;
  status: PrepareStatus;
  sealId?: string;
  note?: string;
  updatedAt: string;
}

export interface PrepareState {
  schemaVersion: typeof PREPARE_STATE_SCHEMA;
  runId: string;
  qualificationRoot: string;
  cacheRoot: string;
  sealedRoot: string | null;
  capPerRepository: number | null;
  updatedAt: string;
  entries: PrepareEntry[];
}

/**
 * Reicht die explizite Phase-1-Konfiguration unverändert an jeden Portierlauf weiter.
 * Werte bleiben ein einzelnes Argument (--provider-routing ist ein JSON-String).
 */
export function frameworkPortTuningArgs(args: string[]): string[] {
  return [
    "maxout",
    "capN",
    "capM",
    "helper-cache",
    "provider-routing",
    "llm-max-attempts",
    "reasoning-max-tokens",
  ].flatMap((name) => {
    const value = flag(name, args);
    return value === undefined ? [] : [`--${name}=${value}`];
  });
}

interface ReihenfolgeAufgabe {
  key: string;
  repo: string;
}

/** Globale Hash-Rang-Reihenfolge; der Schlüssel bricht Gleichstände. */
export function rangReihenfolge<T extends ReihenfolgeAufgabe>(
  tasks: readonly T[],
  rank: (task: T) => string,
): T[] {
  return [...tasks].sort(
    (left, right) => rank(left).localeCompare(rank(right)) || left.key.localeCompare(right.key),
  );
}

/**
 * Rundenweise Reihenfolge: erst je Repository das rangbeste Symbol, dann das zweitbeste usw.
 * Sortierschlüssel ist (Runde, Rang, Schlüssel); die Runde ist die Position des Symbols
 * innerhalb seines Repositories.
 */
export function rundenweiseReihenfolge<T extends ReihenfolgeAufgabe>(
  tasks: readonly T[],
  rank: (task: T) => string,
): T[] {
  const runden = new Map<string, number>();
  return rangReihenfolge(tasks, rank)
    .map((task) => {
      const runde = runden.get(task.repo) ?? 0;
      runden.set(task.repo, runde + 1);
      return { task, runde };
    })
    .sort((left, right) => left.runde - right.runde)
    .map(({ task }) => task);
}

export interface StartZustand {
  /** Bereits an einen Worker übergebene Aufgaben. */
  vergeben: ReadonlySet<string>;
  /** Versiegelte plus aktuell laufende Symbole je Repository. */
  belegtProRepository: ReadonlyMap<string, number>;
  /** Aufgaben, die das Cap nicht blockiert (Nachversiegelung). */
  capAusgenommen?: ReadonlySet<string>;
}

/** Erste noch nicht vergebene Aufgabe, deren Repository unter dem Cap liegt. */
export function naechsteStartbare<T extends ReihenfolgeAufgabe>(
  tasks: readonly T[],
  zustand: StartZustand,
  cap: number | undefined,
): T | undefined {
  return tasks.find(
    (task) =>
      !zustand.vergeben.has(task.key) &&
      (cap === undefined ||
        zustand.capAusgenommen?.has(task.key) === true ||
        (zustand.belegtProRepository.get(task.repo) ?? 0) < cap),
  );
}

/** Aufgabenliste: je Zeile ein Task-Key oder `repo<TAB>symbolId`; `#`-Zeilen und Leerzeilen zählen nicht. */
export function parseTaskKeyList(text: string): Set<string> {
  const keys = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const tab = line.indexOf("\t");
    keys.add(tab < 0 ? line : taskKey(line.slice(0, tab), line.slice(tab + 1).trim()));
  }
  return keys;
}

/** Freier Platz des Dateisystems unter `dir` in GB (für Nicht-Root-Prozesse verfügbar). */
export function freeGigabytes(dir: string): number {
  const stats = fs.statfsSync(dir);
  return (stats.bavail * stats.bsize) / 1024 ** 3;
}

/** Arbeits-Scaffold eines abgeschlossenen Bündels entfernen; Protokolle bleiben. */
export function cleanupBundleWorkspace(bundleDir: string): void {
  fs.rmSync(path.join(bundleDir, "target_scaffold"), { recursive: true, force: true });
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function taskKey(repo: string, symbolId: string): string {
  const readable = `${repo.replace("/", "__")}--${symbolId}`
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .slice(0, 96);
  return `${readable}--${sha256(`${repo}\0${symbolId}`).slice(0, 12)}`;
}

function hashBundle(bundleDir: string): string {
  const manifest = walkFiles(bundleDir).map((relativePath) => ({
    path: relativePath.replaceAll(path.sep, "/"),
    sha256: hashFile(path.join(bundleDir, relativePath)),
  }));
  return sha256(JSON.stringify(manifest));
}

interface CachedFileHash {
  size: number;
  mtimeMs: number;
  sha256: string;
}

function cachedHashFile(cache: Map<string, CachedFileHash>, file: string): string {
  const stat = fs.statSync(file);
  const previous = cache.get(file);
  if (previous?.size === stat.size && previous.mtimeMs === stat.mtimeMs) {
    return previous.sha256;
  }
  const digest = hashFile(file);
  cache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, sha256: digest });
  return digest;
}

function gitHead(repoRoot: string): string {
  const result = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`Commitgebundener Repo-Cache ist kein Git-Checkout: ${repoRoot}`);
  }
  return result.stdout.trim();
}

export function readPrepareState(
  file: string,
  defaults: Omit<PrepareState, "updatedAt" | "entries">,
): PrepareState {
  if (!fs.existsSync(file)) {
    return {
      ...defaults,
      updatedAt: new Date().toISOString(),
      entries: [],
    };
  }
  const state = readJsonFile<PrepareState>(file);
  const sealedRootsConflict =
    state.sealedRoot !== null &&
    defaults.sealedRoot !== null &&
    path.resolve(state.sealedRoot) !== path.resolve(defaults.sealedRoot);
  const capConflict =
    (state.capPerRepository ?? null) !== null &&
    defaults.capPerRepository !== null &&
    state.capPerRepository !== defaults.capPerRepository;
  if (
    state.schemaVersion !== PREPARE_STATE_SCHEMA ||
    state.runId !== defaults.runId ||
    path.resolve(state.qualificationRoot) !== path.resolve(defaults.qualificationRoot) ||
    path.resolve(state.cacheRoot) !== path.resolve(defaults.cacheRoot) ||
    sealedRootsConflict ||
    capConflict
  ) {
    throw new Error("Vorhandener Prepare-State gehört zu einer anderen Konfiguration");
  }
  if (state.sealedRoot === null && defaults.sealedRoot !== null) {
    state.sealedRoot = defaults.sealedRoot;
  }
  if ((state.capPerRepository ?? null) === null) {
    state.capPerRepository = defaults.capPerRepository;
  }
  return state;
}

function saveState(file: string, state: PrepareState): void {
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(file, state);
}

function run(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
      env: {
        ...process.env,
        CI: "true",
        // Nodes experimentelles WebStorage (default-on ab v25) überschattet
        // jsdom/happy-dom-localStorage in allen vitest-Kindern (Gates C2/C3,
        // Budget A). Node-18-Quellrepos entfernen das Flag in repoRuntimeEnv.
        NODE_OPTIONS: Array.from(
          new Set([
            ...(process.env.NODE_OPTIONS?.split(/\s+/) ?? []),
            "--no-experimental-webstorage",
          ]),
        )
          .filter(Boolean)
          .join(" "),
      },
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`${command} endete mit ${signal ? `Signal ${signal}` : `Exit ${code ?? 1}`}`),
        );
    });
  });
}

function bindEligibilityToBundle(
  bundleDir: string,
  artifactPath: string,
  artifact: FrameworkEligibilityArtifact,
): void {
  const target = path.join(bundleDir, "source-eligibility.json");
  fs.copyFileSync(artifactPath, target);
  const metaPath = path.join(bundleDir, "meta.json");
  const meta = readJsonFile<Record<string, unknown>>(metaPath);
  writeJsonAtomic(metaPath, {
    ...meta,
    sourceEligibility: {
      schemaVersion: artifact.schemaVersion,
      runId: artifact.runId,
      artifact: "source-eligibility.json",
      sha256: hashFile(target),
      fingerprintSha256: artifact.input.fingerprintSha256,
    },
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const qualificationRaw = flag("qualification", args);
  const outRaw = flag("out", args);
  const runId = flag("run-id", args);
  const direction = flag("direction", args);
  const limit = num("limit", args) ?? Number.MAX_SAFE_INTEGER;
  const targetSealed = num("target-sealed", args) ?? Number.MAX_SAFE_INTEGER;
  const dryRun = hasFlag("dry-run", args);
  const materializeOnly = hasFlag("materialize-only", args);
  const retryFailed = hasFlag("retry-failed", args);
  const seed = flag("seed", args) ?? "framework-prepare-v1";
  const concurrency = num("concurrency", args) ?? 4;
  const capPerRepository = num("cap-per-repo", args);
  const provider = flag("provider", args);
  const model = flag("model", args);
  const sealedRootRaw = flag("sealed", args);
  const capExemptRaw = flag("cap-exempt", args);
  const onlyCapExempt = hasFlag("only-cap-exempt", args);
  const minFreeGb = num("min-free-gb", args);
  const cleanupBundles = hasFlag("cleanup-bundles", args);
  if (!qualificationRaw || !outRaw || !runId) {
    throw new Error(
      "Usage: tsx src/prepare-qualified.ts --qualification=<dir> --out=<dir> --run-id=<id> " +
        "[--direction=react->vue|vue->react] [--limit=N] [--target-sealed=N] [--concurrency=N] " +
        "[--cap-per-repo=N] [--cap-exempt=<datei> [--only-cap-exempt]] [--min-free-gb=N] " +
        "[--cleanup-bundles] " +
        "[--harness-cache=<dir>] [--dry-run|--materialize-only] " +
        "[--provider=… --model=… --maxout=N --capN=N --capM=M --sealed=<dir>] " +
        "[--helper-cache=off|<dir> --provider-routing=<json> --llm-max-attempts=N " +
        "--reasoning-max-tokens=N]",
    );
  }
  const qualificationRoot = path.resolve(qualificationRaw);
  const outRoot = path.resolve(outRaw);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit muss >= 1 sein");
  if (!Number.isInteger(targetSealed) || targetSealed < 1)
    throw new Error("--target-sealed muss >= 1 sein");
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("--concurrency muss eine positive Ganzzahl sein");
  if (
    capPerRepository !== undefined &&
    (!Number.isInteger(capPerRepository) || capPerRepository < 1)
  )
    throw new Error("--cap-per-repo muss eine positive Ganzzahl sein");
  if (minFreeGb !== undefined && !(minFreeGb > 0))
    throw new Error("--min-free-gb muss positiv sein");
  if (onlyCapExempt && !capExemptRaw) throw new Error("--only-cap-exempt verlangt --cap-exempt");
  const capAusgenommen = capExemptRaw
    ? parseTaskKeyList(fs.readFileSync(path.resolve(capExemptRaw), "utf8"))
    : new Set<string>();
  if (!materializeOnly && !dryRun) {
    if (process.env.EXPERIMENT_RUNNER_MANAGED !== "1") {
      throw new Error(
        "Portierung darf nur über run_with_provider_env.sh als verwaltete systemd-Unit starten",
      );
    }
    if (!provider || !model || !sealedRootRaw) {
      throw new Error(
        "Echter Prepare-Lauf verlangt --provider, --model und einen separaten --sealed-Root",
      );
    }
  }
  const indexPath = path.join(qualificationRoot, "qualification-index.json");
  const index = readJsonFile<QualificationIndex>(indexPath);
  if (index.schemaVersion !== FRAMEWORK_QUALIFICATION_INDEX_SCHEMA || index.runId !== runId) {
    throw new Error("Qualification-Index passt nicht zu --run-id");
  }
  const cacheRoot = path.resolve(index.cacheRoot);
  const sealedRoot = sealedRootRaw ? path.resolve(sealedRootRaw) : null;
  const bundlesRoot = path.join(outRoot, "bundles");
  if (!dryRun) fs.mkdirSync(bundlesRoot, { recursive: true });
  const statePath = path.join(outRoot, "prepare-state.json");
  const state = readPrepareState(statePath, {
    schemaVersion: PREPARE_STATE_SCHEMA,
    runId,
    qualificationRoot,
    cacheRoot,
    sealedRoot,
    capPerRepository: capPerRepository ?? null,
  });
  const stateByKey = new Map(state.entries.map((entry) => [entry.key, entry]));
  const verifiedFileHashes = new Map<string, CachedFileHash>();

  const tasks: Array<{
    key: string;
    repo: string;
    repoCommit: string;
    direction: string;
    cacheKey: string;
    repoOutputDir: string;
    discoveryPath: string;
    summaryPath: string;
    eligibilityPath: string;
    symbolId: string;
    bundleDir: string;
  }> = [];
  for (const repoEntry of index.repositories) {
    if (direction && repoEntry.direction !== direction) continue;
    const qualificationPath = resolveInside(
      qualificationRoot,
      repoEntry.qualification,
      "Qualification-Pfad",
    );
    const repoOutputDir = path.dirname(qualificationPath);
    const qualification = readJsonFile<FrameworkRepositoryQualification>(qualificationPath);
    for (const symbol of qualification.symbols) {
      if (symbol.status !== "eligible") continue;
      const eligibilityPath = resolveInside(repoOutputDir, symbol.artifact, "Eligibility-Artefakt");
      const key = taskKey(qualification.repo, symbol.symbolId);
      if (onlyCapExempt && !capAusgenommen.has(key)) continue;
      tasks.push({
        key,
        repo: qualification.repo,
        repoCommit: qualification.repoCommit,
        direction: qualification.direction,
        cacheKey: qualification.cacheKey,
        repoOutputDir,
        discoveryPath: path.join(repoOutputDir, qualification.discoveryArtifact),
        summaryPath: path.join(repoOutputDir, qualification.summaryArtifact),
        eligibilityPath,
        symbolId: symbol.symbolId,
        bundleDir: path.join(bundlesRoot, key),
      });
    }
  }
  const rangVon = (task: (typeof tasks)[number]): string =>
    frameworkPreparationRank(
      seed,
      task.direction as "react->vue" | "vue->react",
      task.repo,
      task.symbolId,
    );
  const geordnet =
    capPerRepository === undefined
      ? rangReihenfolge(tasks, rangVon)
      : rundenweiseReihenfolge(tasks, rangVon);
  const selected = geordnet.slice(0, limit);
  if (capAusgenommen.size)
    console.error(
      `[prepare-qualified] Cap-Ausnahmen: ${tasks.filter((task) => capAusgenommen.has(task.key)).length}/${capAusgenommen.size} gelistete Aufgaben gefunden${onlyCapExempt ? " (nur diese)" : ""}`,
    );
  console.error(
    `[prepare-qualified] ${selected.length}/${tasks.length} source-qualified Symbole${direction ? ` · ${direction}` : ""} · Seed ${seed} · concurrency=${concurrency}${capPerRepository === undefined ? "" : ` · Cap je Repo ${capPerRepository} (rundenweise)`}`,
  );

  let completed = 0;
  let sealedCount = [...stateByKey.values()].filter((entry) => entry.status === "sealed").length;
  const persistState = () => {
    state.entries = [...stateByKey.values()].sort((a, b) => a.key.localeCompare(b.key));
    saveState(statePath, state);
  };
  const processTask = async (task: (typeof selected)[number]): Promise<boolean> => {
    const previous = stateByKey.get(task.key);
    if (
      previous &&
      (previous.status === "sealed" ||
        previous.status === "excluded" ||
        (previous.status === "materialized" && materializeOnly) ||
        (!retryFailed && ["failed", "setup-error"].includes(previous.status)))
    ) {
      console.error(
        `[prepare-qualified] übersprungen: ${task.repo} :: ${task.symbolId} (${previous.status})`,
      );
      return false;
    }
    const repoRoot = resolveInside(cacheRoot, task.cacheKey, "Repo-Cache");
    let eligibility: FrameworkEligibilityArtifact | undefined;
    try {
      eligibility = readJsonFile<FrameworkEligibilityArtifact>(task.eligibilityPath);
      if (eligibility.schemaVersion !== FRAMEWORK_ELIGIBILITY_SCHEMA) {
        throw new Error(`Unbekanntes Eligibility-Schema: ${task.eligibilityPath}`);
      }
      if (gitHead(repoRoot) !== task.repoCommit) {
        throw new Error(`Repo-Cache steht nicht auf ${task.repoCommit}: ${task.repo}`);
      }
      verifyFrameworkEligibility({
        artifact: eligibility,
        repoRoot,
        discoveryPath: task.discoveryPath,
        summaryPath: task.summaryPath,
        hashPath: (file) => cachedHashFile(verifiedFileHashes, file),
      });
      if (dryRun) {
        console.log(
          `${task.repo}\t${task.symbolId}\t${task.direction}\t${eligibility.input.fingerprintSha256.slice(0, 12)}`,
        );
        return false;
      }
      const eligibilitySha256 = hashFile(task.eligibilityPath);
      const reusable =
        previous?.status === "materialized" &&
        previous.eligibilitySha256 === eligibilitySha256 &&
        previous.fingerprintSha256 === eligibility.input.fingerprintSha256 &&
        previous.bundleSha256 !== undefined &&
        fs.existsSync(task.bundleDir) &&
        hashBundle(task.bundleDir) === previous.bundleSha256;
      let materialized: PrepareEntry;
      if (reusable) {
        materialized = {
          ...previous,
          updatedAt: new Date().toISOString(),
        };
        console.error(
          `[prepare-qualified] materialisiertes Bündel wiederverwendet: ${task.repo} :: ${task.symbolId}`,
        );
      } else {
        materializeBundle({
          repoPath: repoRoot,
          discoveryFile: task.discoveryPath,
          id: task.symbolId,
          outDir: task.bundleDir,
        });
        bindEligibilityToBundle(task.bundleDir, task.eligibilityPath, eligibility);
        materialized = {
          key: task.key,
          repo: task.repo,
          symbolId: task.symbolId,
          direction: task.direction,
          eligibilityArtifact: task.eligibilityPath,
          eligibilitySha256,
          fingerprintSha256: eligibility.input.fingerprintSha256,
          bundleSha256: hashBundle(task.bundleDir),
          bundleDir: task.bundleDir,
          status: "materialized",
          updatedAt: new Date().toISOString(),
        };
      }
      stateByKey.set(task.key, materialized);
      persistState();
      if (materializeOnly) {
        completed++;
        return false;
      }
      const portArgs = [
        "tsx",
        "portierung/port-run.ts",
        task.bundleDir,
        `--provider=${provider}`,
        `--model=${model}`,
        `--sealed=${sealedRoot}`,
        `--quellrepo=${repoRoot}`,
        ...frameworkPortTuningArgs(args),
      ];
      const harnessCache =
        flag("harness-cache", args) ??
        process.env.FRAMEWORK_HARNESS_CACHE_ROOT ??
        (process.env.MA_DATA_ROOT
          ? path.join(process.env.MA_DATA_ROOT, "cache", "framework-harness")
          : undefined);
      if (harnessCache) portArgs.push(`--cache=${path.resolve(harnessCache)}`);
      await run(
        path.join(HARNESS_ROOT, "node_modules", ".bin", "tsx"),
        portArgs.slice(1),
        HARNESS_ROOT,
      );
      const portResultPath = path.join(task.bundleDir, "port-result.json");
      const portResult = readJsonFile<{
        status?: string;
        sealId?: string;
        note?: string;
      }>(portResultPath);
      materialized.status =
        portResult.status === "sealed"
          ? "sealed"
          : portResult.status === "excluded"
            ? "excluded"
            : "failed";
      materialized.sealId = portResult.sealId;
      materialized.note = portResult.note;
      materialized.updatedAt = new Date().toISOString();
      persistState();
      completed++;
      if (cleanupBundles) cleanupBundleWorkspace(task.bundleDir);
      return materialized.status === "sealed";
    } catch (error) {
      const failed: PrepareEntry = {
        key: task.key,
        repo: task.repo,
        symbolId: task.symbolId,
        direction: task.direction,
        eligibilityArtifact: task.eligibilityPath,
        eligibilitySha256: fs.existsSync(task.eligibilityPath)
          ? hashFile(task.eligibilityPath)
          : (previous?.eligibilitySha256 ?? ""),
        fingerprintSha256:
          eligibility?.input.fingerprintSha256 ?? previous?.fingerprintSha256 ?? "",
        bundleDir: task.bundleDir,
        status: "setup-error",
        note: String(error instanceof Error ? error.message : error),
        updatedAt: new Date().toISOString(),
      };
      stateByKey.set(task.key, failed);
      persistState();
      console.error(
        `[prepare-qualified] setup-error: ${task.repo} :: ${task.symbolId}: ${failed.note}`,
      );
      return false;
    }
  };

  const limitsSeals = !dryRun && !materializeOnly;
  const aktivesCap = limitsSeals ? capPerRepository : undefined;
  const versiegelteKeys = new Set(
    [...stateByKey.values()].filter((entry) => entry.status === "sealed").map((entry) => entry.key),
  );
  const belegtProRepository = new Map<string, number>();
  for (const entry of stateByKey.values()) {
    if (entry.status !== "sealed") continue;
    belegtProRepository.set(entry.repo, (belegtProRepository.get(entry.repo) ?? 0) + 1);
  }
  const vergeben = new Set<string>();
  let inFlightPotential = 0;
  let laufende = 0;
  let wecker: Array<() => void> = [];
  const wecken = () => {
    const wartende = wecker;
    wecker = [];
    for (const resolve of wartende) resolve();
  };
  const warten = () => new Promise<void>((resolve) => wecker.push(resolve));
  let plattePausiert = false;
  const workers = Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
    while (true) {
      if (limitsSeals && sealedCount + inFlightPotential >= targetSealed) return;
      if (plattePausiert) return;
      if (minFreeGb !== undefined && !dryRun) {
        const frei = freeGigabytes(outRoot);
        if (frei < minFreeGb) {
          plattePausiert = true;
          console.error(
            `[prepare-qualified] Plattenwächter: ${frei.toFixed(1)} GB frei < ${minFreeGb} GB -> keine neuen Aufgaben, laufende werden abgeschlossen`,
          );
          return;
        }
      }
      const task = naechsteStartbare(
        selected,
        { vergeben, belegtProRepository, capAusgenommen },
        aktivesCap,
      );
      if (!task) {
        if (laufende === 0) return;
        await warten();
        continue;
      }
      vergeben.add(task.key);
      const bereitsVersiegelt = versiegelteKeys.has(task.key);
      if (aktivesCap !== undefined && !bereitsVersiegelt) {
        belegtProRepository.set(task.repo, (belegtProRepository.get(task.repo) ?? 0) + 1);
      }
      if (limitsSeals) inFlightPotential++;
      laufende++;
      let sealed = false;
      try {
        sealed = await processTask(task);
      } finally {
        laufende--;
        if (limitsSeals) {
          inFlightPotential--;
          if (sealed) sealedCount++;
        }
        if (aktivesCap !== undefined && !bereitsVersiegelt && !sealed) {
          belegtProRepository.set(task.repo, (belegtProRepository.get(task.repo) ?? 1) - 1);
        }
        wecken();
      }
    }
  });
  await Promise.all(workers);
  if (!dryRun && !materializeOnly && sealedCount >= targetSealed) {
    console.error(
      `[prepare-qualified] Ziel erreicht: ${sealedCount}/${targetSealed} experiment-ready`,
    );
  }
  if (plattePausiert)
    console.error(
      "[prepare-qualified] pausiert (Plattenwächter); nach Platzfreigabe mit denselben Argumenten fortsetzen",
    );
  console.error(
    `[prepare-qualified] fertig: ${dryRun ? `${selected.length} validiert` : `${completed} bearbeitet`} · State ${statePath}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
