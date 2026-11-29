/**
 * Modellfreie Neuversiegelung eines versiegelten Bündels mit den aktuellen Gates: Test-Setup-Transfer
 * aus dem Quellrepo nachrüsten, Scaffold-Konfiguration neu schreiben, C2/C3/C4 erneut prüfen und in
 * einen separaten Seal-Root versiegeln. Die eingefrorenen Testdateien bleiben byte-identisch; die
 * Port-Herkunft (Modell, Kosten, Budget A) bleibt erhalten und bekommt nur einen Reseal-Vermerk.
 * Das Eingangsbündel wird nie verändert; scheitert ein Gate, entsteht keine Ausgabe.
 *
 * Zwei weitere, ebenfalls modellfreie Arten (Vermerk `kind` im Reseal-Eintrag):
 * - `closure-rederive` (`--rederive=<discovery.json>`): Closure mit dem aktuellen Extraktor neu
 *   ableiten und frisch materialisieren, portierte Tests/Helfer byte-identisch übernehmen.
 * - `test-transform` (`--transform=<art,…>`): deterministische, assertionserhaltende
 *   Umformungen der eingefrorenen Testdateien (shared/test-transforms.ts); vorher/nachher-Hashes
 *   je Datei stehen im Vermerk. `standard` steht für STANDARD_TEST_TRANSFORMS und versiegelt auch
 *   Seals ohne anwendbare Transformation neu (Reseal aller Seals mit Gate v9).
 * - `target-form` (`--zielform`): Zielform react→vue ableiten (portierung/zielform.ts,
 *   `meta.targetForm`), Neutral-Stubs der betroffenen Module als `.ts` neu schreiben und Importe
 *   eingefrorener Tests sowie agnostischer Module auf die neuen Ziele nachziehen; maßgeblich ist der
 *   gleichnamige Import im Quelltest (auch für Namenskollisionen wie `divider.ts`/`divider.tsx`).
 *   Geänderte Importe mit vorher/nachher-Hashes je Datei stehen im Vermerk.
 *
 * Jede Art stellt zusätzlich fehlende Pakete bereit (shared/provisioning.ts; Versionen aus
 * thirdparty.json bzw. dem Repo-Checkout am Pin); Installationen und Paket-Stubs stehen unter
 * `provisioning` im Vermerk.
 *
 * Usage: tsx portierung/reseal.ts <sealDir> <repoCheckout> --out=<sealRoot> [--cache=<root>]
 *        [--allow-commit-mismatch] [--rederive=<discovery.json>] [--transform=<art,…>] [--zielform]
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadBundle, type BundleContext } from "../shared/bundle.js";
import {
  ensureFakeIndexedDb,
  ensureJestDomSetup,
  ensureScaffoldDeps,
  setupNodeModules,
} from "../shared/deps.js";
import { Logger } from "../shared/io.js";
import {
  cleanScaffold,
  writeAgnostic,
  writeAmbientDts,
  neutralStub,
  writeFileRel,
  writeProjectConfig,
  writeStubTree,
} from "../shared/scaffold.js";
import {
  applyTestTransforms,
  STANDARD_TEST_TRANSFORMS,
  TEST_TRANSFORM_KINDS,
  type TestTransformKind,
} from "../shared/test-transforms.js";
import {
  provisionScaffold,
  readSourceManifest,
  type ProvisioningRecord,
  type SourceManifest,
} from "../shared/provisioning.js";
import { transformContextFor } from "../shared/testport-lint.js";
import { codeSha256 } from "../../experiment-core/src/test-synthesis.js";
import { rederiveBundleTree, type RederiveReport } from "./rederive.js";
import { writeTestSetupTransfer } from "../shared/test-setup-transfer.js";
import { backfillTestSetup } from "../../extractor/src/test-setup-backfill.js";
import type { TestSetupTransfer } from "../../extractor/src/test-setup-schema.js";
import { prepareHarnessTempEnvironment } from "../../experiment-core/src/infrastructure.js";
import { flag, hasFlag } from "../../experiment-core/src/cli-args.js";
import { FRAMEWORK_PORT_GATE_VERSION } from "./port.js";
import { sealBundle, type SealOptions, type SealResult } from "./seal.js";
import {
  deriveTargetForm,
  retargetImports,
  writeTargetForm,
  type RetargetChange,
} from "./zielform.js";

export const RESEAL_KIND = "test-setup-transfer";
export type ResealKind = typeof RESEAL_KIND | "closure-rederive" | "test-transform" | "target-form";

export interface ResealDeps {
  backfill(bundleDir: string, repoRoot: string, allowCommitMismatch: boolean): TestSetupTransfer;
  prepareScaffold(
    ctx: BundleContext,
    cacheRoot: string,
    logger: Logger,
    options?: { rebuildTree: boolean; sourceManifest?: SourceManifest | null },
  ): { setupFiles: string[]; jestDom: boolean; provisioning?: ProvisioningRecord };
  seal(ctx: BundleContext, opts: SealOptions): SealResult;
  rederive(work: string, repoRoot: string, discoveryFile: string, logger: Logger): RederiveReport;
}

export const defaultResealDeps: ResealDeps = {
  backfill: (bundleDir, repoRoot, allowCommitMismatch) =>
    backfillTestSetup(bundleDir, repoRoot, { allowCommitMismatch }),
  prepareScaffold(ctx, cacheRoot, logger, options) {
    // Eine neu abgeleitete Closure braucht wie die Portierung einen neu aufgebauten Scaffold
    // (agnostische Module verbatim, Neutral-Stubs); sonst liegt er aus dem Seal schon vor.
    if (options?.rebuildTree) cleanScaffold(ctx.scaffold);
    const setupFiles = writeTestSetupTransfer(ctx, logger);
    const jestDom = ensureJestDomSetup(ctx, logger);
    ensureFakeIndexedDb(ctx, logger);
    writeProjectConfig(ctx);
    // Wie frameworkWorkspace im Experiment: Ambient-Deklarationen aus dem aktuellen Transfer.
    writeAmbientDts(ctx);
    if (options?.rebuildTree) {
      const agnostic = writeAgnostic(ctx, logger);
      if (agnostic.missingImports.length)
        throw new Error(
          `Wert-Importe ohne Ziel in der Closure: ${agnostic.missingImports.join(", ")}`,
        );
      writeStubTree(ctx);
    }
    const deps = ensureScaffoldDeps(ctx, logger);
    if (options?.rebuildTree && deps.unresolvable.length)
      throw new Error(`Scaffold-Dep(s) ohne pinbare Version: ${deps.unresolvable.join(", ")}`);
    const provisioning = provisionScaffold(ctx, logger, options?.sourceManifest ?? null);
    if (!setupNodeModules(ctx.scaffold, ctx.targetFw, cacheRoot, logger))
      throw new Error("Scaffold-Abhängigkeiten konnten nicht bereitgestellt werden");
    return { setupFiles, jestDom, provisioning };
  },
  seal: sealBundle,
  rederive: rederiveBundleTree,
};

export interface TestTransformRecord {
  file: string;
  applied: { kind: TestTransformKind; count: number }[];
  sha256Before: string;
  sha256After: string;
}

/** Wendet die Transformationen auf die eingefrorenen Testdateien im Arbeitsbündel an und zieht die
 *  Target-Einträge des Testvertrags auf die neuen Hashes nach. */
function transformFrozenTests(
  work: string,
  rels: string[],
  kinds: readonly TestTransformKind[],
  logger: Logger,
): TestTransformRecord[] {
  const context = transformContextFor(loadBundle(work));
  const records: TestTransformRecord[] = [];
  for (const rel of rels) {
    const file = path.join(work, "target_scaffold", rel);
    const before = fs.readFileSync(file, "utf8");
    const result = applyTestTransforms(before, kinds, context(rel));
    if (!result.applied.length) continue;
    fs.writeFileSync(file, result.code);
    records.push({
      file: rel,
      applied: result.applied,
      sha256Before: sha256Text(before),
      sha256After: sha256Text(result.code),
    });
    logger.log(
      `  Testtransformation ${rel}: ${result.applied.map((a) => `${a.kind}×${a.count}`).join(", ")}`,
    );
  }
  refreshContractHashes(
    work,
    records.map((record) => record.file),
  );
  return records;
}

/** Zieht die Target-Einträge des Testvertrags auf die aktuellen Hashes der Dateien nach. */
function refreshContractHashes(work: string, rels: string[]): void {
  const contractPath = path.join(work, "test-contract.json");
  if (!rels.length || !fs.existsSync(contractPath)) return;
  const contract = readJson(contractPath);
  const changed = new Map(rels.map((rel) => [`target_scaffold/${rel}`, rel] as const));
  for (const record of contract.records ?? []) {
    const rel = changed.get(record.artifact);
    if (record.side === "target" && rel)
      record.testSha256 = codeSha256(
        fs.readFileSync(path.join(work, "target_scaffold", rel), "utf8"),
      );
  }
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2) + "\n");
}

export interface TargetFormReport {
  modules: string[];
  stubsReplaced: { from: string; to: string }[];
  retargeted: {
    file: string;
    frozen: boolean;
    changes: RetargetChange[];
    sha256Before: string;
    sha256After: string;
  }[];
}

/** Zielform ableiten und im Arbeitsbündel umsetzen (Art `target-form`, siehe Kopfkommentar). */
export function applyTargetForm(
  work: string,
  frozenRels: string[],
  logger: Logger,
): TargetFormReport {
  const prev = loadBundle(work);
  const form = deriveTargetForm(prev);
  writeTargetForm(work, form);
  const next = loadBundle(work);
  const scaffold = next.scaffold;
  const report: TargetFormReport = {
    modules: form?.modules ?? [],
    stubsReplaced: [],
    retargeted: [],
  };

  for (const file of next.coupledFiles) {
    const from = prev.srcToTarget(file.rel);
    const to = next.srcToTarget(file.rel);
    if (from === to) continue;
    fs.rmSync(path.join(scaffold, from), { force: true });
    writeFileRel(scaffold, to, neutralStub(next, file.rel, file.content));
    report.stubsReplaced.push({ from, to });
    logger.log(`  Zielform: Stub ${from} -> ${to}`);
  }

  const sourceTests = new Map(
    next.testsBundle.map((file) => [next.targetTestRel(file.rel), file.content] as const),
  );
  const frozen = new Set(frozenRels);
  const intent = new Map<string, string | undefined>(
    frozenRels.map((rel) => [rel, sourceTests.get(rel)] as const),
  );
  for (const file of next.agnosticFiles) {
    const rel = next.srcToTarget(file.rel);
    if (!frozen.has(rel) && fs.existsSync(path.join(scaffold, rel))) intent.set(rel, file.content);
  }
  for (const [rel, intentSource] of intent) {
    const file = path.join(scaffold, rel);
    const before = fs.readFileSync(file, "utf8");
    const result = retargetImports(prev, next, rel, before, intentSource);
    if (!result.changes.length) continue;
    fs.writeFileSync(file, result.content);
    report.retargeted.push({
      file: rel,
      frozen: frozen.has(rel),
      changes: result.changes,
      sha256Before: sha256Text(before),
      sha256After: sha256Text(result.content),
    });
    logger.log(
      `  Zielform: ${rel}: ${result.changes.map((c) => `${c.from} -> ${c.to}`).join(", ")}`,
    );
  }
  refreshContractHashes(
    work,
    report.retargeted.filter((entry) => entry.frozen).map((entry) => entry.file),
  );
  return report;
}

export interface ResealOptions {
  outRoot: string;
  cacheRoot: string;
  allowCommitMismatch?: boolean;
  workRoot?: string;
  /** Discovery-Artefakt: Closure neu ableiten (`closure-rederive`). */
  rederiveFrom?: string;
  /** Deterministische Testtransformationen (`test-transform`). */
  transforms?: TestTransformKind[];
  /** Ohne anwendbare Transformation trotzdem neu versiegeln (Reseal aller Seals mit `standard`). */
  allowNoTransform?: boolean;
  /** Zielform react→vue und Importkorrektur der Testports (`target-form`). */
  targetForm?: boolean;
}

export interface ResealResult {
  ok: boolean;
  error?: string;
  sealId: string;
  sealedDir?: string;
  seal?: SealResult;
  transfer?: TestSetupTransfer;
  log: string;
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const sha256Text = (text: string) => createHash("sha256").update(text).digest("hex");
const byteHash = (file: string) =>
  fs.existsSync(file)
    ? createHash("sha256").update(fs.readFileSync(file)).digest("hex")
    : "<fehlt>";

function byteHashes(scaffold: string, rels: string[]): Record<string, string> {
  return Object.fromEntries(rels.map((rel) => [rel, byteHash(path.join(scaffold, rel))]));
}

function changedFiles(before: Record<string, string>, after: Record<string, string>): string[] {
  return Object.keys(before).filter((rel) => before[rel] !== after[rel]);
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function makeWritable(root: string): void {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      fs.chmodSync(full, 0o755);
      makeWritable(full);
    } else if (entry.isFile()) fs.chmodSync(full, 0o644);
  }
}

export function resealBundle(
  sealDirInput: string,
  repoRoot: string,
  opts: ResealOptions,
  deps: ResealDeps = defaultResealDeps,
): ResealResult {
  const sealDir = path.resolve(sealDirInput);
  const outRoot = path.resolve(opts.outRoot);
  const logger = new Logger();
  const freezePath = path.join(sealDir, "freeze.json");
  const oldMeta = readJson(path.join(sealDir, "meta.json"));
  if (!fs.existsSync(freezePath) || oldMeta.sealStatus !== "sealed")
    throw new Error(`Kein versiegeltes Bündel: ${sealDir}`);
  const oldFreeze = readJson(freezePath);
  const sealId: string = oldFreeze.sealId ?? path.basename(sealDir);
  if (isInside(outRoot, sealDir) || outRoot === path.dirname(sealDir))
    throw new Error(`Ausgabe darf nicht im Seal-Root des Eingangsbündels liegen: ${outRoot}`);
  const targetDir = path.join(outRoot, sealId);
  if (fs.existsSync(targetDir))
    throw new Error(`Ziel existiert bereits und wird nicht überschrieben: ${targetDir}`);

  const frozenRels = Object.keys(oldFreeze.testsFrozenHashes ?? {}).sort();
  if (!frozenRels.length) throw new Error(`freeze.json ohne eingefrorene Tests: ${freezePath}`);
  if ([opts.rederiveFrom, opts.transforms?.length, opts.targetForm].filter(Boolean).length > 1)
    throw new Error(
      "Neuableitung, Testtransformation und Zielform bitte in getrennten Reseal-Schritten",
    );
  let kind: ResealKind = opts.rederiveFrom
    ? "closure-rederive"
    : opts.transforms?.length
      ? "test-transform"
      : opts.targetForm
        ? "target-form"
        : RESEAL_KIND;
  const inputScaffold = path.join(sealDir, "target_scaffold");
  let inputHashes = byteHashes(inputScaffold, frozenRels);
  const oldPort = oldMeta.provenance?.port ?? null;

  const workRoot = fs.mkdtempSync(path.join(opts.workRoot ?? os.tmpdir(), "reseal-"));
  const outExisted = fs.existsSync(outRoot);
  let staging: string | null = null;
  const fail = (error: string, extra: Partial<ResealResult> = {}): ResealResult => {
    logger.log(`✗ ${error}`);
    return { ok: false, error, sealId, log: logger.text(), ...extra };
  };
  try {
    const work = path.join(workRoot, sealId);
    fs.cpSync(sealDir, work, {
      recursive: true,
      filter: (source) => !source.split(path.sep).includes("node_modules"),
    });
    makeWritable(work);
    fs.rmSync(path.join(work, "freeze.json"));
    const workMeta = readJson(path.join(work, "meta.json"));
    delete workMeta.sealStatus;
    fs.writeFileSync(path.join(work, "meta.json"), JSON.stringify(workMeta, null, 2));

    const closureRederive = opts.rederiveFrom
      ? deps.rederive(work, repoRoot, path.resolve(opts.rederiveFrom), logger)
      : null;
    const testTransforms = opts.transforms?.length
      ? transformFrozenTests(work, frozenRels, opts.transforms, logger)
      : null;
    if (testTransforms && !testTransforms.length && !opts.allowNoTransform)
      return fail("Keine Testtransformation anwendbar, nichts geschrieben");
    if (testTransforms && !testTransforms.length) kind = RESEAL_KIND;
    const targetForm = opts.targetForm ? applyTargetForm(work, frozenRels, logger) : null;
    if (targetForm && !targetForm.stubsReplaced.length && !targetForm.retargeted.length)
      return fail("Keine Zielform-Änderung, nichts geschrieben");
    if (closureRederive || testTransforms?.length || targetForm)
      inputHashes = byteHashes(path.join(work, "target_scaffold"), frozenRels);
    const transfer = deps.backfill(work, repoRoot, opts.allowCommitMismatch ?? false);
    const ctx = loadBundle(work);
    const prepared = deps.prepareScaffold(ctx, opts.cacheRoot, logger, {
      rebuildTree: Boolean(closureRederive),
      sourceManifest: readSourceManifest(repoRoot, ctx.meta?.provenance?.packageRoot ?? "."),
    });
    const touched = changedFiles(inputHashes, byteHashes(ctx.scaffold, frozenRels));
    if (touched.length)
      return fail(`Testdateien vor dem Versiegeln verändert: ${touched.join(", ")}`, { transfer });

    fs.mkdirSync(outRoot, { recursive: true });
    staging = fs.mkdtempSync(path.join(outRoot, `.reseal-${sealId}-`));
    const seal = deps.seal(ctx, { model: oldPort?.model ?? "?", sealedRoot: staging });
    if (!seal.ok || !seal.sealedDir)
      return fail(`Gate fehlgeschlagen, nichts geschrieben: ${seal.error ?? "unbekannt"}`, {
        seal,
        transfer,
      });

    const sealed = seal.sealedDir;
    const sealedScaffold = path.join(sealed, "target_scaffold");
    const sealedTouched = changedFiles(inputHashes, byteHashes(sealedScaffold, frozenRels));
    const newFreezePath = path.join(sealed, "freeze.json");
    const newFreeze = readJson(newFreezePath);
    const newRels = Object.keys(newFreeze.testsFrozenHashes ?? {}).sort();
    if (sealedTouched.length || newRels.join("\n") !== frozenRels.join("\n"))
      return fail(
        `Eingefrorene Tests weichen vom Eingangsbündel ab: ${sealedTouched.join(", ") || "Dateimenge"}`,
        { seal, transfer },
      );

    const resealedAt = new Date().toISOString();
    const reseal = {
      kind,
      resealedAt,
      gateVersion: FRAMEWORK_PORT_GATE_VERSION,
      previousGateVersion: oldFreeze.gateVersion ?? oldMeta.frameworkPortGateVersion ?? null,
      previousSealedAt: oldFreeze.sealedAt ?? oldPort?.sealedAt ?? null,
      testSetupTransfer: transfer,
      setupFilesWritten: prepared.setupFiles,
      jestDomSetup: prepared.jestDom,
      testsByteIdentical:
        !testTransforms?.length && !targetForm?.retargeted.some((entry) => entry.frozen),
      ...(closureRederive ? { closureRederive } : {}),
      ...(targetForm ? { targetForm } : {}),
      ...(testTransforms?.length ? { testTransforms } : {}),
      ...(prepared.provisioning?.installed.length || prepared.provisioning?.packageStubs.length
        ? { provisioning: prepared.provisioning }
        : {}),
    };
    const newMeta = readJson(path.join(sealed, "meta.json"));
    newMeta.provenance = {
      ...newMeta.provenance,
      port: oldPort,
      reseal: [...(oldMeta.provenance?.reseal ? [oldMeta.provenance.reseal].flat() : []), reseal],
    };
    fs.writeFileSync(path.join(sealed, "meta.json"), JSON.stringify(newMeta, null, 2));
    newFreeze.sealId = sealId;
    newFreeze.reseal = reseal;
    fs.writeFileSync(newFreezePath, JSON.stringify(newFreeze, null, 2));

    fs.renameSync(sealed, targetDir);
    logger.log(`✓ neu versiegelt: ${targetDir}`);
    return { ok: true, sealId, sealedDir: targetDir, seal, transfer, log: logger.text() };
  } catch (error) {
    return fail(`Neuversiegelung abgebrochen, nichts geschrieben: ${String(error)}`);
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
    if (!outExisted && fs.existsSync(outRoot) && fs.readdirSync(outRoot).length === 0)
      fs.rmSync(outRoot, { recursive: true, force: true });
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

// ── CLI ────────────────────────────────────────────────────────────────────
function main(): void {
  prepareHarnessTempEnvironment();
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const out = flag("out");
  if (args.length !== 2 || !out) {
    console.error(
      "Usage: tsx portierung/reseal.ts <sealDir> <repoCheckout> --out=<sealRoot> [--cache=<root>] [--allow-commit-mismatch] [--rederive=<discovery.json>] [--transform=<art,…>] [--zielform]",
    );
    process.exit(1);
  }
  const cacheRoot = path.resolve(
    flag("cache") ??
      process.env.FRAMEWORK_HARNESS_CACHE_ROOT ??
      path.join(
        process.env.MA_DATA_ROOT ?? path.join(os.homedir(), "ma-data", "masterarbeit"),
        "cache",
        "framework-harness",
      ),
  );
  const requested = flag("transform")
    ?.split(",")
    .map((kind) => kind.trim())
    .filter(Boolean);
  const standard = requested?.includes("standard") ?? false;
  const transforms = requested?.flatMap((kind) =>
    kind === "standard" ? [...STANDARD_TEST_TRANSFORMS] : [kind],
  );
  const unknown = transforms?.filter(
    (kind) => !(TEST_TRANSFORM_KINDS as readonly string[]).includes(kind),
  );
  if (unknown?.length) {
    console.error(
      `Unbekannte Transformation(en): ${unknown.join(", ")} (erlaubt: standard, ${TEST_TRANSFORM_KINDS.join(", ")})`,
    );
    process.exit(1);
  }
  const res = resealBundle(args[0], args[1], {
    outRoot: out,
    cacheRoot,
    allowCommitMismatch: hasFlag("allow-commit-mismatch"),
    rederiveFrom: flag("rederive"),
    transforms: transforms as TestTransformKind[] | undefined,
    allowNoTransform: standard,
    targetForm: hasFlag("zielform"),
  });
  const gate = (name: "c2" | "c3" | "c4" | "c5") =>
    res.seal?.[name] === undefined ? "–" : res.seal[name]!.ok ? "ok" : "verletzt";
  console.log(
    JSON.stringify({
      ok: res.ok,
      sealId: res.sealId,
      sealedDir: res.sealedDir ?? null,
      error: res.error ?? null,
      gates: { c2: gate("c2"), c3: gate("c3"), c4: gate("c4"), c5: gate("c5") },
      gateVersion: FRAMEWORK_PORT_GATE_VERSION,
    }),
  );
  if (!res.ok) process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
