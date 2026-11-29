/**
 * Read-only Revalidierung unveränderlicher Phase-1-Seals gegen die aktuell versionierten Gates.
 * Jedes Seal wird in ein temporäres Arbeitsverzeichnis kopiert; Eingabe-Seals bleiben bytegleich.
 * Prüft wie `seal.ts` (Gate v9): C2–C5, Testcode-Muster mit Transformationskontext (Quelltest und
 * Portal-Beleg je Datei) und das Bereitstellungs-Lint. Transformiert und provisioniert nicht —
 * ein Seal, das erst nach Transformation bzw. Bereitstellung bestünde, gilt hier als nicht bestanden.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBundle, portTargets } from "../shared/bundle.js";
import { setupNodeModules } from "../shared/deps.js";
import { Logger, sha256 } from "../shared/io.js";
import { bereitstellungsMuster } from "../shared/provisioning.js";
import { transformContextFor } from "../shared/testport-lint.js";
import { prepareHarnessTempEnvironment } from "../../experiment-core/src/infrastructure.js";
import { flag, positional } from "../../experiment-core/src/cli-args.js";
import {
  c2StubFail,
  c3StructurePreserved,
  c4ContractPreserved,
  c5SnapshotReference,
  testcodeMusterIn,
  FRAMEWORK_PORT_GATE_VERSION,
} from "./port.js";

interface RevalidationResult {
  sealId: string;
  inputDir: string;
  inputFreezeSha256: string;
  ok: boolean;
  c2: ReturnType<typeof c2StubFail>;
  c3: ReturnType<typeof c3StructurePreserved>;
  c4: ReturnType<typeof c4ContractPreserved>;
  c5: ReturnType<typeof c5SnapshotReference>;
  testcodeMuster: ReturnType<typeof testcodeMusterIn>;
  bereitstellung: ReturnType<typeof bereitstellungsMuster>;
}

function sealDirs(input: string): string[] {
  if (fs.existsSync(path.join(input, "freeze.json"))) return [input];
  return fs
    .readdirSync(input, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(input, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, "freeze.json")))
    .sort();
}

function revalidate(inputDir: string, cacheRoot: string): RevalidationResult {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "framework-port-revalidate-"));
  const workDir = path.join(tempRoot, path.basename(inputDir));
  try {
    fs.cpSync(inputDir, workDir, {
      recursive: true,
      filter: (source) => !source.split(path.sep).includes("raw"),
    });
    const ctx = loadBundle(workDir);
    const logger = new Logger();
    if (!setupNodeModules(ctx.scaffold, ctx.targetFw, cacheRoot, logger))
      throw new Error(`Scaffold-Abhängigkeiten konnten nicht bereitgestellt werden: ${inputDir}`);
    const c3 = c3StructurePreserved(ctx, logger);
    const c4 = c4ContractPreserved(ctx, logger);
    const c5 = c5SnapshotReference(ctx, logger);
    const testcodeMuster = testcodeMusterIn(
      ctx.scaffold,
      portTargets(ctx).map((port) => port.target),
      ctx.targetFw,
      transformContextFor(ctx),
    );
    const bereitstellung = bereitstellungsMuster(ctx);
    const c2 = c2StubFail(ctx, logger);
    return {
      sealId: path.basename(inputDir),
      inputDir,
      inputFreezeSha256: sha256(fs.readFileSync(path.join(inputDir, "freeze.json"), "utf8")),
      ok:
        c2.ok &&
        c3.ok &&
        c4.ok &&
        c5.ok &&
        testcodeMuster.length === 0 &&
        bereitstellung.length === 0,
      c2,
      c3,
      c4,
      c5,
      testcodeMuster,
      bereitstellung,
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function main(): void {
  prepareHarnessTempEnvironment();
  const input = path.resolve(positional() ?? "");
  const output = flag("output");
  const overlay = flag("overlay");
  const cacheRoot = path.resolve(
    flag("cache") ??
      process.env.FRAMEWORK_HARNESS_CACHE_ROOT ??
      path.join(
        process.env.MA_DATA_ROOT ?? path.join(os.homedir(), "ma-data", "masterarbeit"),
        "cache",
        "framework-harness",
      ),
  );
  if (!input || !fs.existsSync(input) || !output) {
    console.error(
      "Usage: tsx portierung/revalidate.ts <seal-or-root> --output=<report.json> [--overlay=<seal-root>] [--cache=<root>]",
    );
    process.exit(1);
  }
  const overlayBySealId = new Map(
    overlay ? sealDirs(path.resolve(overlay)).map((dir) => [path.basename(dir), dir] as const) : [],
  );
  const selectedDirs = sealDirs(input).map((dir) => overlayBySealId.get(path.basename(dir)) ?? dir);
  const results = selectedDirs.map((dir) => revalidate(dir, cacheRoot));
  const report = {
    schemaVersion: "framework-port-revalidation-v1",
    gateVersion: FRAMEWORK_PORT_GATE_VERSION,
    generatedAt: new Date().toISOString(),
    input,
    overlay: overlay ? path.resolve(overlay) : null,
    cacheRoot,
    summary: {
      total: results.length,
      passed: results.filter((result) => result.ok).length,
      failed: results.filter((result) => !result.ok).length,
    },
    results,
  };
  const outputPath = path.resolve(output);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report.summary));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
