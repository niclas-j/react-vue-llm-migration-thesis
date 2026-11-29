import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASELINE_ONLY_SCHEMA,
  baselineEntry,
  buildBaselineOnlySummary,
  formatBaselineLine,
  workspaceErrorEntry,
} from "./baseline-only.js";
import { nodeMajorOf, type FrameworkSynthTask } from "./framework-dataset.js";
import { parseRetryStatuses, planTask } from "./plan.js";
import {
  isLockfile,
  restoreSealedLockfiles,
  sealedLockfileContent,
  verifyCheckout,
} from "./source-workspace.js";
import type { SourceRunResult } from "./synthesize.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "synthese-plan-"));
  roots.push(root);
  return root;
}

function write(root: string, file: string, content: string): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const sha = (content: string) => createHash("sha256").update(content).digest("hex");

const task = { sealId: "acme__repo__Thing__react-to-vue", repo: "acme__repo" };
const info = {
  runner: "jest",
  installMs: 1200,
  nodeMajor: 22,
  restoredLockfile: [],
  missingLockfile: ["yarn.lock"],
};

function run(overrides: Partial<SourceRunResult>): SourceRunResult {
  return {
    ok: true,
    numTests: 3,
    numPassed: 3,
    numFailed: 0,
    failedTitles: [],
    execError: false,
    execErrorKind: null,
    stderrTail: "",
    ...overrides,
  } as SourceRunResult;
}

describe("Lockdatei der Qualifikation", () => {
  const commit = "a".repeat(40);
  function checkout(): string {
    const dir = tempDir();
    write(dir, ".git/HEAD", `${commit}\n`);
    write(dir, "src/Thing.tsx", "export const Thing = 1;\n");
    return dir;
  }
  function synthTask(files: Array<{ path: string; sha256: string }>): FrameworkSynthTask {
    return { repoCommit: commit, sourceFileHashes: files } as unknown as FrameworkSynthTask;
  }
  const source = { path: "src/Thing.tsx", sha256: sha("export const Thing = 1;\n") };

  it("meldet eine fehlende Lockdatei statt abzubrechen, jede andere fehlende Datei bleibt Fehler", () => {
    const dir = checkout();
    const lock = { path: "packages/ui/yarn.lock", sha256: sha("lock\n") };
    expect(verifyCheckout(dir, synthTask([source, lock]))).toEqual([lock]);
    expect(() =>
      verifyCheckout(dir, synthTask([source, { path: "src/Fehlt.tsx", sha256: "00" }])),
    ).toThrow(/Quelldatei fehlt/);
  });

  it("lässt eine vorhandene Lockdatei mit abweichendem Inhalt nicht durch", () => {
    const dir = checkout();
    write(dir, "yarn.lock", "anders\n");
    expect(() =>
      verifyCheckout(dir, synthTask([{ path: "yarn.lock", sha256: sha("lock\n") }])),
    ).toThrow(/weicht vom Seal ab/);
  });

  it("spielt nur Inhalte mit passendem Hash aus dem Seal ein und weist den Rest aus", () => {
    const seal = tempDir();
    write(seal, "closure/yarn.lock", "lock\n");
    write(seal, "node_modules/x/package-lock.json", "fremd\n");
    const repo = tempDir();
    const found = { path: "packages/ui/yarn.lock", sha256: sha("lock\n") };
    const wrongHash = { path: "pnpm-lock.yaml", sha256: sha("nicht im seal\n") };
    const ignored = { path: "package-lock.json", sha256: sha("fremd\n") };
    expect(sealedLockfileContent(seal, found)?.toString()).toBe("lock\n");
    expect(sealedLockfileContent(seal, ignored)).toBeNull();
    expect(restoreSealedLockfiles(repo, seal, [found, wrongHash, ignored])).toEqual({
      restored: ["packages/ui/yarn.lock"],
      missing: ["pnpm-lock.yaml", "package-lock.json"],
    });
    expect(fs.readFileSync(path.join(repo, "packages/ui/yarn.lock"), "utf8")).toBe("lock\n");
    expect(fs.existsSync(path.join(repo, "pnpm-lock.yaml"))).toBe(false);
  });

  it("erkennt Lockdateien am Dateinamen", () => {
    expect(isLockfile("packages/ui/pnpm-lock.yaml")).toBe(true);
    expect(isLockfile("src/yarn.lock.ts")).toBe(false);
  });
});

describe("Node-Version der Qualifikation", () => {
  it("liest die Major-Version aus der Seal-Angabe", () => {
    expect(nodeMajorOf("v26.8.1")).toBe(26);
    expect(nodeMajorOf("22.11.0")).toBe(22);
    expect(nodeMajorOf(null)).toBeNull();
    expect(nodeMajorOf("unbekannt")).toBeNull();
  });
});

describe("--resume und --retry-status", () => {
  function outDir(status: string, withCandidate = false): string {
    const dir = tempDir();
    write(
      dir,
      "manifest.json",
      JSON.stringify({
        status,
        generator: { provider: "p", model: "m" },
        llmUsage: null,
        tests: { requested: 6 },
      }),
    );
    if (withCandidate) write(dir, "raw/generated-candidate.txt", "it('a', () => {});\n");
    return dir;
  }

  it("rechnet ohne Flags alles neu und liest kein Manifest", () => {
    expect(planTask(outDir("passed"), { resume: false, retryStatuses: [] })).toEqual({
      action: "run",
      reuse: null,
    });
  });

  it("überspringt mit --resume abgeschlossene Ergebnisse, nicht aber workspace-error", () => {
    const options = { resume: true, retryStatuses: [] };
    for (const status of ["passed", "source-baseline-red", "collection-failed", "flaky-or-red"]) {
      expect(planTask(outDir(status), options).action).toBe("skip");
    }
    for (const status of ["workspace-error", "generation-failed"]) {
      expect(planTask(outDir(status), options)).toEqual({ action: "run", reuse: null });
    }
    expect(planTask(tempDir(), options)).toEqual({ action: "run", reuse: null });
  });

  it("rechnet mit --retry-status genau die genannten Status neu, auch ohne --resume", () => {
    const options = { resume: false, retryStatuses: parseRetryStatuses("source-baseline-red") };
    expect(planTask(outDir("source-baseline-red"), options)).toEqual({
      action: "run",
      reuse: null,
    });
    expect(planTask(outDir("passed"), options).action).toBe("skip");
    expect(planTask(outDir("workspace-error"), options).action).toBe("run");
  });

  it("verwendet beim Neurechnen den gespeicherten Kandidaten", () => {
    const plan = planTask(outDir("flaky-or-red", true), {
      resume: true,
      retryStatuses: ["flaky-or-red"],
    });
    expect(plan.action).toBe("run");
    if (plan.action !== "run") return;
    expect(plan.reuse?.code).toContain("it('a'");
    expect(plan.reuse?.fromStatus).toBe("flaky-or-red");
    expect(plan.reuse?.requestedTests).toBe(6);
  });

  it("liest die Statusliste und lehnt unbekannte Status ab", () => {
    expect(parseRetryStatuses(undefined)).toEqual([]);
    expect(parseRetryStatuses(" workspace-error, source-baseline-red ,")).toEqual([
      "workspace-error",
      "source-baseline-red",
    ]);
    expect(() => parseRetryStatuses("rot")).toThrow(/unbekannter Status "rot"/);
  });
});

describe("--baseline-only", () => {
  it("urteilt wie der Syntheselauf: grün nur mit Tests und ohne Fehlschlag", () => {
    const green = baselineEntry(task, info, run({ launcher: "react-scripts test" }), 900);
    expect(green).toMatchObject({
      ok: true,
      errorKind: null,
      shortReason: null,
      numTests: 3,
      runner: "jest",
      launcher: "react-scripts test",
      nodeMajor: 22,
      missingLockfile: ["yarn.lock"],
      baselineMs: 900,
    });
    const empty = baselineEntry(
      task,
      info,
      run({ numTests: 0, numPassed: 0, excludedProjects: ["browser"] }),
      10,
    );
    expect(empty.ok).toBe(false);
    expect(empty.errorKind).toBe("source-baseline-red");
    expect(empty.shortReason).toContain("0/0 bestanden");
    expect(empty.shortReason).toContain("Browser-Projekt ausgeschlossen: browser");
    const red = baselineEntry(
      task,
      info,
      run({ ok: false, numPassed: 2, numFailed: 1, stderrTail: "Zeile 1\nZeile 2" }),
      10,
    );
    expect(red.shortReason).toBe("Original-Suite am Pin nicht grün (2/3 bestanden)");
    expect(red.reason).toContain("Zeile 2");
  });

  it("nennt die roten Titel und weist Ausweichversion, Installations-Node und Submodule aus", () => {
    const red = baselineEntry(
      task,
      info,
      run({ ok: false, numPassed: 2, numFailed: 1, failedTitles: ["zählt herunter", ""] }),
      10,
    );
    expect(red.failedTitles).toEqual(["zählt herunter"]);
    expect(red.reason).toBe(
      "Original-Suite am Pin nicht grün (2/3 bestanden)\nRot: zählt herunter",
    );
    expect(red).toMatchObject({ nodeFallbackFrom: null, installNodeMajor: null, submodules: [] });
    const moved = baselineEntry(
      task,
      { ...info, nodeMajor: 18, installNodeMajor: 24, submodules: ["src/_common"] },
      run({ nodeFallback: { from: 18, to: 24 } }),
      10,
    );
    expect(moved).toMatchObject({
      ok: true,
      nodeMajor: 24,
      nodeFallbackFrom: 18,
      installNodeMajor: 24,
      submodules: ["src/_common"],
    });
  });

  it("schreibt je Task eine tabulatorgetrennte Zeile", () => {
    expect(formatBaselineLine(baselineEntry(task, info, run({}), 1))).toBe(
      "acme__repo__Thing__react-to-vue\tok\t3/3\t-\t-",
    );
    expect(
      formatBaselineLine(workspaceErrorEntry(task, "Installation fehlgeschlagen\nDetails")),
    ).toBe(
      "acme__repo__Thing__react-to-vue\tFEHLER\t0/0\tworkspace-error\tInstallation fehlgeschlagen",
    );
  });

  it("zählt in der Zusammenfassung je Fehlerart", () => {
    const summary = buildBaselineOnlySummary({
      dataset: "framework-test",
      generatedAt: "2026-10-07T00:00:00.000Z",
      entries: [
        baselineEntry(task, info, run({}), 1),
        baselineEntry(task, info, run({ ok: false, numFailed: 1, numPassed: 2 }), 1),
        workspaceErrorEntry(task, "kaputt"),
      ],
      aborted: null,
      wallMs: 5000,
      concurrency: 3,
    });
    expect(summary).toMatchObject({
      schemaVersion: BASELINE_ONLY_SCHEMA,
      tasks: 3,
      counts: { ok: 1, "workspace-error": 1, "source-baseline-red": 1 },
      aborted: null,
      concurrency: 3,
    });
    expect(summary.entries).toHaveLength(3);
  });
});
