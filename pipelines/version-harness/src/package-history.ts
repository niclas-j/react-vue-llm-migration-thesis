/**
 * Reine Auswertungslogik der Discovery über die Git-Historie von package.json: Versionsbereiche,
 * Major-Übergänge je Paketroot und Kandidatenaufbau. Git- und GitHub-Zugriffe liegen in
 * discover-package-history.ts, damit diese Regeln ohne Netz testbar bleiben.
 */
import * as path from "node:path";
import type { FrameworkMigrationSpec } from "./framework-spec.js";
import type { Candidate } from "./types.js";
import { declaredMajor, installedDependencyRange } from "./version-range.js";
import { detectTestPlanFromPackage } from "./test-runner.js";

/** Obergrenze der „settled after"-Variante in First-Parent-Commits nach dem direkten Paar. */
export const SETTLED_COMMIT_CAP = 20;

const NON_REGISTRY_PROTOCOL =
  /^(workspace|file|link|git|git\+[a-z]+|github|gitlab|bitbucket|https?|portal|patch):/i;

function comparatorSetMinMajor(raw: string): number | null {
  let set = raw.trim();
  if (!set) return null;
  const hyphen = set.match(/^(\S+)\s+-\s+\S+$/);
  if (hyphen) set = hyphen[1];
  const comparators = set.replace(/(>=|<=|>|<|=|\^|~>?)\s+/g, "$1").split(/\s+/);
  let lower: number | null = null;
  for (const comparator of comparators) {
    const match = comparator.match(
      /^(>=|<=|>|<|=|\^|~>?)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    );
    if (!match) return null;
    const operator = match[1] ?? "";
    if (operator === "<" || operator === "<=") continue;
    if (/^[xX*]$/.test(match[2])) continue;
    let major = Number(match[2]);
    // `>2` bzw. `>2.x` bedeutet nach semver `>=3.0.0`; `>2.5` bleibt in Major 2.
    if (operator === ">" && (match[3] === undefined || /^[xX*]$/.test(match[3]))) major += 1;
    lower = lower === null ? major : Math.max(lower, major);
  }
  return lower;
}

/**
 * Major der kleinsten Version, die ein npm-Bereich zulässt (semver minVersion). Aliase auf ein
 * anderes Paket, Workspace-/Datei-/Git-Quellen, Tags wie `latest` und reine Obergrenzen sind
 * unbestimmt (`null`).
 */
export function rangeMajor(range: string | null | undefined, dependency: string): number | null {
  if (typeof range !== "string") return null;
  let value = range.trim();
  if (value.startsWith("npm:")) {
    const spec = value.slice("npm:".length);
    const separator = spec.lastIndexOf("@");
    if (separator <= 0 || spec.slice(0, separator) !== dependency) return null;
    value = spec.slice(separator + 1).trim();
  }
  if (NON_REGISTRY_PROTOCOL.test(value) || value.includes("/")) return null;
  let min: number | null = null;
  for (const alternative of value.split("||")) {
    const major = comparatorSetMinMajor(alternative);
    if (major !== null && (min === null || major < min)) min = major;
  }
  return min;
}

export type DependencyState =
  | { kind: "major"; major: number; range: string }
  | { kind: "unknown"; range: string }
  | { kind: "missing" }
  | { kind: "absent" };

export function parsePackageText(text: string | null | undefined): any | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function dependencyState(pkg: any | null, dependency: string): DependencyState {
  if (!pkg) return { kind: "absent" };
  const range = installedDependencyRange(pkg, dependency);
  if (range === null) return { kind: "missing" };
  const major = rangeMajor(range, dependency);
  return major === null ? { kind: "unknown", range } : { kind: "major", major, range };
}

export function stateLabel(state: DependencyState): string {
  if (state.kind === "major") return String(state.major);
  if (state.kind === "unknown") return `?(${state.range})`;
  return state.kind;
}

export interface FirstParentCommit {
  sha: string;
  committedAt: string;
  subject: string;
}

/** Eine Änderung des Manifests auf der First-Parent-Linie; `position` indiziert `commits`. */
export interface PackageEvent {
  position: number;
  pkg: any | null;
  state: DependencyState;
}

export interface Transition {
  fromEvent: number;
  toEvent: number;
  /** Letzter First-Parent-Commit, an dem das Paket noch den Ausgangs-Major deklarierte. */
  beforePosition: number;
  /** Erster First-Parent-Commit mit Ziel-Major. */
  afterPosition: number;
  /** Zustände zwischen Ausgangs- und Ziel-Major (z. B. entfernte oder unbestimmte Bereiche). */
  intermediate: string[];
}

export type TransitionResult =
  | { ok: true; final: Transition; transitions: Transition[] }
  | { ok: false; reason: string; transitions: Transition[] };

function isMajor(state: DependencyState, major: number): boolean {
  return state.kind === "major" && state.major === major;
}

/**
 * Sucht alle Übergänge fromMajor→toMajor in chronologischen Manifeständerungen. Primär ist der
 * letzte Übergang, nach dem das Paket nie wieder den Ausgangs-Major deklariert.
 */
export function detectTransitions(
  events: readonly PackageEvent[],
  fromMajor: number,
  toMajor: number,
): TransitionResult {
  const transitions: Transition[] = [];
  let lastFrom: number | null = null;
  for (let index = 0; index < events.length; index++) {
    const state = events[index].state;
    if (isMajor(state, fromMajor)) {
      lastFrom = index;
      continue;
    }
    if (isMajor(state, toMajor) && lastFrom !== null) {
      transitions.push({
        fromEvent: lastFrom,
        toEvent: index,
        beforePosition: events[lastFrom + 1].position - 1,
        afterPosition: events[index].position,
        intermediate: events.slice(lastFrom + 1, index).map((event) => stateLabel(event.state)),
      });
      lastFrom = null;
    }
  }
  const everFrom = events.some((event) => isMajor(event.state, fromMajor));
  const everTo = events.some((event) => isMajor(event.state, toMajor));
  if (!events.some((event) => event.state.kind === "major" || event.state.kind === "unknown"))
    return { ok: false, reason: "keine Framework-Abhängigkeit", transitions };
  if (!everFrom) return { ok: false, reason: `nie Major ${fromMajor} deklariert`, transitions };
  if (!everTo) return { ok: false, reason: `nie Major ${toMajor} deklariert`, transitions };
  if (!transitions.length)
    return { ok: false, reason: `Major ${toMajor} nur vor Major ${fromMajor}`, transitions };
  const final = transitions[transitions.length - 1];
  if (events.slice(final.toEvent + 1).some((event) => isMajor(event.state, fromMajor)))
    return {
      ok: false,
      reason: `Rückfall auf Major ${fromMajor} nach letztem Übergang`,
      transitions,
    };
  return { ok: true, final, transitions };
}

export interface SettledAfter {
  position: number;
  commitsAfterDirect: number;
  reason: "cap" | "next-dependency-change" | "branch-head";
}

/**
 * Späterer Stand nach dem direkten Paar: der letzte Commit vor der nächsten Änderung des
 * Ziel-Major-Zustands, höchstens SETTLED_COMMIT_CAP First-Parent-Commits nach dem Paar.
 */
export function settledAfter(
  events: readonly PackageEvent[],
  transition: Transition,
  toMajor: number,
  commitCount: number,
  cap = SETTLED_COMMIT_CAP,
): SettledAfter {
  const change = events
    .slice(transition.toEvent + 1)
    .find((event) => !isMajor(event.state, toMajor));
  const limits: { position: number; reason: SettledAfter["reason"] }[] = [
    { position: transition.afterPosition + cap, reason: "cap" },
    { position: commitCount - 1, reason: "branch-head" },
  ];
  if (change) limits.push({ position: change.position - 1, reason: "next-dependency-change" });
  const chosen = limits.reduce((best, limit) => (limit.position < best.position ? limit : best));
  const position = Math.max(transition.afterPosition, chosen.position);
  return {
    position,
    commitsAfterDirect: position - transition.afterPosition,
    reason: chosen.reason,
  };
}

/** Build- und Testgate des PR-Pfads (discover-prs.ts) unverändert übernommen. */
export function scriptsOf(pkg: any): { test: string; build: string } | null {
  const test = typeof pkg?.scripts?.test === "string" ? pkg.scripts.test.trim() : "";
  const build = typeof pkg?.scripts?.build === "string" ? pkg.scripts.build.trim() : "";
  const plan = detectTestPlanFromPackage(pkg);
  if (!build || plan.runner === "unknown") return null;
  if (/\b(echo|printf)\b.*\b(test|todo|not specified|no test)\b/i.test(test)) return null;
  return { test: test || plan.runner, build };
}

/** Implementierungsdatei wie im PR-Pfad (discover-prs.ts). */
export function isImplementation(spec: FrameworkMigrationSpec, pathname: string): boolean {
  if (/\b(test|tests|spec|specs|__tests__)\b/i.test(pathname)) return false;
  return spec.framework === "vue"
    ? /\.[cm]?[jt]sx?$|\.vue$/.test(pathname)
    : /\.[cm]?[jt]sx?$/.test(pathname);
}

export function packageRootOf(packageJsonPath: string): string {
  const directory = path.posix.dirname(packageJsonPath);
  return directory === "." ? "." : directory;
}

export function implementationFilesBelow(
  spec: FrameworkMigrationSpec,
  root: string,
  files: readonly string[],
): number {
  const prefix = root === "." ? "" : `${root}/`;
  return files.filter((file) => file.startsWith(prefix) && isImplementation(spec, file)).length;
}

export type PackageRootKind = "root" | "workspace" | "example" | "docs" | "fixture";

export function packageRootKind(root: string): PackageRootKind {
  if (root === ".") return "root";
  const segments = root.toLowerCase().split("/");
  if (segments.some((s) => /^(fixtures?|__fixtures__|test|tests|__tests__|e2e)$/.test(s)))
    return "fixture";
  if (segments.some((s) => /^(examples?|demos?|playground|sandbox|samples?)$/.test(s)))
    return "example";
  if (segments.some((s) => /^(docs?|documentation|website|site)$/.test(s))) return "docs";
  return "workspace";
}

/** Manifestpfade der Discovery; installierte Abhängigkeiten gehören nie dazu. */
export function isTrackedManifest(file: string): boolean {
  return path.posix.basename(file) === "package.json" && !file.split("/").includes("node_modules");
}

export interface PackagePair {
  packagePath: string;
  root: string;
  transition: Transition;
  transitions: Transition[];
  beforePkg: any;
  afterPkg: any;
  beforeRange: string;
  afterRange: string;
  beforeScripts: { test: string; build: string };
  afterScripts: { test: string; build: string };
  changedImplementationFiles: number;
  settled: SettledAfter & { changedImplementationFiles: number };
}

/**
 * Prüft ein Paar mit denselben Gates wie der PR-Pfad. Die Gegenprobe mit `declaredMajor` hält
 * das Paar für die unveränderte Qualifikation lesbar.
 */
export function pairRejection(
  spec: FrameworkMigrationSpec,
  pair: Pick<PackagePair, "beforePkg" | "afterPkg" | "changedImplementationFiles">,
  changedFiles: readonly string[],
): string | null {
  const beforeRange = installedDependencyRange(pair.beforePkg, spec.dependency);
  const afterRange = installedDependencyRange(pair.afterPkg, spec.dependency);
  if (declaredMajor(beforeRange) !== spec.fromMajor || declaredMajor(afterRange) !== spec.toMajor)
    return "Versionsbereich für die Qualifikation nicht eindeutig";
  if (!scriptsOf(pair.beforePkg) || !scriptsOf(pair.afterPkg))
    return "Build oder strukturierter Test-Runner fehlt in mindestens einem Stand";
  if (!changedFiles.some((file) => isImplementation(spec, file)))
    return "keine JS-/TS-/Vue-Implementierungsdatei im Paar geändert";
  if (pair.changedImplementationFiles <= 0)
    return "keine Implementierungsdatei unter dem Paketroot geändert";
  return null;
}

/** Höherer statischer Symbolertrag, dann flacherer Root, dann Name — wie im PR-Pfad. */
export function comparePackagePairs(a: PackagePair, b: PackagePair): number {
  return (
    b.changedImplementationFiles - a.changedImplementationFiles ||
    a.root.split("/").length - b.root.split("/").length ||
    a.root.localeCompare(b.root)
  );
}

export interface RepositoryMeta {
  full_name: string;
  url: string;
  stars: number;
  license: string;
  defaultBranch: string;
}

export interface BuildCandidateInput {
  spec: FrameworkMigrationSpec;
  repo: RepositoryMeta;
  pair: PackagePair;
  commits: readonly FirstParentCommit[];
  distance: Candidate["distance"];
  snapshot: string;
  sources: string[];
  discoveredAt: string;
}

function transitionProvenance(transition: Transition, commits: readonly FirstParentCommit[]) {
  return {
    beforeSha: commits[transition.beforePosition].sha,
    afterSha: commits[transition.afterPosition].sha,
    afterCommittedAt: commits[transition.afterPosition].committedAt,
    ...(transition.intermediate.length ? { intermediate: transition.intermediate } : {}),
  };
}

export function buildCandidate(input: BuildCandidateInput): Candidate {
  const { spec, repo, pair, commits } = input;
  const before = commits[pair.transition.beforePosition];
  const after = commits[pair.transition.afterPosition];
  const settled = commits[pair.settled.position];
  const label = (sha: string) => `${repo.defaultBranch}@${sha.slice(0, 12)}`;
  const beforeTs = Boolean(installedDependencyRange(pair.beforePkg, "typescript"));
  const afterTs = Boolean(installedDependencyRange(pair.afterPkg, "typescript"));
  return {
    schemaVersion: "version-candidate-v2",
    full_name: repo.full_name,
    framework: spec.framework,
    stars: repo.stars,
    license: repo.license,
    url: repo.url,
    packageRoot: pair.root,
    discoveredAt: input.discoveredAt,
    discovery: {
      pairDiscovery: "package_history",
      snapshot: input.snapshot,
      queries: input.sources.map((source) => `package-history:${source}`),
      changedImplementationFiles: pair.changedImplementationFiles,
      evidence: [
        {
          sha: after.sha,
          url: `${repo.url}/commit/${after.sha}`,
          message:
            `${pair.packagePath}: ${spec.dependency} ${pair.beforeRange} → ${pair.afterRange}: ${after.subject}`.slice(
              0,
              500,
            ),
        },
      ],
      packageHistory: {
        packagePath: pair.packagePath,
        packageRootKind: packageRootKind(pair.root),
        defaultBranch: repo.defaultBranch,
        firstParentPositions: {
          before: pair.transition.beforePosition,
          after: pair.transition.afterPosition,
          head: commits.length - 1,
        },
        transitions: pair.transitions.map((t) => transitionProvenance(t, commits)),
        ...(pair.transition.intermediate.length
          ? { intermediate: pair.transition.intermediate }
          : {}),
        settledAfter: {
          sha: settled.sha,
          committedAt: settled.committedAt,
          commitsAfterDirect: pair.settled.commitsAfterDirect,
          reason: pair.settled.reason,
          changedImplementationFiles: pair.settled.changedImplementationFiles,
        },
      },
    },
    before: {
      ref: label(before.sha),
      sha: before.sha,
      version: pair.beforeRange,
      committedAt: before.committedAt,
    },
    after: {
      ref: label(after.sha),
      sha: after.sha,
      version: pair.afterRange,
      committedAt: after.committedAt,
    },
    distance: input.distance,
    scripts: { before: pair.beforeScripts, after: pair.afterScripts },
    typescriptHint: beforeTs && afterTs,
  };
}
