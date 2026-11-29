import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { loadRepo, displayPath, unitContent, countLoc, countTokens as tokens } from "./repo.js";
import { discoverEntries } from "./classify.js";
import { symbolBundleClosure, isFrameworkCoupled } from "./closure.js";
import {
  buildTestLinks,
  directTests,
  filterSubjectTests,
  countTestCases,
  classifyPortierungsdistanz,
  mocksOnClosure,
  e2eTestFiles,
} from "./tests.js";
import type { DiscoveryOutput, Framework, SymbolRecord } from "./types.js";
import { GATES } from "./gates.js";
import { isExecutableScopedTest } from "./test-selection.js";
import { DISCOVERY_VERSION } from "./versions.js";
import { gatesPass } from "./pool.js";

// Discovery läuft vor Coverage-Verify; coverageVerified ist hier noch nicht erhoben.
const passesGates = gatesPass(["coverageVerified"]);

function cyclomaticApprox(text: string): number {
  return 1 + (text.match(/\b(if|for|while|case|catch)\b|&&|\|\|/g) ?? []).length;
}

function main() {
  const args = process.argv.slice(2);
  const repoPath = args.find((a) => !a.startsWith("--"));
  const outArg = args.find((a) => a.startsWith("--out="))?.slice("--out=".length);
  const packageRootArg =
    args.find((a) => a.startsWith("--package-root="))?.slice("--package-root=".length) ?? ".";
  const frameworkArg = args.find((a) => a.startsWith("--framework="))?.slice("--framework=".length);
  if (!repoPath) {
    console.error(
      "Usage: tsx src/discover.ts <repoPath> [--package-root=packages/app] [--framework=react|vue] [--out=symbols.json]",
    );
    process.exit(1);
  }
  if (frameworkArg && frameworkArg !== "react" && frameworkArg !== "vue") {
    throw new Error(`Unbekanntes Framework: ${frameworkArg} (erlaubt: react, vue)`);
  }
  const knownFramework = frameworkArg as Framework | undefined;

  const repositoryRoot = path.resolve(repoPath);
  const packageRoot = path.resolve(repositoryRoot, packageRootArg);
  const relativePackageRoot = path.relative(repositoryRoot, packageRoot) || ".";
  if (relativePackageRoot.startsWith("..") || path.isAbsolute(relativePackageRoot)) {
    throw new Error(`packageRoot liegt außerhalb des Repositories: ${packageRootArg}`);
  }
  const repo = loadRepo(packageRoot, undefined, knownFramework);
  console.error(
    `[discover] ${repo.root} (${repo.framework}, ${repo.project.getSourceFiles().length} Quelldateien, ${repo.vueVirtual.size} SFCs)`,
  );

  const entries = discoverEntries(repo);
  console.error(`[discover] ${entries.length} Entry-Kandidaten (vor Test-Gate/Korridor)`);
  const links = buildTestLinks(repo);
  const e2e = e2eTestFiles(repo);
  console.error(
    `[discover] ${links.length} Testdateien mit First-Party-Imports, ${e2e.length} E2E-Specs`,
  );

  const records: SymbolRecord[] = [];
  for (const e of entries) {
    const discoveredTests =
      e.stufe === "S4"
        ? [...new Set([...directTests(repo, links, e.entrySf, e.symbolName, e.stufe), ...e2e])]
        : filterSubjectTests(
            repo,
            e.stufe,
            e.entrySf,
            directTests(repo, links, e.entrySf, e.symbolName, e.stufe),
          );
    const tSfs =
      e.stufe === "S4"
        ? discoveredTests
        : discoveredTests.filter((test) =>
            isExecutableScopedTest(displayPath(repo, test), test.getFullText()),
          );

    const { prodFiles, helperFiles, depth, thirdParty, unresolved } = symbolBundleClosure(
      repo,
      e.entrySf,
      tSfs,
    );
    const closurePaths = new Set(prodFiles.map((f) => f.getFilePath() as string));
    const bundleText = prodFiles.map((f) => unitContent(repo, f)).join("\n");
    const entryText = unitContent(repo, e.entrySf);

    const testTexts = tSfs.map((t) => t.getFullText());
    const counts = testTexts.map(countTestCases);
    const numTests = counts.reduce((a, c) => a + c.numTests, 0);
    const numAssertions = counts.reduce((a, c) => a + c.numAssertions, 0);
    const tokensTests = testTexts.reduce((a, t) => a + tokens(t), 0);
    const tokensBundle = tokens(bundleText);
    const locEntry = e.stufe === "S1" ? countLoc(e.symbolText) : countLoc(entryText);

    const rec: SymbolRecord = {
      id: `${e.stufe}:${displayPath(repo, e.entrySf)}#${e.symbolName}`,
      stufe: e.stufe,
      symbolName: e.symbolName,
      entryFile: displayPath(repo, e.entrySf),
      markers: e.markers,
      locEntry,
      locBundle: countLoc(bundleText),
      closureFiles: prodFiles.map((f) => displayPath(repo, f)).sort(),
      closureDepth: depth,
      cyclomaticApprox: cyclomaticApprox(e.symbolText),
      tokensBundle,
      tokensBundleTests: tokensBundle + tokensTests,
      tests: {
        files: tSfs.map((t) => displayPath(repo, t)).sort(),
        supportFiles: helperFiles.map((t) => displayPath(repo, t)).sort(),
        numTests,
        numAssertions,
        portierungsdistanz: classifyPortierungsdistanz(testTexts),
        mocksOnClosure: mocksOnClosure(repo, tSfs, closurePaths),
        tokensTests,
      },
      flags: {
        frameworkCoupledDeps: [...thirdParty].filter(isFrameworkCoupled).sort(),
        thirdPartyDeps: [...thirdParty].sort(),
        unresolvedImports: [...unresolved].sort(),
      },
      gates: {
        // S4: Entry = Root-Datei (fast immer winzig), Trivialitäts-Gate greift dort nicht
        minLocEntry: e.stufe === "S4" || locEntry >= GATES.minLocEntry,
        tokenBudget: tokensBundle + tokensTests <= GATES.maxTokens,
        hasDirectTest: numTests >= 1,
      },
    };
    records.push(rec);
  }

  // Dedup (Protokoll 05 Amendment 2026-07-06 / Befund A5): identisches Bündel — gleiche Closure
  // UND gleicher Vertrag (Testdateien) — ist EINE Beobachtung; doppelt gezählt wäre es
  // Pseudoreplikation. Die höhere Stufe gewinnt, weil der Vertrag den real migrierten Scope
  // bestimmt (das kleinere Label wäre vom gemessenen Scope entkoppelt).
  const stufenRang: Record<string, number> = { S1: 1, S2: 2, S3: 3, S4: 4 };
  const byBundleKey = new Map<string, SymbolRecord>();
  for (const r of records) {
    if (r.tests.files.length === 0) continue;
    const key = JSON.stringify([r.closureFiles, r.tests.files]);
    const prev = byBundleKey.get(key);
    if (!prev) {
      byBundleKey.set(key, r);
      continue;
    }
    const [winner, loser] = stufenRang[r.stufe] > stufenRang[prev.stufe] ? [r, prev] : [prev, r];
    loser.gates.eigenstaendig = false;
    loser.duplikatVon = winner.id;
    byBundleKey.set(key, winner);
  }

  const byStufe: Record<string, number> = {};
  let passing = 0;
  for (const r of records) {
    byStufe[r.stufe] = (byStufe[r.stufe] ?? 0) + 1;
    if (passesGates(r)) passing++;
  }

  const output: DiscoveryOutput = {
    meta: {
      // Identität ist das Repository, nicht der Paketscope — bei --package-root wäre
      // basename(repo.root) der Paketname (Kollision, z. B. zweimal "frontend").
      repo: path.basename(repositoryRoot),
      framework: repo.framework,
      direction: repo.framework === "react" ? "react->vue" : "vue->react",
      accessDate: new Date().toISOString().slice(0, 10),
      extractorVersion: DISCOVERY_VERSION,
      repoCommit: (() => {
        const r = spawnSync("git", ["-C", repositoryRoot, "rev-parse", "HEAD"], {
          encoding: "utf8",
        });
        return r.status === 0 ? r.stdout.trim() : null;
      })(),
      packageRoot: relativePackageRoot.split(path.sep).join("/"),
      note:
        "Discovery-Stufe: statische Analyse. Coverage-Verifikation (Protokoll 04 Schritt 2) " +
        "erfolgt nachgelagert pro Repo (Testlauf mit Instrumentierung).",
      aliases: repo.aliases
        .filter((a) => a.prefix !== "")
        .map((a) => ({
          prefix: a.prefix,
          target: path.relative(repo.root, a.target).replace(/\/+$/, ""),
        })),
      gates: GATES,
      counts: { ...byStufe, total: records.length, allGatesPassing: passing },
    },
    symbols: records,
  };

  const json = JSON.stringify(output, null, 2);
  if (outArg) {
    fs.writeFileSync(outArg, json);
    console.error(`[discover] geschrieben: ${outArg}`);
  } else {
    console.log(json);
  }
  console.error(
    `[discover] Stufen: ${JSON.stringify(byStufe)}; alle Gates bestanden: ${passing}/${records.length}`,
  );
}

main();
