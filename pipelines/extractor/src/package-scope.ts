import * as fs from "node:fs";
import * as path from "node:path";
import type { Framework, PackageScopeCandidate } from "./types.js";

const EXCLUDED = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  ".git",
  "coverage",
  ".next",
  ".nuxt",
]);

function packageCandidates(repoRoot: string): string[] {
  const out: string[] = [];
  const stack = [repoRoot];
  while (stack.length) {
    const dir = stack.pop()!;
    const relative = path.relative(repoRoot, dir);
    if (relative.split(path.sep).length > 5) continue;
    if (fs.existsSync(path.join(dir, "package.json"))) out.push(dir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !EXCLUDED.has(entry.name) && !entry.name.startsWith("."))
        stack.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const COUNT_EXCLUDED = new Set([...EXCLUDED, "__mocks__", "public", "storybook-static"]);
const CODE_EXT = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs|vue)$/;
const TEST_DIRS = new Set(["__tests__", "tests", "test"]);
const MAX_COUNTED_FILES = 5000;

function countFiles(packageDir: string): { codeFiles: number; testFiles: number } {
  let codeFiles = 0;
  let testFiles = 0;
  const stack: { dir: string; inTestDir: boolean }[] = [{ dir: packageDir, inTestDir: false }];
  while (stack.length) {
    const { dir, inTestDir } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (COUNT_EXCLUDED.has(entry.name) || entry.name.startsWith(".")) continue;
        stack.push({
          dir: path.join(dir, entry.name),
          inTestDir: inTestDir || TEST_DIRS.has(entry.name),
        });
      } else if (CODE_EXT.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        codeFiles++;
        if (inTestDir || entry.name.includes(".test.") || entry.name.includes(".spec."))
          testFiles++;
        if (codeFiles >= MAX_COUNTED_FILES) return { codeFiles, testFiles };
      }
    }
  }
  return { codeFiles, testFiles };
}

/** Spiegelt runTestsuite in deep-check.ts: test:unit/test-Script ohne E2E-Runner, sonst
 *  vitest/jest als Abhängigkeit des Pakets oder des Repo-Roots (Bin wird über Vorfahren gefunden). */
function hasTestRunner(packageDir: string, repoRoot: string): boolean {
  const read = (dir: string): Record<string, any> | null => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    } catch {
      return null;
    }
  };
  const pkg = read(packageDir);
  if (!pkg) return false;
  const scripts = pkg.scripts ?? {};
  if (
    ["test:unit", "test"].some(
      (n) =>
        typeof scripts[n] === "string" &&
        scripts[n].trim() &&
        !/playwright|cypress/.test(scripts[n]),
    )
  )
    return true;
  const hasRunnerDep = (p: Record<string, any> | null) => {
    const deps = { ...p?.dependencies, ...p?.devDependencies };
    return Object.keys(deps).some(
      (k) => k === "vitest" || k === "jest" || k.startsWith("@vitest/") || k.startsWith("@jest/"),
    );
  };
  return hasRunnerDep(pkg) || hasRunnerDep(read(repoRoot));
}

/** Pfadsegmente von Fixture-, Demo- und Doku-Paketen: technisch Framework-Pakete, aber nie das
 *  zu portierende Produktivpaket. */
const AUXILIARY_SEGMENTS = new Set([
  "test",
  "tests",
  "__tests__",
  "fixture",
  "fixtures",
  "playground",
  "playgrounds",
  "play",
  "example",
  "examples",
  "demo",
  "demos",
  "docs",
  "doc",
  "website",
  "site",
  "e2e",
  "benchmark",
  "benchmarks",
  "old",
  "legacy",
]);

function isAuxiliaryPath(relative: string): boolean {
  return relative.split("/").some((segment) => AUXILIARY_SEGMENTS.has(segment.toLowerCase()));
}

function matchesFramework(packageDir: string, framework: Framework): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    const other = framework === "vue" ? "react" : "vue";
    return Boolean(deps[framework]) && !deps[other];
  } catch {
    return false;
  }
}

export function isWorkspaceRoot(repoRoot: string): boolean {
  if (fs.existsSync(path.join(repoRoot, "lerna.json"))) return true;
  // pnpm-workspace.yaml zählt nur mit echter packages:-Liste (die Datei dient auch
  // als reine pnpm-Settings-Datei, z. B. overrides/allowBuilds)
  const pnpm = path.join(repoRoot, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpm) && /^packages:/m.test(fs.readFileSync(pnpm, "utf8"))) return true;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    return Boolean(pkg.workspaces);
  } catch {
    return false;
  }
}

/**
 * Bestimmt einen eindeutigen Paketscope. Ein expliziter Scope gewinnt; bei Monorepos wird nur
 * automatisch gewählt, wenn genau ein Paket zum erwarteten Framework passt.
 */
export function resolvePackageScope(
  repoRoot: string,
  framework: Framework,
  requested?: string,
): string | null {
  const root = path.resolve(repoRoot);
  if (requested) {
    const absolute = path.resolve(root, requested);
    const relative = path.relative(root, absolute);
    if (
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      !fs.existsSync(path.join(absolute, "package.json"))
    )
      return null;
    return relative.split(path.sep).join("/") || ".";
  }
  if (!isWorkspaceRoot(root) && matchesFramework(root, framework)) return ".";
  const candidates = packageCandidates(root)
    .filter((candidate) => candidate !== root && matchesFramework(candidate, framework))
    .map((candidate) => path.relative(root, candidate).split(path.sep).join("/"))
    .sort();
  return candidates.length === 1 ? candidates[0] : null;
}

export type PackageScopeReason = "explicit" | "single" | "ranked" | "none" | "no-test-runner";

export interface PackageScopeChoice {
  packageRoot: string | null;
  candidates: PackageScopeCandidate[];
  reason: PackageScopeReason;
}

/**
 * Wie resolvePackageScope, waehlt bei mehreren passenden Paketen aber automatisch das
 * testreichste aus und legt die Rangfolge offen. resolvePackageScope bleibt bewusst
 * ranking-frei, damit bestehende Aufrufer ihr Verhalten behalten.
 */
export function choosePackageScope(
  repoRoot: string,
  framework: Framework,
  requested?: string,
): PackageScopeChoice {
  const root = path.resolve(repoRoot);
  if (requested)
    return {
      packageRoot: resolvePackageScope(root, framework, requested),
      candidates: [],
      reason: "explicit",
    };
  if (!isWorkspaceRoot(root) && matchesFramework(root, framework))
    return { packageRoot: ".", candidates: [], reason: "single" };

  const alle: PackageScopeCandidate[] = packageCandidates(root)
    .filter((candidate) => candidate !== root && matchesFramework(candidate, framework))
    .map((candidate) => {
      const relative = path.relative(root, candidate).split(path.sep).join("/");
      return {
        path: relative,
        ...countFiles(candidate),
        hasTestRunner: hasTestRunner(candidate, root),
        ...(isAuxiliaryPath(relative) ? { excluded: true as const } : {}),
      };
    });

  const byRank = (a: PackageScopeCandidate, b: PackageScopeCandidate) =>
    b.testFiles - a.testFiles ||
    b.codeFiles - a.codeFiles ||
    a.path.length - b.path.length ||
    a.path.localeCompare(b.path);
  const ausgeschlossen = alle.filter((c) => c.excluded).sort(byRank);
  const shorten = (list: PackageScopeCandidate[]) => [...list, ...ausgeschlossen].slice(0, 10);

  const candidates = alle.filter((c) => !c.excluded);
  if (!candidates.length) return { packageRoot: null, candidates: shorten([]), reason: "none" };

  if (candidates.length === 1) {
    const only = candidates[0];
    return only.hasTestRunner
      ? { packageRoot: only.path, candidates: shorten(candidates), reason: "single" }
      : { packageRoot: null, candidates: shorten(candidates), reason: "no-test-runner" };
  }

  const usable = candidates.filter((c) => c.hasTestRunner && c.testFiles >= 1).sort(byRank);
  if (!usable.length)
    return {
      packageRoot: null,
      candidates: shorten(candidates.sort(byRank)),
      reason: "no-test-runner",
    };
  const rest = candidates.filter((c) => !usable.includes(c)).sort(byRank);
  return {
    packageRoot: usable[0].path,
    candidates: shorten([...usable, ...rest]),
    reason: "ranked",
  };
}
