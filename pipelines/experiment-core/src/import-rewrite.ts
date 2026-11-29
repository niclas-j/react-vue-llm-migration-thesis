import * as path from "node:path";

/** Deckt statische Importe, Re-Exporte und dynamische `import()`-Ausdrücke ab; nur diese
 *  Statement-Formen werden angefasst, damit kein Stringliteral im Rumpf getroffen wird. */
const IMPORT_SPECIFIER =
  /(from\s*|import\s*\(\s*|import\s+|export\s+\*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s+from\s*|export\s*\{[^}]*\}\s*from\s*)(['"])([^'"]+)\2/g;

const MODULE_EXTENSION = /\.(?:vue|[mc]?[jt]sx?)$/;

export type ImportRewriteTarget = "vue" | "react";

export interface ImportRewriteRecord {
  file: string;
  from: string;
  to: string;
}

/** Prüft, ob eine Datei im betrachteten Modul-Universum existiert. */
type FileLookup = (file: string) => boolean;

function isRelative(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

/** Workspace-relativer Pfad, auf den ein relativer Spezifizierer zeigt — ohne Endungsauflösung. */
function resolvedBase(fileRel: string, specifier: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), specifier));
}

/** Wie TypeScript einen Spezifizierer auflöst: explizite Endung exakt, sonst implizit .ts/.tsx
 *  und die index-Dateien. `.vue` löst nur mit expliziter Endung auf (vue-tsc). */
function resolvesAsIs(base: string, has: FileLookup): boolean {
  if (MODULE_EXTENSION.test(base)) return has(base);
  return [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].some(has);
}

/** Genau ein passender Ersatz oder null; Mehrdeutigkeit bleibt bewusst unaufgelöst. */
function uniqueReplacement(
  specifier: string,
  base: string,
  has: FileLookup,
  target: ImportRewriteTarget,
): string | null {
  const baseNoExtension = base.replace(MODULE_EXTENSION, "");
  const specifierNoExtension = specifier.replace(MODULE_EXTENSION, "");
  const candidates: Array<{ file: string; specifier: string }> =
    target === "vue"
      ? [
          { file: `${baseNoExtension}.vue`, specifier: `${specifierNoExtension}.vue` },
          {
            file: `${baseNoExtension}/index.vue`,
            specifier: `${specifierNoExtension}/index.vue`,
          },
        ]
      : specifier.endsWith(".vue")
        ? [
            { file: `${baseNoExtension}.tsx`, specifier: specifierNoExtension },
            { file: `${baseNoExtension}.ts`, specifier: specifierNoExtension },
            { file: `${baseNoExtension}/index.tsx`, specifier: specifierNoExtension },
            { file: `${baseNoExtension}/index.ts`, specifier: specifierNoExtension },
          ]
        : [];
  const matches = candidates.filter((candidate) => has(candidate.file));
  if (matches.length !== 1) return null;
  return matches[0].specifier === specifier ? null : matches[0].specifier;
}

/**
 * Ersetzt relative Importspezifizierer anhand ihres aufgelösten Zielpfads. `replace` liefert `null`,
 * wenn der Spezifizierer unverändert bleibt. Gemeinsame Statement-Erkennung aller Rewrite-Pässe.
 */
export function rewriteRelativeSpecifiers(
  content: string,
  fileRel: string,
  replace: (base: string, specifier: string) => string | null,
): { content: string; rewrites: ImportRewriteRecord[] } {
  const rewrites: ImportRewriteRecord[] = [];
  const rewritten = content.replace(
    IMPORT_SPECIFIER,
    (full: string, prefix: string, quote: string, specifier: string) => {
      if (!isRelative(specifier)) return full;
      const replacement = replace(resolvedBase(fileRel, specifier), specifier);
      if (replacement === null) return full;
      rewrites.push({ file: fileRel, from: specifier, to: replacement });
      return `${prefix}${quote}${replacement}${quote}`;
    },
  );
  return { content: rewritten, rewrites };
}

/** Normalisiert relative Importspezifizierer einer geschriebenen Zieldatei auf die tatsächlich
 *  vorhandenen Zieldateien — aber nur dort, wo der Spezifizierer heute nicht auflöst und genau
 *  eine Endungsvariante existiert. Alias-, Paket- und absolute Importe bleiben unberührt. */
export function rewriteImportExtensions(
  content: string,
  fileRel: string,
  targetFiles: ReadonlySet<string>,
  target: ImportRewriteTarget,
): { content: string; rewrites: ImportRewriteRecord[] } {
  const has: FileLookup = (file) => targetFiles.has(file);
  return rewriteRelativeSpecifiers(content, fileRel, (base, specifier) =>
    resolvesAsIs(base, has) ? null : uniqueReplacement(specifier, base, has, target),
  );
}

/** Ein relativer Spezifizierer, der weder auflöst noch nach Endungs-Anpassung eindeutig auflöst.
 *  `target` benennt die erlaubte Ausgabedatei, die das Modell liefern müsste; `null`, wenn keine in
 *  Frage kommt — dann ist der Import gar nicht erfüllbar. */
export interface UnresolvedImport {
  file: string;
  specifier: string;
  target: string | null;
}

/** Alle Dateien, auf die ein Spezifizierer nach Auflösung zeigen könnte, inklusive der
 *  Endungsvarianten, die die Framework-Migration erzeugt. */
function resolutionCandidates(base: string): string[] {
  const noExtension = base.replace(MODULE_EXTENSION, "");
  return [
    base,
    `${noExtension}.ts`,
    `${noExtension}.tsx`,
    `${noExtension}.vue`,
    `${noExtension}/index.ts`,
    `${noExtension}/index.tsx`,
    `${noExtension}/index.vue`,
  ];
}

/**
 * Relative Importe einer geschriebenen Datei, die auch nach der Endungs-Normalisierung offen
 * bleiben. Reine Modul-Auflösung gegen den Arbeitsbaum (`exists`) und die erlaubten Ausgabedateien;
 * jeder Spezifizierer erscheint höchstens einmal.
 */
export function unresolvedRelativeImports(
  content: string,
  fileRel: string,
  options: {
    exists: FileLookup;
    allowedFiles: ReadonlySet<string>;
    target: ImportRewriteTarget;
  },
): UnresolvedImport[] {
  const unresolved: UnresolvedImport[] = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(IMPORT_SPECIFIER)) {
    const specifier = match[3];
    if (!isRelative(specifier) || seen.has(specifier)) continue;
    seen.add(specifier);
    const base = resolvedBase(fileRel, specifier);
    if (resolvesAsIs(base, options.exists)) continue;
    if (uniqueReplacement(specifier, base, options.exists, options.target) !== null) continue;
    unresolved.push({
      file: fileRel,
      specifier,
      target:
        resolutionCandidates(base).find((candidate) => options.allowedFiles.has(candidate)) ?? null,
    });
  }
  return unresolved;
}
