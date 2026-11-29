/**
 * Discovery framework-interner Major-Migrationen über die First-Parent-Historie der
 * package.json-Dateien bereits bekannter Repositories (Pool des Cross-Framework-Strangs).
 *
 * `--build-input` friert die Eingabeliste ein (Shortlists und aktive Qualifikationsindizes des
 * Cross-Strangs abzüglich vorhandener Versionskandidaten). Eine extern erzeugte
 * `input-<framework>.json` gleichen Schemas (etwa aus einer GitHub-Suche) ist ebenso zulässig;
 * ihr optionales Feld `poolLabel` benennt den Pool in der Zusammenfassung. `--run` klont jedes Repository
 * partiell (ohne Blobs), lädt nur die Manifest-Blobs der Historie nach und erzeugt je
 * Repository höchstens ein Paar im Kandidatenschema. Das kanonische Kandidatenmanifest wird nie
 * geschrieben; die Übernahme erfolgt getrennt.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { flag, hasFlag, num } from "./config.js";
import { ghGraphql, type GhPolicy } from "../../experiment-core/src/github-cli.js";
import { researchCandidatesRoot } from "../../experiment-core/src/data-paths.js";
import { frameworkSpec, migrationLabel, type FrameworkMigrationSpec } from "./framework-spec.js";
import type { Candidate } from "./types.js";
import { installedDependencyRange } from "./version-range.js";
import {
  buildCandidate,
  comparePackagePairs,
  dependencyState,
  detectTransitions,
  implementationFilesBelow,
  isTrackedManifest,
  packageRootOf,
  pairRejection,
  parsePackageText,
  scriptsOf,
  settledAfter,
  type FirstParentCommit,
  type PackageEvent,
  type PackagePair,
  type RepositoryMeta,
} from "./package-history.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const REGISTRY = path.join(REPO_ROOT, "pipelines", "config", "migration-dataset-registry.json");
/** Lizenz-Whitelist und Sternschwelle des PR-Pfads (discover-prs.ts, Qualifier v8). */
const LICENSES = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC"]);
const MIN_STARS = 10;
const ANALYZER_VERSION = 1;
const DEFAULT_SCRATCH = "/var/tmp/pkg-history";
const CLONE_TIMEOUT_MS = 30 * 60_000;
const GIT_TIMEOUT_MS = 15 * 60_000;
const BLOB_FETCH_CHUNK = 1_000;
const GRAPHQL_BLOB_BATCH = 200;
const ZERO_OID = /^0+$/;

const GH_POLICY: GhPolicy = {
  attempts: 8,
  retryPattern:
    /rate limit|secondary rate|abuse|stream error|received from peer|unexpected end of JSON input|ECONNRESET|ETIMEDOUT|\b(403|429|500|502|503|504)\b/i,
  waitSeconds: (attempt) => Math.min(10 * attempt, 60),
  retryNotice: "  [GitHub] temporäres Limit",
  failure: "error",
  salvagePartial: true,
};

export interface InputRepository {
  full_name: string;
  sources: string[];
}

export interface Rejection {
  full_name: string;
  reason: string;
  packages?: { packagePath: string; reason: string }[];
}

interface Progress {
  schemaVersion: "package-history-progress-v1";
  analyzerVersion: number;
  framework: string;
  updatedAt: string;
  accepted: Candidate[];
  rejected: Rejection[];
  timings: Record<string, number>;
}

// ── Eingabeliste ────────────────────────────────────────────────────────────────────────────

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Cross-Strang-Repositories eines Frameworks aus Shortlists und aktiven Qualifikationsindizes. */
export function crossStrandRepositories(
  candidatesRoot: string,
  registry: any,
  framework: "vue" | "react",
): InputRepository[] {
  const byName = new Map<string, InputRepository>();
  const add = (name: string, source: string): void => {
    const key = name.toLowerCase();
    const entry = byName.get(key) ?? { full_name: name, sources: [] };
    if (!entry.sources.includes(source)) entry.sources.push(source);
    byName.set(key, entry);
  };
  for (const file of fs.readdirSync(candidatesRoot).sort()) {
    if (!/^shortlist.*\.json$/.test(file)) continue;
    const list = readJson(path.join(candidatesRoot, file));
    if (!Array.isArray(list)) continue;
    for (const repo of list) {
      if (repo?.framework === framework && typeof repo.full_name === "string")
        add(repo.full_name, file);
    }
  }
  for (const dataset of registry?.datasets ?? []) {
    if (!String(dataset.direction ?? "").startsWith(`${framework}->`)) continue;
    if (String(dataset.direction).includes("@")) continue;
    for (const artifact of dataset.artifacts ?? []) {
      if (artifact.kind !== "qualification") continue;
      const index = readJson(path.join(candidatesRoot, artifact.path));
      for (const repo of index.repositories ?? []) {
        if (repo.framework !== framework) continue;
        add(String(repo.repo).replace("__", "/"), artifact.path);
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.full_name.localeCompare(b.full_name));
}

/** Vorhandene Versionskandidaten; nur gelesen, `--exclude-manifest` ersetzt sie für Proben. */
function versionManifest(spec: FrameworkMigrationSpec): string {
  const override = flag("exclude-manifest");
  if (override) return path.resolve(override);
  return path.join(researchCandidatesRoot(), "version-migrations", spec.slug, "candidates.json");
}

function buildInput(spec: FrameworkMigrationSpec, outDir: string): void {
  const all = crossStrandRepositories(researchCandidatesRoot(), readJson(REGISTRY), spec.framework);
  const existing = new Set(
    (readJson(versionManifest(spec)) as Candidate[]).map((c) => c.full_name.toLowerCase()),
  );
  const input = all.filter((repo) => !existing.has(repo.full_name.toLowerCase()));
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, `input-${spec.framework}.json`),
    JSON.stringify(
      {
        schemaVersion: "package-history-input-v1",
        framework: spec.framework,
        generatedAt: new Date().toISOString(),
        crossStrandRepositories: all.length,
        alreadyVersionCandidates: all.length - input.length,
        excludedManifest: versionManifest(spec),
        repositories: input,
      },
      null,
      2,
    ) + "\n",
  );
  console.error(
    `[input] ${spec.framework}: ${all.length} Cross-Strang-Repositories, ${all.length - input.length} bereits Versionskandidaten, ${input.length} Eingabe`,
  );
}

// ── GitHub-Metadaten ────────────────────────────────────────────────────────────────────────

interface RemoteMeta extends RepositoryMeta {
  fork: boolean;
  archived: boolean;
}

function fetchMetadata(repos: InputRepository[]): Map<string, RemoteMeta | null> {
  const result = new Map<string, RemoteMeta | null>();
  const batchSize = 50;
  for (let offset = 0; offset < repos.length; offset += batchSize) {
    const batch = repos.slice(offset, offset + batchSize);
    const fields = batch
      .map((repo, index) => {
        const [owner, name] = repo.full_name.split("/");
        return `r${index}: repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) { nameWithOwner url stargazerCount isFork isArchived defaultBranchRef { name } licenseInfo { spdxId } }`;
      })
      .join("\n");
    const doc = ghGraphql(`query { ${fields} }`, GH_POLICY);
    for (let index = 0; index < batch.length; index++) {
      const node = doc?.data?.[`r${index}`];
      result.set(
        batch[index].full_name,
        node
          ? {
              full_name: String(node.nameWithOwner),
              url: String(node.url),
              stars: Number(node.stargazerCount ?? 0),
              license: node.licenseInfo?.spdxId ?? "NONE",
              defaultBranch: node.defaultBranchRef?.name ?? "",
              fork: Boolean(node.isFork),
              archived: Boolean(node.isArchived),
            }
          : null,
      );
    }
    console.error(`  [metadata] ${Math.min(offset + batchSize, repos.length)}/${repos.length}`);
  }
  return result;
}

/** Ablehnungstexte identisch zum PR-Pfad, damit Auswertungen dieselben Gründe zählen. */
export function metadataRejection(meta: RemoteMeta | null): string | null {
  if (!meta) return "Repository nicht abrufbar";
  if (meta.fork) return "Fork";
  if (meta.archived) return "archiviert";
  if (meta.stars < MIN_STARS) return `weniger als ${MIN_STARS} Stars`;
  if (!LICENSES.has(meta.license)) return `Lizenz ${meta.license}`;
  if (!meta.defaultBranch) return "kein Default-Branch";
  return null;
}

// ── Git ─────────────────────────────────────────────────────────────────────────────────────

interface GitOutput {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

function git(
  args: string[],
  cwd: string,
  options: { input?: string; timeoutMs?: number; noLazyFetch?: boolean } = {},
): Promise<GitOutput> {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        ...(options.noLazyFetch ? { GIT_NO_LAZY_FETCH: "1" } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      if (err.length < 20_000) err += chunk.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? GIT_TIMEOUT_MS);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(out), stderr: err });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}

async function gitText(args: string[], cwd: string, noLazyFetch = false): Promise<string> {
  const result = await git(args, cwd, { noLazyFetch });
  if (result.status !== 0)
    throw new Error(`git ${args[0]} fehlgeschlagen: ${result.stderr.trim().slice(0, 500)}`);
  return result.stdout.toString("utf8");
}

async function firstParentCommits(dir: string): Promise<FirstParentCommit[]> {
  const text = await gitText(
    ["log", "--first-parent", "--format=%H%x09%cI%x09%s", "HEAD"],
    dir,
    true,
  );
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, committedAt, ...subject] = line.split("\t");
      return { sha, committedAt, subject: subject.join("\t") };
    })
    .reverse();
}

interface ManifestChange {
  sha: string;
  path: string;
  blob: string | null;
}

async function manifestChanges(dir: string): Promise<ManifestChange[]> {
  const text = await gitText(
    [
      "log",
      "--first-parent",
      "--diff-merges=first-parent",
      "--raw",
      "--no-renames",
      "--no-abbrev",
      "--format=%x00%H",
      "HEAD",
      "--",
      ":(glob)**/package.json",
      ":(exclude,glob)**/node_modules/**",
    ],
    dir,
    true,
  );
  const changes: ManifestChange[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("\0")) {
      current = line.slice(1).trim();
      continue;
    }
    const match = line.match(/^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) [A-Z]\d*\t(.+)$/);
    if (!match || !current || !isTrackedManifest(match[2])) continue;
    changes.push({ sha: current, path: match[2], blob: ZERO_OID.test(match[1]) ? null : match[1] });
  }
  return changes;
}

/**
 * Lädt Manifest-Blobs per Git nach und liefert die nicht geladenen OIDs. GitHub lehnt bei
 * manchen Repositories schon Want-Listen ab etwa 20 Blobs mit HTTP 400 ab; diese Restmenge
 * übernimmt `graphqlBlobs`.
 */
async function fetchBlobs(dir: string, oids: string[]): Promise<string[]> {
  for (let offset = 0; offset < oids.length; offset += BLOB_FETCH_CHUNK) {
    const chunk = oids.slice(offset, offset + BLOB_FETCH_CHUNK);
    const result = await git(
      [
        "-c",
        "fetch.negotiationAlgorithm=noop",
        "fetch",
        "origin",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--filter=blob:none",
        "--stdin",
      ],
      dir,
      { input: chunk.join("\n") + "\n", timeoutMs: CLONE_TIMEOUT_MS },
    );
    if (result.status !== 0) return oids.slice(offset);
  }
  return [];
}

/** Nicht blockierender gh-Aufruf, damit parallele Repositories weiterlaufen. */
function ghGraphqlAsync(query: string): Promise<any> {
  const attempt = (): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn("gh", ["api", "graphql", "-f", `query=${query}`], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  return (async () => {
    for (let round = 1; round <= GH_POLICY.attempts; round++) {
      const result = await attempt();
      if (result.status === 0) return JSON.parse(result.stdout);
      try {
        const partial = JSON.parse(result.stdout || "null");
        if (partial?.data) return partial;
      } catch {}
      const message = `${result.stderr}\n${result.stdout}`;
      if (!GH_POLICY.retryPattern.test(message) || round === GH_POLICY.attempts)
        throw new Error(`gh fehlgeschlagen: ${message.slice(0, 500)}`);
      await new Promise((resolve) => setTimeout(resolve, GH_POLICY.waitSeconds(round) * 1000));
    }
  })();
}

async function graphqlBlobs(repository: string, oids: string[]): Promise<Map<string, string>> {
  const [owner, name] = repository.split("/");
  const blobs = new Map<string, string>();
  for (let offset = 0; offset < oids.length; offset += GRAPHQL_BLOB_BATCH) {
    const batch = oids.slice(offset, offset + GRAPHQL_BLOB_BATCH);
    const fields = batch
      .map((oid, index) => `b${index}: object(oid:${JSON.stringify(oid)}) { ... on Blob { text } }`)
      .join("\n");
    const doc = await ghGraphqlAsync(
      `query { repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) { ${fields} } }`,
    );
    batch.forEach((oid, index) => {
      const text = doc?.data?.repository?.[`b${index}`]?.text;
      if (typeof text === "string") blobs.set(oid, text);
    });
  }
  return blobs;
}

async function readBlobs(dir: string, oids: string[]): Promise<Map<string, string>> {
  const result = await git(["cat-file", "--batch"], dir, {
    input: oids.join("\n") + "\n",
    noLazyFetch: true,
  });
  const blobs = new Map<string, string>();
  const data = result.stdout;
  let offset = 0;
  while (offset < data.length) {
    const newline = data.indexOf(10, offset);
    if (newline < 0) break;
    const header = data.subarray(offset, newline).toString("utf8").split(" ");
    offset = newline + 1;
    if (header[1] !== "blob") continue;
    const size = Number(header[2]);
    blobs.set(header[0], data.subarray(offset, offset + size).toString("utf8"));
    offset += size + 1;
  }
  return blobs;
}

async function changedFiles(dir: string, before: string, after: string): Promise<string[]> {
  const text = await gitText(["diff", "--name-only", "--no-renames", before, after], dir, true);
  return text.split("\n").filter(Boolean);
}

async function distanceOf(
  dir: string,
  before: string,
  after: string,
): Promise<Candidate["distance"]> {
  const commits = Number(
    (await gitText(["rev-list", "--count", `${before}..${after}`], dir, true)).trim(),
  );
  const numstat = await gitText(["diff", "--numstat", "--no-renames", before, after], dir);
  let filesChanged = 0;
  let additions = 0;
  let deletions = 0;
  for (const line of numstat.split("\n")) {
    if (!line) continue;
    const [added, deleted] = line.split("\t");
    filesChanged++;
    additions += Number(added) || 0;
    deletions += Number(deleted) || 0;
  }
  return { commits, filesChanged, additions, deletions };
}

// ── Analyse je Repository ──────────────────────────────────────────────────────────────────

async function analyzeRepository(
  spec: FrameworkMigrationSpec,
  input: InputRepository,
  meta: RemoteMeta,
  scratch: string,
  snapshot: string,
): Promise<Candidate | Rejection> {
  const dir = path.join(scratch, `${meta.full_name.replace("/", "__")}.git`);
  fs.rmSync(dir, { recursive: true, force: true });
  const reject = (reason: string, packages?: Rejection["packages"]): Rejection => ({
    full_name: meta.full_name,
    reason,
    ...(packages?.length ? { packages } : {}),
  });
  try {
    const clone = await git(
      [
        "clone",
        "--bare",
        "--filter=blob:none",
        "--single-branch",
        "--branch",
        meta.defaultBranch,
        "--no-tags",
        "--quiet",
        `https://github.com/${meta.full_name}.git`,
        dir,
      ],
      scratch,
      { timeoutMs: CLONE_TIMEOUT_MS },
    );
    if (clone.status !== 0)
      return reject(`Klon fehlgeschlagen: ${clone.stderr.trim().split("\n").pop() ?? ""}`);

    const commits = await firstParentCommits(dir);
    const position = new Map(commits.map((commit, index) => [commit.sha, index]));
    const changes = await manifestChanges(dir);
    if (!changes.length) return reject("kein package.json in der First-Parent-Historie");
    const oids = [...new Set(changes.map((c) => c.blob).filter((b): b is string => Boolean(b)))];
    const unfetched = await fetchBlobs(dir, oids);
    const blobs = await readBlobs(dir, oids);
    if (unfetched.length) {
      console.error(`    ${meta.full_name}: ${unfetched.length} Manifest-Blobs über GraphQL`);
      for (const [oid, text] of await graphqlBlobs(meta.full_name, unfetched)) blobs.set(oid, text);
    }

    const byPath = new Map<string, PackageEvent[]>();
    for (const change of changes) {
      const at = position.get(change.sha);
      if (at === undefined) continue;
      const pkg = change.blob ? parsePackageText(blobs.get(change.blob)) : null;
      const events = byPath.get(change.path) ?? [];
      events.push({ position: at, pkg, state: dependencyState(pkg, spec.dependency) });
      byPath.set(change.path, events);
    }

    const pairs: PackagePair[] = [];
    const packageReasons: { packagePath: string; reason: string }[] = [];
    for (const [packagePath, unsorted] of [...byPath].sort((a, b) => a[0].localeCompare(b[0]))) {
      const events = unsorted.sort((a, b) => a.position - b.position);
      const detected = detectTransitions(events, spec.fromMajor, spec.toMajor);
      if (!detected.ok) {
        if (detected.reason !== "keine Framework-Abhängigkeit")
          packageReasons.push({ packagePath, reason: detected.reason });
        continue;
      }
      const transition = detected.final;
      const beforePkg = events[transition.fromEvent].pkg;
      const afterPkg = events[transition.toEvent].pkg;
      const root = packageRootOf(packagePath);
      const files = await changedFiles(
        dir,
        commits[transition.beforePosition].sha,
        commits[transition.afterPosition].sha,
      );
      const changedImplementationFiles = implementationFilesBelow(spec, root, files);
      const reason = pairRejection(
        spec,
        { beforePkg, afterPkg, changedImplementationFiles },
        files,
      );
      if (reason) {
        packageReasons.push({ packagePath, reason });
        continue;
      }
      const settled = settledAfter(events, transition, spec.toMajor, commits.length);
      const settledFiles =
        settled.position === transition.afterPosition
          ? files
          : await changedFiles(
              dir,
              commits[transition.beforePosition].sha,
              commits[settled.position].sha,
            );
      pairs.push({
        packagePath,
        root,
        transition,
        transitions: detected.transitions,
        beforePkg,
        afterPkg,
        beforeRange: installedDependencyRange(beforePkg, spec.dependency)!,
        afterRange: installedDependencyRange(afterPkg, spec.dependency)!,
        beforeScripts: scriptsOf(beforePkg)!,
        afterScripts: scriptsOf(afterPkg)!,
        changedImplementationFiles,
        settled: {
          ...settled,
          changedImplementationFiles: implementationFilesBelow(spec, root, settledFiles),
        },
      });
    }
    if (!pairs.length) {
      if (!packageReasons.length)
        return reject(`keine ${spec.dependency}-Abhängigkeit in der package.json-Historie`);
      return reject(summarizePackageReasons(packageReasons), packageReasons);
    }
    const pair = pairs.sort(comparePackagePairs)[0];
    const distance = await distanceOf(
      dir,
      commits[pair.transition.beforePosition].sha,
      commits[pair.transition.afterPosition].sha,
    );
    return buildCandidate({
      spec,
      repo: meta,
      pair,
      commits,
      distance,
      snapshot,
      sources: input.sources,
      discoveredAt: new Date().toISOString(),
    });
  } catch (error) {
    return reject(`Analysefehler: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Spiegel ohne Fork-Flag liefern SHA-identische Paare. Behalten wird das Paar des
 * Repositories mit den meisten Stars; ein bereits kanonisch vorhandenes Paar hat Vorrang.
 */
export function dropMirrorPairs(
  accepted: readonly Candidate[],
  existing: readonly Candidate[],
): { kept: Candidate[]; dropped: Rejection[] } {
  const key = (c: Candidate) => `${c.before.sha}..${c.after.sha}`;
  const owner = new Map<string, string>(existing.map((c) => [key(c), c.full_name]));
  const kept: Candidate[] = [];
  const dropped: Rejection[] = [];
  const ordered = [...accepted].sort(
    (a, b) => b.stars - a.stars || a.full_name.localeCompare(b.full_name),
  );
  for (const candidate of ordered) {
    const prior = owner.get(key(candidate));
    if (prior) {
      dropped.push({
        full_name: candidate.full_name,
        reason: `SHA-identisches Paar wie ${prior} (Spiegel)`,
      });
      continue;
    }
    owner.set(key(candidate), candidate.full_name);
    kept.push(candidate);
  }
  return { kept, dropped };
}

export function isTransientRejection(reason: string): boolean {
  return /^(Analysefehler|Klon fehlgeschlagen)/.test(reason);
}

/** Grund des Pakets, das in der Gate-Folge am weitesten kam. */
export function summarizePackageReasons(reasons: { reason: string }[]): string {
  const stage = (reason: string): number => {
    if (/^keine Implementierungsdatei unter/.test(reason)) return 6;
    if (/^keine JS-/.test(reason)) return 5;
    if (/^Build oder strukturierter/.test(reason)) return 4;
    if (/^Versionsbereich/.test(reason)) return 3;
    if (/^Rückfall/.test(reason)) return 2;
    if (/nur vor Major/.test(reason)) return 1;
    return 0;
  };
  const ranked = [...reasons].sort((a, b) => stage(b.reason) - stage(a.reason));
  if (stage(ranked[0].reason) > 0) return ranked[0].reason;
  return mostCommon(reasons.map((r) => r.reason));
}

function mostCommon(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

// ── Lauf ────────────────────────────────────────────────────────────────────────────────────

async function run(spec: FrameworkMigrationSpec, outDir: string): Promise<void> {
  const inputDoc = readJson(path.join(outDir, `input-${spec.framework}.json`));
  let repos: InputRepository[] = inputDoc.repositories;
  const only = flag("only");
  if (only) repos = repos.filter((repo) => only.split(",").includes(repo.full_name));
  const limit = num("limit") ?? Number.POSITIVE_INFINITY;
  const concurrency = Math.min(4, Math.max(1, num("concurrency") ?? 4));
  const scratch = path.resolve(flag("scratch") ?? DEFAULT_SCRATCH);
  if (scratch === "/tmp" || scratch.startsWith("/tmp/"))
    throw new Error("Scratch nie unter /tmp (quotiertes tmpfs)");
  fs.mkdirSync(scratch, { recursive: true });
  const snapshot = path.basename(outDir);
  const progressFile = path.join(outDir, `progress-${spec.framework}.json`);
  const prior: Progress | null = fs.existsSync(progressFile) ? readJson(progressFile) : null;
  const usable = prior?.analyzerVersion === ANALYZER_VERSION ? prior : null;
  const accepted = new Map<string, Candidate>();
  const rejected = new Map<string, Rejection>();
  const timings: Record<string, number> = { ...usable?.timings };
  const inputKey = new Map<string, string>();
  for (const candidate of usable?.accepted ?? []) accepted.set(candidate.full_name, candidate);
  // Technische Fehler sind nicht endgültig und werden beim Resume erneut geprüft.
  for (const entry of usable?.rejected ?? [])
    if (!isTransientRejection(entry.reason)) rejected.set(entry.full_name, entry);
  const done = (name: string) => accepted.has(name) || rejected.has(name);

  const pending = repos.filter((repo) => !done(repo.full_name));
  console.error(
    `[package-history] ${migrationLabel(spec)}: ${repos.length} Eingabe, ${repos.length - pending.length} bereits verarbeitet`,
  );
  const metadata = fetchMetadata(pending);
  const flush = (): void => {
    const progress: Progress = {
      schemaVersion: "package-history-progress-v1",
      analyzerVersion: ANALYZER_VERSION,
      framework: spec.framework,
      updatedAt: new Date().toISOString(),
      accepted: [...accepted.values()],
      rejected: [...rejected.values()],
      timings,
    };
    const tmp = `${progressFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(progress, null, 2) + "\n");
    fs.renameSync(tmp, progressFile);
  };

  const queue: { input: InputRepository; meta: RemoteMeta }[] = [];
  for (const input of pending) {
    const meta = metadata.get(input.full_name) ?? null;
    const reason = metadataRejection(meta);
    const name = meta?.full_name ?? input.full_name;
    inputKey.set(input.full_name, name);
    if (reason) {
      rejected.set(input.full_name, { full_name: input.full_name, reason });
      continue;
    }
    if (done(name)) continue;
    queue.push({ input, meta: meta! });
  }
  flush();
  const existing = new Set(
    (readJson(versionManifest(spec)) as Candidate[]).map((c) => c.full_name.toLowerCase()),
  );
  const work = queue.slice(0, limit);
  let next = 0;
  let finished = 0;
  const worker = async (): Promise<void> => {
    while (next < work.length) {
      const { input, meta } = work[next++];
      const started = Date.now();
      let result: Candidate | Rejection;
      if (existing.has(meta.full_name.toLowerCase())) {
        result = { full_name: meta.full_name, reason: "unter kanonischem Namen bereits Kandidat" };
      } else {
        result = await analyzeRepository(spec, input, meta, scratch, snapshot);
      }
      timings[meta.full_name] = Math.round((Date.now() - started) / 1000);
      finished++;
      if ("schemaVersion" in result) {
        accepted.set(result.full_name, result);
        console.error(
          `  [${finished}/${work.length}] ${meta.full_name}: Paar ${result.packageRoot} ${result.before.version} → ${result.after.version} (${result.distance.commits} Commits, ${timings[meta.full_name]}s)`,
        );
      } else {
        rejected.set(input.full_name, { ...result, full_name: input.full_name });
        console.error(
          `  [${finished}/${work.length}] ${meta.full_name}: ${result.reason} (${timings[meta.full_name]}s)`,
        );
      }
      flush();
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  const open = repos.filter((repo) => !done(repo.full_name)).length;
  const mirrors = dropMirrorPairs(
    [...accepted.values()],
    readJson(versionManifest(spec)) as Candidate[],
  );
  for (const entry of mirrors.dropped) rejected.set(entry.full_name, entry);
  const candidates = mirrors.kept;
  fs.writeFileSync(
    path.join(outDir, `candidates-${spec.framework}.json`),
    JSON.stringify(candidates, null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(outDir, `rejected-${spec.framework}.json`),
    JSON.stringify(
      [...rejected.values()].sort((a, b) => a.full_name.localeCompare(b.full_name)),
      null,
      2,
    ) + "\n",
  );
  console.error(
    `[package-history] akzeptiert=${candidates.length}, verworfen=${rejected.size}, offen=${open} -> ${outDir}`,
  );
}

// ── Zusammenfassung ────────────────────────────────────────────────────────────────────────

function quantiles(values: number[]): string {
  if (!values.length) return "–";
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  return `min ${sorted[0]} · p25 ${at(0.25)} · Median ${at(0.5)} · p75 ${at(0.75)} · p90 ${at(0.9)} · max ${sorted[sorted.length - 1]}`;
}

function bucket(values: number[], edges: number[]): string {
  const rows: string[] = [];
  let lower = 0;
  for (const edge of [...edges, Number.POSITIVE_INFINITY]) {
    const count = values.filter((v) => v >= lower && v < edge).length;
    rows.push(
      `| ${edge === Number.POSITIVE_INFINITY ? `≥ ${lower}` : `${lower}–${edge - 1}`} | ${count} |`,
    );
    lower = edge;
  }
  return rows.join("\n");
}

export function normalizeReason(reason: string): string {
  if (reason.startsWith("Klon fehlgeschlagen")) return "Klon fehlgeschlagen";
  if (reason.startsWith("Analysefehler")) return "Analysefehler";
  return reason;
}

function summarize(outDir: string): void {
  const lines: string[] = [
    "# package.json-Historien-Discovery (Versionsstrang)",
    "",
    `Snapshot \`${path.basename(outDir)}\`, erzeugt ${new Date().toISOString()}.`,
    "",
    "Paarregel: letzter First-Parent-Commit des Default-Branches mit Ausgangs-Major (before) und",
    "erster Commit mit Ziel-Major (after) je package.json (Major = semver-minVersion des",
    "deklarierten Bereichs aus dependencies/devDependencies/peerDependencies). Gates wie im",
    "PR-Pfad: Metadaten (Fork, archiviert, ≥ 10 Stars, Lizenz-Whitelist), Build und",
    "strukturierter Test-Runner in beiden Ständen, geänderte Implementierungsdateien unter dem",
    "Paketroot. Je Repository höchstens ein Paar (höchster Implementierungsertrag).",
    "",
  ];
  for (const framework of ["vue", "react"]) {
    const inputFile = path.join(outDir, `input-${framework}.json`);
    const candidatesFile = path.join(outDir, `candidates-${framework}.json`);
    if (!fs.existsSync(inputFile) || !fs.existsSync(candidatesFile)) continue;
    const input = readJson(inputFile);
    const candidates: Candidate[] = readJson(candidatesFile);
    const rejected: Rejection[] = readJson(path.join(outDir, `rejected-${framework}.json`));
    const reasons = new Map<string, number>();
    for (const entry of rejected) {
      const key = normalizeReason(entry.reason);
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
    const kinds = new Map<string, number>();
    for (const c of candidates) {
      const kind = c.discovery.packageHistory?.packageRootKind ?? "?";
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    const commits = candidates.map((c) => c.distance.commits);
    const files = candidates.map((c) => c.distance.filesChanged);
    const impl = candidates.map((c) => c.discovery.changedImplementationFiles ?? 0);
    lines.push(
      `## ${framework}`,
      "",
      `- ${input.poolLabel ?? "Cross-Strang-Repositories"}: ${input.crossStrandRepositories}; bereits Versionskandidaten: ${input.alreadyVersionCandidates}; Eingabe: ${input.repositories.length}`,
      `- akzeptierte Paare: **${candidates.length}**; verworfen: ${rejected.length}; offen: ${input.repositories.length - candidates.length - rejected.length}`,
      `- Paketroot-Art: ${[...kinds].map(([k, v]) => `${k} ${v}`).join(", ") || "–"}`,
      `- mit TypeScript-Hinweis: ${candidates.filter((c) => c.typescriptHint).length}`,
      "",
      "### Ablehnungsgründe",
      "",
      "| Grund | Repositories |",
      "|---|---:|",
      ...[...reasons]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([reason, count]) => `| ${reason.replace(/\|/g, "\\|")} | ${count} |`),
      "",
      "### Distanz der direkten Paare",
      "",
      `- Commits (before..after): ${quantiles(commits)}`,
      `- geänderte Dateien: ${quantiles(files)}`,
      `- geänderte Implementierungsdateien unter dem Paketroot: ${quantiles(impl)}`,
      "",
      "| Commits | Paare |",
      "|---|---:|",
      bucket(commits, [2, 3, 6, 21, 101]),
      "",
      "| geänderte Dateien | Paare |",
      "|---|---:|",
      bucket(files, [11, 51, 201, 1001]),
      "",
    );
  }
  fs.writeFileSync(path.join(outDir, "summary.md"), lines.join("\n"));
  console.error(`[summary] -> ${path.join(outDir, "summary.md")}`);
}

const USAGE = `Usage:
  tsx src/discover-package-history.ts --framework=vue|react --out=<dir> --build-input
  tsx src/discover-package-history.ts --framework=vue|react --out=<dir> --run
      [--limit=N] [--only=owner/repo,…] [--concurrency=1..4] [--scratch=/var/tmp/pkg-history]
      [--exclude-manifest=<candidates.json>]
  tsx src/discover-package-history.ts --out=<dir> --summary`;

async function main(): Promise<void> {
  const out = flag("out");
  if (!out || hasFlag("help")) {
    console.log(USAGE);
    return;
  }
  const outDir = path.resolve(out);
  if (hasFlag("summary")) return summarize(outDir);
  const spec = frameworkSpec(flag("framework"));
  if (hasFlag("build-input")) return buildInput(spec, outDir);
  if (hasFlag("run")) return run(spec, outDir);
  console.log(USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
