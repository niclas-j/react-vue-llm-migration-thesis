/**
 * Modellfreier Scan eines eingefrorenen Datensatz-Bündels auf unbestehbare Testport-Defekte.
 *
 *   npm run scan:testport -- <bundle-oder-seals-dir> [--out=<datei.json>] [--alle]
 *                            [--nach-transformation]
 *
 * Ausgabe: JSON-Liste `{ taskId, fehlertypen[], belege }` (ohne `--alle` nur Tasks mit Befund),
 * Zusammenfassung je Fehlertyp auf stderr.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { flag, hasFlag, positional } from "../../experiment-core/src/cli-args.js";
import { scanDatasetBundle } from "../shared/testport-scan.js";

const root = positional();
if (!root) {
  console.error(
    "Aufruf: npm run scan:testport -- <bundle-oder-seals-dir> [--out=<datei.json>] [--alle] [--nach-transformation]",
  );
  process.exit(2);
}
const ergebnisse = scanDatasetBundle(path.resolve(root), {
  nachTransformation: hasFlag("nach-transformation"),
});
const ausgabe = hasFlag("alle")
  ? ergebnisse
  : ergebnisse.filter((e) => e.fehlertypen.length > 0 || e.belege["scan-fehler"]);
const json = JSON.stringify(ausgabe, null, 2) + "\n";
const out = flag("out");
if (out) {
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, json);
} else process.stdout.write(json);

const zaehler = new Map<string, number>();
for (const e of ergebnisse)
  for (const typ of [...e.fehlertypen, ...(e.belege["scan-fehler"] ? ["scan-fehler"] : [])])
    zaehler.set(typ, (zaehler.get(typ) ?? 0) + 1);
console.error(
  `${ergebnisse.length} Seals gescannt, ${ausgabe.length} mit Befund` +
    [...zaehler]
      .sort()
      .map(([typ, n]) => `\n  ${typ}: ${n}`)
      .join(""),
);
