import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GateRunResult } from "../../version-harness/src/test-synthesis/gate.js";
import { countTestCases, listTestCases } from "../../version-harness/src/test-synthesis/prune.js";
import { isolateCrashingTests, titlePattern } from "./isolation.js";
import { loadFrameworkSynthTasks, type FrameworkSynthTask } from "./framework-dataset.js";
import {
  FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
  buildFrameworkSynthesisPrompt,
  selectWithinBudget,
} from "./prompt.js";
import { readCheckoutHead, verifyCheckout } from "./source-workspace.js";
import {
  CandidateGenerationError,
  baselineWithBrowserProjects,
  buildFrameworkSummary,
  chooseCandidatePath,
  defaultRunTimeoutMs,
  removeSnapshotTests,
  requestedFrameworkTests,
  syntaxErrors,
  synthesizeFrameworkTask,
  type GenerateCandidate,
  type SourceRunResult,
  type SynthesisExecutor,
} from "./synthesize.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ma-synthese-test-"));
  roots.push(root);
  return root;
}

function write(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function bundleWithSeal(): string {
  const bundle = tempDir();
  write(bundle, "manifest.json", JSON.stringify({ datasetId: "framework-test" }));
  const seal = path.join(bundle, "seals", "acme__repo__Thing__react-to-vue");
  write(
    seal,
    "meta.json",
    JSON.stringify({
      artifactId: "S2:src/Thing.tsx#Thing",
      direction: "react->vue",
      sourceFramework: "react",
      entry: { file: "src/Thing.tsx", symbol: "Thing" },
      provenance: { repo: "acme__repo", repoCommit: "a".repeat(40), packageRoot: "packages/ui" },
    }),
  );
  write(
    seal,
    "source-eligibility.json",
    JSON.stringify({
      input: {
        packageRoot: "packages/ui",
        sourceFiles: [{ path: "packages/ui/src/Thing.tsx", sha256: "00" }],
      },
      evidence: { directTests: 4 },
    }),
  );
  write(
    seal,
    "test-contract.json",
    JSON.stringify({
      records: [
        { origin: "original", side: "source", artifact: "tests/src/Thing.test.tsx" },
        { origin: "original", side: "target", artifact: "target_scaffold/src/Thing.test.ts" },
      ],
      synthesisManifest: null,
    }),
  );
  write(seal, "tests/src/Thing.test.tsx", "it('rendert', () => {});\n");
  write(seal, "tests/src/helpers.ts", "export const helper = 1;\n");
  write(seal, "closure/src/a.ts", "export const a = 1;\n");
  write(seal, "closure/src/Thing.tsx", "export const Thing = () => null;\n");
  return bundle;
}

function loadTask(): FrameworkSynthTask {
  return loadFrameworkSynthTasks(bundleWithSeal())[0];
}

const green = (numTests: number): GateRunResult => ({
  ok: true,
  numTests,
  numPassed: numTests,
  numFailed: 0,
  execError: false,
  execErrorKind: null,
  stderrTail: null,
  failedTitles: [],
});

function candidateWith(count: number, extra = ""): string {
  const tests = Array.from(
    { length: count },
    (_, index) => `  it("fall ${index + 1}", () => {\n    expect(${index}).toBe(${index});\n  });`,
  );
  return `describe("Thing", () => {\n${tests.join("\n\n")}\n${extra}});\n`;
}

/** Fake-Runner: Kandidatentests zählen über den geschriebenen Code, Original fest vier Tests. */
function fakeExecutor(
  options: {
    redTitles?: string[];
    crashTitles?: string[];
    hangTitles?: string[];
    brokenFile?: boolean;
    /** Wie ein echter Runner: eine Datei mit Syntaxfehlern lädt nicht. */
    syntaxAware?: boolean;
    baseline?: SourceRunResult;
  } = {},
) {
  const files = new Map<string, string>();
  const removed: string[] = [];
  const timeouts: Array<number | undefined> = [];
  const executor: SynthesisExecutor = {
    runner: "vitest",
    run: (testFiles, runOptions) => {
      timeouts.push(runOptions?.timeoutMs);
      const candidate = testFiles.find((file) => file.includes(".synth."));
      const original = testFiles.some((file) => !file.includes(".synth.")) ? 4 : 0;
      if (!candidate) return options.baseline ?? green(original);
      const code = files.get(candidate) ?? "";
      const pattern = runOptions?.testNamePattern ? new RegExp(runOptions.testNamePattern) : null;
      const selected = listTestCases(code)
        .map((block) => block.title ?? "")
        .filter((title) => !pattern || pattern.test(`Thing ${title}`));
      const failure = (kind: string): GateRunResult => ({
        ...green(0),
        ok: false,
        execError: true,
        execErrorKind: kind,
      });
      if (options.brokenFile) return failure("collection");
      if (options.syntaxAware && syntaxErrors(code, candidate).length) return failure("collection");
      if (selected.some((title) => options.hangTitles?.includes(title))) return failure("timeout");
      if (selected.some((title) => options.crashTitles?.includes(title))) {
        return failure("collection");
      }
      const red = (options.redTitles ?? []).filter((title) => selected.includes(title));
      const total = selected.length + original;
      return {
        ...green(total),
        ok: red.length === 0,
        numPassed: total - red.length,
        numFailed: red.length,
        failedTitles: red,
      };
    },
    writeCandidate: (file, code) => void files.set(file, code),
    removeCandidate: (file) => {
      files.delete(file);
      removed.push(file);
    },
  };
  return { executor, files, removed, timeouts };
}

const generator = {
  provider: "dry-run",
  model: "fixture",
  temperature: 0.6,
  samplingSeed: 1,
  thinking: "disabled" as const,
  reasoningEffort: "low",
};

function generating(code: string): GenerateCandidate {
  return async () => ({ code, responseModel: null, attempts: 1, usage: null });
}

describe("Quellseiten-Synthese", () => {
  it("fordert den doppelten gedeckelten Bedarf, mindestens sechs Tests", () => {
    expect(requestedFrameworkTests(1)).toBe(6);
    expect(requestedFrameworkTests(4)).toBe(6);
    expect(requestedFrameworkTests(5)).toBe(7);
    expect(requestedFrameworkTests(7)).toBe(10);
    expect(requestedFrameworkTests(15)).toBe(21);
    expect(requestedFrameworkTests(40)).toBe(21);
    expect(requestedFrameworkTests(7, 2)).toBe(14);
    expect(requestedFrameworkTests(40, 2)).toBe(30);
  });

  it("setzt das Zeitlimit je Lauf auf das Sechsfache der Baseline, mindestens 60 s", () => {
    expect(defaultRunTimeoutMs(1500)).toBe(60_000);
    expect(defaultRunTimeoutMs(20_000)).toBe(120_000);
  });

  it("grenzt abstürzende und hängende Tests per Halbierung ein", () => {
    const titles = Array.from({ length: 9 }, (_, index) => `fall ${index + 1}`);
    const patterns: string[] = [];
    const isolation = isolateCrashingTests({
      titles,
      execute: (pattern) => {
        patterns.push(pattern);
        const selected = titles.filter((title) => new RegExp(pattern).test(`Thing ${title}`));
        const kind = selected.includes("fall 3")
          ? "collection"
          : selected.includes("fall 8")
            ? "timeout"
            : null;
        return { ...green(selected.length), ok: !kind, execError: !!kind, execErrorKind: kind };
      },
    });
    expect(isolation.attempted).toBe(true);
    expect(isolation.unresolved).toBe(false);
    expect(isolation.removed).toEqual([
      { title: "fall 3", kind: "crash" },
      { title: "fall 8", kind: "timeout" },
    ]);
    expect(isolation.runs).toBe(patterns.length);
    expect(isolation.runs).toBeLessThan(titles.length + 6);
    expect(new RegExp(titlePattern(["a (b)"])).test("Thing a (b)")).toBe(true);
    expect(new RegExp(titlePattern(["fall 1"])).test("Thing fall 10")).toBe(false);
  });

  it("isoliert nicht, wenn schon die Datei ohne Tests nicht lädt", () => {
    const isolation = isolateCrashingTests({
      titles: ["a", "b"],
      execute: () => ({ ...green(0), ok: false, execError: true, execErrorKind: "collection" }),
    });
    expect(isolation).toEqual({ attempted: false, removed: [], runs: 1, unresolved: false });
  });

  it("liest Quelltests, Helfer und Closure mit Entry zuerst aus dem Seal", () => {
    const task = loadTask();
    expect(task.sealId).toBe("acme__repo__Thing__react-to-vue");
    expect(task.datasetId).toBe("framework-test");
    expect(task.packageRoot).toBe("packages/ui");
    expect(task.sourceTests.map((file) => file.path)).toEqual(["src/Thing.test.tsx"]);
    expect(task.helperFiles.map((file) => file.path)).toEqual(["src/helpers.ts"]);
    expect(task.closureFiles.map((file) => file.path)).toEqual(["src/Thing.tsx", "src/a.ts"]);
    expect(task.numOriginalTests).toBe(4);
  });

  it("baut den Prompt mit eigener Version, Zusatzregeln und Auslassungsvermerk", () => {
    const task = loadTask();
    task.closureFiles.push({ path: "src/riesig.ts", content: "x".repeat(200_000) });
    const prompt = buildFrameworkSynthesisPrompt({
      task,
      runner: "vitest",
      candidatePath: "src/Thing.synth.test.tsx",
      requestedTests: 8,
    });
    expect(prompt.promptVersion).toBe(FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION);
    expect(prompt.userPrompt).toContain("=== QUELLE: src/Thing.tsx ===");
    expect(prompt.userPrompt).toContain("=== HELFER: src/helpers.ts ===");
    expect(prompt.userPrompt).toContain("Schreibe 8 zusätzliche Tests");
    expect(prompt.userPrompt).toContain("wrapper.vm");
    expect(prompt.promptVersion).toBe("framework-source-test-synthesis-v4");
    expect(prompt.userPrompt).toContain("15. Jede verwendete Testfunktion");
    expect(prompt.userPrompt).toContain("16. Prüfe nur von außen beobachtbares Verhalten");
    expect(prompt.userPrompt).toContain("kein\n    `typeof Komponente`");
    expect(prompt.userPrompt).toContain("17. Keine Referenzidentität");
    expect(prompt.userPrompt).toContain("18. Keine Tests für Ref-Weiterleitung (`forwardRef`");
    for (const rule of [
      "19. Sprich nur das fokale Symbol und Module an, die die vorhandenen Tests bereits importieren.",
      "20. Keine Assertions, die davon abhängen, was ein im Test selbst definierter Stub rendert",
      "21. Selektoren nur über Klassen, Rollen, Text oder Attribute aus dem gezeigten Code",
      "22. Keine Framework-Interna und -Diagnosedaten: keine `__v_`-/`$`-Schlüssel",
      "23. Bei Hooks/Composables keine Tests auf erneutes Rendern mit geänderten Argumenten",
      "24. Keine Tests, deren Erwartung von einem Provider, Kontext oder einer Locale abhängt",
      "25. Beschränke Assertions auf das im Titel genannte Verhalten",
    ])
      expect(prompt.userPrompt).toContain(rule);
    expect(prompt.userPrompt).toMatch(
      /fehlenden Element mit einer Ausnahme scheitern\.\n\n## Ausgabeformat/,
    );
    expect(prompt.userPrompt).toContain("- src/riesig.ts");
    expect(prompt.userPrompt).not.toContain("xxxxxxxxxx");
  });

  it("zeigt die erste Datei auch über dem Budget und lässt Binärdateien aus", () => {
    const selection = selectWithinBudget(
      [
        { path: "a.ts", content: "a".repeat(400) },
        { path: "b.png", content: "\u0000\u0001" },
        { path: "c.ts", content: "c".repeat(400) },
      ],
      50,
    );
    expect(selection.shown.map((file) => file.path)).toEqual(["a.ts"]);
    expect(selection.omitted).toEqual(["b.png", "c.ts"]);
  });

  it("entfernt Snapshot-Tests und verwirft nicht entfernbare Snapshot-Aufrufe", () => {
    const code = candidateWith(
      2,
      `  it("schnappschuss", () => {\n    expect(1).toMatchSnapshot();\n  });\n`,
    );
    const filtered = removeSnapshotTests(code);
    expect(filtered.rejected).toBeNull();
    expect(filtered.removedTitles).toEqual(["schnappschuss"]);
    expect(countTestCases(filtered.code)).toBe(2);

    const outside = removeSnapshotTests(
      `afterEach(() => {\n  expect(document.body).toMatchInlineSnapshot();\n});\n${candidateWith(1)}`,
    );
    expect(outside.rejected).toMatch(/außerhalb/);
    expect(removeSnapshotTests(candidateWith(2)).removedTitles).toEqual([]);
  });

  it("wählt den ersten Ablageort, den der Runner selbst findet", () => {
    const seen: string[] = [];
    const chosen = chooseCandidatePath(["test/a.test.ts", "src/b.spec.tsx"], {
      discovers: (file) => file.startsWith("src/"),
      writeCandidate: (file) => void seen.push(file),
      removeCandidate: () => {},
    });
    expect(chosen).toBe("src/b.synth.spec.tsx");
    expect(seen).toEqual(["test/a.synth.test.ts", "src/b.synth.spec.tsx"]);
    expect(
      chooseCandidatePath(["test/a.test.ts"], { writeCandidate() {}, removeCandidate() {} }),
    ).toBe("test/a.synth.test.ts");
  });

  it("nimmt einen grünen Kandidaten nach Pruning und Zuschnitt auf 15 Tests auf", async () => {
    const task = loadTask();
    const outputDir = tempDir();
    const { executor, files, removed } = fakeExecutor({ redTitles: ["fall 2"] });
    const manifest = await synthesizeFrameworkTask({
      task,
      executor,
      generate: generating(candidateWith(18)),
      generator,
      outputDir,
      installMs: 1000,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.status).toBe("passed");
    expect(manifest.sourceTestPath).toBe("src/Thing.synth.test.tsx");
    expect(manifest.sealId).toBe(task.sealId);
    expect(manifest.direction).toBe("react->vue");
    expect(manifest.tests).toMatchObject({
      original: 4,
      requested: 6,
      generated: 18,
      afterPruning: 17,
      accepted: 15,
    });
    expect(manifest.pruning?.rounds[0].removedTitles).toEqual(["fall 2"]);
    expect(manifest.trim).toEqual({ before: 17, after: 15 });
    expect(manifest.gate.collectRuns).toHaveLength(5);
    expect(manifest.sourceCheck).toBeNull();
    const artifact = fs.readFileSync(path.join(outputDir, "Thing.synth.test.tsx"), "utf8");
    expect(countTestCases(artifact)).toBe(15);
    expect(manifest.candidate?.artifact).toBe("Thing.synth.test.tsx");
    expect(fs.existsSync(path.join(outputDir, "prompt.txt"))).toBe(true);
    expect(files.size).toBe(0);
    expect(removed).toContain("src/Thing.synth.test.tsx");
  });

  it("entfernt abstürzende und hängende Tests und nimmt den Rest auf", async () => {
    const { executor, timeouts } = fakeExecutor({
      crashTitles: ["fall 2"],
      hangTitles: ["fall 5"],
      redTitles: ["fall 6"],
    });
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor,
      generate: generating(candidateWith(7)),
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
      baselineTimeoutMs: 300_000,
    });
    expect(manifest.status).toBe("passed");
    expect(manifest.crashIsolation?.removed).toEqual([
      { title: "fall 2", kind: "crash" },
      { title: "fall 5", kind: "timeout" },
    ]);
    expect(manifest.pruning?.rounds[0].removedTitles).toEqual(["fall 6"]);
    expect(manifest.tests).toMatchObject({ generated: 7, afterPruning: 4, accepted: 4 });
    expect(manifest.gate.triageRuns[0].execErrorKind).toBe("timeout");
    expect(manifest.runTimeoutMs).toBe(60_000);
    expect(timeouts[0]).toBe(300_000);
    expect(timeouts.slice(1).every((value) => value === 60_000)).toBe(true);
  });

  it("bleibt bei einem echten Kollektionsfehler bei collection-failed", async () => {
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor: fakeExecutor({ brokenFile: true }).executor,
      generate: generating(candidateWith(3)),
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.status).toBe("collection-failed");
    expect(manifest.crashIsolation).toBeNull();
  });

  it("entfernt Tests mit Typdiagnosen des Runners und nimmt den Rest auf", async () => {
    const { executor, files: written } = fakeExecutor();
    const run = executor.run;
    const codes: string[] = [];
    // Wie ts-jest: eine Stelle mit Typfehler verhindert das Laden der ganzen Datei.
    executor.run = (files, runOptions) => {
      const candidate = files.find((file) => file.includes(".synth."));
      const code = candidate ? (written.get(candidate) ?? "") : "";
      if (candidate) codes.push(code);
      const diagnostics = code.split("\n").flatMap((line, index) => {
        const typeError = line.indexOf("typfehler");
        if (typeError >= 0) return [`${candidate}:${index + 1}:${typeError + 1} - error TS2345: x`];
        if (line.startsWith("import { act }") && !code.includes("act(")) {
          return [`${candidate}:${index + 1}:10 - error TS6133: 'act' is declared`];
        }
        return [];
      });
      if (!diagnostics.length) return run(files, runOptions);
      return {
        ...green(0),
        ok: false,
        execError: true,
        execErrorKind: "collection",
        stderrTail: diagnostics.join("\n"),
      };
    };
    const candidate = [
      "import { act } from 'react';",
      "describe('Thing', () => {",
      "  it('a', () => { expect(1).toBe(1); });",
      "  it('b', () => { typfehler; });",
      "  it('c', () => { act(() => {}); typfehler; });",
      "  it('d', () => { expect(2).toBe(2); });",
      "});",
      "",
    ].join("\n");
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor,
      generate: generating(candidate),
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.status).toBe("passed");
    expect(manifest.typeDiagnostics?.rounds).toEqual([
      { removedTitles: ["b", "c"], removedImports: [], codes: ["TS2345"] },
      { removedTitles: [], removedImports: ["act"], codes: ["TS6133"] },
    ]);
    expect(manifest.tests).toMatchObject({ generated: 4, afterPruning: 2, accepted: 2 });
    expect(manifest.gate.triageRuns.map((entry) => entry.execErrorKind)).toEqual([
      "collection",
      "collection",
      null,
    ]);
    expect(manifest.pruningSyntaxError).toBeNull();
    expect(codes.at(-1)).not.toContain("import { act }");
  });

  it("bleibt bei collection-failed, wenn eine Typdiagnose außerhalb der Tests liegt", async () => {
    const { executor } = fakeExecutor();
    const run = executor.run;
    executor.run = (files, runOptions) =>
      files.some((file) => file.includes(".synth."))
        ? {
            ...green(0),
            ok: false,
            execError: true,
            execErrorKind: "collection",
            stderrTail: "src/Thing.synth.test.tsx:1:7 - error TS2322: x",
          }
        : run(files, runOptions);
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor,
      generate: generating(`const x: number = 'a';\n${candidateWith(2)}`),
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.status).toBe("collection-failed");
    expect(manifest.typeDiagnostics).toBeUndefined();
  });

  it("nimmt Browser-Projekte nur auf Anforderung und nur bei grüner Baseline dazu", () => {
    const excluded: SourceRunResult = { ...green(0), ok: false, excludedProjects: ["browser"] };
    const included: SourceRunResult = { ...green(6), browserProjects: ["browser"] };
    const calls: boolean[] = [];
    const settle = (enabled: boolean, withBrowser: SourceRunResult, ready = true) => {
      calls.length = 0;
      return baselineWithBrowserProjects({
        enabled,
        run: (include) => {
          calls.push(include);
          return include ? withBrowser : excluded;
        },
        prepareBrowsers: () => ready,
      });
    };
    expect(settle(true, included)).toBe(included);
    expect(calls).toEqual([false, true]);
    expect(settle(false, included)).toBe(excluded);
    expect(calls).toEqual([false]);
    expect(settle(true, included, false)).toBe(excluded);
    expect(calls).toEqual([false]);
    expect(settle(true, { ...included, ok: false, numFailed: 1 })).toBe(excluded);
    expect(calls).toEqual([false, true, false]);
    calls.length = 0;
    const plain = green(4);
    expect(
      baselineWithBrowserProjects({
        enabled: true,
        run: (include) => {
          calls.push(include);
          return plain;
        },
        prepareBrowsers: () => true,
      }),
    ).toBe(plain);
    expect(calls).toEqual([false]);
  });

  it("vermerkt mitlaufende Browser-Projekte im Manifest", async () => {
    const baseline = { ...green(4), launcher: "vitest", browserProjects: ["browser"] };
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor: fakeExecutor({ baseline }).executor,
      generate: generating(candidateWith(3)),
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.sourceRun).toEqual({
      launcher: "vitest",
      env: [],
      excludedProjects: [],
      browserProjects: ["browser"],
    });
    expect(manifest.gate.collectRuns[0].combined).not.toHaveProperty("browserProjects");
  });

  it("verwirft den Kandidaten, wenn jeder Test abstürzt", async () => {
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor: fakeExecutor({ crashTitles: ["fall 1", "fall 2"] }).executor,
      generate: generating(candidateWith(2)),
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.status).toBe("collection-failed");
    expect(manifest.crashIsolation?.removed).toHaveLength(2);
    expect(manifest.reason).toMatch(/kein Test übrig/);
  });

  it("verwendet einen gespeicherten Kandidaten ohne Modellaufruf", async () => {
    const outputDir = tempDir();
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor: fakeExecutor().executor,
      generate: async () => {
        throw new Error("darf nicht laufen");
      },
      generator,
      outputDir,
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
      reuse: {
        code: candidateWith(3),
        fromStatus: "collection-failed",
        provenance: {
          provider: "p",
          model: "m",
          responseModel: "m",
          promptSha256: "abc",
          promptVersion: "framework-source-test-synthesis-v1",
          samplingSeed: 1,
          temperature: 0.6,
          generatedAt: "2026-10-07T00:00:00.000Z",
        },
        usage: null,
        requestedTests: 30,
      },
    });
    expect(manifest.status).toBe("passed");
    expect(manifest.candidateReuse).toEqual({ fromStatus: "collection-failed" });
    expect(manifest.tests).toMatchObject({ requested: 30, generated: 3, accepted: 3 });
    expect(manifest.generator?.model).toBe("m");
    expect(manifest.promptVersion).toBe("framework-source-test-synthesis-v1");
    expect(manifest.importNormalization).toEqual([]);
    expect(fs.existsSync(path.join(outputDir, "prompt.txt"))).toBe(false);
  });

  it("ergänzt fehlende Runner-Importe vor der Triage und vermerkt sie im Manifest", async () => {
    const outputDir = tempDir();
    const { executor } = fakeExecutor();
    const written: string[] = [];
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor: {
        ...executor,
        writeCandidate: (file, code) => {
          written.push(code);
          executor.writeCandidate(file, code);
        },
      },
      generate: generating(`import { expect, it } from "vitest";\n${candidateWith(2)}`),
      generator,
      outputDir,
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.status).toBe("passed");
    expect(manifest.importNormalization).toEqual(["describe"]);
    expect(manifest.promptVersion).toBe("framework-source-test-synthesis-v4");
    expect(
      written.every((code) => code.includes('import { expect, it, describe } from "vitest";')),
    ).toBe(true);
    expect(fs.readFileSync(path.join(outputDir, "Thing.synth.test.tsx"), "utf8")).toContain(
      'import { expect, it, describe } from "vitest";',
    );
    expect(
      fs.readFileSync(path.join(outputDir, "raw", "generated-candidate.txt"), "utf8"),
    ).toContain('import { expect, it } from "vitest";');
  });

  it("meldet Parse-Fehler mit Zeile und wählt den Parser nach der Endung", () => {
    expect(syntaxErrors("const a = 1;\n", "a.test.ts")).toEqual([]);
    expect(syntaxErrors("render(<p>Don't</p>);\n", "a.test.tsx")).toEqual([]);
    expect(syntaxErrors("render(<p>ok</p>);\n", "a.test.jsx")).toEqual([]);
    expect(syntaxErrors("render(<p>ok</p>);\n", "a.test.js")).toEqual([]);
    expect(syntaxErrors("render(<p>ok</p>);\n", "a.test.ts")).not.toEqual([]);
    const errors = syntaxErrors('describe("x", () => {\n  it("a", () => {});\n', "a.test.ts");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^Zeile 3: /);
  });

  // Ein Apostroph im JSX-Text liest der Block-Scanner als String bis zum Zeilenende; die
  // schließende Klammer der Zeile fehlt ihm dann, und der Block reicht bis ans Ende von describe.
  const apostropheCandidate =
    'describe("Thing", () => {\n' +
    '  it("fall 1", () => {\n    expect(1).toBe(1);\n  });\n\n' +
    '  it("fall 2", () => {\n    expect(2).toBe(2);\n  });\n\n' +
    '  it("fall 3", () => {\n    render(<p>Don\'t</p>);\n    expect(3).toBe(3);\n  });\n' +
    "});\n";

  it("weist einen Syntaxfehler durch das Triage-Pruning als Werkzeugfehler aus", async () => {
    expect(syntaxErrors(apostropheCandidate, "Thing.synth.test.tsx")).toEqual([]);
    const outputDir = tempDir();
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor: fakeExecutor({ redTitles: ["fall 3"], syntaxAware: true }).executor,
      generate: generating(apostropheCandidate),
      generator,
      outputDir,
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.status).toBe("collection-failed");
    expect(manifest.pruningSyntaxError?.step).toBe("triage-pruning");
    expect(manifest.pruningSyntaxError?.errors[0]).toMatch(/^Zeile \d+: /);
    expect(manifest.reason).toMatch(
      /^Werkzeugfehler: triage-pruning erzeugte Syntaxfehler \(Zeile /,
    );
    expect(manifest.reason).toMatch(/\nTriage-Lauf 2: collection/);
    const summary = buildFrameworkSummary({
      dataset: "framework-test",
      generatedAt: "2026-10-07T00:00:00.000Z",
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
      manifests: [manifest],
      aborted: null,
    });
    expect(summary.entries[0].pruningSyntaxError).toBe(true);
    expect(summary.entries[0].reason).toMatch(/^Werkzeugfehler: triage-pruning/);
    expect(summary.totals.pruningSyntaxErrors).toBe(1);
  });

  it("weist einen Syntaxfehler durch den Zuschnitt aus, ohne den Zuschnitt zu verwerfen", async () => {
    const tests = Array.from({ length: 16 }, (_, index) =>
      index === 15
        ? '  it("fall 16", () => {\n    render(<p>Don\'t</p>);\n  });'
        : `  it("fall ${index + 1}", () => {\n    expect(${index}).toBe(${index});\n  });`,
    );
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor: fakeExecutor({ syntaxAware: true }).executor,
      generate: generating(`describe("Thing", () => {\n${tests.join("\n\n")}\n});\n`),
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.trim).toEqual({ before: 16, after: 15 });
    expect(manifest.pruningSyntaxError?.step).toBe("trim");
    expect(manifest.status).toBe("collection-failed");
    expect(manifest.reason).toMatch(/^Werkzeugfehler: trim erzeugte Syntaxfehler/);
  });

  it("lässt pruningSyntaxError leer, wenn das Pruning sauber schneidet oder nichts umschreibt", async () => {
    const run = (code: string, redTitles: string[]) =>
      synthesizeFrameworkTask({
        task: loadTask(),
        executor: fakeExecutor({ redTitles, syntaxAware: true }).executor,
        generate: generating(code),
        generator,
        outputDir: tempDir(),
        installMs: null,
        promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
      });
    const pruned = await run(candidateWith(5), ["fall 2"]);
    expect(pruned.status).toBe("passed");
    expect(pruned.pruningSyntaxError).toBeNull();
    // Schon die Modellantwort ist kaputt: kein Werkzeugfehler.
    const broken = await run('describe("Thing", () => {\n  it("fall 1", () => {\n', []);
    expect(broken.status).toBe("collection-failed");
    expect(broken.pruningSyntaxError).toBeNull();
    expect(broken.reason).not.toMatch(/Werkzeugfehler/);
    const summary = buildFrameworkSummary({
      dataset: "framework-test",
      generatedAt: "2026-10-07T00:00:00.000Z",
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
      manifests: [pruned, broken],
      aborted: null,
    });
    expect(summary.entries.map((entry) => entry.pruningSyntaxError)).toEqual([false, false]);
    expect(summary.totals.pruningSyntaxErrors).toBe(0);
  });

  it("schreibt die Skript-Flags des Baseline-Laufs ins Manifest, nicht in die Gate-Läufe", async () => {
    const flags = ["--environment=happy-dom", "--dangerouslyIgnoreUnhandledErrors"];
    const { executor } = fakeExecutor({ baseline: { ...green(4), scriptFlags: flags } });
    const run = executor.run;
    executor.run = (files, runOptions) => ({ ...run(files, runOptions), scriptFlags: flags });
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor,
      generate: generating(candidateWith(3)),
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.status).toBe("passed");
    expect(manifest.sourceRunFlags).toEqual(flags);
    expect(manifest.gate.triageRuns[0]).not.toHaveProperty("scriptFlags");
    expect(manifest.gate.collectRuns[0].candidate).not.toHaveProperty("scriptFlags");
    expect(manifest.gate.collectRuns[0].combined).not.toHaveProperty("scriptFlags");
    const withoutFlags = await synthesizeFrameworkTask({
      task: loadTask(),
      executor: fakeExecutor().executor,
      generate: generating(candidateWith(3)),
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(withoutFlags.sourceRunFlags).toEqual([]);
  });

  it("bricht bei roter Original-Suite vor der Generierung ab", async () => {
    let generated = false;
    const manifest = await synthesizeFrameworkTask({
      task: loadTask(),
      executor: fakeExecutor({ baseline: { ...green(4), ok: false, numPassed: 3, numFailed: 1 } })
        .executor,
      generate: async () => {
        generated = true;
        throw new Error("darf nicht laufen");
      },
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
    });
    expect(manifest.status).toBe("source-baseline-red");
    expect(generated).toBe(false);
  });

  it("vermerkt die Ausweichversion der Baseline im Manifest und nicht in den Gate-Läufen", async () => {
    const task = loadTask();
    const { executor } = fakeExecutor({
      baseline: { ...green(4), ok: false, numPassed: 3, numFailed: 1 },
    });
    let baselineTask: string | null = null;
    const manifest = await synthesizeFrameworkTask({
      task,
      executor: {
        ...executor,
        runBaseline: (given) => {
          baselineTask = given.sealId;
          return {
            ...green(4),
            ok: false,
            numPassed: 3,
            numFailed: 1,
            failedTitles: ["rendert"],
            nodeFallback: { from: 18, to: 24 },
          };
        },
      },
      generate: async () => {
        throw new Error("darf nicht laufen");
      },
      generator,
      outputDir: tempDir(),
      installMs: null,
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
      workspace: { nodeMajor: 18, restoredLockfile: [], missingLockfile: [] },
    });
    expect(baselineTask).toBe(task.sealId);
    expect(manifest.workspace).toEqual({
      nodeMajor: 24,
      nodeFallbackFrom: 18,
      restoredLockfile: [],
      missingLockfile: [],
    });
    expect(manifest.reason).toContain("Rot: rendert");
  });

  it("meldet Inhaltsfilter und Generierungsfehler als eigene Status", async () => {
    const run = (providerFilter: boolean) =>
      synthesizeFrameworkTask({
        task: loadTask(),
        executor: fakeExecutor().executor,
        generate: async () => {
          throw new CandidateGenerationError("content_filter", providerFilter, null);
        },
        generator,
        outputDir: tempDir(),
        installMs: null,
        promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
      });
    expect((await run(true)).status).toBe("provider-filter");
    const failed = await run(false);
    expect(failed.status).toBe("generation-failed");
    const summary = buildFrameworkSummary({
      dataset: "framework-test",
      generatedAt: "2026-10-07T00:00:00.000Z",
      promptVersion: FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
      manifests: [failed],
      aborted: null,
    });
    expect(summary.counts["generation-failed"]).toBe(1);
    expect(summary.survivalRate).toBe(0);
  });

  it("prüft HEAD und Datei-Hashes des Checkouts gegen das Seal", () => {
    const task = loadTask();
    const checkout = tempDir();
    write(checkout, ".git/HEAD", "ref: refs/heads/main\n");
    write(checkout, ".git/packed-refs", `# pack-refs\n${"a".repeat(40)} refs/heads/main\n`);
    write(checkout, "packages/ui/src/Thing.tsx", "export const Thing = () => null;\n");
    expect(readCheckoutHead(checkout)).toBe("a".repeat(40));
    expect(() => verifyCheckout(checkout, task)).toThrow(/weicht vom Seal ab/);
    task.sourceFileHashes = [];
    expect(() => verifyCheckout(checkout, task)).not.toThrow();
    task.repoCommit = "b".repeat(40);
    expect(() => verifyCheckout(checkout, task)).toThrow(/erwartet/);
  });
});
