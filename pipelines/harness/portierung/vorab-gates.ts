/**
 * Modellfreie Vorab-Gates der Portierung (Protokoll 19): dieselben Ausschlüsse, die port-run.ts
 * vor dem ersten Provider-Call prüft (Closure-Defekt, Test-Runner, Wert-Importe ohne Ziel,
 * Scaffold-Dep), plus C5 auf dem Quelltest. Kein LLM, kein npm install.
 *
 * Jedes Bündel wird in eine Scratch-Kopie gelegt, damit Bündel und bundleSha256 im Prepare-State
 * unverändert bleiben.
 *
 * Usage: tsx portierung/vorab-gates.ts --state=<prepare-state.json> --liste=<cap-exempt.txt>
 *        --out=<ergebnis.jsonl> --scratch=<dir> [--validierung]
 * --validierung prüft auch schon portierte Bündel (jeder Status) und schreibt den historischen
 * Portierungsausgang mit, um die Vorhersage gegen echte Port-Läufe abzugleichen.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Logger } from "../shared/io.js";
import { loadBundle } from "../shared/bundle.js";
import {
  cleanScaffold,
  writeAgnostic,
  writeAmbientDts,
  writeProjectConfig,
  writeStubTree,
} from "../shared/scaffold.js";
import { ensureFakeIndexedDb, ensureJestDomSetup, ensureScaffoldDeps } from "../shared/deps.js";
import { knownClosureDefect } from "../shared/runner.js";
import { writeTestSetupTransfer } from "../shared/test-setup-transfer.js";
import { c5SnapshotPrecheck, unsupportedFrameworkTestRunner } from "./port.js";

export interface VorabErgebnis {
  ok: boolean;
  gate:
    | "materialisierung"
    | "closure-defekt"
    | "test-runner"
    | "scaffold-dep"
    | "c5-snapshot"
    | "fehler"
    | null;
  detail: string;
}

/** Wie port-run.ts: Target-Einträge einer früheren Portierung vor loadBundle verwerfen. */
function resetTargetContractRecords(dir: string): void {
  const contractPath = path.join(dir, "test-contract.json");
  if (!fs.existsSync(contractPath)) return;
  const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  if (!Array.isArray(contract?.records)) return;
  const records = contract.records.filter((record: { side?: string }) => record.side !== "target");
  if (records.length === contract.records.length) return;
  fs.writeFileSync(contractPath, JSON.stringify({ ...contract, records }, null, 2) + "\n");
}

export function vorabGates(bundleDir: string): VorabErgebnis {
  resetTargetContractRecords(bundleDir);
  const ctx = loadBundle(bundleDir);
  const logger = new Logger();
  const defect = knownClosureDefect(ctx.meta);
  if (defect) return { ok: false, gate: "closure-defekt", detail: defect };
  const runner = unsupportedFrameworkTestRunner(ctx);
  if (runner) return { ok: false, gate: "test-runner", detail: runner };
  cleanScaffold(ctx.scaffold);
  writeTestSetupTransfer(ctx, logger);
  ensureJestDomSetup(ctx, logger);
  ensureFakeIndexedDb(ctx, logger);
  writeProjectConfig(ctx);
  writeAmbientDts(ctx);
  const agnostic = writeAgnostic(ctx, logger);
  writeStubTree(ctx);
  if (agnostic.missingImports.length)
    return { ok: false, gate: "closure-defekt", detail: agnostic.missingImports.join(", ") };
  const deps = ensureScaffoldDeps(ctx, logger);
  if (deps.unresolvable.length)
    return { ok: false, gate: "scaffold-dep", detail: deps.unresolvable.join(", ") };
  const c5 = c5SnapshotPrecheck(ctx);
  if (!c5.ok)
    return {
      ok: false,
      gate: "c5-snapshot",
      detail: c5.missing
        .map((m) => `${m.file} -> ${m.reference}${m.helper ? ` (Helfer ${m.helper})` : ""}`)
        .join("; "),
    };
  return { ok: true, gate: null, detail: `C5: ${c5.checked} Testdatei(en) ohne Snapshot-Lücke` };
}

function main(): void {
  const argv = process.argv.slice(2);
  const flag = (name: string) =>
    argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const statePath = flag("state");
  const listePath = flag("liste");
  const outPath = flag("out");
  const scratch = flag("scratch");
  const validierung = argv.includes("--validierung");
  if (!statePath || !listePath || !outPath || !scratch) {
    console.error(
      "Usage: tsx portierung/vorab-gates.ts --state=<prepare-state.json> --liste=<cap-exempt.txt> --out=<jsonl> --scratch=<dir>",
    );
    process.exit(1);
  }
  const liste = fs
    .readFileSync(listePath, "utf8")
    .split("\n")
    .filter((z) => z.trim() && !z.startsWith("#"))
    .map((z) => z.split("\t") as [string, string]);
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const eintrag = new Map<string, any>(
    state.entries.map((e: any) => [`${e.repo}\t${e.symbolId}`, e]),
  );
  const fertig = new Set<string>();
  if (fs.existsSync(outPath))
    for (const z of fs.readFileSync(outPath, "utf8").split("\n"))
      if (z.trim()) {
        const e = JSON.parse(z);
        fertig.add(`${e.repo}\t${e.symbolId}`);
      }
  fs.mkdirSync(scratch, { recursive: true });
  let n = 0;
  for (const [repo, symbolId] of liste) {
    const key = `${repo}\t${symbolId}`;
    if (fertig.has(key)) continue;
    const e = eintrag.get(key);
    let ergebnis: VorabErgebnis;
    if (!e || (!validierung && e.status !== "materialized") || !fs.existsSync(e.bundleDir)) {
      ergebnis = {
        ok: false,
        gate: e && ["failed", "setup-error"].includes(e.status) ? "materialisierung" : "fehler",
        detail: `nicht materialisiert (${e?.status ?? "kein Eintrag"}${e?.note ? `: ${e.note}` : ""})`,
      };
    } else {
      const kopie = path.join(scratch, path.basename(e.bundleDir));
      fs.rmSync(kopie, { recursive: true, force: true });
      fs.cpSync(e.bundleDir, kopie, { recursive: true });
      try {
        ergebnis = vorabGates(kopie);
      } catch (error) {
        ergebnis = { ok: false, gate: "fehler", detail: String(error).slice(0, 300) };
      } finally {
        fs.rmSync(kopie, { recursive: true, force: true });
      }
    }
    fs.appendFileSync(
      outPath,
      JSON.stringify({
        repo,
        symbolId,
        key: e?.key ?? null,
        ...ergebnis,
        ...(validierung ? { historisch: { status: e?.status, note: e?.note ?? null } } : {}),
      }) + "\n",
    );
    n++;
  }
  console.error(`[vorab-gates] ${n} geprüft, ${fertig.size} übernommen -> ${outPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) main();
