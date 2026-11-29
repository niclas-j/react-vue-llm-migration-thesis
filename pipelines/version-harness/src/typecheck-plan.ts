/**
 * Deterministic typecheck plan of a version task, derived from the after tree: language class of
 * the closure, nearest tsconfig and the checker the repository declares. Shared by the task
 * compiler (per-round typecheck), the gold check and the language census.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { ts } from "ts-morph";

export type LanguageClass = "ts" | "js" | "mixed";
export type TypecheckChecker = "tsc" | "vue-tsc";
export type TypecheckSkipReason = "js" | "no-tsconfig" | "no-covering-tsconfig" | "no-checker";

export interface TypecheckPlan {
  checker: TypecheckChecker;
  /** Workspace-relative path of the tsconfig.json. */
  tsconfig: string;
  /** Runs with the package root as cwd; the tsconfig argument is relative to it. */
  command: string[];
}

export interface TypecheckPlanResult {
  languageClass: LanguageClass;
  plan: TypecheckPlan | null;
  skipped?: TypecheckSkipReason;
}

export interface TreeReader {
  /** Content of a workspace-relative file, null if absent. */
  read(rel: string): string | null;
}

export function directoryTreeReader(root: string): TreeReader {
  return {
    read(rel) {
      const absolute = path.join(root, rel);
      try {
        return fs.statSync(absolute).isFile() ? fs.readFileSync(absolute, "utf8") : null;
      } catch {
        return null;
      }
    },
  };
}

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const JS_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs"]);

export function isTypeScriptVue(content: string): boolean {
  for (const match of content.matchAll(/<script\b([^>]*)>/gi)) {
    if (/\blang\s*=\s*["']?(ts|tsx)["']?/i.test(match[1])) return true;
  }
  return false;
}

export interface ClosureLanguage {
  languageClass: LanguageClass;
  /** At least one .ts/.tsx/.mts/.cts file. */
  hasTsScript: boolean;
  /** At least one .vue file with a TS script block. */
  hasTsVue: boolean;
}

export function closureLanguage(files: readonly string[], reader: TreeReader): ClosureLanguage {
  let ts = false;
  let js = false;
  let hasTsScript = false;
  let hasTsVue = false;
  for (const file of files) {
    const extension = path.posix.extname(file).toLowerCase();
    if (TS_EXTENSIONS.has(extension)) {
      ts = true;
      hasTsScript = true;
    } else if (JS_EXTENSIONS.has(extension)) {
      js = true;
    } else if (extension === ".vue") {
      if (isTypeScriptVue(reader.read(file) ?? "")) {
        ts = true;
        hasTsVue = true;
      } else {
        js = true;
      }
    }
  }
  return { languageClass: ts && js ? "mixed" : ts ? "ts" : "js", hasTsScript, hasTsVue };
}

function parentChain(fromDir: string): string[] {
  const chain: string[] = [];
  let current = path.posix.normalize(fromDir || ".");
  for (;;) {
    chain.push(current);
    if (current === "." || current === "/" || current === "") break;
    const parent = path.posix.dirname(current);
    current = parent === current ? "." : parent;
  }
  return chain;
}

/** Nearest tsconfig.json from the entry file's directory up to the workspace root. */
export function nearestTsconfig(entryFile: string, reader: TreeReader): string | null {
  for (const dir of parentChain(path.posix.dirname(entryFile))) {
    const candidate = dir === "." ? "tsconfig.json" : `${dir}/tsconfig.json`;
    if (reader.read(candidate) !== null) return candidate;
  }
  return null;
}

/** A tsconfig field list together with the directory its relative entries resolve against. */
interface ConfigList {
  values: string[];
  baseDir: string;
}

interface TsconfigInputs {
  files?: ConfigList;
  include?: ConfigList;
  exclude?: ConfigList;
  /** Workspace-relative tsconfig paths of `references` (never inherited through `extends`). */
  references: string[];
}

const MAX_EXTENDS_DEPTH = 8;

function readTsconfig(rel: string, reader: TreeReader): Record<string, unknown> | null {
  const text = reader.read(rel);
  if (text === null) return null;
  const parsed = ts.parseConfigFileTextToJson(rel, text);
  return parsed.error || !parsed.config || typeof parsed.config !== "object"
    ? null
    : (parsed.config as Record<string, unknown>);
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;
}

/** `references[].path` or `extends` target: a directory means its tsconfig.json. */
function configTarget(fromConfig: string, target: string): string {
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromConfig), target));
  return joined.endsWith(".json") ? joined : `${joined}/tsconfig.json`;
}

/**
 * `files`, `include` and `exclude` of a tsconfig (JSONC), following relative `extends` only for
 * the lists the config does not set itself. Package `extends` (`@vue/tsconfig/…`) are not read:
 * they carry compiler options, not inputs.
 */
function tsconfigInputs(rel: string, reader: TreeReader): TsconfigInputs | null {
  const config = readTsconfig(rel, reader);
  if (!config) return null;
  const inputs: TsconfigInputs = {
    references: Array.isArray(config.references)
      ? config.references
          .map((reference) =>
            reference && typeof (reference as { path?: unknown }).path === "string"
              ? configTarget(rel, (reference as { path: string }).path)
              : null,
          )
          .filter((target): target is string => target !== null)
      : [],
  };
  const fields = ["files", "include", "exclude"] as const;
  let current: Record<string, unknown> | null = config;
  let currentPath = rel;
  for (let depth = 0; current && depth <= MAX_EXTENDS_DEPTH; depth++) {
    for (const field of fields) {
      const values = stringList(current[field]);
      if (inputs[field] === undefined && values !== undefined) {
        inputs[field] = { values, baseDir: path.posix.dirname(currentPath) };
      }
    }
    if (fields.every((field) => inputs[field] !== undefined)) break;
    const extendsValue = current.extends;
    // With an array, later entries override earlier ones: the last relative one is searched first.
    const relative = (Array.isArray(extendsValue) ? extendsValue : [extendsValue])
      .filter((value): value is string => typeof value === "string" && value.startsWith("."))
      .at(-1);
    if (!relative) break;
    currentPath = configTarget(currentPath, relative);
    current = readTsconfig(currentPath, reader);
  }
  return inputs;
}

/** tsc's default include (`**\/*`) applies only when neither `files` nor `include` is set. */
function hasNoInputs(inputs: TsconfigInputs): boolean {
  if (inputs.files === undefined && inputs.include === undefined) return false;
  return !inputs.files?.values.length && !inputs.include?.values.length;
}

function globRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") {
      const slash = pattern[index + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/** tsconfig include/exclude semantics: a last segment without wildcard or extension is a directory. */
function matchesConfigPattern(file: string, list: ConfigList): boolean {
  return list.values.some((value) => {
    const pattern = path.posix.normalize(path.posix.join(list.baseDir, value)).replace(/\/$/, "");
    const last = pattern.split("/").at(-1) ?? "";
    if (pattern === "." || (!/[*?]/.test(last) && !last.includes("."))) {
      return pattern === "." || file === pattern || file.startsWith(`${pattern}/`);
    }
    return globRegExp(pattern).test(file);
  });
}

/** Does the tsconfig's own file list (`files`, or `include` minus `exclude`) contain the file? */
export function tsconfigCovers(rel: string, file: string, reader: TreeReader): boolean {
  const inputs = tsconfigInputs(rel, reader);
  if (!inputs) return false;
  const normalized = path.posix.normalize(file);
  if (
    inputs.files?.values.some(
      (value) => path.posix.normalize(path.posix.join(inputs.files!.baseDir, value)) === normalized,
    )
  ) {
    return true;
  }
  const include =
    inputs.include ??
    (inputs.files === undefined ? { values: ["**/*"], baseDir: path.posix.dirname(rel) } : null);
  if (!include || !matchesConfigPattern(normalized, include)) return false;
  return !(inputs.exclude && matchesConfigPattern(normalized, inputs.exclude));
}

/**
 * The tsconfig the checker runs on. A solution-style config (`files: []` or `include: []` with
 * `references`) checks nothing under `tsc -p`, so its first reference whose own file list covers
 * the entry file is used instead; with none, there is no meaningful plan.
 */
export function effectiveTsconfig(
  entryFile: string,
  reader: TreeReader,
): { tsconfig: string } | { skipped: "no-tsconfig" | "no-covering-tsconfig" } {
  const nearest = nearestTsconfig(entryFile, reader);
  if (!nearest) return { skipped: "no-tsconfig" };
  const inputs = tsconfigInputs(nearest, reader);
  if (!inputs || !hasNoInputs(inputs) || !inputs.references.length) return { tsconfig: nearest };
  const covering = inputs.references.find((reference) =>
    tsconfigCovers(reference, entryFile, reader),
  );
  return covering ? { tsconfig: covering } : { skipped: "no-covering-tsconfig" };
}

function declares(manifest: string | null, name: string): boolean {
  if (!manifest) return false;
  try {
    const parsed = JSON.parse(manifest);
    return [parsed?.dependencies, parsed?.devDependencies].some(
      (deps) => deps && typeof deps === "object" && typeof deps[name] === "string",
    );
  } catch {
    return false;
  }
}

function declaredAtRoots(packageRoot: string, reader: TreeReader, name: string): boolean {
  const roots = packageRoot === "." ? ["."] : [packageRoot, "."];
  return roots.some((root) =>
    declares(reader.read(root === "." ? "package.json" : `${root}/package.json`), name),
  );
}

export function typecheckPlan(options: {
  /** Workspace-relative closure files of the after tree (`afterFiles`). */
  files: readonly string[];
  entryFile: string;
  packageRoot: string;
  reader: TreeReader;
}): TypecheckPlanResult {
  const packageRoot = path.posix.normalize(options.packageRoot || ".");
  const language = closureLanguage(options.files, options.reader);
  const { languageClass } = language;
  if (languageClass === "js") return { languageClass, plan: null, skipped: "js" };
  const config = effectiveTsconfig(options.entryFile, options.reader);
  if ("skipped" in config) return { languageClass, plan: null, skipped: config.skipped };
  const { tsconfig } = config;
  // tsc does not check .vue files; a closure whose TS lives only in .vue files needs vue-tsc.
  const checker: TypecheckChecker | null =
    language.hasTsVue && declaredAtRoots(packageRoot, options.reader, "vue-tsc")
      ? "vue-tsc"
      : language.hasTsScript && declaredAtRoots(packageRoot, options.reader, "typescript")
        ? "tsc"
        : null;
  if (!checker) return { languageClass, plan: null, skipped: "no-checker" };
  const project = path.posix.relative(packageRoot === "." ? "" : packageRoot, tsconfig);
  return {
    languageClass,
    plan: {
      checker,
      tsconfig,
      command: [checker, "--noEmit", "-p", project, "--pretty", "false"],
    },
  };
}

/** `node_modules/.bin/<checker>` from the package root up to the workspace root; null if absent. */
export function resolveCheckerBinary(
  workspace: string,
  packageRoot: string,
  checker: string,
): string | null {
  for (const dir of parentChain(path.posix.normalize(packageRoot || "."))) {
    const candidate = path.join(workspace, dir, "node_modules", ".bin", checker);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const CHECKER_PACKAGES: Record<string, string> = { tsc: "typescript", "vue-tsc": "vue-tsc" };

function isNodeScript(file: string): boolean {
  try {
    const head = fs.readFileSync(file, "utf8").slice(0, 200);
    return /\.[cm]?js$/.test(file) || /^#!.*\bnode\b/.test(head);
  } catch {
    return false;
  }
}

/**
 * The JavaScript entry of a checker binary, so it can run under a chosen `node`: the target of the
 * `.bin` link when it is a node script, otherwise (pnpm shell shims) the `bin` entry of the
 * checker package between the package root and the workspace root. Null if neither resolves.
 */
export function resolveCheckerScript(
  workspace: string,
  packageRoot: string,
  checker: string,
  binary: string,
): string | null {
  try {
    const target = fs.realpathSync(binary);
    if (isNodeScript(target)) return target;
  } catch {
    // Dangling link: fall back to the package manifest.
  }
  const packageName = CHECKER_PACKAGES[checker];
  if (!packageName) return null;
  for (const dir of parentChain(path.posix.normalize(packageRoot || "."))) {
    const packageDir = path.join(workspace, dir, "node_modules", packageName);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
      const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[checker];
      if (typeof bin === "string") {
        const script = path.join(packageDir, bin);
        if (fs.existsSync(script)) return script;
      }
    } catch {
      // Not installed at this level.
    }
  }
  return null;
}

/** Candidate files of an `extends` entry: relative to the config, or a package under node_modules. */
function extendsCandidates(fromConfig: string, target: string): string[] {
  const variants = (base: string) =>
    base.endsWith(".json") ? [base] : [base, `${base}.json`, `${base}/tsconfig.json`];
  const fromDir = path.posix.dirname(fromConfig);
  if (target.startsWith("."))
    return variants(path.posix.normalize(path.posix.join(fromDir, target)));
  return parentChain(fromDir).flatMap((dir) =>
    variants(path.posix.normalize(path.posix.join(dir, "node_modules", target))),
  );
}

/** `compilerOptions` of a tsconfig with its `extends` chain applied (later entries win). */
export function resolvedCompilerOptions(
  rel: string,
  reader: TreeReader,
  depth = 0,
): Record<string, unknown> {
  const config = readTsconfig(rel, reader);
  if (!config || depth > MAX_EXTENDS_DEPTH) return {};
  const parents = (Array.isArray(config.extends) ? config.extends : [config.extends]).filter(
    (value): value is string => typeof value === "string",
  );
  const merged: Record<string, unknown> = {};
  for (const parent of parents) {
    const found = extendsCandidates(rel, parent).find(
      (candidate) => reader.read(candidate) !== null,
    );
    if (found) Object.assign(merged, resolvedCompilerOptions(found, reader, depth + 1));
  }
  const own = config.compilerOptions;
  return own && typeof own === "object" ? Object.assign(merged, own) : merged;
}

/** Version of the `typescript` package between the package root and the workspace root. */
export function installedTypescriptVersion(workspace: string, packageRoot: string): string | null {
  for (const dir of parentChain(path.posix.normalize(packageRoot || "."))) {
    try {
      const manifest = JSON.parse(
        fs.readFileSync(
          path.join(workspace, dir, "node_modules", "typescript", "package.json"),
          "utf8",
        ),
      );
      if (typeof manifest.version === "string") return manifest.version;
    } catch {
      // Not installed at this level.
    }
  }
  return null;
}

/**
 * Command-line overrides that let `--noEmit` run on a `composite`/`incremental` config. Checked
 * with real tsc runs: TypeScript 3.8 and 3.9 reject the combination (TS5053) and accept
 * `--composite false`, `--incremental false` and `--tsBuildInfoFile null`; 3.4 to 3.7 accept the
 * combination but reject these options on the command line (TS6064); 4.0 and later accept the
 * combination. So the overrides apply to TypeScript 3.8 and 3.9 only.
 * `emitDeclarationOnly` conflicts with `--noEmit` (TS5053) from 3.8 to 5.5; `--emitDeclarationOnly
 * false` is accepted from 3.8 to 5.9, so that override applies to every version.
 */
export function noEmitConfigOverrides(options: {
  workspace: string;
  packageRoot: string;
  /** Checker arguments after the binary, with `-p <project>` relative to the package root. */
  args: readonly string[];
  typescriptVersion: string | null;
}): string[] {
  const index = options.args.findIndex((arg) => arg === "-p" || arg === "--project");
  const project = index >= 0 ? options.args[index + 1] : undefined;
  if (!project) return [];
  const packageRoot = path.posix.normalize(options.packageRoot || ".");
  const joined = path.posix.normalize(path.posix.join(packageRoot, project));
  const reader = directoryTreeReader(options.workspace);
  const config = joined.endsWith(".json") ? joined : `${joined}/tsconfig.json`;
  const compilerOptions = resolvedCompilerOptions(config, reader);
  const overrides: string[] = [];
  if (
    compilerOptions.emitDeclarationOnly === true &&
    !options.args.includes("--emitDeclarationOnly")
  )
    overrides.push("--emitDeclarationOnly", "false");
  if (!options.typescriptVersion || !/^3\.[89]\./.test(options.typescriptVersion)) return overrides;
  if (options.args.some((arg) => /^--(composite|incremental|tsBuildInfoFile)$/.test(arg)))
    return overrides;
  const buildOverrides: string[] = [];
  if (compilerOptions.composite === true) buildOverrides.push("--composite", "false");
  if (compilerOptions.incremental === true) buildOverrides.push("--incremental", "false");
  if (buildOverrides.length && typeof compilerOptions.tsBuildInfoFile === "string") {
    buildOverrides.push("--tsBuildInfoFile", "null");
  }
  return [...overrides, ...buildOverrides];
}
