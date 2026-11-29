/**
 * Coverage-geführte Source-Test-Amplifikation für den Framework-Benchmark.
 *
 * Der Schritt läuft auf dem unveränderten Quellrepository, erzeugt genau eine neue Testdatei und
 * veröffentlicht sie mit Herkunft, Funnel und OG/SYN/ALL-Coverage. materialize.ts übernimmt das
 * Artefakt anschließend per --synthesis; die vorhandene Test-Portierung leitet nur diesen
 * zusätzlichen Test separat ins Zielframework ab.
 *
 * Usage:
 *   tsx src/synthesize-tests.ts <repoPath> <discovery.json> --id=<symbolId>
 *     --out=<artifactDir> [--visibility=visible|hidden] [--dry-run]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { Project, type Node as MorphNode } from "ts-morph";
import type { DiscoveryOutput, SymbolRecord } from "./types.js";
import { detectRunner, ensureInstalled, ensureVitestProvider } from "./pm.js";
import { runCoverage, type CoverageRunResult } from "./coverage-verify.js";
import {
  assertProviderEnvironment,
  createLlm,
  type ProviderId,
} from "../../experiment-core/src/llm.js";
import { Logger } from "../../experiment-core/src/io.js";
import { readJsonFile, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { originalTestRecords } from "./test-contract.js";
import { flag, hasFlag, num as numberFlag } from "../../experiment-core/src/cli-args.js";
import {
  codeSha256,
  coverageTargets,
  profileIstanbulCoverage,
  resolveTestSynthesisConfig,
  synthesizeAdditionalTest,
  synthesizedTestPath,
  TEST_SYNTHESIS_MANIFEST_SCHEMA,
  type CoverageProfile,
  type SourceRange,
  type TestArtifactRecord,
  type TestSynthesisConfig,
  type TestSynthesisManifest,
  type TestVisibility,
} from "../../experiment-core/src/test-synthesis.js";

const argv = process.argv.slice(2);
const positional = argv.filter((argument) => !argument.startsWith("--"));

function gitHead(directory: string): string | null {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: directory,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function selectSymbol(discovery: DiscoveryOutput, id: string): SymbolRecord {
  const matches = discovery.symbols.filter((symbol) => symbol.id === id || symbol.id.includes(id));
  if (matches.length !== 1) {
    throw new Error(
      `--id=${id} ist ${matches.length === 0 ? "unbekannt" : "mehrdeutig"} (${matches.length} Treffer)`,
    );
  }
  return matches[0];
}

function namedNodeRange(file: string, symbol: SymbolRecord): SourceRange {
  const content = fs.readFileSync(file, "utf8");
  const fallback = {
    file: symbol.entryFile,
    name: symbol.symbolName,
    startLine: 1,
    endLine: Math.max(1, content.split("\n").length),
  };
  if (/\.vue$/i.test(file) || !/\.[mc]?[jt]sx?$/i.test(file)) return fallback;
  try {
    const project = new Project({
      useInMemoryFileSystem: false,
      skipAddingFilesFromTsConfig: true,
    });
    const source = project.addSourceFileAtPath(file);
    const candidates: MorphNode[] = [
      ...source.getFunctions().filter((node) => node.getName() === symbol.symbolName),
      ...source.getClasses().filter((node) => node.getName() === symbol.symbolName),
      ...source.getInterfaces().filter((node) => node.getName() === symbol.symbolName),
      ...source.getTypeAliases().filter((node) => node.getName() === symbol.symbolName),
      ...source.getEnums().filter((node) => node.getName() === symbol.symbolName),
      ...source.getVariableDeclarations().filter((node) => node.getName() === symbol.symbolName),
    ];
    const node = candidates.sort((left, right) => left.getWidth() - right.getWidth())[0];
    return node
      ? {
          file: symbol.entryFile,
          name: symbol.symbolName,
          startLine: node.getStartLineNumber(),
          endLine: node.getEndLineNumber(),
        }
      : fallback;
  } catch {
    return fallback;
  }
}

function diagnostic(run: CoverageRunResult): string {
  return run.error ?? `Testlauf endete mit Exitcode ${run.exitCode ?? "Signal"}`;
}

function profile(options: {
  run: CoverageRunResult;
  benchmarkId: string;
  symbolId: string;
  suite: "og" | "syn" | "all";
  sourceRoot: string;
  symbolRange: SourceRange;
}): CoverageProfile {
  if (!options.run.rawCoverage) {
    throw new Error(`Coverage-Report fehlt: ${diagnostic(options.run)}`);
  }
  return profileIstanbulCoverage({
    report: options.run.rawCoverage,
    benchmarkId: options.benchmarkId,
    symbolId: options.symbolId,
    side: "source",
    suite: options.suite,
    root: options.sourceRoot,
    files: [options.symbolRange.file],
    range: options.symbolRange,
  });
}

async function main(): Promise<void> {
  const [repoPathRaw, discoveryPathRaw] = positional;
  const symbolId = flag("id");
  const outputRaw = flag("out");
  if (!repoPathRaw || !discoveryPathRaw || !symbolId || !outputRaw || hasFlag("help")) {
    console.log(
      "Usage: tsx src/synthesize-tests.ts <repoPath> <discovery.json> --id=<symbolId> " +
        "--out=<artifactDir> [--visibility=visible|hidden] [--dry-run]",
    );
    return;
  }
  const repoRoot = path.resolve(repoPathRaw);
  const discoveryPath = path.resolve(discoveryPathRaw);
  const outputDir = path.resolve(outputRaw);
  const discovery = readJsonFile<DiscoveryOutput>(discoveryPath);
  const symbol = selectSymbol(discovery, symbolId);
  const sourceRoot = path.resolve(repoRoot, discovery.meta.packageRoot ?? ".");
  const currentCommit = gitHead(repoRoot);
  if (discovery.meta.repoCommit && currentCommit && discovery.meta.repoCommit !== currentCommit) {
    throw new Error(
      `Repository-Stand ${currentCommit.slice(0, 12)} weicht vom Discovery-Pin ` +
        `${discovery.meta.repoCommit.slice(0, 12)} ab`,
    );
  }
  const visibility = (flag("visibility") ?? "visible") as TestVisibility;
  const synthesisConfig: TestSynthesisConfig = resolveTestSynthesisConfig({
    visibility,
    maxCandidates: numberFlag("max-candidates"),
    maxRepairsPerCandidate: numberFlag("max-repairs"),
    stabilityRuns: numberFlag("stability-runs"),
  });
  const timeoutSec = numberFlag("timeout") ?? 240;
  const provider = (flag("provider") ?? "deepseek") as ProviderId;
  const model = flag("model") ?? process.env.DEEPSEEK_MODEL ?? "deepseek-v4-flash";
  const temperature = numberFlag("temp") ?? 0;
  const dryRun = hasFlag("dry-run");

  if (fs.existsSync(outputDir) && !hasFlag("force")) {
    throw new Error(`Synthese-Artefakt existiert bereits: ${outputDir} (--force zum Ersetzen)`);
  }
  ensureInstalled(sourceRoot);
  const runner = detectRunner(sourceRoot);
  const coverageProvider = runner === "vitest" ? ensureVitestProvider(sourceRoot) : null;
  const originalTests = [...symbol.tests.files].sort();
  if (!originalTests.length) throw new Error("Symbol besitzt keine direkten Source-Tests");
  const symbolRange = namedNodeRange(path.join(sourceRoot, symbol.entryFile), symbol);
  const baselineRun = runCoverage(
    sourceRoot,
    sourceRoot,
    null,
    runner,
    coverageProvider,
    originalTests,
    [symbol.entryFile],
    timeoutSec,
  );
  if (baselineRun.exitCode !== 0 || !baselineRun.rawCoverage) {
    throw new Error(`OG-Baseline ist nicht grün: ${diagnostic(baselineRun)}`);
  }
  const baselineCoverage = profile({
    run: baselineRun,
    benchmarkId: symbol.id,
    symbolId: symbol.id,
    suite: "og",
    sourceRoot,
    symbolRange,
  });
  const focalCode = fs.readFileSync(path.join(sourceRoot, symbol.entryFile), "utf8");
  const existingTests = originalTests
    .map(
      (relative) => `// ${relative}\n${fs.readFileSync(path.join(sourceRoot, relative), "utf8")}`,
    )
    .join("\n\n");
  const supportContext = (symbol.tests.supportFiles ?? [])
    .map(
      (relative) => `// ${relative}\n${fs.readFileSync(path.join(sourceRoot, relative), "utf8")}`,
    )
    .join("\n\n");

  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(outputDir, { recursive: true });
  const targetRelative = synthesizedTestPath(originalTests[0]);
  const temporaryTest = path.join(sourceRoot, targetRelative);
  if (fs.existsSync(temporaryTest)) {
    throw new Error(`Vorgesehene Synth-Testdatei existiert im Repository: ${targetRelative}`);
  }
  const logger = new Logger();
  const rawDir = path.join(outputDir, "raw");
  const uncoveredTargets = coverageTargets(baselineCoverage);
  const promptInput = {
    benchmarkId: symbol.id,
    symbolId: symbol.id,
    focalProductionPath: symbol.entryFile,
    focalProductionCode: focalCode,
    existingTests,
    publicContext: supportContext || undefined,
    uncoveredTargets,
  };
  if (!uncoveredTargets.length) {
    writeJsonAtomic(path.join(outputDir, "skipped.json"), {
      schemaVersion: TEST_SYNTHESIS_MANIFEST_SCHEMA,
      benchmark: "framework-migration",
      repoCommit: currentCommit,
      focalSymbolId: symbol.id,
      reason: "source-statement-and-branch-coverage-complete",
      coverageProfiles: [baselineCoverage],
    });
    console.error(
      `[testsynth] Übersprungen: fokaler Source-Scope vollständig abgedeckt -> ${outputDir}`,
    );
    return;
  }
  if (dryRun) {
    const { buildSynthesisPrompt } = await import("../../experiment-core/src/test-synthesis.js");
    const prompts = buildSynthesisPrompt(promptInput);
    fs.writeFileSync(
      path.join(outputDir, "prompt.txt"),
      `=== SYSTEM ===\n${prompts.systemPrompt}\n\n=== USER ===\n${prompts.initialPrompt}\n`,
    );
    writeJsonAtomic(path.join(outputDir, "baseline-coverage.json"), baselineCoverage);
    console.error(`[testsynth] Dry-Run -> ${outputDir}`);
    return;
  }

  assertProviderEnvironment([provider]);
  const llm = createLlm(
    model,
    logger,
    {
      provider,
      temperature,
      maxOutputTokens: numberFlag("maxout") ?? 16_384,
      // TestGen-LLM/TestPilot-konforme deterministische Dekodierung.
      thinking: "disabled",
      reasoningEffort: "high",
      requestTimeoutMs: numberFlag("request-timeout") ?? 600_000,
      maxAttempts: 3,
      backoffBaseMs: 1500,
    },
    rawDir,
  );

  try {
    const result = await synthesizeAdditionalTest({
      llm,
      input: promptInput,
      baselineCoverage,
      config: synthesisConfig,
      adapter: {
        async validate(code, phase) {
          fs.mkdirSync(path.dirname(temporaryTest), { recursive: true });
          fs.writeFileSync(temporaryTest, code);
          const testFiles =
            phase === "candidate" ? [...originalTests, targetRelative] : [targetRelative];
          const run = runCoverage(
            sourceRoot,
            sourceRoot,
            null,
            runner,
            coverageProvider,
            testFiles,
            [symbol.entryFile],
            timeoutSec,
          );
          return {
            build: Boolean(run.rawCoverage) || run.exitCode === 0,
            pass: run.exitCode === 0,
            diagnostic: run.exitCode === 0 ? undefined : diagnostic(run),
            coverage:
              phase === "candidate" && run.rawCoverage
                ? profile({
                    run,
                    benchmarkId: symbol.id,
                    symbolId: symbol.id,
                    suite: "all",
                    sourceRoot,
                    symbolRange,
                  })
                : null,
          };
        },
      },
    });
    if (!result.accepted) {
      writeJsonAtomic(path.join(outputDir, "rejected.json"), {
        schemaVersion: TEST_SYNTHESIS_MANIFEST_SCHEMA,
        benchmark: "framework-migration",
        benchmarkId: symbol.id,
        focalSymbolId: symbol.id,
        generatedAt: new Date().toISOString(),
        config: synthesisConfig,
        attempts: result.attempts,
        funnel: result.funnel,
        llm: { model, provider, temperature, usage: llm.usage, calls: llm.callLog },
      });
      throw new Error(`Kein Synth-Test akzeptiert; Funnel unter ${outputDir}/rejected.json`);
    }

    fs.writeFileSync(temporaryTest, result.accepted.code);
    const synthRun = runCoverage(
      sourceRoot,
      sourceRoot,
      null,
      runner,
      coverageProvider,
      [targetRelative],
      [symbol.entryFile],
      timeoutSec,
    );
    if (synthRun.exitCode !== 0 || !synthRun.rawCoverage) {
      throw new Error(`Finale SYN-Coverage konnte nicht erhoben werden: ${diagnostic(synthRun)}`);
    }
    const synthCoverage = profile({
      run: synthRun,
      benchmarkId: symbol.id,
      symbolId: symbol.id,
      suite: "syn",
      sourceRoot,
      symbolRange,
    });
    const artifact = `tests/${targetRelative.replaceAll("\\", "/")}`;
    const artifactFile = path.join(outputDir, artifact);
    fs.mkdirSync(path.dirname(artifactFile), { recursive: true });
    fs.writeFileSync(artifactFile, result.accepted.code);
    for (const relative of originalTests) {
      const originalArtifact = path.join(outputDir, "tests", relative);
      fs.mkdirSync(path.dirname(originalArtifact), { recursive: true });
      fs.copyFileSync(path.join(sourceRoot, relative), originalArtifact);
    }
    const originalRecords = originalTestRecords(symbol.id, sourceRoot, originalTests);
    const lineageId = `syn:${symbol.id}:001`;
    const synthesizedRecord: TestArtifactRecord = {
      testId: `${lineageId}:source`,
      lineageId,
      benchmarkId: symbol.id,
      origin: "synthesized",
      side: "source",
      transformation: "none",
      parentTestId: null,
      focalSymbolId: symbol.id,
      artifact,
      testSha256: result.accepted.codeSha256,
      visibilityToMigration: visibility,
      generator: {
        method: synthesisConfig.method,
        model,
        promptVersion: synthesisConfig.promptVersion,
        temperature,
        candidate: result.accepted.candidate,
        repair: result.accepted.repair,
      },
      validation: {
        build: true,
        assertive: true,
        referencePass: true,
        stableRuns: result.accepted.validation.stableRuns,
        stablePasses: result.accepted.validation.stablePasses,
        coverageIncreasing: true,
      },
      coverageDelta: result.accepted.coverageDelta,
    };
    const manifest: TestSynthesisManifest & {
      repo: string;
      repoCommit: string | null;
      sourceFramework: string;
      llm: unknown;
      symbolRange: SourceRange;
    } = {
      schemaVersion: TEST_SYNTHESIS_MANIFEST_SCHEMA,
      benchmark: "framework-migration",
      benchmarkId: symbol.id,
      focalSymbolId: symbol.id,
      repo: discovery.meta.repo,
      repoCommit: currentCommit,
      sourceFramework: discovery.meta.framework,
      generatedAt: new Date().toISOString(),
      config: synthesisConfig,
      records: [...originalRecords, synthesizedRecord],
      coverageProfiles: [baselineCoverage, synthCoverage, result.accepted.coverage],
      attempts: result.attempts,
      funnel: result.funnel,
      symbolRange,
      llm: { model, provider, temperature, usage: llm.usage, calls: llm.callLog },
    };
    writeJsonAtomic(path.join(outputDir, "manifest.json"), manifest);
    fs.writeFileSync(path.join(outputDir, "synthesis-log.txt"), logger.text());
    console.error(`[testsynth] akzeptiert: ${artifact} -> ${outputDir}/manifest.json`);
  } finally {
    fs.rmSync(temporaryTest, { force: true });
  }
}

main().catch((error) => {
  console.error(`[testsynth] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
