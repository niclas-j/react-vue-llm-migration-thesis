/**
 * Phase-1-CLI (Portier-Harness): rekonstruiert das Ziel-Scaffold, portiert die Tests automatisch
 * (Budget A), prüft C2/C3/C4 und versiegelt vollständig positive Artefakte ohne menschlichen
 * Zwischenschritt.
 *
 * Konfiguration über portierung/config.json (Flags überschreiben einzeln).
 * Usage: tsx portierung/port-run.ts <bundleDir> [--config=<pfad>] [--provider=…] [--model=…]
 *        [--maxout=8192] [--capN=10] [--capM=3] [--sealed=<root>] [--cache=<root>]
 *        [--helper-cache=off|<root>]   (Standard: <cache-root>/ported-helpers — ein Helfer-Port je Repo)
 *        [--provider-routing=<json>]   (nur openrouter, z. B. {"sort":"throughput"})
 *        [--quellrepo=<checkout>]      (Quellrepo am Pin: Bereitstellungsversionen aus dessen Lockfile)
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Logger, sha256 } from "../shared/io.js";
import { loadBundle, portTargets } from "../shared/bundle.js";
import { deriveTargetForm, writeTargetForm } from "./zielform.js";
import { createLlm } from "../shared/llm.js";
import { gitState } from "../shared/git.js";
import {
  cleanScaffold,
  writeAgnostic,
  writeAmbientDts,
  writeProjectConfig,
  writeStubTree,
} from "../shared/scaffold.js";
import {
  ensureFakeIndexedDb,
  ensureJestDomSetup,
  ensureScaffoldDeps,
  setupNodeModules,
} from "../shared/deps.js";
import { knownClosureDefect, typecheckAsync } from "../shared/runner.js";
import { writeTestSetupTransfer } from "../shared/test-setup-transfer.js";
import { provisionScaffold, readSourceManifest } from "../shared/provisioning.js";
import {
  applyTestTransforms,
  STANDARD_TEST_TRANSFORMS,
  TestTransformInvariantError,
  type TestTransformResult,
} from "../shared/test-transforms.js";
import { transformContextFor } from "../shared/testport-lint.js";
import { frozenTestPaths } from "../shared/freeze.js";
import { loadPortierungConfig } from "../shared/config.js";
import {
  llmOptionsFromConfig,
  parseProviderRoutingFlag,
} from "../../experiment-core/src/config.js";
import type { ProviderId, ReasoningEffort } from "../../experiment-core/src/llm.js";
import { codeSha256, type TestArtifactRecord } from "../../experiment-core/src/test-synthesis.js";
import {
  formatInfrastructureAbort,
  prepareHarnessTempEnvironment,
} from "../../experiment-core/src/infrastructure.js";
import {
  portTests,
  c2StubFail,
  c3StructurePreserved,
  c4ContractPreserved,
  c5SnapshotReference,
  FRAMEWORK_PORT_GATE_VERSION,
  FRAMEWORK_PORT_PROMPT_VERSION,
  unsupportedFrameworkTestRunner,
} from "./port.js";
import { sealBundle } from "./seal.js";
import {
  bewerteTypecheck,
  pruefeMitReparatur,
  vorbedingungNote,
  vorbedingungNoteMitReparatur,
  type TypecheckVorbedingung,
} from "./typecheck-vorbedingung.js";
import { loadFixedHelpers, storePortedHelpers, type HelperLookup } from "./helper-cache.js";

const argv = process.argv.slice(2);
const bundleDir = path.resolve(argv.find((a) => !a.startsWith("--")) ?? "");
const configPath = argv.find((a) => a.startsWith("--config="))?.slice(9);
const cacheRoot = argv.find((a) => a.startsWith("--cache="))?.slice(8);
const helperCacheFlag = argv.find((a) => a.startsWith("--helper-cache="))?.slice(15);
const sourceRepoFlag = argv.find((a) => a.startsWith("--quellrepo="))?.slice(12);
// Doppel-Budget (Protokoll 08 P6): --capA ist entfallen, keine stille Übernahme.
if (argv.some((a) => a.startsWith("--capA="))) {
  console.error(
    "--capA ist entfallen (Doppel-Budget, Protokoll 08). Nutze stattdessen --capN (LLM-Calls) und --capM (Testausführungen).",
  );
  process.exit(1);
}
const capNFlag = argv.find((a) => a.startsWith("--capN="))?.slice(7);
const capMFlag = argv.find((a) => a.startsWith("--capM="))?.slice(7);
const maxOutputTokensFlag = argv.find((a) => a.startsWith("--maxout="))?.slice(9);
const providerRoutingFlag = argv.find((a) => a.startsWith("--provider-routing="))?.slice(19);
const reasoningMaxTokensFlag = argv.find((a) => a.startsWith("--reasoning-max-tokens="))?.slice(23);
const cfg = loadPortierungConfig(
  {
    provider: argv.find((a) => a.startsWith("--provider="))?.slice(11) as ProviderId | undefined,
    model: argv.find((a) => a.startsWith("--model="))?.slice(8),
    thinking: argv.find((a) => a.startsWith("--thinking="))?.slice(11) as
      | "enabled"
      | "disabled"
      | undefined,
    reasoningEffort: argv.find((a) => a.startsWith("--reasoning-effort="))?.slice(19) as
      | ReasoningEffort
      | undefined,
    reasoningMaxTokens: reasoningMaxTokensFlag ? Number(reasoningMaxTokensFlag) : undefined,
    maxOutputTokens: maxOutputTokensFlag ? Number(maxOutputTokensFlag) : undefined,
    budgetN: capNFlag ? Number(capNFlag) : undefined,
    budgetM: capMFlag ? Number(capMFlag) : undefined,
    sealedRoot: argv.find((a) => a.startsWith("--sealed="))?.slice(9),
    providerRouting: providerRoutingFlag
      ? parseProviderRoutingFlag(providerRoutingFlag)
      : undefined,
  },
  configPath,
);

if (!bundleDir || !fs.existsSync(bundleDir)) {
  console.error(
    "Usage: tsx portierung/port-run.ts <bundleDir> [--config=<pfad>] [--provider=…] [--model=…] [--maxout=8192] [--reasoning-max-tokens=n] [--capN=10] [--capM=3] [--sealed=<root>] [--cache=<root>] [--helper-cache=off|<root>] [--quellrepo=<checkout am Pin>]",
  );
  process.exit(1);
}

// Target-Einträge des Testvertrags stammen aus einer früheren Portierung desselben Bündels und
// referenzieren deren Hashes; die Portierung erzeugt sie nach bestandenen Gates neu.
resetTargetContractRecords(bundleDir);
// Neue Ports erhalten die Zielform react→vue (portierung/zielform.ts) vor dem ersten Laden.
writeTargetForm(bundleDir, deriveTargetForm(loadBundle(bundleDir)));
const ctx = loadBundle(bundleDir);
// Quell-Checkout am Pin: Versionen der Bereitstellung exakt aus dessen Lockfile (wie im Reseal);
// ohne Checkout gelten thirdparty.json, Manifest-Range bzw. Fallback (Vermerk im Seal-Meta).
const sourceManifest = sourceRepoFlag
  ? readSourceManifest(path.resolve(sourceRepoFlag), ctx.meta?.provenance?.packageRoot ?? ".")
  : null;
const logger = new Logger();
const log = (s: string) => logger.log(s);
// Budget-A-LLM-Calls roh dumpen (Protokoll 09): <bundleDir>/raw/portierung/llm/… — die
// Portierungs-Provenienz wandert bewusst mit ins versiegelte Bündel (seal.ts EXCLUDE lässt raw/ zu).
const llm = createLlm(
  cfg.model,
  logger,
  llmOptionsFromConfig(cfg),
  path.join(bundleDir, "raw", "portierung"),
);

function resetTargetContractRecords(dir: string): void {
  const contractPath = path.join(dir, "test-contract.json");
  if (!fs.existsSync(contractPath)) return;
  const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  if (!Array.isArray(contract?.records)) return;
  const sourceOnly = contract.records.filter(
    (record: TestArtifactRecord) => record.side !== "target",
  );
  if (sourceOnly.length === contract.records.length) return;
  fs.writeFileSync(
    contractPath,
    JSON.stringify({ ...contract, records: sourceOnly }, null, 2) + "\n",
  );
}

// Typecheck-Vorbedingung des Stub-Arbeitsbereichs: vor dem ersten Provider-Call und erneut mit den
// portierten Tests. Steht in jedem port-result.json ab dem Zeitpunkt der ersten Prüfung.
// `vorPortierung` ist der Stand nach einer Reparatur; `vorReparatur` und `noCheckFiles` stehen
// nur dort, wo Dateien aus der Typprüfung genommen wurden.
const typecheckBericht: {
  vorReparatur?: TypecheckVorbedingung;
  noCheckFiles?: string[];
  vorPortierung?: TypecheckVorbedingung;
  nachPortierung?: TypecheckVorbedingung;
} = {};

function write(status: string, extra: Record<string, any>) {
  const out = {
    schemaVersion: "port-v2",
    gateVersion: FRAMEWORK_PORT_GATE_VERSION,
    promptVersion: FRAMEWORK_PORT_PROMPT_VERSION,
    artifactId: ctx.meta.artifactId,
    status,
    model: cfg.model,
    config: cfg,
    harnessGit: gitState(),
    direction: ctx.meta.direction,
    stufe: ctx.stufe,
    sourceFramework: ctx.sourceFw,
    targetFramework: ctx.targetFw,
    portedAt: new Date().toISOString(),
    portPairs: portTargets(ctx).map((p) => ({
      sourceRel: p.rel,
      targetRel: p.target,
      isTest: ctx.isTestRel(p.rel),
    })),
    ...(Object.keys(typecheckBericht).length ? { typecheckVorbedingung: typecheckBericht } : {}),
    ...extra,
  };
  fs.writeFileSync(path.join(bundleDir, "port-result.json"), JSON.stringify(out, null, 2));
  fs.writeFileSync(path.join(bundleDir, "port-log.txt"), logger.text());
}

function appendTargetContractRecords(): void {
  if (!ctx.testContract) return;
  const sourceByArtifact = new Map(
    ctx.testContract.records
      .filter((record) => record.side === "source")
      .map((record) => [record.artifact.replace(/^tests\//, ""), record]),
  );
  const targetRecords: TestArtifactRecord[] = portTargets(ctx)
    .filter((port) => ctx.isTestRel(port.rel))
    .map((port) => {
      const source = sourceByArtifact.get(port.rel);
      if (!source) throw new Error(`Testvertrag enthält keinen Source-Eintrag für ${port.rel}`);
      const targetFile = path.join(ctx.scaffold, port.target);
      return {
        ...source,
        testId: source.testId.endsWith(":source")
          ? source.testId.replace(/:source$/, ":target")
          : `${source.testId}:target`,
        side: "target" as const,
        transformation: "framework-ported" as const,
        parentTestId: source.testId,
        artifact: `target_scaffold/${port.target.replaceAll("\\", "/")}`,
        testSha256: codeSha256(fs.readFileSync(targetFile, "utf8")),
        visibilityToMigration: "hidden" as const,
        validation: source.validation
          ? {
              ...source.validation,
              // Der Framework-Benchmark besitzt keine korrekte Target-Referenzimplementation.
              referencePass: null,
              stableRuns: 0,
              stablePasses: 0,
              coverageIncreasing: null,
            }
          : undefined,
      };
    });
  fs.writeFileSync(
    path.join(ctx.bundleDir, "test-contract.json"),
    JSON.stringify(
      {
        ...ctx.testContract,
        records: [
          ...ctx.testContract.records.filter((record) => record.side !== "target"),
          ...targetRecords,
        ],
      },
      null,
      2,
    ) + "\n",
  );
}

async function main() {
  prepareHarnessTempEnvironment();
  log(`\n=== Portierung ${ctx.meta.artifactId} ===`);
  log(
    `Stufe ${ctx.stufe} · ${ctx.sourceFw} -> ${ctx.targetFw} · ${ctx.srcNumTests} Tests / ${ctx.srcNumAssert} Assertions (Quelle)`,
  );
  log(
    `Closure: ${ctx.coupledFiles.length} gekoppelt + ${ctx.agnosticFiles.length} agnostisch · Tests: ${ctx.specBundle.length} + ${ctx.helperBundle.length} Helfer · Modell: ${cfg.model} · Budget A n_A=${cfg.budgetN}/m_A=${cfg.budgetM}`,
  );

  const defect = knownClosureDefect(ctx.meta);
  if (defect) {
    log(`\n[0] Closure-Defekt (unauflösbar = ${defect}) -> ausgeschlossen (Q3.4).`);
    write("excluded", { note: `closure-defekt: ${defect}` });
    return;
  }
  const unsupportedRunner = unsupportedFrameworkTestRunner(ctx);
  if (unsupportedRunner) {
    log(
      `\n[0a] Nicht unterstützter Test-Runner (${unsupportedRunner}) -> ausgeschlossen, kein Provider-Call.`,
    );
    write("excluded", { note: `unsupported-test-runner: ${unsupportedRunner}` });
    return;
  }
  cleanScaffold(ctx.scaffold);
  writeTestSetupTransfer(ctx, logger);
  ensureJestDomSetup(ctx, logger);
  ensureFakeIndexedDb(ctx, logger);
  writeProjectConfig(ctx);
  writeAmbientDts(ctx);
  const agnostic = writeAgnostic(ctx, logger);
  writeStubTree(ctx);
  if (agnostic.prunedImports.length) {
    log(
      `\n[0a] ${agnostic.prunedImports.length} Import(e) ohne Ziel aus Barrel-Dateien entfernt ` +
        `(${agnostic.prunedImports.join(", ")}).`,
    );
  }
  if (agnostic.missingImports.length) {
    const list = agnostic.missingImports.join(", ");
    log(`\n[0a] Wert-Importe ohne Ziel in der Closure: ${list} -> ausgeschlossen (Q3.4).`);
    write("excluded", { note: `closure-defekt: ${list}` });
    return;
  }

  // node_modules bereitstellen (dep-gekeyter Cache) — inkl. agnostischer Closure-Third-Party-Deps
  // und testseitig importierter devDependencies (deps.ts Kopfkommentar (2)). Bisher setzte die
  // Portierung ein bereits vorhandenes node_modules stillschweigend voraus; auf einem frischen
  // Bündel scheiterten C2/C3 sonst spurios (Vitest/tsc ohne Deps).
  const depProv = ensureScaffoldDeps(ctx, logger);
  if (depProv.unresolvable.length) {
    const list = depProv.unresolvable.join(", ");
    log(
      `\n[0a] Scaffold-Dep(s) ohne pinbare Version (vermutlich Workspace-/tsconfig-Alias des ` +
        `Quellrepos, Closure unvollständig): ${list} -> ausgeschlossen (Q3.4-analog).`,
    );
    write("excluded", { note: `scaffold-dep unauflösbar: ${list}` });
    return;
  }
  provisionScaffold(ctx, logger, sourceManifest);
  log("\n[0b] node_modules …");
  if (
    !setupNodeModules(
      ctx.scaffold,
      ctx.targetFw,
      cacheRoot ? path.resolve(cacheRoot) : path.dirname(bundleDir),
      logger,
    )
  ) {
    write("error", { note: "npm install fehlgeschlagen (Scaffold-Deps)" });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (npm install) ===");
    return;
  }

  // Der Löser muss denselben Typecheck bestehen, darf wörtlich übernommene Dateien aber nicht
  // ändern. Eine Diagnose dort nimmt die Datei aus der Typprüfung (wie die Reparatur des
  // Datensatzbaus); genügt das nicht, ist die Aufgabe unbestehbar -> Ausschluss vor dem ersten Call.
  log("\n[0c] Typecheck-Vorbedingung (Stub-Arbeitsbereich) …");
  const pruefung = await pruefeMitReparatur(ctx, bundleDir, () =>
    typecheckAsync(ctx.scaffold, ctx.targetFw),
  );
  typecheckBericht.vorPortierung = pruefung.ergebnis;
  if (pruefung.vorReparatur) {
    typecheckBericht.vorReparatur = pruefung.vorReparatur;
    typecheckBericht.noCheckFiles = pruefung.noCheckFiles;
    log(
      `  ${pruefung.noCheckFiles.length} Datei(en) ohne Typprüfung: ${pruefung.noCheckFiles.join(", ")}`,
    );
  }
  if (!pruefung.ergebnis.ok) {
    const note = vorbedingungNoteMitReparatur(pruefung);
    log(`  ${note} -> ausgeschlossen.`);
    write("excluded", { note });
    return;
  }
  if (typecheckBericht.vorPortierung.stubBedingt.length)
    log(
      `  ${typecheckBericht.vorPortierung.stubBedingt.length} Diagnose(n) hängen allein an Stub-Symbolen -> ausgewiesen, nicht bewertet.`,
    );

  const ports = portTargets(ctx);
  const synthPorts = ports.filter((port) => ctx.testOrigin(port.rel) === "synthesized");
  const originalPorts = ports.filter((port) => ctx.testOrigin(port.rel) === "original");

  const helperCacheOptions =
    helperCacheFlag === "off"
      ? null
      : {
          root: helperCacheFlag
            ? path.resolve(helperCacheFlag)
            : cacheRoot
              ? path.resolve(cacheRoot)
              : path.dirname(bundleDir),
          model: cfg.model,
          promptVersion: FRAMEWORK_PORT_PROMPT_VERSION,
          gateVersion: FRAMEWORK_PORT_GATE_VERSION,
        };
  const helperPorts = originalPorts.filter((port) => !ctx.isTestRel(port.rel));
  const helperLookup: HelperLookup = helperCacheOptions
    ? loadFixedHelpers(ctx, helperPorts, helperCacheOptions, logger)
    : { fixed: [], misses: [] };
  const sharedHelpers = helperPorts.map((port) => {
    const fixed = helperLookup.fixed.find((h) => h.target === port.target);
    const miss = helperLookup.misses.find((m) => m.helper.target === port.target);
    return {
      targetRel: port.target,
      cacheKey: fixed?.cacheKey ?? miss?.cacheKey ?? null,
      reused: Boolean(fixed),
      portedBy: fixed?.portedBy ?? null,
      reason: miss?.reason ?? null,
    };
  });

  log("\n[1] OG-Portierung (Budget A) …");
  const baOriginal = await portTests(
    ctx,
    llm,
    logger,
    cfg.budgetN,
    cfg.budgetM,
    originalPorts,
    "portierung-og",
    helperLookup.fixed,
  );
  if (!baOriginal.ported) {
    write("failed", {
      sharedHelpers,
      budgetA: { original: baOriginal, synthesized: null },
      note: "Budget A erschöpft: OG-Testcode nicht ausführbar",
    });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (Budget A) ===");
    return;
  }
  const baSynthesized = synthPorts.length
    ? await portTests(
        ctx,
        llm,
        logger,
        cfg.budgetN,
        cfg.budgetM,
        synthPorts,
        "portierung-syn",
        [],
        ports.map((port) => port.target),
      )
    : null;
  if (baSynthesized && !baSynthesized.ported) {
    write("failed", {
      sharedHelpers,
      budgetA: { original: baOriginal, synthesized: baSynthesized },
      note: "Budget A erschöpft: Synth-Testcode nicht ausführbar",
    });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (Synth-Budget A) ===");
    return;
  }
  const ba = { original: baOriginal, synthesized: baSynthesized };

  // Deterministische Nacharbeit vor den Gates (Gate v9): Testtransformationen auf die portierten
  // Dateien, dann Bereitstellung der Pakete, die erst der Port anspricht (vi.mock, Imports).
  const transformContext = transformContextFor(ctx);
  let testTransforms: { file: string; applied: TestTransformResult["applied"] }[];
  try {
    testTransforms = ports.flatMap((port) => {
      const file = path.join(ctx.scaffold, port.target);
      if (!/\.[mc]?[jt]sx?$/.test(port.target) || !fs.existsSync(file)) return [];
      const before = fs.readFileSync(file, "utf8");
      const result = applyTestTransforms(
        before,
        STANDARD_TEST_TRANSFORMS,
        transformContext(port.target),
      );
      if (!result.applied.length) return [];
      fs.writeFileSync(file, result.code);
      log(
        `  Testtransformation ${port.target}: ${result.applied.map((a) => `${a.kind}×${a.count}`).join(", ")}`,
      );
      return [{ file: port.target, applied: result.applied }];
    });
  } catch (error) {
    // Invariantenverletzung der Transformation: Aufgabe begründet ausschließen statt abzubrechen.
    if (!(error instanceof TestTransformInvariantError)) throw error;
    const note = `Testtransformation abgelehnt: ${(error as Error).message}`;
    log(`\n[3t] ${note} -> ausgeschlossen.`);
    write("excluded", { sharedHelpers, budgetA: ba, note });
    return;
  }
  const provisioning = provisionScaffold(ctx, logger, sourceManifest);
  if (
    provisioning.installed.length &&
    !setupNodeModules(
      ctx.scaffold,
      ctx.targetFw,
      cacheRoot ? path.resolve(cacheRoot) : path.dirname(bundleDir),
      logger,
    )
  ) {
    write("error", { note: "npm install fehlgeschlagen (Bereitstellung nach dem Port)" });
    return;
  }

  // Entwurfs-Hashes: Snapshot des Auto-Ports, sobald der Testcode ausführbar ist. C2/C3 verändern
  // die portierten Testdateien nicht; der Snapshot dokumentiert den exakt versiegelten Auto-Port.
  const draftHashes: Record<string, string> = {};
  for (const t of frozenTestPaths(ctx)) {
    const fp = path.join(ctx.scaffold, t);
    if (fs.existsSync(fp)) draftHashes[t] = sha256(fs.readFileSync(fp, "utf8"));
  }

  log("\n[2] C2 Stub-Fail …");
  const c2 = c2StubFail(ctx, logger);
  if (!c2.ok) {
    write("failed", {
      sharedHelpers,
      budgetA: ba,
      c2,
      draftHashes,
      note: c2.failureReason ?? "C2 verletzt",
    });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (C2) ===");
    return;
  }
  const synthTargetTests = synthPorts
    .filter((port) => ctx.isTestRel(port.rel))
    .map((port) => port.target);
  const c2Synthesized = synthTargetTests.length ? c2StubFail(ctx, logger, synthTargetTests) : null;
  if (c2Synthesized && !c2Synthesized.ok) {
    write("failed", {
      sharedHelpers,
      budgetA: ba,
      c2,
      c2Synthesized,
      draftHashes,
      note: "C2 verletzt: Synth-Tests vacuous gegen Stub",
    });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (Synth-C2) ===");
    return;
  }

  log("\n[3] C3 Strukturerhalt …");
  const c3 = c3StructurePreserved(ctx, logger);
  if (!c3.ok) {
    write("failed", { sharedHelpers, budgetA: ba, c2, c3, draftHashes, note: "C3 verletzt" });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (C3) ===");
    return;
  }
  const c3Synthesized = synthPorts.length ? c3StructurePreserved(ctx, logger, synthPorts) : null;
  if (c3Synthesized && !c3Synthesized.ok) {
    write("failed", {
      sharedHelpers,
      budgetA: ba,
      c2,
      c2Synthesized,
      c3,
      c3Synthesized,
      draftHashes,
      note: "C3 verletzt: Synth-Test-Struktur nicht erhalten",
    });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (Synth-C3) ===");
    return;
  }
  log("\n[3b] C4 Vertragstreue …");
  const c4 = c4ContractPreserved(ctx, logger);
  if (!c4.ok) {
    write("failed", {
      sharedHelpers,
      budgetA: ba,
      c2,
      c2Synthesized,
      c3,
      c3Synthesized,
      c4,
      draftHashes,
      note: "C4 verletzt: Vertragstreue (Schnittstelle/Casts/Literale)",
    });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (C4) ===");
    return;
  }
  log("\n[3c] C5 Snapshot-Referenz …");
  const c5 = c5SnapshotReference(ctx, logger);
  if (!c5.ok) {
    write("failed", {
      sharedHelpers,
      budgetA: ba,
      c2,
      c2Synthesized,
      c3,
      c3Synthesized,
      c4,
      c5,
      draftHashes,
      note: "C5: Snapshot-Referenz fehlt",
    });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (C5) ===");
    return;
  }

  log("\n[3d] Typecheck-Vorbedingung (Stub-Arbeitsbereich mit portierten Tests) …");
  writeStubTree(ctx);
  typecheckBericht.nachPortierung = bewerteTypecheck(
    ctx,
    await typecheckAsync(ctx.scaffold, ctx.targetFw),
    ports.map((port) => port.target),
  );
  if (!typecheckBericht.nachPortierung.ok) {
    write("failed", {
      sharedHelpers,
      budgetA: ba,
      c2,
      c2Synthesized,
      c3,
      c3Synthesized,
      c4,
      c5,
      draftHashes,
      note: vorbedingungNote(typecheckBericht.nachPortierung),
    });
    log("\n=== ENTWURF: FEHLGESCHLAGEN (Typecheck-Vorbedingung) ===");
    return;
  }

  appendTargetContractRecords();
  const storedHelpers = helperCacheOptions
    ? storePortedHelpers(ctx, helperLookup.misses, helperCacheOptions, logger)
    : [];

  write("gates-passed", {
    sharedHelpers,
    storedHelpers,
    budgetA: ba,
    testTransforms,
    provisioning,
    c2,
    c2Synthesized,
    c3,
    c3Synthesized,
    c4,
    c5,
    draftHashes,
  });
  log("\n[4] Automatisch versiegeln …");
  const sealed = sealBundle(ctx, {
    model: cfg.model,
    sealedRoot: cfg.sealedRoot,
    config: cfg,
  });
  if (!sealed.ok) {
    write(sealed.alreadySealed ? "skipped" : "failed", {
      sharedHelpers,
      storedHelpers,
      budgetA: ba,
      c2,
      c2Synthesized,
      c3,
      c3Synthesized,
      c4,
      c5,
      draftHashes,
      note: `Versiegelung abgelehnt: ${sealed.error}`,
    });
    log(`\n=== PORTIERUNG: FEHLGESCHLAGEN (Seal: ${sealed.error}) ===`);
    return;
  }
  write("sealed", {
    sharedHelpers,
    storedHelpers,
    budgetA: ba,
    testTransforms,
    provisioning,
    c2,
    c2Synthesized,
    c3,
    c3Synthesized,
    c4,
    c5,
    draftHashes,
    sealId: sealed.sealId,
    sealedDir: sealed.sealedDir,
  });
  log(
    `\n=== PORTIERUNG ABGESCHLOSSEN: C2+C3+C4+C5 bestanden, ${Object.keys(draftHashes).length} Testdatei(en) automatisch versiegelt -> ${sealed.sealedDir} ===`,
  );
}

main().catch((e) => {
  const message = formatInfrastructureAbort(e);
  write("error", { note: message });
  console.error(message);
  process.exit(1);
});
