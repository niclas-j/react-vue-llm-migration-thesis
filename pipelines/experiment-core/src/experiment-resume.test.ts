import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  EXPERIMENT_RESUME_SCHEMA,
  loadExperimentResumeFile,
  parseExperimentResume,
  resumeRunKey,
  resumeSelectionKeys,
  resumeSelectionSha256,
} from "./experiment-resume.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const BASE = {
  schemaVersion: EXPERIMENT_RESUME_SCHEMA,
  sourceExperimentId: "framework50x2-qwen27b-onfailstack-12-30400e2fa105",
  sourceResultManifestSha256: "a".repeat(64),
  sourceRunBundleContentSha256: "b".repeat(64),
  runs: [
    { taskId: "acme__counter__useCounter", replicate: 2 },
    { taskId: "acme__timer__useTimer", replicate: 2 },
  ],
};

test("gültige Auswahl wird mit exakten Schlüsseln akzeptiert", () => {
  const parsed = parseExperimentResume(BASE);

  assert.equal(parsed.runs.length, 2);
  assert.deepEqual(
    [...resumeSelectionKeys(parsed)],
    ["acme__counter__useCounter#2", "acme__timer__useTimer#2"],
  );
  assert.equal(resumeRunKey("a", 3), "a#3");
});

test("Auswahl wird gegen Schema, Leere, Dubletten und Hashformate geprüft", () => {
  assert.throws(
    () => parseExperimentResume({ ...BASE, schemaVersion: "resume-v2" }),
    /schemaVersion/,
  );
  assert.throws(() => parseExperimentResume({ ...BASE, runs: [] }), /runs darf nicht leer sein/);
  assert.throws(
    () => parseExperimentResume({ ...BASE, runs: [BASE.runs[0], { ...BASE.runs[0] }] }),
    /doppelt/,
  );
  assert.throws(
    () => parseExperimentResume({ ...BASE, runs: [{ taskId: "a", replicate: 0 }] }),
    /replicate/,
  );
  assert.throws(
    () => parseExperimentResume({ ...BASE, runs: [{ taskId: "a", replicate: 1.5 }] }),
    /replicate/,
  );
  assert.throws(
    () => parseExperimentResume({ ...BASE, runs: [{ taskId: "a", replicate: 1, extra: 1 }] }),
    /unbekannte Felder/,
  );
  assert.throws(
    () => parseExperimentResume({ ...BASE, sourceResultManifestSha256: "kurz" }),
    /sourceResultManifestSha256/,
  );
  assert.throws(() => parseExperimentResume({ ...BASE, notiz: "x" }), /unbekannte Felder/);
});

test("selectionSha256 ist reihenfolgeunabhängig und trennt verschiedene Auswahlen", () => {
  const gedreht = parseExperimentResume({ ...BASE, runs: [...BASE.runs].reverse() });
  const kleiner = parseExperimentResume({ ...BASE, runs: [BASE.runs[0]] });

  assert.equal(resumeSelectionSha256(gedreht), resumeSelectionSha256(parseExperimentResume(BASE)));
  assert.notEqual(resumeSelectionSha256(kleiner), resumeSelectionSha256(gedreht));
});

test("loadExperimentResumeFile liest die Datei aus dem Experimentverzeichnis", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "experiment-resume-"));
  roots.push(root);
  const file = path.join(root, "resume.json");
  fs.writeFileSync(file, `${JSON.stringify(BASE, null, 2)}\n`);

  assert.equal(loadExperimentResumeFile(file).sourceExperimentId, BASE.sourceExperimentId);
});
