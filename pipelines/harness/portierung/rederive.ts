/**
 * Closure-Neuableitung eines versiegelten Bündels ohne Modell: die Closure des Discovery-Symbols
 * wird mit dem aktuellen Extraktor neu berechnet und frisch materialisiert; die portierten Tests
 * und Test-Helfer des alten Seals werden unverändert übernommen. Die Testdateien der Quelle, der
 * Testvertrag und die Quell-Eignung müssen dabei gleich bleiben — sonst bräuchte es einen Neuport.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { loadBundle, portTargets } from "../shared/bundle.js";
import { Logger } from "../shared/io.js";
import { isFrameworkCoupled, symbolBundleClosure } from "../../extractor/src/closure.js";
import { materializeBundle } from "../../extractor/src/materialize.js";
import {
  countLoc,
  countTokens,
  displayPath,
  loadRepo,
  unitContent,
} from "../../extractor/src/repo.js";
import type { DiscoveryOutput, SymbolRecord } from "../../extractor/src/types.js";

export interface RederiveReport {
  discoverySha256: string;
  closureBefore: string[];
  closureAfter: string[];
  added: string[];
  removed: string[];
  aliasesBefore: { prefix: string; target: string }[];
  aliasesAfter: { prefix: string; target: string }[];
  transplanted: string[];
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

function filesUnder(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return (fs.readdirSync(root, { recursive: true }) as string[])
    .map((rel) => rel.split(path.sep).join("/"))
    .filter((rel) => fs.statSync(path.join(root, rel)).isFile())
    .sort();
}

function treeHashes(root: string): Record<string, string> {
  return Object.fromEntries(
    filesUnder(root).map((rel) => [rel, sha256(fs.readFileSync(path.join(root, rel)))]),
  );
}

function replaceTree(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true });
}

/** Discovery-Datensatz mit neu berechneter Closure (Tests und Helfer bleiben fest). */
export function recomputeClosureRecord(
  repoRoot: string,
  discovery: DiscoveryOutput,
  rec: SymbolRecord,
): SymbolRecord {
  const sourceRoot = path.resolve(repoRoot, discovery.meta.packageRoot ?? ".");
  const repo = loadRepo(sourceRoot, undefined, discovery.meta.framework);
  const byDisplay = new Map(repo.project.getSourceFiles().map((sf) => [displayPath(repo, sf), sf]));
  const entry = byDisplay.get(rec.entryFile);
  if (!entry) throw new Error(`Entry-Datei nicht im Repo-Modell: ${rec.entryFile}`);
  const tests = rec.tests.files.map((file) => {
    const sf = byDisplay.get(file);
    if (!sf) throw new Error(`Testdatei nicht im Repo-Modell: ${file}`);
    return sf;
  });
  const closure = symbolBundleClosure(repo, entry, tests);
  const helpers = closure.helperFiles.map((f) => displayPath(repo, f)).sort();
  const oldHelpers = [...(rec.tests.supportFiles ?? [])].sort();
  if (helpers.join("\n") !== oldHelpers.join("\n"))
    throw new Error(
      `Test-Helfer der neuen Closure weichen ab (${helpers.join(", ")} statt ${oldHelpers.join(", ")}); Neuport nötig`,
    );
  const thirdParty = [...closure.thirdParty].sort();
  const bundleText = closure.prodFiles.map((f) => unitContent(repo, f)).join("\n");
  const tokensBundle = countTokens(bundleText);
  return {
    ...rec,
    closureFiles: closure.prodFiles.map((f) => displayPath(repo, f)).sort(),
    closureDepth: closure.depth,
    locBundle: countLoc(bundleText),
    tokensBundle,
    tokensBundleTests: tokensBundle + (rec.tests.tokensTests ?? 0),
    flags: {
      ...rec.flags,
      frameworkCoupledDeps: thirdParty.filter(isFrameworkCoupled),
      thirdPartyDeps: thirdParty,
      unresolvedImports: [...closure.unresolved].sort(),
    },
  };
}

/**
 * Ersetzt im Arbeitsbündel `work` (Kopie des alten Seals) Closure, Ziel-Scaffold und
 * Bündel-Metadaten durch eine frische Materialisierung; portierte Test- und Helferdateien des
 * alten Scaffolds werden byte-identisch übernommen.
 */
export function rederiveBundleTree(
  work: string,
  repoRoot: string,
  discoveryFile: string,
  logger: Logger,
): RederiveReport {
  const discoveryText = fs.readFileSync(discoveryFile, "utf8");
  const discovery = JSON.parse(discoveryText) as DiscoveryOutput;
  const oldMeta = readJson(path.join(work, "meta.json"));
  const rec = discovery.symbols.find((symbol) => symbol.id === oldMeta.artifactId);
  if (!rec) throw new Error(`Symbol ${oldMeta.artifactId} fehlt im Discovery-Artefakt`);
  const oldCtx = loadBundle(work);
  const transplant = portTargets(oldCtx).map((port) => port.target);
  const closureBefore = filesUnder(path.join(work, "closure"));

  const tmp = fs.mkdtempSync(path.join(path.dirname(work), "rederive-"));
  try {
    const patched = recomputeClosureRecord(repoRoot, discovery, rec);
    const patchedFile = path.join(tmp, "discovery.json");
    fs.writeFileSync(patchedFile, JSON.stringify({ ...discovery, symbols: [patched] }, null, 2));
    const fresh = path.join(tmp, "bundle");
    materializeBundle({
      repoPath: repoRoot,
      discoveryFile: patchedFile,
      id: rec.id,
      outDir: fresh,
    });

    const oldTests = treeHashes(path.join(work, "tests"));
    const newTests = treeHashes(path.join(fresh, "tests"));
    if (JSON.stringify(oldTests) !== JSON.stringify(newTests))
      throw new Error("Quelltests der Neuableitung weichen vom Seal ab; Neuport nötig");
    const sourceRecords = (file: string) =>
      JSON.stringify(
        (readJson(file).records ?? []).filter(
          (record: { side: string }) => record.side === "source",
        ),
      );
    if (
      sourceRecords(path.join(work, "test-contract.json")) !==
      sourceRecords(path.join(fresh, "test-contract.json"))
    )
      throw new Error("Testvertrag der Neuableitung weicht vom Seal ab");

    const scaffold = path.join(work, "target_scaffold");
    const kept = path.join(tmp, "kept");
    for (const rel of transplant) {
      const from = path.join(scaffold, rel);
      if (!fs.existsSync(from)) throw new Error(`Portierte Datei fehlt im Seal: ${rel}`);
      fs.mkdirSync(path.dirname(path.join(kept, rel)), { recursive: true });
      fs.copyFileSync(from, path.join(kept, rel));
    }
    replaceTree(path.join(fresh, "closure"), path.join(work, "closure"));
    replaceTree(path.join(fresh, "test_setup"), path.join(work, "test_setup"));
    replaceTree(path.join(fresh, "target_scaffold"), scaffold);
    for (const rel of transplant) {
      fs.mkdirSync(path.dirname(path.join(scaffold, rel)), { recursive: true });
      fs.copyFileSync(path.join(kept, rel), path.join(scaffold, rel));
      fs.chmodSync(path.join(scaffold, rel), 0o644);
    }
    for (const file of ["entry.json", "thirdparty.json"])
      fs.copyFileSync(path.join(fresh, file), path.join(work, file));

    const freshMeta = readJson(path.join(fresh, "meta.json"));
    const meta = {
      ...freshMeta,
      ...(oldMeta.sourceEligibility ? { sourceEligibility: oldMeta.sourceEligibility } : {}),
      ...(oldMeta.scaffoldRepair ? { scaffoldRepair: oldMeta.scaffoldRepair } : {}),
      provenance: {
        ...oldMeta.provenance,
        ...freshMeta.provenance,
        ...(oldMeta.provenance?.port ? { port: oldMeta.provenance.port } : {}),
      },
    };
    fs.writeFileSync(path.join(work, "meta.json"), JSON.stringify(meta, null, 2));

    const closureAfter = filesUnder(path.join(work, "closure"));
    const report: RederiveReport = {
      discoverySha256: sha256(discoveryText),
      closureBefore,
      closureAfter,
      added: closureAfter.filter((file) => !closureBefore.includes(file)),
      removed: closureBefore.filter((file) => !closureAfter.includes(file)),
      aliasesBefore: oldMeta.aliases ?? [],
      aliasesAfter: meta.aliases ?? [],
      transplanted: transplant.sort(),
    };
    logger.log(
      `  Closure neu abgeleitet: +${report.added.length} −${report.removed.length} Dateien, ` +
        `${transplant.length} portierte Datei(en) übernommen`,
    );
    return report;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
