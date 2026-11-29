/**
 * Model-free static gates of eligibility policy v7 (decisions/version-eligibility-v7.md, Part A).
 * The gates read the before tree, the after tree and the baseline view (after tree with the before
 * content of every closure file overlaid at its after path) and never execute code.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { Node, Project, SyntaxKind, ts } from "ts-morph";
import semver from "semver";
import {
  aliasMatches,
  countLoc,
  countTokens,
  loadRepo,
  resolutionCandidates,
  type RepoModel,
} from "../../extractor/src/repo.js";
import { packageName } from "../../extractor/src/closure.js";
import { sha256Bytes } from "../../experiment-core/src/fs.js";
import { lockedPackage, type LockedPackage } from "./lockfile-peers.js";
import {
  STATIC_GATES_VERSION,
  STATIC_GATE_PEER_SNAPSHOT,
  STATIC_GATE_RULES,
  staticGateRulesSha256,
  type PeerSnapshot,
  type StaticGateDirection,
} from "./static-gate-rules.js";
import { extractExports } from "./symbol-matching.js";

export type StaticGateName = "G0" | "G1" | "G2" | "G3" | "G4" | "G5" | "G6" | "G7";
export type StaticGateCheckResult = "pass" | "flag" | "reject";
export type StaticGateOutcome = "pass" | "flag" | "reject" | "unavailable";

export interface StaticGateCheck {
  gate: StaticGateName;
  result: StaticGateCheckResult;
  reason: string;
  details?: unknown;
}

export interface StaticGateResult {
  version: typeof STATIC_GATES_VERSION;
  rulesSha256: string;
  outcome: StaticGateOutcome;
  checks: StaticGateCheck[];
  trees: { beforeSha: string | null; afterSha: string | null };
  /** Closure files G1 removes from a symbol that was extracted without the filter. */
  removedByG1: string[];
  closureChangedByG1: boolean;
}

export interface StaticGateFilePair {
  after: string;
  before: string | null;
  matchMethod?: string;
  ambiguous?: boolean;
}

export interface StaticGateSymbol {
  id: string;
  packageRoot?: string;
  afterFiles: string[];
  beforeFiles: string[];
  filePairs: StaticGateFilePair[];
  testFiles: string[];
}

export {
  classifyBaselineRedKind,
  classifyCollectionDiagnostic,
  type BaselineRedKind,
} from "./red-kind.js";

// ── tree access ───────────────────────────────────────────────────────────────────────────────

export interface TreeReader {
  root: string;
  read(rel: string): string | null;
  isFile(rel: string): boolean;
}

export function createTreeReader(
  root: string,
  overrides?: ReadonlyMap<string, string>,
): TreeReader {
  const absoluteRoot = path.resolve(root);
  const contents = new Map<string, string | null>();
  const files = new Map<string, boolean>();
  const normalize = (rel: string): string => path.posix.normalize(rel.split(path.sep).join("/"));
  const inside = (rel: string): boolean =>
    !rel.startsWith("../") && rel !== ".." && !path.isAbsolute(rel);
  return {
    root: absoluteRoot,
    read(rel) {
      const key = normalize(rel);
      const override = overrides?.get(key);
      if (override !== undefined) return override;
      if (!inside(key)) return null;
      const cached = contents.get(key);
      if (cached !== undefined) return cached;
      let content: string | null;
      try {
        content = fs.readFileSync(path.join(absoluteRoot, key), "utf8");
      } catch {
        content = null;
      }
      contents.set(key, content);
      return content;
    },
    isFile(rel) {
      const key = normalize(rel);
      if (overrides?.has(key)) return true;
      if (!inside(key)) return false;
      const cached = files.get(key);
      if (cached !== undefined) return cached;
      let result = false;
      try {
        result = fs.statSync(path.join(absoluteRoot, key)).isFile();
      } catch {
        result = false;
      }
      files.set(key, result);
      return result;
    },
  };
}

interface TreeView {
  reader: TreeReader;
  aliases: RepoModel["aliasesByPrefixLength"];
  testAliases: RepoModel["testAliasesByPrefixLength"];
}

export interface StaticGateContext {
  direction: StaticGateDirection;
  packageRoot: string;
  beforeDir: string;
  afterDir: string;
  trees: { beforeSha: string | null; afterSha: string | null };
  before: TreeView;
  after: TreeView;
  /** after path -> before path from git rename detection between both commits. */
  renames: ReadonlyMap<string, string>;
  configSetupFiles: ReadonlySet<string>;
  lintInTransform: string[];
  afterDependencies: ReadonlyMap<string, string>;
  beforeDependencies: ReadonlyMap<string, string>;
  /** Before-tree lockfile entry of a package (version, peer dependencies). */
  beforeLocked(name: string, range?: string): LockedPackage | null;
}

function aliasView(dir: string, framework: "vue" | "react"): Omit<TreeView, "reader"> {
  try {
    const model = loadRepo(dir, [], framework);
    return {
      aliases: model.aliasesByPrefixLength,
      testAliases: model.testAliasesByPrefixLength,
    };
  } catch {
    return { aliases: [], testAliases: [] };
  }
}

export function gitHead(dir: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/** Full rename map (after -> before); a pathspec-limited diff cannot see renames. */
export function gitRenameMap(
  gitDir: string,
  beforeSha: string | null,
  afterSha: string | null,
): Map<string, string> {
  const renames = new Map<string, string>();
  if (!beforeSha || !afterSha) return renames;
  let output: string;
  try {
    output = execFileSync(
      "git",
      ["diff", "--find-renames", "--name-status", "-z", beforeSha, afterSha],
      {
        cwd: gitDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 256 * 1024 * 1024,
        timeout: 10 * 60_000,
      },
    );
  } catch {
    return renames;
  }
  const fields = output.split("\0");
  for (let index = 0; index < fields.length; ) {
    const status = fields[index++];
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = fields[index++];
      const to = fields[index++];
      if (status.startsWith("R") && from && to) renames.set(to, from);
    } else {
      index++;
    }
  }
  return renames;
}

export function createStaticGateContext(options: {
  direction: StaticGateDirection;
  beforeDir: string;
  afterDir: string;
  packageRoot?: string;
  beforeSha?: string | null;
  afterSha?: string | null;
  renames?: ReadonlyMap<string, string>;
}): StaticGateContext {
  const packageRoot = options.packageRoot ?? ".";
  const framework = options.direction === "vue-2-to-3" ? "vue" : "react";
  const beforeSha =
    options.beforeSha === undefined ? gitHead(options.beforeDir) : options.beforeSha;
  const afterSha = options.afterSha === undefined ? gitHead(options.afterDir) : options.afterSha;
  const afterReader = createTreeReader(options.afterDir);
  const beforeReader = createTreeReader(options.beforeDir);
  return {
    direction: options.direction,
    packageRoot,
    beforeDir: path.resolve(options.beforeDir),
    afterDir: path.resolve(options.afterDir),
    trees: { beforeSha, afterSha },
    before: {
      reader: beforeReader,
      ...aliasView(path.join(options.beforeDir, packageRoot), framework),
    },
    after: {
      reader: afterReader,
      ...aliasView(path.join(options.afterDir, packageRoot), framework),
    },
    renames: options.renames ?? gitRenameMap(options.afterDir, beforeSha, afterSha),
    configSetupFiles: new Set(configSetupFiles(afterReader, packageRoot)),
    lintInTransform: lintInTransformPlugins(afterReader, packageRoot),
    afterDependencies: declaredDependencies(afterReader, packageRoot),
    beforeDependencies: declaredDependencies(beforeReader, packageRoot),
    beforeLocked: (name, range) => lockedPackage(beforeReader, packageRoot, name, range),
  };
}

// ── G1: test infrastructure ──────────────────────────────────────────────────────────────────

const JEST_CONFIGS = ["js", "cjs", "mjs", "ts", "cts", "mts", "json"].map(
  (ext) => `jest.config.${ext}`,
);
const VITE_CONFIGS = ["vite", "vitest"].flatMap((base) =>
  ["js", "ts", "mjs", "mts", "cjs", "cts"].map((ext) => `${base}.config.${ext}`),
);

function joinRel(packageRoot: string, rel: string): string {
  return path.posix.normalize(packageRoot === "." ? rel : `${packageRoot}/${rel}`);
}

function stringLiterals(text: string): string[] {
  return [...text.matchAll(/(['"`])([^'"`\n]+)\1/g)].map((match) => match[2]);
}

/** Files named as setup files by the after jest or vitest config, repo-relative. */
export function configSetupFiles(reader: TreeReader, packageRoot: string): string[] {
  const named: string[] = [];
  const keys = STATIC_GATE_RULES.jestSetupKeys;
  const packageJson = reader.read(joinRel(packageRoot, "package.json"));
  if (packageJson) {
    try {
      const jest = JSON.parse(packageJson)?.jest;
      for (const key of keys) {
        const value = jest?.[key];
        if (Array.isArray(value)) named.push(...value.filter((v) => typeof v === "string"));
        else if (typeof value === "string") named.push(value);
      }
    } catch {
      /* unreadable package.json carries no setup files */
    }
  }
  const keyPattern = new RegExp(
    `\\b(?:${[...keys, "setupFiles"].join("|")})['"]?\\s*:\\s*(\\[[^\\]]*\\]|(['"\`])[^'"\`]+\\2)`,
    "g",
  );
  for (const name of [...JEST_CONFIGS, ...VITE_CONFIGS]) {
    const content = reader.read(joinRel(packageRoot, name));
    if (!content) continue;
    for (const match of content.matchAll(keyPattern)) named.push(...stringLiterals(match[1]));
  }
  const files = new Set<string>();
  for (const raw of named) {
    const cleaned = raw.replace(/^<rootDir>\/?/, "").replace(/^\.\//, "");
    if (!cleaned || path.isAbsolute(cleaned)) continue;
    const base = joinRel(packageRoot, cleaned);
    const found = resolutionCandidates(base).find((candidate) => reader.isFile(candidate));
    if (found) files.add(found);
  }
  return [...files].sort();
}

function lintInTransformPlugins(reader: TreeReader, packageRoot: string): string[] {
  const found = new Set<string>();
  const dependencies = declaredDependencies(reader, packageRoot);
  for (const plugin of STATIC_GATE_RULES.lintInTransformPlugins) {
    if (dependencies.has(plugin)) found.add(plugin);
  }
  for (const name of VITE_CONFIGS) {
    const content = reader.read(joinRel(packageRoot, name));
    if (!content) continue;
    for (const plugin of STATIC_GATE_RULES.lintInTransformPlugins) {
      if (content.includes(`'${plugin}'`) || content.includes(`"${plugin}"`)) found.add(plugin);
    }
    const checker = STATIC_GATE_RULES.lintCheckerPlugin;
    if (
      (content.includes(`'${checker}'`) || content.includes(`"${checker}"`)) &&
      /checker\s*\(\s*\{[\s\S]*?\beslint\s*:/.test(content)
    ) {
      found.add(checker);
    }
  }
  return [...found].sort();
}

const basenamePatterns = STATIC_GATE_RULES.testInfraBasenamePatterns.map((p) => new RegExp(p));
const packageRootBasenamePatterns = STATIC_GATE_RULES.testInfraPackageRootBasenamePatterns.map(
  (p) => new RegExp(p),
);
const pathPatterns = STATIC_GATE_RULES.testInfraPathPatterns.map((p) => new RegExp(p));

/**
 * A generic `*.config.*` basename counts as test infrastructure only directly at the package root;
 * without a package root only the named tool configs match.
 */
export function isTestInfraPath(
  rel: string,
  configNamed: ReadonlySet<string> = new Set(),
  packageRoot?: string,
): boolean {
  const normalized = rel.split(path.sep).join("/");
  if (configNamed.has(normalized)) return true;
  const base = path.posix.basename(normalized);
  const atPackageRoot =
    packageRoot !== undefined &&
    path.posix.dirname(path.posix.normalize(normalized)) === path.posix.normalize(packageRoot);
  return (
    basenamePatterns.some((pattern) => pattern.test(base)) ||
    (atPackageRoot && packageRootBasenamePatterns.some((pattern) => pattern.test(base))) ||
    pathPatterns.some((pattern) => pattern.test(normalized))
  );
}

/** Closure filter used by symbols.ts: test infrastructure leaves the closure, the entry stays. */
export function withoutTestInfra(
  files: string[],
  configNamed: ReadonlySet<string>,
  entry: string,
  packageRoot = ".",
): string[] {
  return files.filter((file) => file === entry || !isTestInfraPath(file, configNamed, packageRoot));
}

export function applyTestInfraFilter<T extends StaticGateSymbol>(
  symbol: T,
  removed: Set<string>,
): T {
  if (!removed.size) return symbol;
  const filePairs = symbol.filePairs.filter((pair) => !removed.has(pair.after));
  const removedBefore = new Set(
    symbol.filePairs
      .filter((pair) => removed.has(pair.after) && pair.before)
      .map((pair) => pair.before!),
  );
  const keptBefore = new Set(filePairs.map((pair) => pair.before).filter(Boolean));
  return {
    ...symbol,
    afterFiles: symbol.afterFiles.filter((file) => !removed.has(file)),
    beforeFiles: symbol.beforeFiles.filter(
      (file) => !removedBefore.has(file) || keptBefore.has(file),
    ),
    filePairs,
  };
}

export function symbolEntryPath(symbolId: string): string | null {
  return /^S[1-4]:(.+?)(?:#.*)?$/.exec(symbolId)?.[1] ?? null;
}

// ── module parsing and resolution ────────────────────────────────────────────────────────────

const CODE_FILE = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs|vue)$/;

interface ModuleRef {
  spec: string;
  names: string[];
  namespace: boolean;
  /** `export * from` */
  star: boolean;
}

function scriptSource(content: string, rel: string): ts.SourceFile {
  const text = rel.endsWith(".vue")
    ? [...content.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
        .map((match) => match[1])
        .join("\n")
    : content;
  const extension = path.extname(rel).toLowerCase();
  const kind =
    extension === ".tsx"
      ? ts.ScriptKind.TSX
      : extension === ".jsx"
        ? ts.ScriptKind.JSX
        : [".js", ".mjs", ".cjs"].includes(extension)
          ? ts.ScriptKind.JSX
          : ts.ScriptKind.TS;
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false, kind);
}

const parsedRefs = new Map<string, ModuleRef[]>();

export function moduleRefs(content: string, rel: string): ModuleRef[] {
  const key = `${rel}\0${sha256Bytes(content)}`;
  const cached = parsedRefs.get(key);
  if (cached) return cached;
  if (parsedRefs.size > 50_000) parsedRefs.clear();
  const refs: ModuleRef[] = [];
  const source = scriptSource(content, rel);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const names: string[] = [];
      let namespace = false;
      if (clause?.name) names.push("default");
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespace = true;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements)
          names.push((element.propertyName ?? element.name).text);
      }
      refs.push({ spec: node.moduleSpecifier.text, names, namespace, star: false });
      return;
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const clause = node.exportClause;
      if (!clause) {
        refs.push({ spec: node.moduleSpecifier.text, names: [], namespace: false, star: true });
      } else if (ts.isNamespaceExport(clause)) {
        refs.push({ spec: node.moduleSpecifier.text, names: [], namespace: true, star: false });
      } else {
        refs.push({
          spec: node.moduleSpecifier.text,
          names: clause.elements.map((element) => (element.propertyName ?? element.name).text),
          namespace: false,
          star: false,
        });
      }
      return;
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      refs.push({
        spec: node.moduleReference.expression.text,
        names: [],
        namespace: true,
        star: false,
      });
      return;
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const [argument] = node.arguments;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if ((isRequire || isDynamicImport) && ts.isStringLiteralLike(argument)) {
        refs.push({ spec: argument.text, names: [], namespace: true, star: false });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  parsedRefs.set(key, refs);
  return refs;
}

type Resolution =
  | { kind: "ignored" }
  | { kind: "bare"; packageName: string }
  | { kind: "local"; rel: string | null };

const BUILTINS = new Set(builtinModules);

function isTestFilePath(rel: string): boolean {
  return (
    /\.(test|spec)\.[mc]?[jt]sx?$/.test(rel) || /(^|\/)(?:__tests__|tests?|specs?)\//i.test(rel)
  );
}

function resolveSpec(view: TreeView, fromRel: string, spec: string): Resolution {
  const clean = spec.replace(/[?#].*$/, "");
  if (!clean) return { kind: "ignored" };
  if (STATIC_GATE_RULES.ignoredSpecifierPrefixes.some((prefix) => clean.startsWith(prefix)))
    return { kind: "ignored" };
  if (clean.startsWith("#") || clean.startsWith("/")) return { kind: "ignored" };
  const root = view.reader.root;
  const firstFile = (bases: string[]): string | null => {
    for (const base of bases) {
      for (const candidate of resolutionCandidates(base)) {
        if (view.reader.isFile(candidate)) return candidate;
      }
    }
    return null;
  };
  if (clean.startsWith(".")) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), clean));
    return { kind: "local", rel: firstFile([base]) };
  }
  const named: string[] = [];
  const baseUrl: string[] = [];
  const addBases = (aliases: TreeView["aliases"]): void => {
    for (const alias of aliases) {
      if (!aliasMatches(alias, clean)) continue;
      const rest = clean.slice(alias.prefix.length);
      let target: string;
      if (alias.target.includes("*")) {
        const [first, ...tail] = rest.split("/").filter(Boolean);
        if (!first) continue;
        target = path.join(alias.target.replace("*", first), ...tail);
      } else {
        target = path.join(alias.target, rest);
      }
      const rel = path.relative(root, target).split(path.sep).join("/");
      if (rel.startsWith("..")) continue;
      (alias.prefix === "" ? baseUrl : named).push(rel);
    }
  };
  if (isTestFilePath(fromRel)) addBases(view.testAliases);
  addBases(view.aliases);
  if (named.length) {
    const resolved = firstFile(named);
    if (resolved) return { kind: "local", rel: resolved };
    const viaBaseUrl = firstFile(baseUrl);
    return { kind: "local", rel: viaBaseUrl };
  }
  const viaBaseUrl = firstFile(baseUrl);
  if (viaBaseUrl) return { kind: "local", rel: viaBaseUrl };
  const name = packageName(clean);
  if (BUILTINS.has(name) || BUILTINS.has(clean)) return { kind: "ignored" };
  return { kind: "bare", packageName: name };
}

interface ModuleExports {
  names: Set<string>;
  unknown: boolean;
  unresolvedReexports: string[];
}

function moduleExports(
  view: TreeView,
  rel: string,
  depth: number,
  seen: Set<string> = new Set(),
): ModuleExports {
  const result: ModuleExports = { names: new Set(), unknown: false, unresolvedReexports: [] };
  if (!CODE_FILE.test(rel)) {
    result.unknown = true;
    return result;
  }
  if (seen.has(rel)) return result;
  seen.add(rel);
  const content = view.reader.read(rel);
  if (content === null) {
    result.unknown = true;
    return result;
  }
  let names: string[];
  try {
    names = extractExports(content, rel);
  } catch {
    result.unknown = true;
    return result;
  }
  for (const name of names) result.names.add(name);
  if (rel.endsWith(".vue")) result.names.add("default");
  let reexports = 0;
  for (const ref of moduleRefs(content, rel)) {
    if (!ref.star) continue;
    reexports++;
    const resolution = resolveSpec(view, rel, ref.spec);
    if (resolution.kind !== "local" || !resolution.rel || depth <= 0) {
      result.unresolvedReexports.push(ref.spec);
      continue;
    }
    const nested = moduleExports(view, resolution.rel, depth - 1, seen);
    for (const name of nested.names) if (name !== "default") result.names.add(name);
    if (nested.unknown) result.unresolvedReexports.push(ref.spec);
    result.unresolvedReexports.push(...nested.unresolvedReexports);
  }
  for (const match of content.matchAll(/export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from/g)) {
    result.names.add(match[1]);
    reexports++;
  }
  for (const match of content.matchAll(
    /export\s+(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$]*)/g,
  ))
    result.names.add(match[1]);
  const commonJs =
    !rel.endsWith(".vue") && /\bmodule\.exports\b|(^|[^.\w])exports\.[A-Za-z_$]/m.test(content);
  if (commonJs && result.names.size === 0 && reexports === 0) result.unknown = true;
  return result;
}

// ── gate implementations ─────────────────────────────────────────────────────────────────────

interface Issue {
  gate: StaticGateName;
  reason: string;
  details?: unknown;
}

const rejectReasons = new Set<string>(STATIC_GATE_RULES.rejectReasons);

function issueResult(reason: string): StaticGateCheckResult {
  return rejectReasons.has(reason) ? "reject" : "flag";
}

function gateG0(symbol: StaticGateSymbol): Issue[] {
  const pairs = new Map(symbol.filePairs.map((pair) => [pair.after, pair]));
  const unpaired = symbol.afterFiles.filter((file) => {
    const pair = pairs.get(file);
    return !pair || pair.before === null || pair.ambiguous !== false;
  });
  return unpaired.length
    ? [{ gate: "G0", reason: "closure-unpaired", details: { files: unpaired } }]
    : [];
}

interface Overlay {
  after: string;
  before: string;
  content: string;
}

function overlays(context: StaticGateContext, symbol: StaticGateSymbol): Overlay[] {
  return symbol.filePairs
    .filter((pair): pair is StaticGateFilePair & { before: string } => pair.before !== null)
    .map((pair) => ({
      after: pair.after,
      before: pair.before,
      content: context.before.reader.read(pair.before) ?? "",
    }));
}

function isAsset(rel: string): boolean {
  const clean = rel.replace(/[?#].*$/, "");
  return STATIC_GATE_RULES.assetExtensions.includes(path.posix.extname(clean).toLowerCase());
}

function gateG2(
  context: StaticGateContext,
  baseline: TreeView,
  overlaid: Overlay[],
): { issues: Issue[]; bare: Map<string, string[]> } {
  const issues: Issue[] = [];
  const bare = new Map<string, string[]>();
  for (const file of overlaid) {
    for (const ref of moduleRefs(file.content, file.after)) {
      const resolution = resolveSpec(baseline, file.after, ref.spec);
      if (resolution.kind === "ignored") continue;
      if (resolution.kind === "bare") {
        bare.set(resolution.packageName, [...(bare.get(resolution.packageName) ?? []), file.after]);
        continue;
      }
      if (resolution.rel) continue;
      const inBefore = resolveSpec(context.before, file.before, ref.spec);
      if (inBefore.kind === "local" && inBefore.rel) {
        const asset = isAsset(ref.spec) || isAsset(inBefore.rel);
        issues.push({
          gate: "G2",
          reason: asset ? "asset-removed" : "import-target-removed",
          details: { file: file.after, specifier: ref.spec, beforeTarget: inBefore.rel },
        });
      } else {
        issues.push({
          gate: "G2",
          reason: "import-unresolved",
          details: { file: file.after, specifier: ref.spec },
        });
      }
    }
  }
  return { issues, bare };
}

const MAX_REACHABLE_FILES = 4000;

function reachableFiles(view: TreeView, roots: string[]): string[] {
  const seen = new Set<string>();
  const queue = roots.filter((root) => view.reader.isFile(root));
  for (const root of queue) seen.add(root);
  while (queue.length && seen.size < MAX_REACHABLE_FILES) {
    const current = queue.shift()!;
    if (!CODE_FILE.test(current) || current.includes("node_modules/")) continue;
    const content = view.reader.read(current);
    if (content === null) continue;
    let refs: ModuleRef[];
    try {
      refs = moduleRefs(content, current);
    } catch {
      continue;
    }
    for (const ref of refs) {
      const resolution = resolveSpec(view, current, ref.spec);
      if (resolution.kind !== "local" || !resolution.rel || seen.has(resolution.rel)) continue;
      if (resolution.rel.includes("node_modules/")) continue;
      seen.add(resolution.rel);
      queue.push(resolution.rel);
    }
  }
  return [...seen];
}

function importNameIssues(
  gate: "G3" | "G4",
  missingReason: string,
  baseline: TreeView,
  importers: string[],
  overlaidPaths: ReadonlySet<string>,
): Issue[] {
  const issues: Issue[] = [];
  const exportsCache = new Map<string, ModuleExports>();
  for (const importer of importers) {
    const content = baseline.reader.read(importer);
    if (content === null || !CODE_FILE.test(importer)) continue;
    let refs: ModuleRef[];
    try {
      refs = moduleRefs(content, importer);
    } catch {
      continue;
    }
    for (const ref of refs) {
      if (ref.namespace || ref.star || !ref.names.length) continue;
      const resolution = resolveSpec(baseline, importer, ref.spec);
      if (resolution.kind !== "local" || !resolution.rel || !overlaidPaths.has(resolution.rel))
        continue;
      const target = resolution.rel;
      let exported = exportsCache.get(target);
      if (!exported) {
        exported = moduleExports(baseline, target, STATIC_GATE_RULES.reexportDepth);
        exportsCache.set(target, exported);
      }
      const missing = [...new Set(ref.names)].filter((name) => !exported!.names.has(name));
      if (!missing.length) continue;
      const details = { importer, module: target, specifier: ref.spec, names: missing };
      if (exported.unknown) issues.push({ gate, reason: "exports-unknown", details });
      else if (exported.unresolvedReexports.length)
        issues.push({
          gate,
          reason: "reexport-unresolved",
          details: { ...details, reexports: [...new Set(exported.unresolvedReexports)] },
        });
      else issues.push({ gate, reason: missingReason, details });
    }
  }
  return issues;
}

function testIds(content: string): string[] {
  const ids = new Set<string>();
  const functions = STATIC_GATE_RULES.testIdFunctions.join("|");
  for (const match of content.matchAll(
    new RegExp(`\\b(?:${functions})\\s*\\(\\s*(?:[\\w.$]+\\s*,\\s*)?(['"\`])([^'"\`]+)\\1`, "g"),
  ))
    ids.add(match[2]);
  const attributes = STATIC_GATE_RULES.testIdAttributes.join("|");
  for (const match of content.matchAll(
    new RegExp(`\\[(?:${attributes})\\s*=\\s*\\\\?['"]?([^'"\\]\\\\]+)`, "g"),
  ))
    ids.add(match[1]);
  return [...ids];
}

function gateG4TestIds(context: StaticGateContext, symbol: StaticGateSymbol): Issue[] {
  const testContent = symbol.testFiles.map((file) => context.after.reader.read(file) ?? "");
  const ids = new Set(testContent.flatMap(testIds));
  if (!ids.size) return [];
  const afterContent = symbol.afterFiles.map((file) => context.after.reader.read(file) ?? "");
  const beforeContent = symbol.filePairs
    .filter((pair) => pair.before)
    .map((pair) => context.before.reader.read(pair.before!) ?? "");
  const added = [...ids].filter(
    (id) =>
      afterContent.some((content) => content.includes(id)) &&
      !beforeContent.some((content) => content.includes(id)),
  );
  return added.length
    ? [{ gate: "G4", reason: "test-id-new", details: { ids: added.sort() } }]
    : [];
}

function declaredDependencies(reader: TreeReader, packageRoot: string): Map<string, string> {
  const dependencies = new Map<string, string>();
  const files = [joinRel(packageRoot, "package.json")];
  if (packageRoot !== ".") files.push("package.json");
  for (const file of files) {
    const content = reader.read(file);
    if (!content) continue;
    let manifest: any;
    try {
      manifest = JSON.parse(content);
    } catch {
      continue;
    }
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      for (const [name, range] of Object.entries(manifest?.[field] ?? {})) {
        if (!dependencies.has(name)) dependencies.set(name, String(range));
      }
    }
  }
  return dependencies;
}

export function majorVersion(range: string | undefined): number | null {
  if (!range) return null;
  let value = range.trim();
  if (value.startsWith("npm:")) value = value.slice(value.lastIndexOf("@") + 1);
  if (/^(workspace:|file:|link:|git|github:|https?:|[\w-]+\/[\w-]+)/.test(value)) return null;
  const match = /(\d+)/.exec(value.split("||")[0]);
  return match ? Number(match[1]) : null;
}

export function strippedFrameworkName(name: string): string | null {
  for (const suffix of STATIC_GATE_RULES.frameworkVersionSuffixes) {
    if (name.endsWith(suffix)) return name.slice(0, -suffix.length);
  }
  for (const prefix of STATIC_GATE_RULES.frameworkVersionPrefixes) {
    if (name.startsWith(prefix)) return name.slice(prefix.length);
  }
  return null;
}

/**
 * After-tree names that replace a framework-versioned package: the stripped name, and for a
 * trailing source major (`vue-clipboard2`, `foo-17`) the unsuffixed and target-major names.
 */
export function frameworkRenameCandidates(name: string, direction: StaticGateDirection): string[] {
  const candidates: string[] = [];
  const stripped = strippedFrameworkName(name);
  if (stripped) candidates.push(stripped);
  const { from, to } = STATIC_GATE_RULES.frameworkMajors[direction];
  const match = /^(.*?[^\d-])(-?)(\d+)$/.exec(name);
  if (match && Number(match[3]) === from) candidates.push(match[1], `${match[1]}${match[2]}${to}`);
  return [...new Set(candidates)];
}

export interface RemovedPackageCoupling {
  coupled: boolean;
  basis: "upgrade-coupled" | "peer-range" | null;
  beforeVersion: string | null;
  peerSource: "lockfile" | "snapshot" | "none";
  /** Framework peer ranges of the before version that exclude the target major. */
  excludingPeers?: Record<string, string>;
}

/** Whether `range` admits any version of `major` (an unparseable range admits it). */
export function rangeAdmitsMajor(range: string, major: number): boolean {
  const valid = semver.validRange(range, { loose: true });
  if (valid === null) return true;
  return semver.intersects(valid, `>=${major}.0.0-0 <${major + 1}.0.0-0`, {
    includePrerelease: true,
    loose: true,
  });
}

/**
 * A removed package is upgrade-coupled when it is listed in `upgradeCoupled`, or when the peer
 * dependencies of its before version name the framework with a range that excludes the target
 * major. Peers come from the lockfile entry, else from the committed snapshot; a package missing
 * from both counts as not coupled.
 */
export function removedPackageCoupling(
  direction: StaticGateDirection,
  name: string,
  beforeRange: string | undefined,
  locked: LockedPackage | null,
  snapshot: PeerSnapshot = STATIC_GATE_PEER_SNAPSHOT,
): RemovedPackageCoupling {
  const beforeVersion = locked?.version ?? null;
  if ((STATIC_GATE_RULES.upgradeCoupled[direction] as readonly string[]).includes(name)) {
    return { coupled: true, basis: "upgrade-coupled", beforeVersion, peerSource: "none" };
  }
  let peers: Record<string, string> | null = null;
  let peerSource: RemovedPackageCoupling["peerSource"] = "none";
  if (locked?.peerDependencies) {
    peers = locked.peerDependencies;
    peerSource = "lockfile";
  } else {
    const keys = [beforeVersion, beforeRange].filter((spec): spec is string => !!spec);
    const entry = keys.map((spec) => snapshot.packages[`${name}@${spec}`]).find(Boolean);
    if (entry) {
      peers = entry.peerDependencies;
      peerSource = "snapshot";
    }
  }
  const { to } = STATIC_GATE_RULES.frameworkMajors[direction];
  const excludingPeers: Record<string, string> = {};
  for (const framework of STATIC_GATE_RULES.frameworkPeerPackages[direction]) {
    const range = peers?.[framework];
    if (range !== undefined && !rangeAdmitsMajor(range, to)) excludingPeers[framework] = range;
  }
  const coupled = Object.keys(excludingPeers).length > 0;
  return {
    coupled,
    basis: coupled ? "peer-range" : null,
    beforeVersion,
    peerSource,
    ...(coupled ? { excludingPeers } : {}),
  };
}

export function packageDiffIssues(
  direction: StaticGateDirection,
  packages: ReadonlyMap<string, string[]>,
  afterDependencies: ReadonlyMap<string, string>,
  beforeDependencies: ReadonlyMap<string, string>,
  beforeLocked: (name: string, range?: string) => LockedPackage | null = () => null,
): Issue[] {
  const issues: Issue[] = [];
  const coupled = new Set<string>(STATIC_GATE_RULES.upgradeCoupled[direction]);
  const successors: Record<string, string> = STATIC_GATE_RULES.upgradeSuccessors[direction];
  for (const [name, importers] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
    const afterRange = afterDependencies.get(name);
    const beforeRange = beforeDependencies.get(name);
    if (afterRange !== undefined) {
      const from = majorVersion(beforeRange);
      const to = majorVersion(afterRange);
      if (from === null || to === null || from === to || coupled.has(name)) continue;
      issues.push({
        gate: "G5",
        reason: "co-upgraded-dependency",
        details: { package: name, from: beforeRange, to: afterRange, importers },
      });
      continue;
    }
    const successor = successors[name];
    if (successor && afterDependencies.has(successor)) continue;
    if (frameworkRenameCandidates(name, direction).some((c) => afterDependencies.has(c))) continue;
    if (beforeRange === undefined) {
      issues.push({
        gate: "G5",
        reason: "dependency-undeclared",
        details: { package: name, before: null, importers },
      });
      continue;
    }
    const coupling = removedPackageCoupling(
      direction,
      name,
      beforeRange,
      beforeLocked(name, beforeRange),
    );
    issues.push({
      gate: "G5",
      reason: coupling.coupled ? "dependency-removed-coupled" : "dependency-removed",
      details: {
        package: name,
        before: beforeRange,
        beforeVersion: coupling.beforeVersion,
        peerSource: coupling.peerSource,
        ...(coupling.basis ? { coupledBy: coupling.basis } : {}),
        ...(coupling.excludingPeers ? { excludingPeers: coupling.excludingPeers } : {}),
        importers,
      },
    });
  }
  return issues;
}

// ── G6: test diff ────────────────────────────────────────────────────────────────────────────

function meaningfulLines(content: string): string[] {
  const lines: string[] = [];
  let inBlockComment = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (inBlockComment) {
      if (line.includes("*/")) {
        inBlockComment = false;
        const rest = line.slice(line.indexOf("*/") + 2).trim();
        if (rest) lines.push(rest);
      }
      continue;
    }
    if (line.startsWith("//")) continue;
    if (line.startsWith("/*")) {
      if (!line.includes("*/")) inBlockComment = true;
      else {
        const rest = line.slice(line.indexOf("*/") + 2).trim();
        if (rest) lines.push(rest);
      }
      continue;
    }
    lines.push(line.replace(/\s+/g, " "));
  }
  return lines;
}

const LCS_LIMIT = 4_000_000;

/** Changed lines (removed and added) between two line lists. */
export function changedLines(
  before: string[],
  after: string[],
): { removed: string[]; added: string[] } {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  const left = before.slice(start, endBefore);
  const right = after.slice(start, endAfter);
  if (left.length * right.length > LCS_LIMIT) {
    const counts = new Map<string, number>();
    for (const line of left) counts.set(line, (counts.get(line) ?? 0) + 1);
    const added: string[] = [];
    for (const line of right) {
      const count = counts.get(line) ?? 0;
      if (count > 0) counts.set(line, count - 1);
      else added.push(line);
    }
    const removed = [...counts].flatMap(([line, count]) => Array<string>(count).fill(line));
    return { removed, added };
  }
  const n = left.length;
  const m = right.length;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] =
        left[i] === right[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const removed: string[] = [];
  const added: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) removed.push(left[i++]);
    else added.push(right[j++]);
  }
  while (i < n) removed.push(left[i++]);
  while (j < m) added.push(right[j++]);
  return { removed, added };
}

function tokenPattern(token: string): RegExp {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = /^\w/.test(token) ? "\\b" : "";
  const end = /\w$/.test(token) ? "\\b" : "";
  return new RegExp(`${start}${escaped}${end}`, "g");
}

interface DirectionTokens {
  tokens: RegExp[];
  weak: RegExp[];
  openers: RegExp[];
}

const tokenPatterns = new Map<StaticGateDirection, DirectionTokens>();

function frameworkTokenPatterns(direction: StaticGateDirection): DirectionTokens {
  const cached = tokenPatterns.get(direction);
  if (cached) return cached;
  const rules = STATIC_GATE_RULES.frameworkTestTokens[direction];
  const patterns = {
    tokens: rules.tokens.map(tokenPattern),
    weak: (rules.weakTokens as readonly string[]).map(tokenPattern),
    openers: (rules.optionBlockOpeners as readonly string[]).map(tokenPattern),
  };
  tokenPatterns.set(direction, patterns);
  return patterns;
}

const neutralLine = new RegExp(STATIC_GATE_RULES.g6NeutralLinePattern);
const optionLine = new RegExp(STATIC_GATE_RULES.g6OptionLinePattern);

function matches(pattern: RegExp, line: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(line);
}

/** The line with every weak framework token removed, or null when it carries none. */
function withoutWeakTokens(line: string, direction: StaticGateDirection): string | null {
  const { weak } = frameworkTokenPatterns(direction);
  if (!weak.some((pattern) => matches(pattern, line))) return null;
  return weak
    .reduce((text, pattern) => text.replace(pattern, ""), line)
    .replace(/\s+/g, " ")
    .trim();
}

export interface FrameworkLineContext {
  /** The line sits inside a `new Vue({…})`/`mount(…, {…})` option block. */
  inOptionBlock?: boolean;
  /** Weak-token-stripped changed lines of the other side of the diff. */
  counterparts?: ReadonlySet<string>;
}

export function isFrameworkOnlyLine(
  line: string,
  direction: StaticGateDirection,
  context: FrameworkLineContext = {},
): boolean {
  if (neutralLine.test(line)) return true;
  const sources = STATIC_GATE_RULES.frameworkTestTokens[direction]
    .importSources as readonly string[];
  const imported =
    /\bfrom\s+['"]([^'"]+)['"]/.exec(line)?.[1] ??
    /^import\s+['"]([^'"]+)['"]/.exec(line)?.[1] ??
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/.exec(line)?.[1];
  if (imported !== undefined && sources.includes(imported)) return true;
  if (frameworkTokenPatterns(direction).tokens.some((pattern) => matches(pattern, line)))
    return true;
  if (context.inOptionBlock && optionLine.test(line)) return true;
  const stripped = withoutWeakTokens(line, direction);
  return stripped !== null && (context.counterparts?.has(stripped) ?? false);
}

/** Lines inside an option block opened by one of the direction's `optionBlockOpeners`. */
export function optionBlockLines(lines: string[], direction: StaticGateDirection): Set<string> {
  const { openers } = frameworkTokenPatterns(direction);
  const inside = new Set<string>();
  let depth = 0;
  const balance = (text: string): number =>
    (text.match(/[({[]/g)?.length ?? 0) - (text.match(/[)}\]]/g)?.length ?? 0);
  for (const line of lines) {
    if (depth > 0) {
      inside.add(line);
      depth += balance(line);
      continue;
    }
    for (const pattern of openers) {
      pattern.lastIndex = 0;
      const match = pattern.exec(line);
      if (!match) continue;
      depth = Math.max(0, balance(line.slice(match.index)));
      break;
    }
  }
  return inside;
}

function gateG6(context: StaticGateContext, symbol: StaticGateSymbol): StaticGateCheck[] {
  const checks: StaticGateCheck[] = [];
  const direction = context.direction;
  for (const testFile of symbol.testFiles) {
    const counterpart = context.before.reader.isFile(testFile)
      ? testFile
      : context.renames.get(testFile);
    const afterContent = context.after.reader.read(testFile);
    const beforeContent = counterpart ? context.before.reader.read(counterpart) : null;
    if (!counterpart || beforeContent === null || afterContent === null) {
      checks.push({
        gate: "G6",
        result: "flag",
        reason: "test-added",
        details: { file: testFile },
      });
      continue;
    }
    const beforeLines = meaningfulLines(beforeContent);
    const afterLines = meaningfulLines(afterContent);
    const { removed, added } = changedLines(beforeLines, afterLines);
    const changed = [...removed.map((line) => `- ${line}`), ...added.map((line) => `+ ${line}`)];
    if (!changed.length) {
      checks.push({
        gate: "G6",
        result: "pass",
        reason: "test-unchanged",
        details: { file: testFile },
      });
      continue;
    }
    const strippedSet = (lines: string[]): Set<string> =>
      new Set(lines.map((line) => withoutWeakTokens(line, direction) ?? line));
    const sides = {
      "-": {
        blocks: optionBlockLines(beforeLines, direction),
        counterparts: strippedSet(added),
      },
      "+": {
        blocks: optionBlockLines(afterLines, direction),
        counterparts: strippedSet(removed),
      },
    };
    const beyond = changed.filter((marked) => {
      const side = sides[marked[0] as "-" | "+"];
      const line = marked.slice(2);
      return !isFrameworkOnlyLine(line, direction, {
        inOptionBlock: side.blocks.has(line),
        counterparts: side.counterparts,
      });
    });
    if (!beyond.length) {
      checks.push({
        gate: "G6",
        result: "pass",
        reason: "test-framework-only",
        details: { file: testFile, changedLines: changed.length },
      });
      continue;
    }
    checks.push({
      gate: "G6",
      result: issueResult("test-changed-beyond-framework"),
      reason: "test-changed-beyond-framework",
      details: {
        file: testFile,
        ...(counterpart !== testFile ? { before: counterpart } : {}),
        changedLines: changed.length,
        nonFrameworkLines: beyond.length,
        samples: beyond.slice(0, STATIC_GATE_RULES.g6SampleLines),
      },
    });
  }
  return checks;
}

// ── G7: size gate ────────────────────────────────────────────────────────────────────────────

export interface SizeGateValues {
  stage: string | null;
  entryLoc: number | null;
  /** `symbol`: the S1 declaration text; `file`: the whole entry file (S2–S4, or S1 not found). */
  entryLocScope: "symbol" | "file" | null;
  bundleTokens: number;
  testTokens: number;
  totalTokens: number;
}

/**
 * The text of the exported declaration `name` in an S1 entry file, as the cross extractor takes
 * it (`extractor/src/classify.ts`): the whole variable statement or the declaration itself; a
 * default export matches by declaration name or file basename. Null when no such export exists.
 */
export function s1SymbolText(fileName: string, content: string, name: string): string | null {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { allowJs: true, jsx: ts.JsxEmit.Preserve },
  });
  const sf = project.createSourceFile(`/entry/${path.posix.basename(fileName)}`, content);
  const entries = [...sf.getExportedDeclarations()].sort(
    ([a], [b]) => Number(a === "default") - Number(b === "default"),
  );
  for (const [exportName, decls] of entries) {
    const decl = decls.find((candidate) => candidate.getSourceFile() === sf);
    if (!decl) continue;
    let effective = exportName;
    if (effective === "default") {
      const declName =
        Node.isFunctionDeclaration(decl) ||
        Node.isClassDeclaration(decl) ||
        Node.isVariableDeclaration(decl)
          ? decl.getName()
          : undefined;
      effective = declName ?? path.posix.basename(fileName).replace(/\.\w+$/, "");
    }
    if (effective !== name) continue;
    return (decl.getFirstAncestorByKind(SyntaxKind.VariableStatement) ?? decl).getText();
  }
  return null;
}

/**
 * The cross-strand size limits on the prompt material: the before entry has at least
 * `minEntryLoc` lines (S4 exempt), and the before closure plus the after tests stay within
 * `maxBundleTokens`. S1 counts the LOC of the hook's declaration as the cross extractor does,
 * S2–S3 the whole entry file; an S1 declaration that cannot be found falls back to the file.
 */
export function sizeGateIssues(
  context: Pick<StaticGateContext, "before" | "after">,
  symbol: StaticGateSymbol,
): { values: SizeGateValues; issues: Issue[] } {
  const limits = STATIC_GATE_RULES.sizeGate;
  const stage = /^(S[1-4]):/.exec(symbol.id)?.[1] ?? null;
  const entry = symbolEntryPath(symbol.id);
  const pairs = new Map(symbol.filePairs.map((pair) => [pair.after, pair.before]));
  const beforeContent = (afterPath: string): string | null => {
    const before = pairs.get(afterPath);
    return before ? context.before.reader.read(before) : null;
  };
  const entryContent = entry ? beforeContent(entry) : null;
  const bundleText = symbol.afterFiles
    .map((file) => beforeContent(file))
    .filter((content): content is string => content !== null)
    .join("\n");
  const bundleTokens = countTokens(bundleText);
  const testTokens = symbol.testFiles.reduce(
    (sum, file) => sum + countTokens(context.after.reader.read(file) ?? ""),
    0,
  );
  const symbolName = /#(.+)$/.exec(symbol.id)?.[1] ?? null;
  const s1Text =
    stage === "S1" && entry && entryContent !== null && symbolName
      ? s1SymbolText(entry, entryContent, symbolName)
      : null;
  const values: SizeGateValues = {
    stage,
    entryLoc: entryContent === null ? null : countLoc(s1Text ?? entryContent),
    entryLocScope: entryContent === null ? null : s1Text !== null ? "symbol" : "file",
    bundleTokens,
    testTokens,
    totalTokens: bundleTokens + testTokens,
  };
  const issues: Issue[] = [];
  if (stage !== "S4" && values.entryLoc !== null && values.entryLoc < limits.minEntryLoc) {
    issues.push({
      gate: "G7",
      reason: "size-entry-loc",
      details: { entryLoc: values.entryLoc, min: limits.minEntryLoc },
    });
  }
  if (values.totalTokens > limits.maxBundleTokens) {
    issues.push({
      gate: "G7",
      reason: "size-bundle-tokens",
      details: {
        bundleTokens,
        testTokens,
        totalTokens: values.totalTokens,
        max: limits.maxBundleTokens,
      },
    });
  }
  return { values, issues };
}

// ── orchestration ────────────────────────────────────────────────────────────────────────────

function finalize(
  context: Pick<StaticGateContext, "trees">,
  checks: StaticGateCheck[],
  removedByG1: string[],
): StaticGateResult {
  const outcome: StaticGateOutcome = checks.some((check) => check.result === "reject")
    ? "reject"
    : checks.some((check) => check.result === "flag")
      ? "flag"
      : "pass";
  return {
    version: STATIC_GATES_VERSION,
    rulesSha256: staticGateRulesSha256(),
    outcome,
    checks,
    trees: { ...context.trees },
    removedByG1,
    closureChangedByG1: removedByG1.length > 0,
  };
}

export function unavailableStaticGates(
  reason: string,
  trees: StaticGateResult["trees"] = { beforeSha: null, afterSha: null },
): StaticGateResult {
  return {
    version: STATIC_GATES_VERSION,
    rulesSha256: staticGateRulesSha256(),
    outcome: "unavailable",
    checks: [{ gate: "G0", result: "flag", reason: "unavailable", details: { reason } }],
    trees,
    removedByG1: [],
    closureChangedByG1: false,
  };
}

function toChecks(gate: StaticGateName, issues: Issue[], passReason = "ok"): StaticGateCheck[] {
  if (!issues.length) return [{ gate, result: "pass", reason: passReason }];
  return issues.map((issue) => ({
    gate: issue.gate,
    result: issueResult(issue.reason),
    reason: issue.reason,
    ...(issue.details === undefined ? {} : { details: issue.details }),
  }));
}

export function evaluateStaticGates(
  symbol: StaticGateSymbol,
  context: StaticGateContext,
  direction: StaticGateDirection = context.direction,
): StaticGateResult {
  const scoped = direction === context.direction ? context : { ...context, direction };
  const checks: StaticGateCheck[] = [];

  const entry = symbolEntryPath(symbol.id);
  if (entry && isTestInfraPath(entry, scoped.configSetupFiles, scoped.packageRoot)) {
    checks.push({
      gate: "G1",
      result: "reject",
      reason: "entry-is-test-infra",
      details: { entry },
    });
    return finalize(scoped, checks, []);
  }
  const removed = symbol.afterFiles.filter(
    (file) => file !== entry && isTestInfraPath(file, scoped.configSetupFiles, scoped.packageRoot),
  );
  const filtered = applyTestInfraFilter(symbol, new Set(removed));
  const g1: Issue[] = [];
  if (scoped.lintInTransform.length)
    g1.push({
      gate: "G1",
      reason: "lint-in-transform",
      details: { plugins: scoped.lintInTransform },
    });
  checks.push(
    ...(removed.length
      ? [
          {
            gate: "G1" as const,
            result: "pass" as const,
            reason: "test-infra-removed",
            details: { files: removed },
          },
          ...toChecks("G1", g1).filter((check) => check.result !== "pass"),
        ]
      : toChecks("G1", g1)),
  );

  const g0 = gateG0(filtered);
  checks.unshift(...toChecks("G0", g0));
  if (g0.length) return finalize(scoped, checks, removed);

  const overlaid = overlays(scoped, filtered);
  const overrides = new Map(overlaid.map((file) => [file.after, file.content]));
  const baseline: TreeView = {
    reader: createTreeReader(scoped.afterDir, overrides),
    aliases: scoped.after.aliases,
    testAliases: scoped.after.testAliases,
  };
  const overlaidPaths = new Set(overlaid.map((file) => file.after));

  const g2 = gateG2(scoped, baseline, overlaid);
  checks.push(...toChecks("G2", g2.issues));

  const testFiles = new Set(filtered.testFiles);
  const reachable = reachableFiles(baseline, filtered.testFiles);
  const importers = reachable.filter((file) => !overlaidPaths.has(file) && !testFiles.has(file));
  checks.push(
    ...toChecks(
      "G3",
      importNameIssues("G3", "sibling-import-missing", baseline, importers, overlaidPaths),
    ),
  );
  checks.push(
    ...toChecks("G4", [
      ...importNameIssues("G4", "test-import-missing", baseline, filtered.testFiles, overlaidPaths),
      ...gateG4TestIds(scoped, filtered),
    ]),
  );

  const packages = new Map(g2.bare);
  for (const testFile of filtered.testFiles) {
    const content = scoped.after.reader.read(testFile);
    if (content === null) continue;
    for (const ref of moduleRefs(content, testFile)) {
      const resolution = resolveSpec(baseline, testFile, ref.spec);
      if (resolution.kind !== "bare") continue;
      packages.set(resolution.packageName, [
        ...(packages.get(resolution.packageName) ?? []),
        testFile,
      ]);
    }
  }
  for (const [name, files] of packages) packages.set(name, [...new Set(files)].sort());
  checks.push(
    ...toChecks(
      "G5",
      packageDiffIssues(
        direction,
        packages,
        scoped.afterDependencies,
        scoped.beforeDependencies,
        scoped.beforeLocked,
      ),
    ),
  );
  checks.push(...gateG6(scoped, filtered));
  checks.push(...toChecks("G7", sizeGateIssues(scoped, filtered).issues));
  return finalize(scoped, checks, removed);
}

export function firstRejectReason(result: StaticGateResult): string | null {
  return result.checks.find((check) => check.result === "reject")?.reason ?? null;
}
