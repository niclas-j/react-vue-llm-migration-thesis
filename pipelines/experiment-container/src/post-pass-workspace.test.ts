import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, test } from "vitest";
import { syncCandidateFiles } from "./post-pass-workspace.js";

/** Ein Containerlauf setzt `process.env.TMPDIR` prozessweit um; die früh gemerkte Basis hält die
 *  Wurzeln dieses Tests außerhalb bereits gelöschter Bäume. */
const TEMPORARY_BASE = os.tmpdir();
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function baum(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(TEMPORARY_BASE, "post-pass-workspace-"));
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

test("kopiert vorhandene Kandidaten und legt verschachtelte Verzeichnisse an", () => {
  const source = baum({ "src/tief/a.ts": "kandidat\n" });
  const target = baum({});

  const bilanz = syncCandidateFiles(source, target, ["src/tief/a.ts"]);

  expect(bilanz).toEqual({ kopiert: 1, entfernt: 0 });
  expect(fs.readFileSync(path.join(target, "src/tief/a.ts"), "utf8")).toBe("kandidat\n");
});

test("entfernt Kandidaten, die in der Quelle fehlen", () => {
  const source = baum({});
  const target = baum({ "src/alt.ts": "gold\n" });

  const bilanz = syncCandidateFiles(source, target, ["src/alt.ts"]);

  expect(bilanz).toEqual({ kopiert: 0, entfernt: 1 });
  expect(fs.existsSync(path.join(target, "src/alt.ts"))).toBe(false);
});

test("überschreibt eine schreibgeschützte Zieldatei und lässt Fremddateien unberührt", () => {
  const source = baum({ "src/a.ts": "neu\n" });
  const target = baum({ "src/a.ts": "alt\n", "src/fremd.ts": "bleibt\n" });
  fs.chmodSync(path.join(target, "src/a.ts"), 0o444);

  const bilanz = syncCandidateFiles(source, target, ["src/a.ts"]);

  expect(bilanz).toEqual({ kopiert: 1, entfernt: 0 });
  expect(fs.readFileSync(path.join(target, "src/a.ts"), "utf8")).toBe("neu\n");
  expect(fs.readFileSync(path.join(target, "src/fremd.ts"), "utf8")).toBe("bleibt\n");
});

test("ein fehlender Kandidat, der auch im Ziel fehlt, bleibt folgenlos", () => {
  const source = baum({});
  const target = baum({});

  expect(syncCandidateFiles(source, target, ["src/nie.ts"])).toEqual({ kopiert: 0, entfernt: 0 });
});
