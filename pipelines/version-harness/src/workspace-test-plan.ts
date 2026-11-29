/**
 * Löst Monorepo-Testskripte auf, die den Lauf an ein Workspace-Projekt delegieren
 * (`nx test <projekt>`, `lerna run test --scope=<projekt>`, …). Ohne diese Auflösung fiele die
 * Erkennung auf die Abhängigkeitsheuristik zurück und startete den Runner im Repository-Root,
 * also ohne die Konfiguration des Zielprojekts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  UNIT_TEST_ENTRY_SCRIPTS,
  detectTestPlanFromPackage,
  type Runner,
  type TestPlan,
} from "./test-runner.js";
import { resolveInside } from "../../experiment-core/src/fs.js";

const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".nx",
  ".cache",
  "dist",
  "build",
  "coverage",
]);
/** Verbreitete Projektordner, wenn das Repository keine Workspace-Globs deklariert. */
const CONVENTIONAL_PROJECT_ROOTS = ["libs", "apps", "packages", "modules", "projects"];

function readJson(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function normalizedTokens(segment: string): string[] {
  let tokens = segment.trim().split(/\s+/).filter(Boolean);
  const stripAssignments = (): void => {
    while (tokens[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1);
  };
  stripAssignments();
  if (tokens[0] === "env" || tokens[0] === "cross-env") {
    tokens = tokens.slice(1);
    stripAssignments();
  }
  if (tokens[0] === "npx") {
    tokens = tokens.slice(1);
    while (tokens[0]?.startsWith("-")) tokens = tokens.slice(1);
  }
  return tokens.map((token) => token.replace(/^['"]|['"]$/g, ""));
}

function optionValue(tokens: string[], names: string[]): string | undefined {
  for (const [index, token] of tokens.entries()) {
    for (const name of names) {
      if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
      if (token === name && tokens[index + 1] && !tokens[index + 1].startsWith("-")) {
        return tokens[index + 1];
      }
    }
  }
  return undefined;
}

function firstPositional(tokens: string[]): string | undefined {
  return tokens.find((token) => !token.startsWith("-"));
}

/** Projektname eines an ein Workspace-Projekt delegierten Testskripts. */
export function delegatedWorkspaceProject(script: string): string | undefined {
  for (const segment of script.split(/&&|\|\||;|\n/)) {
    const tokens = normalizedTokens(segment);
    const head = tokens[0]?.split("/").pop();
    const rest = tokens.slice(1);
    if (head === "nx") {
      if (rest[0] === "test") return firstPositional(rest.slice(1));
      if (rest[0] === "run") {
        const target = firstPositional(rest.slice(1))?.match(/^(.+):test(?::|$)/);
        if (target) return target[1];
      }
      continue;
    }
    if (!rest.includes("test")) continue;
    if (head === "lerna") {
      const scope = optionValue(rest, ["--scope"]);
      if (scope) return scope;
    } else if (head === "turbo") {
      const filter = optionValue(rest, ["--filter"]);
      if (filter) return filter;
    } else if (head === "pnpm") {
      const filter = optionValue(rest, ["--filter", "-F"]);
      if (filter) return filter;
    } else if (head === "yarn" && rest[0] === "workspace") {
      const workspace = firstPositional(rest.slice(1));
      if (workspace && workspace !== "test") return workspace;
    }
  }
  return undefined;
}

function workspaceGlobs(root: string): string[] {
  const globs: string[] = [];
  const pkg = readJson(path.join(root, "package.json"));
  const declared = Array.isArray(pkg?.workspaces) ? pkg.workspaces : pkg?.workspaces?.packages;
  if (Array.isArray(declared)) globs.push(...declared.filter((g) => typeof g === "string"));
  const lerna = readJson(path.join(root, "lerna.json"));
  if (Array.isArray(lerna?.packages)) {
    globs.push(...lerna.packages.filter((g: unknown) => typeof g === "string"));
  }
  const pnpmWorkspace = (() => {
    try {
      return fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
    } catch {
      return "";
    }
  })();
  for (const match of pnpmWorkspace.matchAll(/^\s*-\s*["']?([^"'\n]+)["']?\s*$/gm)) {
    globs.push(match[1].trim());
  }
  return globs;
}

function scanRoots(root: string): string[] {
  const bases = new Set<string>();
  for (const glob of workspaceGlobs(root)) {
    const base = glob.split(/[*?{]/)[0].replace(/\/+$/, "");
    bases.add(base ? path.join(root, base) : root);
  }
  if (!bases.size) {
    for (const name of CONVENTIONAL_PROJECT_ROOTS) {
      const directory = path.join(root, name);
      if (fs.existsSync(directory)) bases.add(directory);
    }
  }
  return [...bases];
}

function* projectDirectories(root: string, depth: number): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const directory = path.join(root, entry.name);
    yield directory;
    if (depth > 0) yield* projectDirectories(directory, depth - 1);
  }
}

/** Verzeichnis eines Workspace-Projekts, relativ zum durchsuchten Root. */
export function resolveWorkspaceProjectDir(root: string, project: string): string | undefined {
  for (const file of ["workspace.json", "angular.json"]) {
    const entry = readJson(path.join(root, file))?.projects?.[project];
    const declared = typeof entry === "string" ? entry : entry?.root;
    if (typeof declared === "string" && declared) return declared;
  }
  for (const base of scanRoots(root)) {
    for (const directory of projectDirectories(base, 1)) {
      const named =
        readJson(path.join(directory, "project.json"))?.name ??
        readJson(path.join(directory, "package.json"))?.name;
      if (named === project) return path.relative(root, directory);
    }
  }
  return undefined;
}

/** [setup] nx-Executoren, deren Runner und Konfigurationsfeld eindeutig festliegen. */
const NX_EXECUTORS: Array<{ pattern: RegExp; runner: Runner; configField: string }> = [
  { pattern: /^@(?:nx|nrwl)\/vite:test$/, runner: "vitest", configField: "configFile" },
  { pattern: /^@(?:nx|nrwl)\/vitest:vitest$/, runner: "vitest", configField: "configFile" },
  { pattern: /^@(?:nx|nrwl)\/jest:jest$/, runner: "jest", configField: "jestConfig" },
];

function nxExecutorPlan(root: string, projectDir: string): TestPlan | undefined {
  const target = readJson(path.join(root, projectDir, "project.json"))?.targets?.test;
  const executor = NX_EXECUTORS.find((entry) => entry.pattern.test(String(target?.executor)));
  if (!executor) return undefined;
  const configured = target?.options?.[executor.configField];
  if (typeof configured !== "string" || !configured) return { runner: executor.runner };
  const absolute = path.resolve(root, configured);
  const relative = path.relative(path.resolve(root, projectDir), absolute);
  return {
    runner: executor.runner,
    runnerArgs: ["--config", relative.startsWith("..") ? absolute : relative],
  };
}

function delegatedProject(pkg: any): string | undefined {
  const scripts: Record<string, string> = pkg?.scripts ?? {};
  for (const entry of UNIT_TEST_ENTRY_SCRIPTS) {
    const script = scripts[entry];
    if (typeof script !== "string") continue;
    const project = delegatedWorkspaceProject(script);
    if (project) return project;
  }
  return undefined;
}

/**
 * Testplan eines Paketroots inklusive delegierter Monorepo-Skripte. `root` begrenzt die Auflösung;
 * `packageDir` ist der validierte Paketroot. Ein Skript, das den Runner selbst auflöst, bleibt
 * unangetastet — nur die sonst greifende Abhängigkeitsheuristik wird ersetzt.
 */
export function detectTestPlanFromDirectory(root: string, packageDir: string): TestPlan {
  const pkg = readJson(path.join(packageDir, "package.json"));
  const plan = detectTestPlanFromPackage(pkg);
  if (plan.scriptName) return plan;
  const project = delegatedProject(pkg);
  if (!project) return plan;
  const projectDir = resolveWorkspaceProjectDir(packageDir, project);
  if (!projectDir) return plan;
  const absolute = resolveInside(
    root,
    path.relative(root, path.join(packageDir, projectDir)),
    "Unsicheres Workspace-Projekt",
  );
  const projectPlan =
    nxExecutorPlan(packageDir, projectDir) ??
    (fs.existsSync(path.join(absolute, "package.json"))
      ? detectTestPlanFromDirectory(root, absolute)
      : undefined);
  if (!projectPlan || projectPlan.runner === "unknown") return plan;
  return {
    ...projectPlan,
    packageDir: path.join(projectDir, projectPlan.packageDir ?? "."),
  };
}
