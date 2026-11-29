import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SNAPSHOT_DIFF_CAP,
  enrichSnapshotFailures,
  extractVitestSnapshotDiff,
} from "./snapshot-feedback.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
/** stderr eines echten vitest-3.2.6-Laufs (Run 5531, vue50-qwen27b-m10-05). */
const VITEST = fs.readFileSync(path.join(FIXTURES, "vitest-snapshot-stderr.txt"), "utf8");
const JEST = fs.readFileSync(path.join(FIXTURES, "jest-snapshot-stderr.txt"), "utf8");
/** stderr des realen Dauerfails (vue50-glm53flash-onfail-02 r1, django_builder Login.vue). */
const GLM_LOGIN = fs.readFileSync(
  path.join(FIXTURES, "vitest-snapshot-stderr-glm-login.txt"),
  "utf8",
);
const SNAPSHOT_NAME = "mount component 1";

describe("extractVitestSnapshotDiff", () => {
  it("löst den Expected/Received-Block ohne ANSI und ohne Stack-Frame heraus", () => {
    const diff = extractVitestSnapshotDiff(VITEST, SNAPSHOT_NAME)!;

    expect(diff).toContain("- Expected");
    expect(diff).toContain("+ Received");
    expect(diff).toContain("text-red-darken-3");
    expect(diff).toContain('width="200"');
    expect(diff).not.toMatch(/\x1b\[/);
    expect(diff).not.toContain("❯");
  });

  it("erfasst die vitest-Kurzform aus Expected-/Received-Zeile", () => {
    const kurz = [
      "Error: Snapshot `ssr > cache fetches data correctly on SSR 1` mismatched",
      "",
      'Expected: ""<div>data: value, status: server loaded</div>""',
      'Received: ""<div>data: null, status: loading</div>""',
      "",
      " ❯ test/ssr.spec.ts:21:18",
    ].join("\n");

    const diff = extractVitestSnapshotDiff(kurz, "ssr > cache fetches data correctly on SSR 1")!;

    expect(diff).toContain('Expected: ""<div>data: value, status: server loaded</div>""');
    expect(diff).toContain('Received: ""<div>data: null, status: loading</div>""');
    expect(diff).not.toContain("❯");
  });

  it("holt den Diff auch aus dem stderr des realen JSON-Reporter-Laufs heraus", () => {
    const diff = extractVitestSnapshotDiff(GLM_LOGIN, SNAPSHOT_NAME)!;

    expect(diff.startsWith("- Expected")).toBe(true);
    // Genau die Attributstrings, die Gold ändert und die die Rohmeldung nicht nennt.
    expect(diff).toContain('prepend-icon="mdi-account"');
    expect(diff).toContain('prepend-icon="mdi-lock"');
    expect(diff).not.toMatch(/\x1b\[/);
    expect(diff).not.toContain("❯");
  });

  it("liefert null für einen unbekannten Snapshot-Namen", () => {
    expect(extractVitestSnapshotDiff(VITEST, "mount component 2")).toBeNull();
  });

  it("kürzt einen überlangen Block auf den Deckel und markiert die Kürzung", () => {
    const lang = VITEST.replace(
      "@@ -6,12 +6,12 @@",
      `@@ -6,12 +6,12 @@\n${"-             <v-spacer></v-spacer>\n".repeat(200)}`,
    );

    const diff = extractVitestSnapshotDiff(lang, SNAPSHOT_NAME)!;

    expect(diff.endsWith("…")).toBe(true);
    expect(diff.length).toBe(SNAPSHOT_DIFF_CAP + 1);
  });
});

describe("enrichSnapshotFailures", () => {
  const meldung = `mount component: Error: Snapshot \`${SNAPSHOT_NAME}\` mismatched`;

  it("hängt den Diff an eine vitest-Snapshot-Meldung an", () => {
    const [angereichert] = enrichSnapshotFailures([meldung], VITEST);

    expect(
      angereichert.startsWith(`${meldung}\n\nSnapshot-Diff (- Expected / + Received):\n`),
    ).toBe(true);
    expect(angereichert).toContain("text-red-darken-3");
  });

  it("hängt auch die Kurzform an eine vitest-Snapshot-Meldung an", () => {
    const kurzName = "ssr > cache fetches data correctly on SSR 1";
    const kurzMeldung = `ssr: Error: Snapshot \`${kurzName}\` mismatched`;
    const kurz = [
      `Error: Snapshot \`${kurzName}\` mismatched`,
      "",
      'Expected: ""<div>data: value</div>""',
      'Received: ""<div>data: null</div>""',
      "",
      " ❯ test/ssr.spec.ts:21:18",
    ].join("\n");

    const [angereichert] = enrichSnapshotFailures([kurzMeldung], kurz);

    expect(
      angereichert.startsWith(`${kurzMeldung}\n\nSnapshot-Diff (- Expected / + Received):\n`),
    ).toBe(true);
    expect(angereichert).toContain('Received: ""<div>data: null</div>""');
  });

  it("lässt Nicht-Snapshot-Meldungen und jest-Meldungen byteidentisch", () => {
    const andere = "rendert Titel: Error: expected 'a' to equal 'b'";
    // jest trägt den Diff bereits im Report; die Meldung darf kein zweites Mal wachsen.
    const jest = JEST.slice(JEST.indexOf("- Snapshot"), JEST.indexOf("- Snapshot") + 400);

    expect(enrichSnapshotFailures([andere, jest], VITEST)).toEqual([andere, jest]);
  });

  it("erhält Reihenfolge und Anzahl der Meldungen", () => {
    const eingabe = ["a: Error: x", meldung, "b: Error: y"];

    const ausgabe = enrichSnapshotFailures(eingabe, VITEST);

    expect(ausgabe).toHaveLength(3);
    expect(ausgabe[0]).toBe(eingabe[0]);
    expect(ausgabe[2]).toBe(eingabe[2]);
    expect(ausgabe[1]).not.toBe(eingabe[1]);
  });

  it("lässt die Meldung unverändert, wenn stderr keinen Block trägt", () => {
    expect(enrichSnapshotFailures([meldung], "")).toEqual([meldung]);
  });
});
