/**
 * Nachrüstung des Test-Setup-Transfers für vorhandene Arbeitsbündel, ohne das Bündel neu zu
 * materialisieren. Die Originalkonfiguration (jest/vitest-Config, Setup-Dateien, Assets) liegt nicht
 * im Bündel; nötig ist deshalb ein Checkout des Quellrepos am gepinnten Commit. Modellfrei.
 *
 * Geschrieben werden ausschließlich `test_setup/` und `meta.testSetup.transfer`; Closure, Tests,
 * Testvertrag und Scaffold bleiben unverändert. Versiegelte Bündel werden nicht angefasst: ein Seal
 * mit Transfer entsteht nur durch erneute Portierung des nachgerüsteten Arbeitsbündels.
 *
 * Usage: tsx src/test-setup-backfill.ts <bundleDir> <repoCheckout> [--allow-commit-mismatch]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolvePinned } from "./materialize.js";
import {
  detectTestSetupTransfer,
  writeTestSetupCopies,
  type TestSetupTransfer,
} from "./test-setup-transfer.js";

function listFiles(root: string, prefix = ""): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(root, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function backfillTestSetup(
  bundleDir: string,
  repoRoot: string,
  options: { allowCommitMismatch?: boolean } = {},
): TestSetupTransfer {
  const metaPath = path.join(bundleDir, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  if (meta.sealStatus === "sealed" || fs.existsSync(path.join(bundleDir, "freeze.json")))
    throw new Error(`Versiegeltes Bündel wird nicht nachgerüstet: ${bundleDir}`);
  const pinned: string | undefined = meta.provenance?.repoCommit ?? undefined;
  const head = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" });
  const actual = head.status === 0 ? head.stdout.trim() : null;
  if (pinned && actual !== pinned && !options.allowCommitMismatch)
    throw new Error(`Checkout ${actual ?? "?"} != Bündel-Commit ${pinned}`);
  const sourceRoot = path.resolve(repoRoot, meta.provenance?.packageRoot ?? ".");
  let declared: Record<string, string> = {};
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(sourceRoot, "package.json"), "utf8"));
    declared = { ...pkg.dependencies, ...pkg.devDependencies };
  } catch {
    declared = {};
  }
  const closure = listFiles(path.join(bundleDir, "closure"));
  const tests = listFiles(path.join(bundleDir, "tests"));
  const { transfer, copies } = detectTestSetupTransfer(repoRoot, sourceRoot, {
    migrationFiles: [...closure, ...tests],
    testFiles: tests,
    pin: (name) => {
      const dep = resolvePinned(repoRoot, name, declared);
      return dep.version === "*" ? null : dep.version;
    },
  });
  writeTestSetupCopies(bundleDir, copies);
  meta.testSetup = { ...(meta.testSetup ?? {}), transfer };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  return transfer;
}

function main(): void {
  const args = process.argv.slice(2);
  const [bundleDir, repoRoot] = args.filter((a) => !a.startsWith("--"));
  if (!bundleDir || !repoRoot) {
    console.error(
      "Usage: tsx src/test-setup-backfill.ts <bundleDir> <repoCheckout> [--allow-commit-mismatch]",
    );
    process.exit(1);
  }
  const transfer = backfillTestSetup(path.resolve(bundleDir), path.resolve(repoRoot), {
    allowCommitMismatch: args.includes("--allow-commit-mismatch"),
  });
  console.log(JSON.stringify(transfer, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
