import * as path from "node:path";

/**
 * Stage plan of the staged migration (decisions/staged-migration-conversation.md): the
 * framework-coupled bundle files grouped by their level in the import graph, files without imports
 * from the bundle first, the entry last. A cycle is one strongly connected component and never
 * split. An import that runs through files of the unit that are not staged (framework-agnostic
 * helper modules) counts as a dependency between the staged files at its two ends.
 *
 * Purely static and without file system: the graph comes from the passed source texts alone.
 */

export interface StagePlanFile {
  rel: string;
  content: string;
}

export interface MigrationStage {
  /** 1-based. */
  index: number;
  /** Source paths of the stage, alphabetical. */
  files: string[];
  /**
   * Files of earlier stages that the stage imports directly or transitively; in the last stage of
   * a multi-stage plan all files of all earlier stages.
   */
  dependencies: string[];
  /** Files of later stages that import a file of the stage directly. */
  users: string[];
}

export interface ImportGraphOptions {
  files: readonly StagePlanFile[];
  entryRel: string;
  /** Files of the unit that are not staged; imports through them count as dependencies. */
  passThroughFiles?: readonly StagePlanFile[];
  aliases?: ReadonlyArray<{ prefix: string; target: string }>;
}

export interface StagePlanOptions extends ImportGraphOptions {
  maxStages: number;
}

/** Deckt statische Importe, Re-Exporte und dynamische `import()`-Ausdrücke ab. */
const IMPORT_SPECIFIER =
  /(?:from\s*|import\s*\(\s*|import\s+|export\s+\*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s+from\s*|export\s*\{[^}]*\}\s*from\s*)(['"])([^'"]+)\1/g;

const MODULE_EXTENSION = /\.(?:vue|[mc]?[jt]sx?)$/;

/** Alle Importspezifizierer einer Datei in Textreihenfolge (inkl. Bare-Modulen). */
export function importSpecifiers(content: string): string[] {
  const specifiers: string[] = [];
  for (const match of content.matchAll(IMPORT_SPECIFIER)) specifiers.push(match[2]);
  return specifiers;
}

/** A bare `@` matches only `@` and `@/…`, never `@scope/pkg` (as in harness/shared/bundle.ts). */
function aliasPrefixMatches(prefix: string, specifier: string): boolean {
  if (prefix === "@") return specifier === "@" || specifier.startsWith("@/");
  return specifier.startsWith(prefix);
}

/**
 * Bundle-relative path of a specifier without extension resolution, null for a bare module. The
 * first matching alias decides. Beyond the plain prefix case it covers an alias whose target is the
 * bundle root (`@/` → ``), an alias hit without sub-path (`@scope/hooks`, `../`) and the directory
 * of an alias named without its slash (`hooks` for the prefix `hooks/`).
 */
export function specifierBase(
  specifier: string,
  fromRel: string,
  aliases: ReadonlyArray<{ prefix: string; target: string }>,
): string | null {
  const clean = (joined: string): string =>
    path.posix.normalize(joined).replace(/^\/+/, "").replace(/\/+$/, "") || ".";
  if (specifier.startsWith(".")) {
    return clean(path.posix.join(path.posix.dirname(fromRel), specifier));
  }
  for (const alias of aliases) {
    if (aliasPrefixMatches(alias.prefix, specifier)) {
      return clean(`${alias.target}/${specifier.slice(alias.prefix.length)}`);
    }
    if (alias.prefix.endsWith("/") && specifier === alias.prefix.slice(0, -1)) {
      return clean(alias.target);
    }
  }
  return null;
}

export function resolveWithinBundle(
  specifier: string,
  fromRel: string,
  known: ReadonlySet<string>,
  aliases: ReadonlyArray<{ prefix: string; target: string }>,
): string | null {
  const base = specifierBase(specifier, fromRel, aliases);
  // Bare-Module (react, vue, lodash …) haben keinen Bundle-Pfad und sind keine Stufenkante.
  if (base === null) return null;
  const withoutExtension = base.replace(MODULE_EXTENSION, "");
  return (
    [
      base,
      withoutExtension,
      ...(withoutExtension === "."
        ? ["index.ts", "index.tsx", "index.js", "index.jsx", "index.vue"]
        : []),
      `${withoutExtension}.ts`,
      `${withoutExtension}.tsx`,
      `${withoutExtension}.js`,
      `${withoutExtension}.jsx`,
      `${withoutExtension}.vue`,
      `${withoutExtension}/index.ts`,
      `${withoutExtension}/index.tsx`,
      `${withoutExtension}/index.js`,
      `${withoutExtension}/index.jsx`,
      `${withoutExtension}/index.vue`,
    ].find((candidate) => known.has(candidate)) ?? null
  );
}

/**
 * Dependencies per file, restricted to `files`. An import that leaves `files` into a pass-through
 * file is followed through further pass-through files until it reaches a file of `files` again.
 */
export function bundleImportGraph(options: ImportGraphOptions): Map<string, string[]> {
  const staged = new Set(options.files.map((file) => file.rel));
  const passThrough = (options.passThroughFiles ?? []).filter((file) => !staged.has(file.rel));
  const known = new Set([...staged, ...passThrough.map((file) => file.rel)]);
  const aliases = options.aliases ?? [];
  const imports = new Map<string, string[]>();
  for (const file of [...options.files, ...passThrough]) {
    const resolved = new Set<string>();
    for (const specifier of importSpecifiers(file.content)) {
      const target = resolveWithinBundle(specifier, file.rel, known, aliases);
      if (target !== null && target !== file.rel) resolved.add(target);
    }
    imports.set(file.rel, [...resolved]);
  }
  const graph = new Map<string, string[]>();
  for (const file of options.files) {
    const dependencies = new Set<string>();
    const visited = new Set<string>();
    const queue = [...imports.get(file.rel)!];
    while (queue.length) {
      const next = queue.pop()!;
      if (staged.has(next)) {
        if (next !== file.rel) dependencies.add(next);
        continue;
      }
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(...imports.get(next)!);
    }
    graph.set(file.rel, [...dependencies].sort());
  }
  return graph;
}

/** Tarjan: starke Zusammenhangskomponenten des Import-Graphen. */
function stronglyConnectedComponents(graph: ReadonlyMap<string, string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;

  const visit = (node: string): void => {
    index.set(node, counter);
    low.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);
    for (const dependency of graph.get(node) ?? []) {
      if (!index.has(dependency)) {
        visit(dependency);
        low.set(node, Math.min(low.get(node)!, low.get(dependency)!));
      } else if (onStack.has(dependency)) {
        low.set(node, Math.min(low.get(node)!, index.get(dependency)!));
      }
    }
    if (low.get(node) !== index.get(node)) return;
    const component: string[] = [];
    for (;;) {
      const member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
      if (member === node) break;
    }
    components.push(component.sort());
  };

  for (const node of [...graph.keys()].sort()) if (!index.has(node)) visit(node);
  return components;
}

/**
 * Stages in execution order. A component without dependencies inside the bundle has level 0, any
 * other 1 + the highest level of its dependencies. The last stage holds the entry component and
 * every component that depends on it; the remaining components form one stage per level. Above
 * `maxStages` the first level and the entry stage stay and the levels in between merge into
 * contiguous groups of as equal a level count as possible (earlier groups take the remainder).
 *
 * The last stage depends on every file of every earlier stage, whatever the graph says: it runs the
 * tests, and the unit also holds files that only the tests import (test utilities, sibling
 * components a spec mounts). A failure caused by such a file has to be fixable there.
 */
export function planMigrationStages(options: StagePlanOptions): MigrationStage[] {
  if (!options.files.some((file) => file.rel === options.entryRel)) {
    throw new Error(`Stage plan: entry file missing from the bundle files: ${options.entryRel}`);
  }
  const maxStages = options.maxStages;
  if (!Number.isInteger(maxStages) || maxStages < 2) {
    throw new Error(`Stage plan: maxStages must be an integer >= 2 (set: ${maxStages})`);
  }
  const graph = bundleImportGraph(options);
  const components = stronglyConnectedComponents(graph);
  const componentOf = new Map<string, number>();
  components.forEach((component, id) => {
    for (const member of component) componentOf.set(member, id);
  });
  const dependencies = components.map((component, id) => {
    const ids = new Set<number>();
    for (const member of component) {
      for (const dependency of graph.get(member) ?? []) {
        const dependencyId = componentOf.get(dependency)!;
        if (dependencyId !== id) ids.add(dependencyId);
      }
    }
    return ids;
  });

  const entryComponent = componentOf.get(options.entryRel)!;
  const inEntryStage = new Set<number>([entryComponent]);
  for (let grown = true; grown; ) {
    grown = false;
    dependencies.forEach((ids, id) => {
      if (inEntryStage.has(id) || ![...ids].some((dependency) => inEntryStage.has(dependency))) {
        return;
      }
      inEntryStage.add(id);
      grown = true;
    });
  }

  const levels = new Map<number, number>();
  const levelOf = (id: number): number => {
    const known = levels.get(id);
    if (known !== undefined) return known;
    const level = dependencies[id].size ? 1 + Math.max(...[...dependencies[id]].map(levelOf)) : 0;
    levels.set(id, level);
    return level;
  };
  const byLevel: string[][] = [];
  components.forEach((component, id) => {
    if (inEntryStage.has(id)) return;
    (byLevel[levelOf(id)] ??= []).push(...component);
  });

  let groups = byLevel;
  if (byLevel.length + 1 > maxStages) {
    const middle = byLevel.slice(1);
    const groupCount = maxStages - 2;
    if (groupCount === 0) {
      groups = [byLevel.flat()];
    } else {
      groups = [byLevel[0]];
      const base = Math.floor(middle.length / groupCount);
      const remainder = middle.length % groupCount;
      let next = 0;
      for (let group = 0; group < groupCount; group += 1) {
        const size = base + (group < remainder ? 1 : 0);
        groups.push(middle.slice(next, next + size).flat());
        next += size;
      }
    }
  }
  const entryFiles = components.flatMap((component, id) => (inEntryStage.has(id) ? component : []));
  const stageFiles = [...groups, entryFiles].map((files) => [...files].sort());

  const stageOf = new Map<string, number>();
  stageFiles.forEach((files, position) => {
    for (const file of files) stageOf.set(file, position);
  });
  const users = new Map<string, Set<string>>();
  for (const [file, imported] of graph) {
    for (const dependency of imported) {
      if (!users.has(dependency)) users.set(dependency, new Set());
      users.get(dependency)!.add(file);
    }
  }
  return stageFiles.map((files, position) => {
    const reachable = new Set<string>();
    const queue = [...files];
    while (queue.length) {
      for (const dependency of graph.get(queue.pop()!) ?? []) {
        if (reachable.has(dependency)) continue;
        reachable.add(dependency);
        queue.push(dependency);
      }
    }
    const later = new Set<string>();
    for (const file of files) {
      for (const user of users.get(file) ?? []) {
        if (stageOf.get(user)! > position) later.add(user);
      }
    }
    return {
      index: position + 1,
      files,
      dependencies: (position === stageFiles.length - 1 ? [...stageOf.keys()] : [...reachable])
        .filter((file) => stageOf.get(file)! < position)
        .sort(),
      users: [...later].sort(),
    };
  });
}
