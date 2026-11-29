/**
 * Symbol-Discovery (S1 Hook/Composable, S2 Komponente, S3 Modul, S4 Programm) auf dem after-Baum
 * eines validierten Migrations-Kandidaten. Die Klassifikation und die Test-Zuordnung stammen aus
 * dem bestehenden Extraktor (pipelines/extractor/src) und werden hier per dynamischem Import
 * wiederverwendet — dieselbe Logik wie in der Framework-Port-Pipeline, damit Symbolbegriff und
 * Test-Vertrag identisch bleiben. Harness-spezifisch bleiben:
 *
 *  - Vorher-Zuordnung: zu jeder Nachher-Datei die Entsprechung im before-Baum (exakter Pfad, sonst
 *    gleicher Basisname mit anderer Extension, Git-Umbenennung, gleicher Export-/Komponentenname,
 *    zuletzt die einzige umbenannte Komponente eines Verzeichnisses).
 *  - Betroffenheit: affected=true, wenn der whitespace-normalisierte Inhalt von Vorher- und
 *    Nachher-Datei differiert.
 *
 * Voraussetzung: validate.ts hat den after-Baum (und before-Baum) materialisiert.
 * Usage: tsx src/symbols.ts <owner/repo> [--work=<root>]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  extractSymbolFeatures,
  type SymbolFeatures,
} from "../../experiment-core/src/symbol-features.js";
import { resolveInside } from "../../experiment-core/src/fs.js";
import { loadConfig, flag, hasFlag, positional, repoSlug } from "./config.js";
import {
  combineLanguages,
  implementationLanguage,
  symbolLanguage,
  type LanguageClass,
} from "./language-class.js";
import { matchableFiles } from "./resource-files.js";
import {
  createBeforeFileIndex,
  extractExports,
  findBefore,
  gitRenamePairs,
  isCodeComponent,
  type MatchMethod,
} from "./symbol-matching.js";
import {
  PREFLIGHT_SYMBOL_POLICY_VERSION,
  SYMBOL_DOCUMENT_SCHEMA,
  SYMBOL_POLICY_VERSION,
} from "./symbol-policy.js";
import { isExecutableScopedTest } from "./symbol-test-selection.js";
import { filesBelowPackage, gitTrackedFiles, retainTrackedSources } from "./tracked-files.js";

type Stufe = "S1" | "S2" | "S3" | "S4";

interface SymbolOut {
  id: string;
  packageRoot: string;
  stufe: Stufe;
  afterFiles: string[];
  beforeFiles: string[];
  /** index-erhaltende Paarung after->before fuer run.ts (before=null wenn keine Entsprechung). */
  filePairs: {
    after: string;
    before: string | null;
    matchMethod: MatchMethod;
    ambiguous: boolean;
  }[];
  testFiles: string[];
  beforeTestFiles: string[];
  affected: boolean;
  neu: boolean;
  runnable: boolean;
  strictTypeScript: boolean;
  languageBefore: LanguageClass;
  languageAfter: LanguageClass;
  languageTransition: string;
  languageClass: LanguageClass;
  directTestsBothSides: boolean;
  matchUnambiguous: boolean;
  exportsExpected: string[];
  features: SymbolFeatures;
}

function normalizeWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// Beide Worktrees bleiben waehrend eines Laufs unveraendert, deshalb ist der Inhalt cachebar.
const fileCache = new Map<string, string | null>();

function readFileSafe(p: string): string | null {
  const cached = fileCache.get(p);
  if (cached !== undefined) return cached;
  let content: string | null;
  try {
    content = fs.readFileSync(p, "utf8");
  } catch {
    content = null;
  }
  fileCache.set(p, content);
  return content;
}

const USAGE = `Usage: tsx src/symbols.ts <owner/repo> [--preflight] [--out=<datei.json>] [--work=<root>]
Voraussetzung: validate.ts hat before/ und after/ materialisiert. Output: <workdir>/symbols.json`;

async function main() {
  if (hasFlag("help") || hasFlag("h") || !positional()) {
    console.log(USAGE);
    if (!positional() && !hasFlag("help") && !hasFlag("h")) process.exit(1);
    return;
  }
  const full = positional()!;
  const cfg = loadConfig({ workRoot: flag("work") });
  const workdir = path.join(cfg.workRoot, repoSlug(full));
  const afterDir = path.join(workdir, "after");
  const beforeDir = path.join(workdir, "before");
  if (!fs.existsSync(afterDir) || !fs.existsSync(beforeDir)) {
    console.error(`before/ oder after/ fehlt unter ${workdir}. Zuerst validate.ts ausfuehren.`);
    process.exit(1);
  }
  const preflight = hasFlag("preflight");
  const validationPath = path.join(workdir, preflight ? "preflight.json" : "validation.json");
  const validation = fs.existsSync(validationPath)
    ? JSON.parse(fs.readFileSync(validationPath, "utf8"))
    : null;
  if (
    (!preflight && !validation?.pairStableGreen) ||
    (preflight && validation?.schemaVersion !== "version-preflight-v1")
  ) {
    console.error(`Paar ist nicht beidseitig stabil grün (${validationPath}).`);
    process.exit(1);
  }
  const packageRoot = validation.packageRoot ?? ".";
  const afterPackageDir = path.resolve(afterDir, packageRoot);
  const beforePackageDir = path.resolve(beforeDir, packageRoot);
  for (const [label, tree, packageDir] of [
    ["after", afterDir, afterPackageDir],
    ["before", beforeDir, beforePackageDir],
  ] as const) {
    resolveInside(tree, packageRoot, `Unsicherer ${label}-Paketroot`);
  }
  const repoRelative = (relativeToPackage: string): string =>
    packageRoot === "." ? relativeToPackage : path.join(packageRoot, relativeToPackage);

  // Extraktor-Kern erst hier laden: --help bleibt ohne ts-morph lauffaehig.
  const { loadRepo, displayPath, SFC_SUFFIX } = await import("../../extractor/src/repo.js");
  const { discoverEntries } = await import("../../extractor/src/classify.js");
  const { buildTestLinks, directTests, filterSubjectTests, e2eTestFiles } =
    await import("../../extractor/src/tests.js");
  const { resolveClosure, resolveSourceFileClosure, resolveSymbolClosure, isFrameworkCoupled } =
    await import("../../extractor/src/closure.js");
  const { configSetupFiles, createTreeReader, withoutTestInfra } =
    await import("./static-gates.js");
  // G1 (eligibility v7): test infrastructure is neither overlaid nor shown to the model.
  const setupFiles = new Set(configSetupFiles(createTreeReader(afterDir), packageRoot));

  const afterTrackedRepoFiles = gitTrackedFiles(afterDir);
  const beforeTrackedRepoFiles = gitTrackedFiles(beforeDir);
  const afterTrackedPackageFiles = filesBelowPackage(afterTrackedRepoFiles, packageRoot);
  const beforeTrackedPackageFiles = filesBelowPackage(beforeTrackedRepoFiles, packageRoot);
  const repo = loadRepo(afterPackageDir);
  const beforeRepo = loadRepo(beforePackageDir);
  retainTrackedSources(repo, afterTrackedPackageFiles);
  retainTrackedSources(beforeRepo, beforeTrackedPackageFiles);
  console.error(
    `[symbols] after-Baum ${afterDir} (${repo.framework}, ${repo.project.getSourceFiles().length} Quelldateien, ${repo.vueVirtual.size} SFCs)`,
  );

  const entries = discoverEntries(repo);

  const links = buildTestLinks(repo);
  const e2e = e2eTestFiles(repo);
  const beforeLinks = buildTestLinks(beforeRepo);
  const beforeE2e = e2eTestFiles(beforeRepo);
  const displayRepoPath = (model: any, sourceFile: any): string =>
    repoRelative(displayPath(model, sourceFile));
  const executableTests = (model: any, sourceFiles: any[]): any[] =>
    sourceFiles.filter((sourceFile) => {
      const relative = displayRepoPath(model, sourceFile);
      return isExecutableScopedTest(relative, sourceFile.getFullText());
    });
  const beforeSourceByDisplay = new Map<string, any>();
  for (const sf of beforeRepo.project.getSourceFiles()) {
    beforeSourceByDisplay.set(displayRepoPath(beforeRepo, sf), sf);
  }

  const beforeRels = matchableFiles(beforePackageDir)
    .filter((relative) => beforeTrackedPackageFiles.has(relative.split(path.sep).join("/")))
    .map(repoRelative);
  const beforeExactRels = matchableFiles(beforeDir).filter((relative) =>
    beforeTrackedRepoFiles.has(relative.split(path.sep).join("/")),
  );
  const afterRels = matchableFiles(afterPackageDir)
    .filter((relative) => afterTrackedPackageFiles.has(relative.split(path.sep).join("/")))
    .map(repoRelative);
  const beforeIndex = createBeforeFileIndex(beforeDir, beforeExactRels, beforeRels, {
    gitRenames: gitRenamePairs(afterDir, beforeDir, packageRoot),
    afterFiles: afterRels.map((rel) => ({
      rel,
      isComponent: isCodeComponent(readFileSafe(path.join(afterDir, rel)) ?? "", rel),
    })),
  });

  const symbols: SymbolOut[] = [];
  const seenIds = new Set<string>();
  for (const e of entries as any[]) {
    const entryRel = displayRepoPath(repo, e.entrySf);
    const id = `${e.stufe}:${entryRel}#${e.symbolName}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const tSfs =
      e.stufe === "S4"
        ? [...new Set([...directTests(repo, links, e.entrySf, e.symbolName, e.stufe), ...e2e])]
        : filterSubjectTests(
            repo,
            e.stufe,
            e.entrySf,
            directTests(repo, links, e.entrySf, e.symbolName, e.stufe),
          );
    const testFiles = executableTests(repo, tSfs)
      .map((t: any) => displayRepoPath(repo, t))
      .sort();

    const isVueSfc = repo.virtualToVue.has(e.entrySf.getFilePath());
    const closure =
      e.stufe === "S1" || (e.stufe === "S2" && !isVueSfc)
        ? resolveSymbolClosure(repo, e.entrySf, e.symbolName)
        : e.stufe === "S2"
          ? resolveSourceFileClosure(repo, e.entrySf)
          : resolveClosure(repo, [e.entrySf]);
    const afterFiles = withoutTestInfra(
      closure.files.map((f: any) => displayRepoPath(repo, f)),
      setupFiles,
      entryRel,
      packageRoot,
    ).sort();

    const entryContent = readFileSafe(path.join(afterDir, entryRel)) ?? e.symbolText ?? "";
    const exportsExpected = extractExports(entryContent, entryRel);

    const preliminaryPairs = afterFiles.map((af) => {
      const afContent = readFileSafe(path.join(afterDir, af)) ?? "";
      const afExports = extractExports(afContent, af);
      const match = findBefore(af, afExports, beforeIndex, isCodeComponent(afContent, af));
      return {
        after: af,
        before: match.rel,
        matchMethod: match.method,
        ambiguous: match.ambiguous,
      };
    });
    const beforeUseCount = new Map<string, number>();
    for (const pair of preliminaryPairs) {
      if (pair.before) beforeUseCount.set(pair.before, (beforeUseCount.get(pair.before) ?? 0) + 1);
    }
    const filePairs = preliminaryPairs.map((pair) =>
      pair.before && pair.matchMethod !== "exact-path" && (beforeUseCount.get(pair.before) ?? 0) > 1
        ? { ...pair, before: null, ambiguous: true }
        : pair,
    );
    const beforeFiles = filePairs.map((p) => p.before).filter((b): b is string => b !== null);

    const entryPair = filePairs.find((p) => p.after === entryRel);
    const beforeEntry = entryPair?.before ? beforeSourceByDisplay.get(entryPair.before) : undefined;
    const beforeTestSfs = beforeEntry
      ? e.stufe === "S4"
        ? [
            ...new Set([
              ...directTests(beforeRepo, beforeLinks, beforeEntry, e.symbolName, e.stufe),
              ...beforeE2e,
            ]),
          ]
        : filterSubjectTests(
            beforeRepo,
            e.stufe,
            beforeEntry,
            directTests(beforeRepo, beforeLinks, beforeEntry, e.symbolName, e.stufe),
          )
      : [];
    const beforeTestFiles = executableTests(beforeRepo, beforeTestSfs)
      .map((t: any) => displayRepoPath(beforeRepo, t))
      .sort();

    let affected = false;
    for (const p of filePairs) {
      if (!p.before) {
        affected = true; // neue Datei im Nachher-Baum zaehlt als Aenderung
        continue;
      }
      const a = normalizeWs(readFileSafe(path.join(afterDir, p.after)) ?? "");
      const b = normalizeWs(readFileSafe(path.join(beforeDir, p.before)) ?? "");
      if (a !== b) affected = true;
    }

    const neu = !entryPair?.before;
    const languageAfter = combineLanguages(
      afterFiles.map((rel) =>
        implementationLanguage(rel, readFileSafe(path.join(afterDir, rel)) ?? ""),
      ),
    );
    const languageBefore = combineLanguages(
      beforeFiles.map((rel) =>
        implementationLanguage(rel, readFileSafe(path.join(beforeDir, rel)) ?? ""),
      ),
    );
    const languageClass = symbolLanguage(languageBefore, languageAfter);
    const languageTransition = `${languageBefore}->${languageAfter}`;
    const strictTypeScript = languageClass === "ts";
    const directTestsBothSides = testFiles.length >= 1 && beforeTestFiles.length >= 1;
    const matchUnambiguous = filePairs.every((pair) => pair.before !== null && !pair.ambiguous);
    const runnable = directTestsBothSides && !neu && matchUnambiguous;
    const sourceFeatureFiles = beforeFiles.map((relative) => ({
      path: relative,
      content: readFileSafe(path.join(beforeDir, relative)) ?? "",
    }));
    const testFeatureFiles = testFiles.map((relative) => ({
      path: relative,
      content: readFileSafe(path.join(afterDir, relative)) ?? "",
    }));
    const beforeEntryContent =
      (entryPair?.before && readFileSafe(path.join(beforeDir, entryPair.before))) ?? "";
    const features = extractSymbolFeatures({
      entryContent: beforeEntryContent,
      sourceFiles: sourceFeatureFiles,
      testFiles: testFeatureFiles,
      closureDepth: closure.depth,
      thirdPartyDependencies: closure.thirdParty,
      frameworkCoupledDependencies: [...closure.thirdParty].filter(isFrameworkCoupled),
      markers: e.markers,
    });

    symbols.push({
      id,
      packageRoot,
      stufe: e.stufe,
      afterFiles,
      beforeFiles,
      filePairs,
      testFiles,
      beforeTestFiles,
      affected,
      neu,
      runnable,
      strictTypeScript,
      languageBefore,
      languageAfter,
      languageTransition,
      languageClass,
      directTestsBothSides,
      matchUnambiguous,
      exportsExpected,
      features,
    });
    void SFC_SUFFIX;
  }

  const byStufe: Record<string, number> = {};
  let runnableCount = 0;
  let affectedRunnable = 0;
  let strictTypeScriptCount = 0;
  let directBothSidesCount = 0;
  for (const s of symbols) {
    byStufe[s.stufe] = (byStufe[s.stufe] ?? 0) + 1;
    if (s.runnable) runnableCount++;
    if (s.runnable && s.affected) affectedRunnable++;
    if (s.strictTypeScript) strictTypeScriptCount++;
    if (s.directTestsBothSides) directBothSidesCount++;
  }

  const out = {
    schemaVersion: preflight ? "version-symbol-preflight-v1" : SYMBOL_DOCUMENT_SCHEMA,
    policyVersion: preflight ? PREFLIGHT_SYMBOL_POLICY_VERSION : SYMBOL_POLICY_VERSION,
    repo: full,
    framework: repo.framework,
    generatedAt: new Date().toISOString(),
    pair: {
      beforeSha: validation.before.sha,
      afterSha: validation.after.sha,
    },
    packageRoot,
    afterDir: path.relative(workdir, afterDir),
    beforeDir: path.relative(workdir, beforeDir),
    counts: {
      ...byStufe,
      total: symbols.length,
      strictTypeScript: strictTypeScriptCount,
      byLanguage: Object.fromEntries(
        (["ts", "js", "mixed"] as LanguageClass[]).map((language) => [
          language,
          symbols.filter((symbol) => symbol.languageClass === language).length,
        ]),
      ),
      directTestsBothSides: directBothSidesCount,
      runnable: runnableCount,
      affectedRunnable,
    },
    symbols,
  };
  // --out erlaubt einen Vergleichs-Preflight neben dem kanonischen Dokument (Policy-Übertrag).
  const outName = flag("out") ?? (preflight ? "preflight-symbols.json" : "symbols.json");
  if (path.basename(outName) !== outName || !outName.endsWith(".json")) {
    throw new Error(`--out erwartet einen Dateinamen im Arbeitsordner: ${outName}`);
  }
  const outPath = path.join(workdir, outName);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");
  console.error(
    `[symbols] ${symbols.length} Symbole (${JSON.stringify(byStufe)}); lauffaehig+betroffen: ${affectedRunnable} -> ${outPath}`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
