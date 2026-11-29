/**
 * Modellfreie Typecheck-Vorbedingung (seit framework-port-gates-v7, Protokoll 19 A4): baut je
 * Bündel denselben Stub-Arbeitsbereich wie port-run.ts vor dem ersten Provider-Call, stellt
 * node_modules bereit und bewertet den Typecheck samt Reparatur ohne Typprüfung. Kein LLM.
 *
 * Jedes Bündel wird in eine Scratch-Kopie gelegt; Bündel und bundleSha256 im Prepare-State bleiben
 * unverändert, auch die Reparatur (`meta.json`, `// @ts-nocheck`) landet nur in der Kopie. Die
 * Kopie bleibt zur Nachprüfung stehen.
 *
 * Usage: tsx portierung/vorbedingung-check.ts --state=<prepare-state.json> --out=<ergebnis.jsonl>
 *        --scratch=<dir> --cache=<dir> [--liste=<cap-exempt.txt>] [--no-install]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Logger } from "../shared/io.js";
import { loadBundle } from "../shared/bundle.js";
import { depKey, setupNodeModules } from "../shared/deps.js";
import { typecheckAsync } from "../shared/runner.js";
import { vorabGates } from "./vorab-gates.js";
import {
  pruefeMitReparatur,
  TYPECHECK_VORBEDINGUNG,
  vorbedingungNoteMitReparatur,
  type TypecheckVorbedingung,
} from "./typecheck-vorbedingung.js";

export interface VorbedingungErgebnis {
  ok: boolean;
  gate: string | null;
  detail: string;
  depKey?: string;
  vorbedingung?: TypecheckVorbedingung;
  /** Nur nach einer Reparatur: Bewertung davor und die aus der Typprüfung genommenen Dateien. */
  vorReparatur?: TypecheckVorbedingung;
  noCheckFiles?: string[];
}

export async function pruefeVorbedingung(
  bundleDir: string,
  cacheRoot: string,
  allowInstall: boolean,
): Promise<VorbedingungErgebnis> {
  const vorab = vorabGates(bundleDir);
  if (!vorab.ok) return vorab;
  const ctx = loadBundle(bundleDir);
  const logger = new Logger();
  const key = depKey(ctx.scaffold);
  if (!setupNodeModules(ctx.scaffold, ctx.targetFw, cacheRoot, logger, { allowInstall }))
    return { ok: false, gate: "node_modules", detail: logger.text().trim(), depKey: key };
  const pruefung = await pruefeMitReparatur(ctx, bundleDir, () =>
    typecheckAsync(ctx.scaffold, ctx.targetFw),
  );
  const vorbedingung = pruefung.ergebnis;
  return {
    ok: vorbedingung.ok,
    gate: vorbedingung.ok ? null : TYPECHECK_VORBEDINGUNG,
    detail: vorbedingung.ok
      ? `${vorbedingung.stubBedingt.length} stub-bedingte Diagnose(n)` +
        (pruefung.vorReparatur ? `, ${pruefung.noCheckFiles.length} Datei(en) ohne Typprüfung` : "")
      : vorbedingungNoteMitReparatur(pruefung),
    depKey: key,
    vorbedingung,
    ...(pruefung.vorReparatur
      ? { vorReparatur: pruefung.vorReparatur, noCheckFiles: pruefung.noCheckFiles }
      : {}),
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flag = (name: string) =>
    argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const statePath = flag("state");
  const outPath = flag("out");
  const scratch = flag("scratch");
  const cacheRoot = flag("cache");
  const listePath = flag("liste");
  if (!statePath || !outPath || !scratch || !cacheRoot) {
    console.error(
      "Usage: tsx portierung/vorbedingung-check.ts --state=<prepare-state.json> --out=<jsonl> --scratch=<dir> --cache=<dir> [--liste=<txt>] [--no-install]",
    );
    process.exit(1);
  }
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const liste = listePath
    ? new Set(
        fs
          .readFileSync(listePath, "utf8")
          .split("\n")
          .filter((z) => z.trim() && !z.startsWith("#")),
      )
    : null;
  fs.mkdirSync(scratch, { recursive: true });
  for (const e of state.entries) {
    if (liste && !liste.has(`${e.repo}\t${e.symbolId}`)) continue;
    let ergebnis: VorbedingungErgebnis;
    if (!e.bundleDir || !fs.existsSync(e.bundleDir)) {
      ergebnis = { ok: false, gate: "materialisierung", detail: `${e.status}: ${e.note ?? ""}` };
    } else {
      const kopie = path.join(path.resolve(scratch), path.basename(e.bundleDir));
      fs.rmSync(kopie, { recursive: true, force: true });
      fs.cpSync(e.bundleDir, kopie, { recursive: true });
      try {
        ergebnis = await pruefeVorbedingung(
          kopie,
          path.resolve(cacheRoot),
          !argv.includes("--no-install"),
        );
      } catch (error) {
        ergebnis = { ok: false, gate: "fehler", detail: String(error).slice(0, 300) };
      }
    }
    fs.appendFileSync(
      outPath,
      JSON.stringify({ repo: e.repo, symbolId: e.symbolId, key: e.key ?? null, ...ergebnis }) +
        "\n",
    );
    console.error(`[vorbedingung] ${e.key ?? e.symbolId}: ${ergebnis.ok ? "ok" : ergebnis.gate}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename))
  await main();
