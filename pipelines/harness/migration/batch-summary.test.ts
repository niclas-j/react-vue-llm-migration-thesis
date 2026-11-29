import assert from "node:assert/strict";
import { test } from "vitest";
import { renderBatchSummaryMarkdown, type BatchSummary } from "./batch-summary.js";

const summary: BatchSummary = {
  meta: {
    startedAt: "2026-08-10T08:00:00Z",
    finishedAt: "2026-08-10T08:30:00Z",
    k: 2,
    concurrency: 3,
    sealedRoot: "/daten/sealed",
    runsRoot: "/daten/runs",
    configPfad: "/daten/config.json",
    harnessGit: { head: "abc1234", dirty: true },
    geplant: 4,
    gelaufen: 3,
    uebersprungen: 1,
    crashed: 1,
    notStarted: 0,
  },
  jobs: [
    {
      sealId: "einheit-a",
      rep: 1,
      status: "ok",
      klasse: "C1",
      numPassed: 3,
      numFailed: 0,
      rounds: 2,
      wallMs: 1500,
      tokens: { totalTokens: 900 },
    },
    { sealId: "einheit-a", rep: 2, status: "crashed", exitCode: 7 },
    { sealId: "einheit-b", rep: 1, status: "übersprungen" },
    { sealId: "einheit-b", rep: 2, status: "abgebrochen" },
  ],
};

test("stellt Matrix und Detailtabelle aus der Summary dar", () => {
  const md = renderBatchSummaryMarkdown(summary, ["einheit-a", "einheit-b", "einheit-c"]);

  assert.match(md, /- k=2 · concurrency=3/);
  assert.match(md, /Harness-Git: `abc1234` \(dirty\)/);
  assert.match(md, /- Jobs: 4 geplant · 3 gelaufen · 1 übersprungen · 1 crashed/);
  assert.match(md, /\| einheit-a \| C1 · 3\/3 \| crashed \(exit 7\) \|/);
  assert.match(md, /\| einheit-b \| übersprungen \| abgebrochen \(Infrastrukturfehler/);
  // Eine geplante Einheit ohne Job bleibt als leere Zeile sichtbar.
  assert.match(md, /\| einheit-c \| — \| — \|/);
  assert.match(md, /\| einheit-a \| 1 \| ok \| C1 \| — \| 3\/3 \| 2 \| 1\.5 \| 900 \|/);
});

test("markiert fehlende Werte einheitlich mit Gedankenstrich", () => {
  const md = renderBatchSummaryMarkdown(
    { ...summary, jobs: [{ sealId: "einheit-a", rep: 1, status: "ok" }] },
    ["einheit-a"],
  );
  assert.match(md, /\| einheit-a \| 1 \| ok \| — \| — \| \?\/0 \| — \| — \| — \|/);
});
