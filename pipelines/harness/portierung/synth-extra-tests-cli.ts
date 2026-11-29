/**
 * Beipack der Zusatztests für die modellfreie Nachprüfung: legt je Task mit Synth-Port-Status
 * `ported` die portierte Testdatei unter `<out>/<taskId>/<zielpfad>` ab, so wie
 * `re-exec-export --extra-tests=<out>` sie erwartet. Nur Testdateien, keine Helfer.
 *
 * Tests, die gegen den Neutral-Stub nicht scheitern, werden aus der Datei entfernt: sie belegen
 * keine Sensitivität und würden in der Nachprüfung trotzdem mitzählen.
 *
 *   npm run synth:beipack -- --ports=<out des Synth-Ports> --bundle=<datensatzbündel> --out=<beipack>
 *     [--force] [--keep-non-sensitive]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { hasFlag, requiredFlag } from "../../experiment-core/src/cli-args.js";
import { sha256Bytes, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { safeId } from "../../experiment-container/src/task-compilers.js";
import {
  countTestCases,
  listTestCases,
  pruneFailingTests,
} from "../../version-harness/src/test-synthesis/prune.js";
import { isTestPathRel } from "../shared/bundle.js";
import { syntaxErrors } from "../synthese/synthesize.js";
import { extractTestLineages } from "./port.js";
import { SYNTH_PORT_RESULT_FILE, twinPath, type SynthPortResult } from "./port-synth.js";

export const BEIPACK_SCHEMA = "synth-extra-tests-beipack-v1";
export const BEIPACK_FILE = "beipack.json";

export interface BeipackEntry {
  taskId: string;
  sealId: string;
  file: string;
  sha256: string;
  numTests: number;
  numAssertions: number;
  sensitiveTests: number;
  tests: {
    ported: number;
    sensitive: number;
    removedNonSensitive: string[];
    /** Grund, aus dem die Datei trotz nicht sensitiver Tests unverändert übernommen wurde. */
    pruneError: string | null;
    /** Quelltests, die der Synth-Port mangels Vorbild der Zielschnittstelle nicht portiert hat. */
    notPortable: { count: number; tests: Array<{ title: string; reason: string }> };
  };
  provenance: {
    provider: string;
    model: string;
    promptVersion: string;
    gateVersion: string;
    promptSha256: SynthPortResult["provenance"]["promptSha256"];
    synthesisManifestSha256: string;
    harnessHead: string;
    portedAt: string;
  };
}

export interface Beipack {
  schemaVersion: typeof BEIPACK_SCHEMA;
  createdAt: string;
  bundle: string;
  ports: string;
  tasks: BeipackEntry[];
  /** Synth-Ports mit anderem Status als `ported`. */
  skipped: Array<{ sealId: string; status: string }>;
  rejected: Array<{ sealId: string; reason: string }>;
}

/** Die Nachprüfung bricht ab, sobald ein Zusatztest eine Datei des Arbeitsbaums überschreibt;
 *  ein `.ts`/`.tsx`-Zwilling würde einen vorhandenen Test zudem verdecken. */
export function collisionWith(sealDir: string, targetRel: string): string | null {
  const taken = new Set<string>();
  const freeze = JSON.parse(fs.readFileSync(path.join(sealDir, "freeze.json"), "utf8"));
  for (const rel of Object.keys(freeze.testsFrozenHashes ?? {}))
    taken.add(rel.replaceAll("\\", "/"));
  const contractPath = path.join(sealDir, "test-contract.json");
  if (fs.existsSync(contractPath))
    for (const record of JSON.parse(fs.readFileSync(contractPath, "utf8")).records ?? [])
      if (record.side === "target")
        taken.add(String(record.artifact).replace(/^target_scaffold\//, ""));
  for (const candidate of [targetRel, twinPath(targetRel)]) {
    if (!candidate) continue;
    if (taken.has(candidate)) return `Zieltest des Seals: ${candidate}`;
    if (fs.existsSync(path.join(sealDir, "target_scaffold", candidate)))
      return `Datei im target_scaffold: ${candidate}`;
  }
  return null;
}

export interface NonSensitivePruning {
  code: string;
  removed: string[];
  error: string | null;
}

/** Entfernt die nicht sensitiven Tests per Titel. Ist das nicht eindeutig oder nicht ohne
 *  Syntaxfehler möglich, bleibt der Code unverändert und `error` nennt den Grund. */
export function pruneNonSensitive(
  code: string,
  fileName: string,
  sensitivity: ReadonlyArray<{ title: string; sensitive: boolean }>,
): NonSensitivePruning {
  const titles = sensitivity.filter((test) => !test.sensitive).map((test) => test.title);
  if (!titles.length) return { code, removed: [], error: null };
  const unchanged = (error: string): NonSensitivePruning => ({ code, removed: [], error });
  const inCode = listTestCases(code).map((test) => test.title);
  const ambiguous = titles.filter(
    (title) =>
      inCode.filter((candidate) => candidate === title).length > 1 ||
      sensitivity.filter((test) => test.title === title).length > 1,
  );
  if (ambiguous.length)
    return unchanged(`mehrdeutige Titel: ${[...new Set(ambiguous)].join("; ")}`);
  const pruned = pruneFailingTests(code, titles);
  if (pruned.unmatched.length)
    return unchanged(`Titel nicht gefunden: ${pruned.unmatched.join("; ")}`);
  const removedCount = countTestCases(code) - countTestCases(pruned.code);
  if (removedCount !== titles.length)
    return unchanged(`${removedCount} statt ${titles.length} Tests entfernt`);
  const errors = syntaxErrors(pruned.code, fileName);
  if (errors.length) return unchanged(`Syntaxfehler nach dem Entfernen: ${errors.join("; ")}`);
  return { code: pruned.code, removed: titles, error: null };
}

export function buildBeipack(options: {
  portsRoot: string;
  bundleRoot: string;
  outRoot: string;
  force?: boolean;
  keepNonSensitive?: boolean;
  now?: Date;
}): Beipack {
  const portsRoot = path.resolve(options.portsRoot);
  const bundleRoot = path.resolve(options.bundleRoot);
  const outRoot = path.resolve(options.outRoot);
  if (fs.existsSync(outRoot) && fs.readdirSync(outRoot).length) {
    if (!options.force) throw new Error(`Beipack-Verzeichnis ist nicht leer: ${outRoot} (--force)`);
    fs.rmSync(outRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(outRoot, { recursive: true });

  const beipack: Beipack = {
    schemaVersion: BEIPACK_SCHEMA,
    createdAt: (options.now ?? new Date()).toISOString(),
    bundle: bundleRoot,
    ports: portsRoot,
    tasks: [],
    skipped: [],
    rejected: [],
  };
  for (const name of fs.readdirSync(portsRoot).sort()) {
    const resultPath = path.join(portsRoot, name, SYNTH_PORT_RESULT_FILE);
    if (!fs.existsSync(resultPath)) continue;
    const result = JSON.parse(fs.readFileSync(resultPath, "utf8")) as SynthPortResult;
    if (result.status !== "ported") {
      beipack.skipped.push({ sealId: result.sealId, status: result.status });
      continue;
    }
    const reject = (reason: string): void => {
      beipack.rejected.push({ sealId: result.sealId, reason });
    };
    const sealDir = path.join(bundleRoot, "seals", result.sealId);
    if (!fs.existsSync(path.join(sealDir, "freeze.json"))) {
      reject("Seal fehlt im Bündel");
      continue;
    }
    const freeze = JSON.parse(fs.readFileSync(path.join(sealDir, "freeze.json"), "utf8"));
    const taskId = safeId(freeze.sealId ?? result.sealId);
    const targetRel = String(result.targetTestRel ?? "").replaceAll("\\", "/");
    if (
      !targetRel ||
      path.posix.isAbsolute(targetRel) ||
      targetRel.split("/").includes("..") ||
      !isTestPathRel(targetRel)
    ) {
      reject(`kein Testpfad: ${targetRel}`);
      continue;
    }
    const source = path.join(portsRoot, name, targetRel);
    if (!fs.existsSync(source)) {
      reject(`portierte Testdatei fehlt: ${targetRel}`);
      continue;
    }
    const bytes = fs.readFileSync(source);
    const sha256 = sha256Bytes(bytes);
    if (sha256 !== result.hashes.portedTestSha256) {
      reject(`portierte Testdatei weicht vom Ergebnis-Hash ab: ${targetRel}`);
      continue;
    }
    const collision = collisionWith(sealDir, targetRel);
    if (collision) {
      reject(`Kollision mit ${collision}`);
      continue;
    }
    const sensitive = result.c2Sensitivity.filter((test) => test.sensitive).length;
    const pruning: NonSensitivePruning = options.keepNonSensitive
      ? { code: bytes.toString("utf8"), removed: [], error: null }
      : pruneNonSensitive(bytes.toString("utf8"), targetRel, result.c2Sensitivity);
    if (!options.keepNonSensitive && sensitive === 0) {
      reject("kein sensitiver Test");
      continue;
    }
    // Ergebnisse vor Einführung der Meldung „nicht portierbar“ tragen das Feld nicht.
    const notPortable = result.notPortable ?? [];
    const written = pruning.removed.length ? Buffer.from(pruning.code, "utf8") : bytes;
    const lineages = pruning.removed.length ? extractTestLineages(targetRel, pruning.code) : null;
    const target = path.join(outRoot, taskId, targetRel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, written);
    beipack.tasks.push({
      taskId,
      sealId: result.sealId,
      file: targetRel,
      sha256: sha256Bytes(written),
      numTests: lineages?.length ?? result.gates.c3?.portedNumTests ?? 0,
      numAssertions:
        lineages?.reduce((sum, test) => sum + test.assertions, 0) ??
        result.gates.c3?.portedNumAssertions ??
        0,
      sensitiveTests: sensitive,
      tests: {
        ported: result.c2Sensitivity.length,
        sensitive,
        removedNonSensitive: pruning.removed,
        pruneError: pruning.error,
        notPortable: {
          count: notPortable.length,
          tests: notPortable.map(({ title, reason }) => ({ title, reason })),
        },
      },
      provenance: {
        provider: result.provenance.provider,
        model: result.provenance.model,
        promptVersion: result.promptVersion,
        gateVersion: result.gateVersion,
        promptSha256: result.provenance.promptSha256,
        synthesisManifestSha256: result.provenance.synthesisManifestSha256,
        harnessHead: result.provenance.harnessGit.head,
        portedAt: result.provenance.portedAt,
      },
    });
  }
  writeJsonAtomic(path.join(outRoot, BEIPACK_FILE), beipack);
  return beipack;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const beipack = buildBeipack({
      portsRoot: requiredFlag("ports"),
      bundleRoot: requiredFlag("bundle"),
      outRoot: requiredFlag("out"),
      force: hasFlag("force"),
      keepNonSensitive: hasFlag("keep-non-sensitive"),
    });
    for (const entry of beipack.rejected)
      console.error(`[abgelehnt] ${entry.sealId}: ${entry.reason}`);
    for (const entry of beipack.tasks)
      if (entry.tests.pruneError)
        console.error(`[unverändert] ${entry.sealId}: ${entry.tests.pruneError}`);
    const removed = beipack.tasks.reduce(
      (sum, entry) => sum + entry.tests.removedNonSensitive.length,
      0,
    );
    console.log(
      `${beipack.tasks.length} Zusatztestdatei(en), ${removed} nicht sensitive(r) Test(s) entfernt, ` +
        `${beipack.skipped.length} ohne Port, ${beipack.rejected.length} abgelehnt -> ` +
        path.resolve(requiredFlag("out")),
    );
    if (beipack.rejected.length) process.exitCode = 2;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(
      "Aufruf: npm run synth:beipack -- --ports=<dir> --bundle=<datensatzbündel> --out=<beipack> [--force] [--keep-non-sensitive]",
    );
    process.exit(1);
  }
}
