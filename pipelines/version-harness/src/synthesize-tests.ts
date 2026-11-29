/**
 * Coverage-geführte Test-Synthese für Versionsupgrades.
 *
 * Ein Source-Test wird ausschließlich aus dem Before-Stand erzeugt. Danach gilt identity-first:
 * derselbe Testcode wird auf dem korrekten After-Stand geprüft und nur bei technischen
 * Versionsinkompatibilitäten mit unverändertem Orakel-Fingerprint angepasst.
 *
 * Usage:
 *   tsx src/synthesize-tests.ts <owner/repo> --symbol=<id>
 *     [--visibility=visible|hidden] [--out=<artifactDir>] [--dry-run]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Project, type Node as MorphNode } from "ts-morph";
import {
  assertProviderEnvironment,
  createLlm,
  type ProviderId,
} from "../../experiment-core/src/llm.js";
import { Logger, stripFences } from "../../experiment-core/src/io.js";
import { readJsonFile, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import {
  behaviorLiteralFingerprint,
  codeSha256,
  coverageDelta,
  coverageTargets,
  oracleFingerprint,
  profileIstanbulCoverage,
  resolveTestSynthesisConfig,
  synthesizeAdditionalTest,
  synthesizedTestPath,
  TEST_SYNTHESIS_MANIFEST_SCHEMA,
  validateSynthesizedTestCode,
  type CoverageProfile,
  type SourceRange,
  type TestArtifactRecord,
  type TestSynthesisConfig,
  type TestSynthesisManifest,
  type TestTransformation,
  type TestVisibility,
} from "../../experiment-core/src/test-synthesis.js";
import { flag, hasFlag, isRepoSlug, loadConfig, num, positional, repoSlug } from "./config.js";
import { detectTestPlan, runScoped, type ScopedRun, type SymbolOut } from "./run.js";
import { versionTestSynthesisDir } from "./test-synthesis-artifact.js";
import { synthesisWorktreesReady } from "./worktree-state.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

interface VersionSymbol extends SymbolOut {
  beforeTestFiles: string[];
}

function runDiagnostic(run: ScopedRun): string {
  return (
    [...run.collectionErrors, ...run.assertionFailures].join("\n\n") ||
    run.stderr.slice(-6000) ||
    `Testlauf fehlgeschlagen (${run.execErrorKind ?? "Assertions"})`
  );
}

function symbolRange(file: string, relative: string, symbolName: string): SourceRange {
  const content = fs.readFileSync(file, "utf8");
  const fallback = {
    file: relative,
    name: symbolName,
    startLine: 1,
    endLine: Math.max(1, content.split("\n").length),
  };
  if (/\.vue$/i.test(file) || !/\.[mc]?[jt]sx?$/i.test(file)) return fallback;
  try {
    const project = new Project({ skipAddingFilesFromTsConfig: true });
    const source = project.addSourceFileAtPath(file);
    const candidates: MorphNode[] = [
      ...source.getFunctions().filter((node) => node.getName() === symbolName),
      ...source.getClasses().filter((node) => node.getName() === symbolName),
      ...source.getInterfaces().filter((node) => node.getName() === symbolName),
      ...source.getTypeAliases().filter((node) => node.getName() === symbolName),
      ...source.getEnums().filter((node) => node.getName() === symbolName),
      ...source.getVariableDeclarations().filter((node) => node.getName() === symbolName),
    ];
    const node = candidates.sort((left, right) => left.getWidth() - right.getWidth())[0];
    return node
      ? {
          file: relative,
          name: symbolName,
          startLine: node.getStartLineNumber(),
          endLine: node.getEndLineNumber(),
        }
      : fallback;
  } catch {
    return fallback;
  }
}

function coverageProfile(options: {
  run: ScopedRun;
  benchmarkId: string;
  symbolId: string;
  side: "source" | "target";
  suite: "og" | "syn" | "all";
  root: string;
  range: SourceRange;
}): CoverageProfile {
  if (!options.run.coverageReport) {
    throw new Error(`Coverage-Report fehlt: ${runDiagnostic(options.run)}`);
  }
  return profileIstanbulCoverage({
    report: options.run.coverageReport,
    benchmarkId: options.benchmarkId,
    symbolId: options.symbolId,
    side: options.side,
    suite: options.suite,
    root: options.root,
    files: [options.range.file],
    range: options.range,
  });
}

function copyRecordArtifact(root: string, artifact: string, source: string): string {
  const destination = path.join(root, artifact);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
  return codeSha256(fs.readFileSync(destination, "utf8"));
}

async function main(): Promise<void> {
  const full = positional();
  const symbolId = flag("symbol");
  if (hasFlag("help") || hasFlag("h") || !full || !symbolId) {
    console.log(
      "Usage: tsx src/synthesize-tests.ts <owner/repo> --symbol=<id> " +
        "[--visibility=visible|hidden] [--out=<artifactDir>] [--dry-run]",
    );
    return;
  }
  if (!isRepoSlug(full)) throw new Error(`Ungültiger Repository-Slug: ${full}`);
  const cfg = loadConfig({ workRoot: flag("work"), dataRoot: flag("data") });
  const workdir = path.join(cfg.workRoot, repoSlug(full));
  const beforeDir = path.join(workdir, "before");
  const afterDir = path.join(workdir, "after");
  const symbols = readJsonFile<any>(path.join(workdir, "symbols.json"));
  const validation = readJsonFile<any>(path.join(workdir, "validation.json"));
  const symbol = symbols.symbols.find((entry: VersionSymbol) => entry.id === symbolId) as
    | VersionSymbol
    | undefined;
  if (!symbol?.runnable) throw new Error(`Symbol ist nicht lauffähig: ${symbolId}`);
  const packageRoot = symbol.packageRoot ?? ".";
  if (!synthesisWorktreesReady(workdir, packageRoot)) {
    console.error(`[testsynth] ${full}: Referenz-Worktrees werden für die Synthese rehydriert.`);
    const prepared = spawnSync(
      "npx",
      [
        "tsx",
        path.join(HERE, "validate.ts"),
        full,
        "--prepare-synthesis",
        `--work=${cfg.workRoot}`,
        `--candidates=${path.join(cfg.dataRoot, "candidates.json")}`,
      ],
      {
        cwd: path.resolve(HERE, ".."),
        env: { ...process.env, CI: "true" },
        stdio: "inherit",
      },
    );
    if (prepared.error) throw prepared.error;
    if (prepared.status !== 0 || !synthesisWorktreesReady(workdir, packageRoot)) {
      throw new Error(
        `Referenz-Worktrees konnten nicht für die Synthese vorbereitet werden (Exitcode ${prepared.status ?? "Signal"})`,
      );
    }
  }
  const beforePlan = detectTestPlan(path.resolve(beforeDir, packageRoot), symbols.runner);
  const afterPlan = detectTestPlan(path.resolve(afterDir, packageRoot), symbols.runner);
  if (beforePlan.runner === "unknown" || afterPlan.runner === "unknown") {
    throw new Error("Before-/After-Test-Runner ist nicht strukturiert ausführbar");
  }
  const timeout = num("test-timeout") ?? 600_000;
  const visibility = (flag("visibility") ?? "visible") as TestVisibility;
  const synthesisConfig: TestSynthesisConfig = resolveTestSynthesisConfig({
    visibility,
    maxCandidates: num("max-candidates"),
    maxRepairsPerCandidate: num("max-repairs"),
    stabilityRuns: num("stability-runs"),
  });
  const outputDir = path.resolve(
    flag("out") ?? versionTestSynthesisDir(cfg.dataRoot, full, symbol.id),
  );
  if (fs.existsSync(outputDir) && !hasFlag("force")) {
    throw new Error(`Synthese-Artefakt existiert bereits: ${outputDir} (--force zum Ersetzen)`);
  }

  const hash = symbol.id.lastIndexOf("#");
  const targetEntry =
    hash >= 0 ? symbol.id.slice(symbol.id.indexOf(":") + 1, hash) : symbol.afterFiles[0];
  if (!targetEntry) throw new Error("Target-Entry des Symbols fehlt");
  const symbolName = hash >= 0 ? symbol.id.slice(hash + 1) : symbol.id;
  const entryPair = symbol.filePairs.find((pair) => pair.after === targetEntry);
  if (!entryPair?.before) throw new Error("Before-Entry des Symbols ist nicht eindeutig gepaart");
  const sourceEntry = entryPair.before;
  const sourceRange = symbolRange(path.join(beforeDir, sourceEntry), sourceEntry, symbolName);
  const targetRange = symbolRange(path.join(afterDir, targetEntry), targetEntry, symbolName);
  const sourceBaselineRun = runScoped(
    beforeDir,
    beforePlan,
    symbol.beforeTestFiles,
    timeout,
    packageRoot,
    [sourceEntry],
  );
  if (!sourceBaselineRun.ok || !sourceBaselineRun.coverageReport) {
    throw new Error(`Before-OG-Baseline ist nicht grün: ${runDiagnostic(sourceBaselineRun)}`);
  }
  const targetBaselineRun = runScoped(afterDir, afterPlan, symbol.testFiles, timeout, packageRoot, [
    targetEntry,
  ]);
  if (!targetBaselineRun.ok || !targetBaselineRun.coverageReport) {
    throw new Error(`After-OG-Baseline ist nicht grün: ${runDiagnostic(targetBaselineRun)}`);
  }
  const sourceBaseline = coverageProfile({
    run: sourceBaselineRun,
    benchmarkId: symbol.id,
    symbolId: symbol.id,
    side: "source",
    suite: "og",
    root: beforeDir,
    range: sourceRange,
  });
  const targetBaseline = coverageProfile({
    run: targetBaselineRun,
    benchmarkId: symbol.id,
    symbolId: symbol.id,
    side: "target",
    suite: "og",
    root: afterDir,
    range: targetRange,
  });
  const sourceRelative = synthesizedTestPath(symbol.beforeTestFiles[0]);
  const targetRelative = synthesizedTestPath(symbol.testFiles[0]);
  const sourceTemporary = path.join(beforeDir, sourceRelative);
  const targetTemporary = path.join(afterDir, targetRelative);
  if (fs.existsSync(sourceTemporary) || fs.existsSync(targetTemporary)) {
    throw new Error("Vorgesehene Synth-Testdatei existiert bereits im Referenzbaum");
  }
  const focalCode = fs.readFileSync(path.join(beforeDir, sourceEntry), "utf8");
  const existingTests = symbol.beforeTestFiles
    .map((relative) => `// ${relative}\n${fs.readFileSync(path.join(beforeDir, relative), "utf8")}`)
    .join("\n\n");
  const uncoveredTargets = coverageTargets(sourceBaseline);
  const promptInput = {
    benchmarkId: `${full}::${symbol.id}`,
    symbolId: symbol.id,
    focalProductionPath: sourceEntry,
    focalProductionCode: focalCode,
    existingTests,
    uncoveredTargets,
  };

  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(outputDir, { recursive: true });
  if (!uncoveredTargets.length) {
    writeJsonAtomic(path.join(outputDir, "skipped.json"), {
      schemaVersion: TEST_SYNTHESIS_MANIFEST_SCHEMA,
      benchmark: "version-upgrade",
      repo: full,
      focalSymbolId: symbol.id,
      reason: "source-statement-and-branch-coverage-complete",
      coverageProfiles: [sourceBaseline, targetBaseline],
    });
    console.error(
      `[testsynth] Übersprungen: fokaler Source-Scope vollständig abgedeckt -> ${outputDir}`,
    );
    return;
  }
  if (hasFlag("dry-run")) {
    const { buildSynthesisPrompt } = await import("../../experiment-core/src/test-synthesis.js");
    const prompts = buildSynthesisPrompt(promptInput);
    fs.writeFileSync(
      path.join(outputDir, "prompt.txt"),
      `=== SYSTEM ===\n${prompts.systemPrompt}\n\n=== USER ===\n${prompts.initialPrompt}\n`,
    );
    writeJsonAtomic(path.join(outputDir, "baseline-coverage.json"), {
      source: sourceBaseline,
      target: targetBaseline,
    });
    console.error(`[testsynth] Dry-Run -> ${outputDir}`);
    return;
  }

  const provider = (flag("provider") ?? cfg.provider) as ProviderId;
  const model = flag("model") ?? cfg.model;
  const temperature = num("temp") ?? 0;
  assertProviderEnvironment([provider]);
  const logger = new Logger();
  const llm = createLlm(
    model,
    logger,
    {
      provider,
      temperature,
      maxOutputTokens: num("maxout") ?? 16_384,
      thinking: "disabled",
      reasoningEffort: "high",
      requestTimeoutMs: num("request-timeout") ?? cfg.requestTimeoutMs,
      maxAttempts: cfg.llmMaxAttempts,
      backoffBaseMs: cfg.llmBackoffBaseMs,
    },
    path.join(outputDir, "raw"),
  );

  try {
    const sourceResult = await synthesizeAdditionalTest({
      llm,
      input: promptInput,
      baselineCoverage: sourceBaseline,
      config: synthesisConfig,
      adapter: {
        async validate(code, phase) {
          fs.mkdirSync(path.dirname(sourceTemporary), { recursive: true });
          fs.writeFileSync(sourceTemporary, code);
          const run = runScoped(
            beforeDir,
            beforePlan,
            phase === "candidate" ? [...symbol.beforeTestFiles, sourceRelative] : [sourceRelative],
            timeout,
            packageRoot,
            phase === "candidate" ? [sourceEntry] : undefined,
          );
          return {
            build: !run.execError,
            pass: run.ok,
            diagnostic: run.ok ? undefined : runDiagnostic(run),
            coverage:
              phase === "candidate" && run.coverageReport
                ? coverageProfile({
                    run,
                    benchmarkId: symbol.id,
                    symbolId: symbol.id,
                    side: "source",
                    suite: "all",
                    root: beforeDir,
                    range: sourceRange,
                  })
                : null,
          };
        },
      },
    });
    if (!sourceResult.accepted) {
      writeJsonAtomic(path.join(outputDir, "rejected.json"), {
        schemaVersion: TEST_SYNTHESIS_MANIFEST_SCHEMA,
        benchmark: "version-upgrade",
        repo: full,
        focalSymbolId: symbol.id,
        config: synthesisConfig,
        attempts: sourceResult.attempts,
        funnel: sourceResult.funnel,
      });
      throw new Error("Kein Source-Synth-Test akzeptiert");
    }
    fs.writeFileSync(sourceTemporary, sourceResult.accepted.code);
    const sourceSynRun = runScoped(beforeDir, beforePlan, [sourceRelative], timeout, packageRoot, [
      sourceEntry,
    ]);
    if (!sourceSynRun.ok || !sourceSynRun.coverageReport) {
      throw new Error(`Finale Source-SYN-Messung fehlgeschlagen: ${runDiagnostic(sourceSynRun)}`);
    }
    const sourceSyn = coverageProfile({
      run: sourceSynRun,
      benchmarkId: symbol.id,
      symbolId: symbol.id,
      side: "source",
      suite: "syn",
      root: beforeDir,
      range: sourceRange,
    });

    const sourceOracle = oracleFingerprint(sourceResult.accepted.code);
    const sourceBehaviorLiterals = behaviorLiteralFingerprint(sourceResult.accepted.code);
    let targetCode = sourceResult.accepted.code;
    let transformation: TestTransformation = "identity";
    let targetAllRun: ScopedRun | null = null;
    let targetStablePasses = 0;
    let adaptationAttempts = 0;
    let lastDiagnostic = "";
    const validateTarget = (): boolean => {
      fs.mkdirSync(path.dirname(targetTemporary), { recursive: true });
      fs.writeFileSync(targetTemporary, targetCode);
      targetAllRun = runScoped(
        afterDir,
        afterPlan,
        [...symbol.testFiles, targetRelative],
        timeout,
        packageRoot,
        [targetEntry],
      );
      if (!targetAllRun.ok) {
        lastDiagnostic = runDiagnostic(targetAllRun);
        return false;
      }
      targetStablePasses = 0;
      for (let runIndex = 1; runIndex <= synthesisConfig.stabilityRuns; runIndex++) {
        const stable = runScoped(afterDir, afterPlan, [targetRelative], timeout, packageRoot);
        if (!stable.ok) {
          lastDiagnostic = runDiagnostic(stable);
          return false;
        }
        targetStablePasses++;
      }
      return true;
    };
    let targetAccepted = validateTarget();
    while (!targetAccepted && adaptationAttempts < synthesisConfig.maxRepairsPerCandidate) {
      adaptationAttempts++;
      const adapted =
        stripFences(
          await llm(
            "You adapt one existing test across a framework version upgrade. Return only the complete test file.",
            `The identity copy of this Before test does not pass on the correct After reference.\n\n` +
              `Test:\n\`\`\`\n${targetCode}\n\`\`\`\n\nFailure:\n\`\`\`\n${lastDiagnostic.slice(0, 6000)}\n\`\`\`\n\n` +
              `Make only technical version-related changes (imports, setup, act/await, scheduler or renamed test APIs). ` +
              `Keep the same stimulus, matcher set, expected values, assertion count and assertion strength. ` +
              `Do not modify production code. Return only the complete test file.`,
            `testsynth-version-adapter#${adaptationAttempts}`,
          ),
        ).trim() + "\n";
      const staticValidation = validateSynthesizedTestCode(adapted);
      if (
        !staticValidation.ok ||
        JSON.stringify(oracleFingerprint(adapted)) !== JSON.stringify(sourceOracle) ||
        JSON.stringify(behaviorLiteralFingerprint(adapted)) !==
          JSON.stringify(sourceBehaviorLiterals)
      ) {
        lastDiagnostic = !staticValidation.ok
          ? staticValidation.reasons.join("; ")
          : "Orakel-, Eingabe- oder Erwartungsliterale wurden verändert";
        continue;
      }
      targetCode = adapted;
      transformation = "version-adapted";
      targetAccepted = validateTarget();
    }
    if (!targetAccepted) {
      throw new Error(`Kein valides Target-Gegenstück: ${lastDiagnostic}`);
    }
    fs.writeFileSync(targetTemporary, targetCode);
    const finalTargetAllRun = runScoped(
      afterDir,
      afterPlan,
      [...symbol.testFiles, targetRelative],
      timeout,
      packageRoot,
      [targetEntry],
    );
    if (!finalTargetAllRun.ok || !finalTargetAllRun.coverageReport) {
      throw new Error(
        `Finale Target-ALL-Messung fehlgeschlagen: ${runDiagnostic(finalTargetAllRun)}`,
      );
    }
    const targetSynRun = runScoped(afterDir, afterPlan, [targetRelative], timeout, packageRoot, [
      targetEntry,
    ]);
    if (!targetSynRun.ok || !targetSynRun.coverageReport) {
      throw new Error(`Finale Target-SYN-Messung fehlgeschlagen: ${runDiagnostic(targetSynRun)}`);
    }
    const targetSyn = coverageProfile({
      run: targetSynRun,
      benchmarkId: symbol.id,
      symbolId: symbol.id,
      side: "target",
      suite: "syn",
      root: afterDir,
      range: targetRange,
    });
    const targetAll = coverageProfile({
      run: finalTargetAllRun,
      benchmarkId: symbol.id,
      symbolId: symbol.id,
      side: "target",
      suite: "all",
      root: afterDir,
      range: targetRange,
    });

    const records: TestArtifactRecord[] = [];
    for (const [side, files, tree] of [
      ["source", symbol.beforeTestFiles, beforeDir],
      ["target", symbol.testFiles, afterDir],
    ] as const) {
      files.forEach((relative, index) => {
        const artifact = `${side}/original/${relative.replaceAll("\\", "/")}`;
        records.push({
          testId: `og:${symbol.id}:${side}:${String(index + 1).padStart(3, "0")}`,
          lineageId: `og:${symbol.id}:${side}:${String(index + 1).padStart(3, "0")}`,
          benchmarkId: symbol.id,
          origin: "original",
          side,
          transformation: side === "source" ? "none" : "version-adapted",
          parentTestId: null,
          focalSymbolId: symbol.id,
          executionPath: relative,
          artifact,
          testSha256: copyRecordArtifact(outputDir, artifact, path.join(tree, relative)),
          visibilityToMigration: side === "source" ? "hidden" : "hidden",
        });
      });
    }
    const sourceArtifact = `source/synthesized/${sourceRelative.replaceAll("\\", "/")}`;
    const targetArtifact = `target/synthesized/${targetRelative.replaceAll("\\", "/")}`;
    const lineageId = `syn:${symbol.id}:001`;
    const sourceRecord: TestArtifactRecord = {
      testId: `${lineageId}:source`,
      lineageId,
      benchmarkId: symbol.id,
      origin: "synthesized",
      side: "source",
      transformation: "none",
      parentTestId: null,
      focalSymbolId: symbol.id,
      executionPath: sourceRelative,
      artifact: sourceArtifact,
      testSha256: copyRecordArtifact(outputDir, sourceArtifact, sourceTemporary),
      visibilityToMigration: visibility,
      generator: {
        method: synthesisConfig.method,
        model,
        promptVersion: synthesisConfig.promptVersion,
        temperature,
        candidate: sourceResult.accepted.candidate,
        repair: sourceResult.accepted.repair,
      },
      validation: {
        build: true,
        assertive: true,
        referencePass: true,
        stableRuns: synthesisConfig.stabilityRuns,
        stablePasses: sourceResult.accepted.validation.stablePasses,
        coverageIncreasing: true,
      },
      coverageDelta: sourceResult.accepted.coverageDelta,
    };
    const targetRecord: TestArtifactRecord = {
      ...sourceRecord,
      testId: `${lineageId}:target`,
      side: "target",
      transformation,
      parentTestId: sourceRecord.testId,
      executionPath: targetRelative,
      artifact: targetArtifact,
      testSha256: copyRecordArtifact(outputDir, targetArtifact, targetTemporary),
      visibilityToMigration: "hidden",
      validation: {
        ...sourceRecord.validation!,
        stablePasses: targetStablePasses,
        coverageIncreasing:
          coverageDelta(targetBaseline, targetAll).newlyCoveredPointIds.length > 0,
      },
      coverageDelta: coverageDelta(targetBaseline, targetAll),
    };
    records.push(sourceRecord, targetRecord);
    const manifest: TestSynthesisManifest & {
      repo: string;
      beforeSha: string;
      afterSha: string;
      sourceRange: SourceRange;
      targetRange: SourceRange;
      targetAdaptationAttempts: number;
      llm: unknown;
    } = {
      schemaVersion: TEST_SYNTHESIS_MANIFEST_SCHEMA,
      benchmark: "version-upgrade",
      benchmarkId: `${full}::${symbol.id}`,
      focalSymbolId: symbol.id,
      repo: full,
      beforeSha: validation.before.sha,
      afterSha: validation.after.sha,
      generatedAt: new Date().toISOString(),
      config: synthesisConfig,
      records,
      coverageProfiles: [
        sourceBaseline,
        sourceSyn,
        sourceResult.accepted.coverage,
        targetBaseline,
        targetSyn,
        targetAll,
      ],
      attempts: sourceResult.attempts,
      funnel: sourceResult.funnel,
      sourceRange,
      targetRange,
      targetAdaptationAttempts: adaptationAttempts,
      llm: { model, provider, temperature, usage: llm.usage, calls: llm.callLog },
    };
    writeJsonAtomic(path.join(outputDir, "manifest.json"), manifest);
    fs.writeFileSync(path.join(outputDir, "synthesis-log.txt"), logger.text());
    console.error(
      `[testsynth] akzeptiertes Testpaar (${transformation}) -> ${outputDir}/manifest.json`,
    );
  } finally {
    fs.rmSync(sourceTemporary, { force: true });
    fs.rmSync(targetTemporary, { force: true });
  }
}

main().catch((error) => {
  console.error(`[testsynth] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
