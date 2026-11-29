/**
 * Offline-Prüfung von Gate C4 (Vertragstreue) gegen ein oder mehrere Bündel mit fertigem Port
 * (Prepare-Bündel nach Budget A oder versiegelte Bündel). Read-only, keine LLM-/Vitest-Läufe.
 * Usage: tsx portierung/contract-check.ts <bundleDir|root> [--json=<report.json>]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBundle } from "../shared/bundle.js";
import { Logger } from "../shared/io.js";
import { flag, positional } from "../../experiment-core/src/cli-args.js";
import { c4ContractPreserved, FRAMEWORK_PORT_GATE_VERSION } from "./port.js";

function bundleDirs(input: string): string[] {
  if (fs.existsSync(path.join(input, "meta.json"))) return [input];
  return fs
    .readdirSync(input, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(input, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, "meta.json")))
    .sort();
}

function main(): void {
  const input = path.resolve(positional() ?? "");
  if (!input || !fs.existsSync(input)) {
    console.error(
      "Usage: tsx portierung/contract-check.ts <bundleDir|root> [--json=<report.json>]",
    );
    process.exit(1);
  }
  const results = bundleDirs(input).map((dir) => {
    const logger = new Logger();
    const ctx = loadBundle(dir);
    const c4 = c4ContractPreserved(ctx, logger);
    console.log(`\n=== ${path.basename(dir)} -> ${c4.ok ? "OK" : "VERLETZT"} ===`);
    for (const violation of c4.violations) console.log(`  ✗ ${violation}`);
    for (const note of c4.notes) console.log(`  · ${note}`);
    return { bundleDir: dir, ...c4 };
  });
  const jsonOut = flag("json");
  if (jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
    fs.writeFileSync(
      path.resolve(jsonOut),
      JSON.stringify(
        {
          gateVersion: FRAMEWORK_PORT_GATE_VERSION,
          generatedAt: new Date().toISOString(),
          results,
        },
        null,
        2,
      ) + "\n",
    );
  }
  console.log(
    `\n${results.filter((r) => r.ok).length}/${results.length} vertragstreu (${FRAMEWORK_PORT_GATE_VERSION})`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
