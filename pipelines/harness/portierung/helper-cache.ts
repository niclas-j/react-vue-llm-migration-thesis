/**
 * Ein portierter Test-Helfer pro Repository (Gate #1 der Portierungs-Vertragstreue): Helfer werden
 * beim ersten Symbol eines Repos zusammen mit den Specs portiert, nach bestandenen Gates abgelegt und
 * in allen weiteren Symbolen desselben Repos unverändert wiederverwendet. Schlüssel: Repo, Richtung,
 * Helfer-Pfad, Quellinhalt, Prompt-/Gate-Version und Portierungsmodell.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Logger, sha256 } from "../shared/io.js";
import { BundleContext, type PortPair } from "../shared/bundle.js";

export const HELPER_CACHE_SCHEMA = "ported-helper-v1";

export interface FixedHelper {
  target: string;
  content: string;
  cacheKey: string;
  portedBy: string;
}

export interface HelperCacheRecord {
  schemaVersion: typeof HELPER_CACHE_SCHEMA;
  repo: string;
  direction: string;
  sourceRel: string;
  targetRel: string;
  sourceSha256: string;
  promptVersion: string;
  gateVersion: string;
  model: string;
  portedBy: string;
  portedAt: string;
  content: string;
}

export interface HelperCacheOptions {
  root: string;
  model: string;
  promptVersion: string;
  gateVersion: string;
}

export function bundleRepo(ctx: BundleContext): string {
  const repo = ctx.meta?.provenance?.repo;
  if (typeof repo === "string" && repo) return repo;
  return String(ctx.meta?.artifactId ?? path.basename(ctx.bundleDir)).split("--")[0];
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_");
}

export function helperCacheKey(
  ctx: BundleContext,
  helper: PortPair,
  options: HelperCacheOptions,
): string {
  return sha256(
    [
      bundleRepo(ctx),
      String(ctx.meta?.direction ?? `${ctx.sourceFw}->${ctx.targetFw}`),
      helper.rel,
      sha256(helper.content),
      options.promptVersion,
      options.gateVersion,
      options.model,
    ].join("\n"),
  );
}

function recordPath(ctx: BundleContext, key: string, options: HelperCacheOptions): string {
  return path.join(
    options.root,
    "ported-helpers",
    slug(bundleRepo(ctx)),
    slug(String(ctx.meta?.direction ?? `${ctx.sourceFw}->${ctx.targetFw}`)),
    `${key}.json`,
  );
}

const IMPORT_SPEC = /\b(?:from|import)\s*\(?\s*(['"])([^'"]+)\1/g;
const RESOLVE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".vue",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

/** Alle Importe eines gecachten Helfers müssen im aktuellen Scaffold auflösbar sein (Closure variiert je Symbol). */
export function unresolvedHelperImports(
  ctx: BundleContext,
  targetRel: string,
  content: string,
): string[] {
  const unresolved: string[] = [];
  for (const match of content.matchAll(IMPORT_SPEC)) {
    const spec = match[2];
    let base: string | null = null;
    if (spec.startsWith("."))
      base = path.posix.normalize(path.posix.join(path.posix.dirname(targetRel), spec));
    else {
      const alias = ctx.aliases.find((a) => spec.startsWith(a.prefix));
      if (alias)
        base = path.posix.normalize(path.posix.join(alias.target, spec.slice(alias.prefix.length)));
      else if (spec.startsWith("src/")) base = spec;
    }
    if (base === null) {
      const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      if (pkg.startsWith("node:") || fs.existsSync(path.join(ctx.scaffold, "node_modules", pkg)))
        continue;
      unresolved.push(spec);
      continue;
    }
    const found = RESOLVE_SUFFIXES.some(
      (suffix) =>
        ctx.allTargetRels.has(base + suffix) ||
        fs.existsSync(path.join(ctx.scaffold, base + suffix)),
    );
    if (!found) unresolved.push(spec);
  }
  return unresolved;
}

export interface HelperLookup {
  fixed: FixedHelper[];
  misses: Array<{ helper: PortPair; cacheKey: string; reason: string }>;
}

/** Gecachte Helfer für dieses Bündel laden; nur vollständig auflösbare Helfer werden fixiert. */
export function loadFixedHelpers(
  ctx: BundleContext,
  helpers: PortPair[],
  options: HelperCacheOptions,
  logger: Logger,
): HelperLookup {
  const lookup: HelperLookup = { fixed: [], misses: [] };
  for (const helper of helpers) {
    const cacheKey = helperCacheKey(ctx, helper, options);
    const file = recordPath(ctx, cacheKey, options);
    if (!fs.existsSync(file)) {
      lookup.misses.push({ helper, cacheKey, reason: "kein Cache-Eintrag" });
      continue;
    }
    let record: HelperCacheRecord;
    try {
      record = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      lookup.misses.push({ helper, cacheKey, reason: "Cache-Eintrag unlesbar" });
      continue;
    }
    if (record.schemaVersion !== HELPER_CACHE_SCHEMA || record.targetRel !== helper.target) {
      lookup.misses.push({ helper, cacheKey, reason: "Cache-Eintrag passt nicht zum Zielpfad" });
      continue;
    }
    const unresolved = unresolvedHelperImports(ctx, helper.target, record.content);
    if (unresolved.length) {
      lookup.misses.push({
        helper,
        cacheKey,
        reason: `Importe im aktuellen Scaffold nicht auflösbar: ${unresolved.join(", ")}`,
      });
      continue;
    }
    lookup.fixed.push({
      target: helper.target,
      content: record.content,
      cacheKey,
      portedBy: record.portedBy,
    });
  }
  for (const fixed of lookup.fixed)
    logger.log(`  Helfer-Cache: ${fixed.target} wiederverwendet (portiert in ${fixed.portedBy})`);
  for (const miss of lookup.misses)
    logger.log(`  Helfer-Cache: ${miss.helper.target} wird neu portiert (${miss.reason})`);
  return lookup;
}

/** Nach bestandenen Gates: frisch portierte Helfer für das Repo ablegen (bestehende Einträge bleiben). */
export function storePortedHelpers(
  ctx: BundleContext,
  misses: HelperLookup["misses"],
  options: HelperCacheOptions,
  logger: Logger,
): string[] {
  const stored: string[] = [];
  for (const miss of misses) {
    const file = recordPath(ctx, miss.cacheKey, options);
    if (fs.existsSync(file)) continue;
    const portedFile = path.join(ctx.scaffold, miss.helper.target);
    if (!fs.existsSync(portedFile)) continue;
    const record: HelperCacheRecord = {
      schemaVersion: HELPER_CACHE_SCHEMA,
      repo: bundleRepo(ctx),
      direction: String(ctx.meta?.direction ?? `${ctx.sourceFw}->${ctx.targetFw}`),
      sourceRel: miss.helper.rel,
      targetRel: miss.helper.target,
      sourceSha256: sha256(miss.helper.content),
      promptVersion: options.promptVersion,
      gateVersion: options.gateVersion,
      model: options.model,
      portedBy: String(ctx.meta?.artifactId ?? path.basename(ctx.bundleDir)),
      portedAt: new Date().toISOString(),
      content: fs.readFileSync(portedFile, "utf8"),
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const staging = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(staging, JSON.stringify(record, null, 2));
    fs.renameSync(staging, file);
    stored.push(miss.helper.target);
    logger.log(`  Helfer-Cache: ${miss.helper.target} abgelegt (${miss.cacheKey.slice(0, 12)})`);
  }
  return stored;
}
