import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  formatResourceLine,
  pidBudgetShare,
  readCgroupPids,
  readResourceSnapshot,
  type ResourceSnapshot,
} from "./resource-monitor.js";

function fixtureRoot(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "resource-monitor-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

test("readCgroupPids liest Ist und Grenze", () => {
  const root = fixtureRoot({ "pids.current": "137\n", "pids.max": "512\n" });
  try {
    assert.deepEqual(readCgroupPids(root), { current: 137, max: 512 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("readCgroupPids meldet ein unbegrenztes Kontingent und fehlende Quellen als null", () => {
  const root = fixtureRoot({ "pids.current": "12\n", "pids.max": "max\n" });
  try {
    assert.deepEqual(readCgroupPids(root), { current: 12, max: null });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(readCgroupPids(path.join(os.tmpdir(), "gibt-es-nicht")), {
    current: null,
    max: null,
  });
});

test("readResourceSnapshot bleibt bei unlesbaren Quellen vollständig", () => {
  const fehlt = path.join(os.tmpdir(), "resource-monitor-gibt-es-nicht");
  const snapshot = readResourceSnapshot(fehlt, {
    cgroupRoot: fehlt,
    procRoot: fehlt,
    meminfoPath: path.join(fehlt, "meminfo"),
  });

  assert.deepEqual(snapshot.pids, { current: null, max: null });
  assert.equal(snapshot.processes, null);
  assert.equal(snapshot.zombies, null);
  assert.equal(snapshot.threads, null);
  assert.equal(snapshot.workFreeBytes, null);
  assert.equal(snapshot.memAvailableBytes, null);
  assert(Number.isFinite(Date.parse(snapshot.at)));
});

test("readResourceSnapshot liest Cgroup, Arbeitsplatte und Speicher aus Fixtures", () => {
  const root = fixtureRoot({
    "pids.current": "100\n",
    "pids.max": "512\n",
    meminfo: "MemTotal:       1000 kB\nMemAvailable:   20971520 kB\n",
  });
  try {
    const snapshot = readResourceSnapshot(root, {
      cgroupRoot: root,
      meminfoPath: path.join(root, "meminfo"),
    });

    assert.deepEqual(snapshot.pids, { current: 100, max: 512 });
    assert.equal(snapshot.memAvailableBytes, 20971520 * 1024);
    assert(snapshot.workFreeBytes !== null && snapshot.workFreeBytes > 0);
    if (process.platform === "linux") assert(snapshot.processes !== null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("formatResourceLine schreibt eine lesbare Zeile mit Auslastungsanteil", () => {
  const snapshot: ResourceSnapshot = {
    at: "2026-09-11T09:00:00.000Z",
    pids: { current: 123, max: 512 },
    processes: 80,
    zombies: 3,
    threads: 410,
    workFreeBytes: 86 * 1024 ** 3,
    memAvailableBytes: Math.round(20.1 * 1024 ** 3),
  };

  assert.equal(
    formatResourceLine(snapshot),
    "[res] pids=123/512 (24 %) procs=80 zombies=3 threads=410 work-frei=86.0 GiB mem-frei=20.1 GiB",
  );
});

test("formatResourceLine markiert fehlende Werte", () => {
  const line = formatResourceLine({
    at: "2026-09-11T09:00:00.000Z",
    pids: { current: 12, max: null },
    processes: null,
    zombies: null,
    threads: null,
    workFreeBytes: null,
    memAvailableBytes: null,
  });

  assert.equal(line, "[res] pids=12/? procs=? zombies=? threads=? work-frei=? mem-frei=?");
});

test("pidBudgetShare meldet den Anteil nur bei vollständiger Quelle", () => {
  assert.equal(pidBudgetShare({ current: 461, max: 512 }), 461 / 512);
  assert.equal(pidBudgetShare({ current: 461, max: null }), null);
  assert.equal(pidBudgetShare({ current: null, max: 512 }), null);
  assert.equal(pidBudgetShare({ current: 1, max: 0 }), null);
});
