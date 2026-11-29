import * as fs from "node:fs";
import * as path from "node:path";
import {
  moduleClosureHint,
  rewriteImportExtensions,
  unresolvedRelativeImports,
  writeFilesTransactionally,
  type ImportRewriteRecord,
  type ImportRewriteTarget,
  type MigrationTaskManifest,
} from "../../experiment-core/src/index.js";
import { resolveWithin } from "../../version-harness/src/run.js";

export const STYLE_FILE = /\.(?:css|scss|sass|less|styl)$/i;
const HELPER_FILE = /\.(?:[cm]?[jt]sx?|vue|d\.ts)$/i;
const HELPER_FILE_EXCLUDED = /(?:^|\/)node_modules\/|(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]+$/;
const IMPORT_EXPRESSION =
  /(from\s*|import\s*\(\s*|import\s+|export\s+\*\s+from\s*|export\s*\{[^}]*\}\s*from\s*)(['"])([^'"]+)\2/g;
export const MODULE_EXTENSION = /\.(?:vue|tsx?|jsx?)$/;

export function rewriteImports(
  content: string,
  fromFile: string,
  policy: NonNullable<MigrationTaskManifest["response"]["importRewrite"]>,
  changes?: string[],
): string {
  const modules = new Set(policy.modulePaths);
  const resolveModule = (specifier: string): string | null => {
    let base: string | null = null;
    if (specifier.startsWith(".")) {
      base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
    } else {
      for (const alias of policy.aliases) {
        if (specifier.startsWith(alias.prefix)) {
          base = path.posix.normalize(`${alias.target}/${specifier.slice(alias.prefix.length)}`);
          break;
        }
      }
    }
    if (base === null) return null;
    const withoutExtension = base.replace(MODULE_EXTENSION, "");
    return (
      [
        base,
        withoutExtension,
        `${withoutExtension}.ts`,
        `${withoutExtension}.tsx`,
        `${withoutExtension}.vue`,
        `${withoutExtension}/index.ts`,
        `${withoutExtension}/index.tsx`,
        `${withoutExtension}/index.vue`,
      ].find((candidate) => modules.has(candidate)) ?? null
    );
  };

  /** Specifier without extension; a doubled extension (`./a.vue.ts` for `a.vue`) loses both,
   *  otherwise the result would be `./a.vue.vue`. */
  const stripExtension = (specifier: string, resolved: string): string => {
    const once = specifier.replace(MODULE_EXTENSION, "");
    const twice = once.replace(MODULE_EXTENSION, "");
    return twice !== once &&
      resolveModule(twice) === resolved &&
      resolved.endsWith(once.slice(twice.length))
      ? twice
      : once;
  };

  return content.replace(IMPORT_EXPRESSION, (full, prefix, quote, specifier) => {
    const resolved = resolveModule(specifier);
    if (resolved) {
      const withoutExtension = stripExtension(specifier, resolved);
      const preserved = policy.preservedExtensions.find((extension) =>
        resolved.endsWith(extension),
      );
      const viaDirectoryIndex =
        preserved !== undefined &&
        resolved.endsWith(`/index${preserved}`) &&
        !withoutExtension.endsWith("/index");
      const rewritten = !preserved
        ? withoutExtension
        : viaDirectoryIndex
          ? `${withoutExtension}/index${preserved}`
          : `${withoutExtension}${preserved}`;
      if (rewritten === specifier) return full;
      // The normalisation must not switch targets: `./divider.tsx` without extension would hit
      // `divider.ts` (`.ts` before `.tsx`), in the extreme case the importing file itself.
      if (resolveModule(rewritten) !== resolved) return full;
      changes?.push(`${specifier} → ${rewritten}`);
      return `${prefix}${quote}${rewritten}${quote}`;
    }
    const fallback = policy.fallbackExtensions.find(({ from }) => specifier.endsWith(from));
    if (!fallback) return full;
    const rewritten = `${specifier.slice(0, -fallback.from.length)}${fallback.to}`;
    changes?.push(`${specifier} → ${rewritten}`);
    return `${prefix}${quote}${rewritten}${quote}`;
  });
}

/** A new helper file may only be a module path in the working tree that is neither test nor
 *  dependency code. Known helper files may be overwritten, otherwise only paths that do not exist
 *  yet: existing project code outside the allowed list stays untouchable. */
export function acceptableHelperFile(
  workspace: string,
  file: string,
  knownHelperFiles: ReadonlySet<string>,
): boolean {
  if (!HELPER_FILE.test(file) || HELPER_FILE_EXCLUDED.test(file)) return false;
  let absolute: string;
  try {
    absolute = resolveWithin(workspace, file, "Modellausgabe");
  } catch {
    return false;
  }
  return knownHelperFiles.has(file) || !fs.existsSync(absolute);
}

/** Normalises the relative imports of the files just written and persists them the same
 *  transactional way as the model edits. */
export function normalizeWorkspaceImports(
  workspace: string,
  files: readonly string[],
  targetFiles: ReadonlySet<string>,
  target: ImportRewriteTarget,
): ImportRewriteRecord[] {
  const changed = new Map<string, string>();
  const rewrites: ImportRewriteRecord[] = [];
  for (const file of files) {
    if (!MODULE_EXTENSION.test(file)) continue;
    const absolute = resolveWithin(workspace, file, "Import-Normalisierung");
    if (!fs.existsSync(absolute)) continue;
    const rewritten = rewriteImportExtensions(
      fs.readFileSync(absolute, "utf8"),
      file,
      targetFiles,
      target,
    );
    if (!rewritten.rewrites.length) continue;
    changed.set(file, rewritten.content);
    rewrites.push(...rewritten.rewrites);
  }
  if (changed.size) writeFilesTransactionally(workspace, changed);
  return rewrites;
}

/** Existence check in the working tree; specifiers that lead out of it count as missing. */
export function existsInWorkspace(workspace: string, file: string): boolean {
  const absolute = path.resolve(workspace, file);
  return absolute.startsWith(`${workspace}${path.sep}`) && fs.existsSync(absolute);
}

/** Messages on relative imports of the files just written that stay open even after the
 *  extension normalisation. Pure module resolution, no dataset knowledge. */
export function moduleClosureHints(options: {
  workspace: string;
  files: readonly string[];
  allowedFiles: readonly string[];
  target: ImportRewriteTarget;
  helperFilesAllowed?: boolean;
}): string[] {
  const allowedFiles = new Set(options.allowedFiles);
  const hints: string[] = [];
  for (const file of options.files) {
    if (!MODULE_EXTENSION.test(file) || !existsInWorkspace(options.workspace, file)) continue;
    const content = fs.readFileSync(path.resolve(options.workspace, file), "utf8");
    for (const unresolved of unresolvedRelativeImports(content, file, {
      exists: (candidate) => existsInWorkspace(options.workspace, candidate),
      allowedFiles,
      target: options.target,
    })) {
      hints.push(moduleClosureHint(unresolved, options.helperFilesAllowed ?? false));
    }
  }
  return hints;
}
