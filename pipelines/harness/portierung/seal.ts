/**
 * Versiegeln eines automatisch geprüften Testbündels (Phase-1-Abschluss). Re-validiert C2/C3,
 * friert die Tests ein (normalisierter SHA-256 +
 * read-only, Q6.1), schreibt Provenienz + Auto-Port-Vergleich und kopiert das Bündel ohne
 * node_modules nach
 * candidates/sealed/<sealId>/ — das versionierte Ground Truth, auf dem Phase 2 (Migration) aufsetzt.
 *
 * Konfiguration über portierung/config.json (Flags überschreiben einzeln).
 * Als CLI: tsx portierung/seal.ts <workBundleDir> [--config=<pfad>] [--model=…] [--sealed=<root>]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { bereitstellungsMuster } from "../shared/provisioning.js";
import { transformContextFor } from "../shared/testport-lint.js";
import { fileURLToPath } from "node:url";
import { Logger, sha256, RUN_ARTIFACTS } from "../shared/io.js";
import { readJsonFile } from "../../experiment-core/src/fs.js";
import { BundleContext, copyBundleTree, loadBundle, portTargets } from "../shared/bundle.js";
import { freezeTests, frozenTestPaths } from "../shared/freeze.js";
import { loadPortierungConfig, PortierungConfig } from "../shared/config.js";
import { modeFromThinking, modeOf } from "../shared/llm.js";
import type { ProviderId } from "../../experiment-core/src/llm.js";
import { prepareHarnessTempEnvironment } from "../../experiment-core/src/infrastructure.js";
import { flag, positional } from "../../experiment-core/src/cli-args.js";
import { researchCandidatesRoot } from "../../experiment-core/src/data-paths.js";
import {
  c2StubFail,
  c3StructurePreserved,
  c4ContractPreserved,
  c5SnapshotReference,
  testcodeMusterIn,
  FRAMEWORK_PORT_GATE_VERSION,
  FRAMEWORK_PORT_PROMPT_VERSION,
  unsupportedFrameworkTestRunner,
  C2Result,
  C3Result,
  C4Result,
  C5Result,
} from "./port.js";

// Schemalose Gelegenheitslesung: die Struktur wird an den Aufrufstellen geprüft.
const readJson = readJsonFile<any>;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEALED_ROOT = path.join(researchCandidatesRoot(), "sealed");
// raw/ ist bewusst NICHT ausgeschlossen: die Portierungs-Provenienz (Budget-A-Roh-Dumps, Protokoll
// 09) wandert mit ins versiegelte Bündel. Der Freeze-Hash betrifft nur die Testdateien, nicht raw/.
const EXCLUDE = new Set([...RUN_ARTIFACTS, "port-result.json", "port-log.txt"]);

export interface SealOptions {
  model: string;
  sealedRoot?: string;
  config?: PortierungConfig;
}
export interface SealResult {
  ok: boolean;
  error?: string;
  /** Kollision mit einem bereits versiegelten Bündel — kein Fehlschlag des Laufs. */
  alreadySealed?: boolean;
  sealId?: string;
  sealedDir?: string;
  c2?: C2Result;
  c3?: C3Result;
  c4?: C4Result;
  c5?: C5Result;
  frozenHashes?: Record<string, string>;
  editLog?: { target: string; edited: boolean }[];
}

export function makeSealId(ctx: BundleContext, disambiguator?: string): string {
  const repo = ctx.meta.provenance?.repo ?? "repo";
  const symbol = ctx.entryInfo.symbol ?? ctx.meta.entry?.symbol ?? "unit";
  const suffix = disambiguator ? `-${disambiguator}` : "";
  return `${repo}__${symbol}${suffix}__${ctx.sourceFw}-to-${ctx.targetFw}`.replace(
    /[^A-Za-z0-9_.-]+/g,
    "_",
  );
}

/** Seal-ID im Ziel-Root. Symbolnamen wie `index`/`src` sind je Repo nicht eindeutig: belegt ein
 *  anderes Artefakt die Basis-ID schon, bekommt das neue Bündel einen Hash seiner artifactId als
 *  Zusatz. Bestehende IDs bleiben unverändert; dasselbe Artefakt trifft weiter seine alte ID. */
export function resolveSealId(ctx: BundleContext, sealedRoot: string): string {
  const base = makeSealId(ctx);
  const artifactId: unknown = ctx.meta.artifactId;
  if (typeof artifactId !== "string" || !artifactId) return base;
  const existingMeta = path.join(sealedRoot, base, "meta.json");
  if (!fs.existsSync(existingMeta)) return base;
  let existingArtifact: unknown;
  try {
    existingArtifact = JSON.parse(fs.readFileSync(existingMeta, "utf8")).artifactId;
  } catch {
    return base;
  }
  if (existingArtifact === artifactId) return base;
  return makeSealId(ctx, sha256(artifactId).slice(0, 8));
}

export function sdkVersions(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of ["openai"]) {
    const candidates = [
      path.join(HERE, "..", "node_modules", p, "package.json"),
      path.join(HERE, "..", "..", "experiment-core", "node_modules", p, "package.json"),
      path.join(HERE, "..", "..", "node_modules", p, "package.json"),
    ];
    out[p] = "?";
    for (const candidate of candidates) {
      try {
        out[p] = readJson(candidate).version;
        break;
      } catch {
        /* nächsten deterministischen Workspace-Installationsort prüfen */
      }
    }
  }
  return out;
}

export function sealBundle(ctx: BundleContext, opts: SealOptions): SealResult {
  const logger = new Logger();
  const portResultPath = path.join(ctx.bundleDir, "port-result.json");
  const portResult = fs.existsSync(portResultPath) ? readJson(portResultPath) : {};

  const unsupportedRunner = unsupportedFrameworkTestRunner(ctx);
  if (unsupportedRunner) {
    return {
      ok: false,
      error: `Nicht unterstützter Test-Runner: ${unsupportedRunner}`,
    };
  }

  // Re-Gates auf den automatisch geprüften Tests — schützt das Ground Truth.
  const c2 = c2StubFail(ctx, logger);
  if (!c2.ok)
    return {
      ok: false,
      c2,
      error: c2.failureReason ?? "C2 verletzt",
    };
  const c3 = c3StructurePreserved(ctx, logger);
  if (!c3.ok) return { ok: false, c2, c3, error: "C3 verletzt: Strukturerhalt nicht gegeben" };
  const c4 = c4ContractPreserved(ctx, logger);
  if (!c4.ok) return { ok: false, c2, c3, c4, error: "C4 verletzt: Vertragstreue nicht gegeben" };
  // Auch die modellfreie Neuversiegelung prüft C5 und die unbestehbaren Testmuster (Budget-A-Gate).
  const c5 = c5SnapshotReference(ctx, logger);
  if (!c5.ok) return { ok: false, c2, c3, c4, c5, error: "C5 verletzt: Snapshot-Referenz fehlt" };
  const muster = testcodeMusterIn(
    ctx.scaffold,
    portTargets(ctx).map((port) => port.target),
    ctx.targetFw,
    transformContextFor(ctx),
  );
  if (muster.length)
    return {
      ok: false,
      c2,
      c3,
      c4,
      c5,
      error: `Unbestehbare Testmuster: ${muster.map((hit) => `${hit.file}:${hit.line} [${hit.signature}]`).join(", ")}`,
    };
  const bereitstellung = bereitstellungsMuster(ctx);
  if (bereitstellung.length)
    return {
      ok: false,
      c2,
      c3,
      c4,
      c5,
      error: `Bereitstellung unvollständig: ${bereitstellung.map((hit) => `${hit.file} ${hit.paket} [${hit.signature}]`).join(", ")}`,
    };
  const synthPorts = portTargets(ctx).filter((port) => ctx.testOrigin(port.rel) === "synthesized");
  if (synthPorts.length) {
    const synthTests = synthPorts
      .filter((port) => ctx.isTestRel(port.rel))
      .map((port) => port.target);
    const synthC2 = c2StubFail(ctx, logger, synthTests);
    if (!synthC2.ok) {
      return {
        ok: false,
        c2,
        c3,
        error: "Synth-C2 verletzt: synthetische Tests sind gegen den Neutral-Stub vacuous",
      };
    }
    const synthC3 = c3StructurePreserved(ctx, logger, synthPorts);
    if (!synthC3.ok) {
      return {
        ok: false,
        c2,
        c3,
        error: "Synth-C3 verletzt: Test-/Assertions-Struktur des Synth-Ports abgeschwächt",
      };
    }
  }

  // Transformationslog: aktueller Testinhalt vs. automatisch geprüftem Portier-Entwurf.
  const draft = portResult;
  const draftHashes: Record<string, string> = draft.draftHashes ?? {};
  const paths = frozenTestPaths(ctx);
  const editLog = paths.map((t) => {
    const fp = path.join(ctx.scaffold, t);
    const cur = fs.existsSync(fp) ? sha256(fs.readFileSync(fp, "utf8")) : "<fehlt>";
    return { target: t, edited: draftHashes[t] !== undefined && cur !== draftHashes[t] };
  });

  // Kopie nach candidates/sealed/<sealId>/ (ohne node_modules / Lauf-Artefakte).
  const sealedRoot = opts.sealedRoot ?? DEFAULT_SEALED_ROOT;
  const sealId = resolveSealId(ctx, sealedRoot);
  const sealedDir = path.join(sealedRoot, sealId);
  if (fs.existsSync(sealedDir)) {
    return {
      ok: false,
      c2,
      c3,
      alreadySealed: true,
      error: `Versiegeltes Bündel existiert bereits und wird nicht überschrieben: ${sealedDir}`,
    };
  }
  // Erst nach dem Kollisionscheck im Arbeitsbündel einfrieren.
  const frozenHashes = freezeTests(ctx.scaffold, paths);
  fs.mkdirSync(sealedRoot, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(sealedRoot, `.seal-${sealId}-`));

  // meta.json um Portier-Provenienz erweitern (Q6.6: Modell-ID + Modus + SDK + Commit pinnen).
  const sealedMeta = {
    ...ctx.meta,
    sealStatus: "sealed",
    frameworkPortGateVersion: FRAMEWORK_PORT_GATE_VERSION,
    provenance: {
      ...(ctx.meta.provenance ?? {}),
      port: {
        provider: opts.config?.provider ?? "deepseek",
        model: opts.model,
        mode: opts.config ? modeFromThinking(opts.config.thinking) : modeOf(opts.model),
        sdk: sdkVersions(),
        portedAt: draft.portedAt ?? null,
        sealedAt: new Date().toISOString(),
        budgetA: draft.budgetA ?? null,
        config: opts.config ?? draft.config ?? null,
        promptVersion: FRAMEWORK_PORT_PROMPT_VERSION,
        gateVersion: FRAMEWORK_PORT_GATE_VERSION,
      },
    },
  };

  try {
    copyBundleTree(ctx.bundleDir, stagingDir, EXCLUDE);
    for (const t of paths) {
      try {
        fs.chmodSync(path.join(stagingDir, "target_scaffold", t), 0o444);
      } catch {
        /* fehlt ggf. */
      }
    }
    fs.writeFileSync(path.join(stagingDir, "meta.json"), JSON.stringify(sealedMeta, null, 2));
    fs.writeFileSync(
      path.join(stagingDir, "freeze.json"),
      JSON.stringify(
        {
          sealId,
          gateVersion: FRAMEWORK_PORT_GATE_VERSION,
          promptVersion: FRAMEWORK_PORT_PROMPT_VERSION,
          sealedAt: sealedMeta.provenance.port.sealedAt,
          testsFrozenHashes: frozenHashes,
          gateResults: {
            c2: {
              ...c2,
            },
            c3: {
              ...c3,
            },
            c4: {
              ...c4,
            },
          },
          editLog,
        },
        null,
        2,
      ),
    );
    fs.renameSync(stagingDir, sealedDir);
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    return {
      ok: false,
      c2,
      c3,
      error: `Versiegelung konnte nicht atomar veröffentlicht werden: ${String(error)}`,
    };
  }

  return { ok: true, sealId, sealedDir, c2, c3, c4, c5, frozenHashes, editLog };
}

// ── CLI ────────────────────────────────────────────────────────────────────
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareHarnessTempEnvironment();
  const workBundle = path.resolve(positional() ?? "");
  const cfg = loadPortierungConfig(
    {
      provider: flag("provider") as ProviderId | undefined,
      model: flag("model"),
      sealedRoot: flag("sealed"),
    },
    flag("config"),
  );
  if (!workBundle || !fs.existsSync(workBundle)) {
    console.error(
      "Usage: tsx portierung/seal.ts <workBundleDir> [--config=<pfad>] [--model=…] [--sealed=<root>]",
    );
    process.exit(1);
  }
  const ctx = loadBundle(workBundle);
  const res = sealBundle(ctx, { model: cfg.model, sealedRoot: cfg.sealedRoot, config: cfg });
  if (!res.ok) {
    console.error(`\n✗ Versiegelung abgelehnt: ${res.error}`);
    process.exit(2);
  }
  console.error(`\n✓ versiegelt: ${res.sealId}`);
  console.error(`  -> ${res.sealedDir}`);
  console.error(
    `  ${Object.keys(res.frozenHashes ?? {}).length} Testdatei(en) eingefroren · vom Auto-Port abweichend: ${(res.editLog ?? []).filter((e) => e.edited).length}`,
  );
}
