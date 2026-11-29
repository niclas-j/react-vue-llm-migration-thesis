import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyRepairEdits,
  applyResponse,
  attachDependencyLayer,
  failingTestSourcesBlock,
  readTestSources,
  forkPressureDetected,
  isFrameworkMigration,
  modelFileBlocks,
  moduleClosureHints,
  normalizeWorkspaceImports,
  resourceHeartbeatIntervalMs,
  runPreScript,
  snapshotTaskArtifacts,
  splitRepairResponse,
  stageScopedDiagnostics,
  testEvaluation,
  testfileStallKey,
  visibleTestsBlock,
} from "./migration-task-runner.js";
import { preScriptInvocation } from "./solution-checks.js";
import {
  renderMigrationPromptTemplate,
  type MigrationTaskManifest,
} from "../../experiment-core/src/index.js";
import type { TestVisibility } from "../../experiment-core/src/test-visibility.js";
import { MigrationResponseError } from "../../version-harness/src/migration-response.js";
import type { ScopedRun } from "../../version-harness/src/run.js";
import type { AssertionRoundEvaluation } from "../../experiment-core/src/index.js";
import { VALIDATION_CPU_LIMIT } from "../../version-harness/src/validation-environment.js";

/** Abbruchmeldung der Node-Laufzeit bei erschöpftem Thread-/PID-Kontingent. */
const UV_THREAD_CRASH =
  "node: ../deps/uv/src/unix/thread.c:280: uv_thread_create_ex: " +
  "Assertion `(0) == (uv_thread_create(&thread, entry, arg))' failed.\n";
/** Wiederholungen ohne Wartezeit; die Länge hält die Anzahl der Versuche bei zwei. */
const NO_BACKOFF = [0, 0];

const roots: string[] = [];

function freshRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dependency-layer-test-"));
  roots.push(root);
  return root;
}

function seedLayer(root: string): { dependencyRoot: string; layer: string; workspace: string } {
  const dependencyRoot = path.join(root, "dependencies");
  const layer = path.join(dependencyRoot, "unit", "tree");
  fs.mkdirSync(path.join(layer, "node_modules", "vitest"), { recursive: true });
  fs.writeFileSync(path.join(layer, "node_modules", "vitest", "package.json"), '{"a":1}\n');
  fs.mkdirSync(path.join(layer, "packages", "app", "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(layer, "packages", "app", "node_modules", "dep", "index.js"), "1;\n");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(path.join(workspace, "packages", "app"), { recursive: true });
  return { dependencyRoot, layer, workspace };
}

afterEach(() => {
  while (roots.length) {
    const root = roots.pop()!;
    spawnSync("chmod", ["-R", "u+w", root]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("attachDependencyLayer", () => {
  it("klont das Layer per Hardlink statt es zu verlinken", async () => {
    const { dependencyRoot, layer, workspace } = seedLayer(freshRoot());

    await attachDependencyLayer(workspace, dependencyRoot, "unit");

    for (const relative of ["node_modules", path.join("packages", "app", "node_modules")]) {
      const clone = path.join(workspace, relative);
      expect(fs.lstatSync(clone).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(clone).isDirectory()).toBe(true);
      expect(fs.statSync(clone).ino).not.toBe(fs.statSync(path.join(layer, relative)).ino);
      expect(fs.statSync(clone).mode & 0o200).toBe(0o200);
    }
    for (const relative of [
      path.join("node_modules", "vitest", "package.json"),
      path.join("packages", "app", "node_modules", "dep", "index.js"),
    ]) {
      expect(fs.statSync(path.join(workspace, relative)).ino).toBe(
        fs.statSync(path.join(layer, relative)).ino,
      );
    }
  });

  it("hält neue Dateien des Klons aus dem Quell-Layer heraus", async () => {
    const { dependencyRoot, layer, workspace } = seedLayer(freshRoot());
    for (const relative of ["node_modules", path.join("node_modules", "vitest")]) {
      fs.chmodSync(path.join(layer, relative), 0o555);
    }

    await attachDependencyLayer(workspace, dependencyRoot, "unit");
    fs.mkdirSync(path.join(workspace, "node_modules", ".vite-cache"));
    fs.writeFileSync(path.join(workspace, "node_modules", ".vite-cache", "chunk.js"), "cache\n");

    expect(fs.existsSync(path.join(layer, "node_modules", ".vite-cache"))).toBe(false);
    expect(fs.readdirSync(path.join(layer, "node_modules"))).toEqual(["vitest"]);
  });
});

describe("forkPressureDetected", () => {
  it("erkennt Fork-Druck aus Detailmeldung, Spawn-Code und Runnerausgabe", () => {
    expect(
      forkPressureDetected({
        terminal: { outcome: "not-evaluable", reason: "harness-exception" },
        failure: {
          detail:
            "Dependency-Klon konnte nicht beschreibbar gemacht werden: find: cannot fork: Resource temporarily unavailable\n",
        },
      }),
    ).toBe(true);
    expect(
      forkPressureDetected({
        terminal: { outcome: "not-evaluable", reason: "runner-process-error" },
        failure: { detail: "runtime: failed to create new OS thread (have 7 already; errno=11)" },
      }),
    ).toBe(true);
    expect(
      forkPressureDetected({
        terminal: { outcome: "not-evaluable", reason: "harness-exception" },
        failure: { detail: "pthread_create: Resource temporarily unavailable" },
      }),
    ).toBe(true);
    expect(
      forkPressureDetected({
        terminal: { outcome: "not-evaluable", reason: "process-spawn-error" },
        failure: { detail: "" },
        tests: { executions: [{ spawnErrorCode: "EAGAIN", stderr: "" }] },
      }),
    ).toBe(true);
    expect(
      forkPressureDetected({
        terminal: { outcome: "fail", reason: "assertion-fail" },
        failure: { detail: "expected true to be false" },
        tests: { executions: [{ spawnErrorCode: null, stderr: "1 test failed" }] },
      }),
    ).toBe(false);
  });

  it("erkennt den stillen Signal-Kill eines Toolchain-Aufrufs ohne Textsignatur", () => {
    const stillerKill = (execution: Record<string, unknown>): Record<string, any> => ({
      terminal: { outcome: "not-evaluable", reason: "infrastructure-error" },
      failure: {
        reason: "infrastructure-error",
        detail: "typecheck: npm run typecheck endete mit null",
      },
      tests: { preScriptExecutions: [{ round: 1, ...execution }] },
    });

    expect(
      forkPressureDetected(
        stillerKill({
          script: "typecheck",
          status: null,
          signal: "SIGKILL",
          spawnErrorCode: null,
          timedOut: false,
          retries: 2,
        }),
      ),
    ).toBe(true);
    expect(
      forkPressureDetected(
        stillerKill({
          script: "typecheck",
          status: null,
          signal: "SIGKILL",
          spawnErrorCode: "ETIMEDOUT",
          timedOut: true,
          retries: 0,
        }),
      ),
    ).toBe(false);
    expect(
      forkPressureDetected(
        stillerKill({
          script: "typecheck",
          status: null,
          signal: "SIGKILL",
          spawnErrorCode: "ENOBUFS",
          timedOut: false,
          retries: 0,
        }),
      ),
    ).toBe(false);
    expect(
      forkPressureDetected(
        stillerKill({
          script: "typecheck",
          status: 2,
          signal: null,
          spawnErrorCode: null,
          timedOut: false,
          retries: 0,
        }),
      ),
    ).toBe(false);
  });

  it("erkennt einen signalgekillten Testlauf desselben Musters", () => {
    expect(
      forkPressureDetected({
        terminal: { outcome: "not-evaluable", reason: "infrastructure-error" },
        failure: { reason: "infrastructure-error", detail: "Testlauf: " },
        tests: {
          executions: [
            { status: null, signal: "SIGKILL", spawnErrorCode: null, timedOut: false, stderr: "" },
          ],
        },
      }),
    ).toBe(true);
  });
});

describe("resourceHeartbeatIntervalMs", () => {
  it("nimmt den Standardtakt, solange keine brauchbare Angabe vorliegt", () => {
    expect(resourceHeartbeatIntervalMs({})).toBe(60_000);
    expect(resourceHeartbeatIntervalMs({ HARNESS_RESOURCE_HEARTBEAT_MS: "" })).toBe(60_000);
    expect(resourceHeartbeatIntervalMs({ HARNESS_RESOURCE_HEARTBEAT_MS: "sofort" })).toBe(60_000);
    expect(resourceHeartbeatIntervalMs({ HARNESS_RESOURCE_HEARTBEAT_MS: "-5" })).toBe(60_000);
  });

  it("übernimmt einen eigenen Takt und schaltet bei 0 ab", () => {
    expect(resourceHeartbeatIntervalMs({ HARNESS_RESOURCE_HEARTBEAT_MS: "5000" })).toBe(5_000);
    expect(resourceHeartbeatIntervalMs({ HARNESS_RESOURCE_HEARTBEAT_MS: " 0 " })).toBe(0);
  });
});

describe("Static-Check einer Zwischenstufe", () => {
  const output = [
    "src/inner.tsx(3,10): error TS2304: Cannot find name 'foo'.",
    "  weitere Zeile der Diagnose",
    "tests/unit/useCounter.spec.tsx(1,20): error TS2307: Cannot find module '../../src/App'.",
  ].join("\n");

  it("zählt nur Diagnosen der gelieferten Dateien und führt die übrigen getrennt", () => {
    const scoped = stageScopedDiagnostics(output, new Set(["src/inner.tsx"]));
    expect(scoped!.counted.map((diagnostic) => diagnostic.file)).toEqual(["src/inner.tsx"]);
    expect(scoped!.counted[0].text).toContain("Cannot find name 'foo'");
    expect(scoped!.counted[0].text).toContain("weitere Zeile der Diagnose");
    expect(scoped!.ignored.map((diagnostic) => diagnostic.file)).toEqual([
      "tests/unit/useCounter.spec.tsx",
    ]);
  });

  it("zählt nichts, wenn nur spätere Stufen betroffen sind", () => {
    const scoped = stageScopedDiagnostics(output, new Set(["src/andere.tsx"]));
    expect(scoped!.counted).toEqual([]);
    expect(scoped!.ignored).toHaveLength(2);
  });

  it("gibt null zurück, wenn keine Diagnose zuzuordnen ist", () => {
    expect(stageScopedDiagnostics("Killed (SIGKILL)\n", new Set(["src/inner.tsx"]))).toBeNull();
  });
});

describe("testfileStallKey", () => {
  const nurTestdatei = [
    "test/useCounter.spec.tsx(3,10): error TS2339: Property 'x' does not exist.",
    "  weitere Zeile der Diagnose",
    "test/useCounter.spec.tsx(9,1): error TS2307: Cannot find module './fehlt'.",
  ].join("\n");

  it("liefert die vollständige Diagnoseliste, wenn keine ausgebbare Datei betroffen ist", () => {
    const key = testfileStallKey(nurTestdatei, ["src/useCounter.tsx"]);
    expect(key).toBe(nurTestdatei);
    // Byte-Identität ist das Kriterium: dieselbe Ausgabe ergibt denselben Schlüssel.
    expect(testfileStallKey(nurTestdatei, ["src/useCounter.tsx"])).toBe(key);
  });

  it("schweigt, sobald eine ausgebbare Datei in den Diagnosen steht", () => {
    const gemischt = `src/useCounter.tsx(1,1): error TS2304: Cannot find name 'ref'.\n${nurTestdatei}`;
    expect(testfileStallKey(gemischt, ["src/useCounter.tsx"])).toBeNull();
  });

  it("schweigt ohne zuordenbare Diagnose", () => {
    expect(testfileStallKey("Killed (SIGKILL)\n", ["src/useCounter.tsx"])).toBeNull();
    expect(testfileStallKey("", ["src/useCounter.tsx"])).toBeNull();
  });

  it("normalisiert führende ./-Pfade wie die Stufenzuordnung", () => {
    const relativ = "./src/useCounter.tsx(1,1): error TS2304: Cannot find name 'ref'.";
    expect(testfileStallKey(relativ, ["src/useCounter.tsx"])).toBeNull();
  });
});

describe("moduleClosureHints", () => {
  function seedWorkspace(files: Record<string, string>): string {
    const workspace = path.join(freshRoot(), "workspace");
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
      fs.writeFileSync(path.join(workspace, file), content);
    }
    return workspace;
  }

  it("meldet fehlende, aber ausgebbare Module und solche ohne jede Auflösung", () => {
    const workspace = seedWorkspace({
      "src/App.tsx": 'import "./Inner";\nimport "../shared/util";\n',
    });

    expect(
      moduleClosureHints({
        workspace,
        files: ["src/App.tsx"],
        allowedFiles: ["src/App.tsx", "src/Inner.tsx"],
        target: "react",
      }),
    ).toEqual([
      "src/App.tsx: `./Inner` importiert, aber nicht geliefert — Datei `src/Inner.tsx` muss mit " +
        "ausgegeben werden.",
      "src/App.tsx: `../shared/util` importiert, aber im Workspace nicht vorhanden und nicht " +
        "ausgebbar — Import entfernen oder auf gelieferte Module beschränken.",
    ]);
  });

  it("schweigt zu Importen, die im Arbeitsbaum auflösen", () => {
    const workspace = seedWorkspace({
      "src/App.tsx": 'import "./Inner";\nimport "./lib";\nimport "react";\n',
      "src/Inner.tsx": "export const Inner = 1;\n",
      "src/lib/index.ts": "export const lib = 1;\n",
    });

    expect(
      moduleClosureHints({
        workspace,
        files: ["src/App.tsx"],
        allowedFiles: ["src/App.tsx"],
        target: "react",
      }),
    ).toEqual([]);
  });

  it("überspringt Nicht-Module und nicht geschriebene Dateien", () => {
    const workspace = seedWorkspace({ "src/App.css": '@import "./fehlt";\n' });

    expect(
      moduleClosureHints({
        workspace,
        files: ["src/App.css", "src/Fehlt.tsx"],
        allowedFiles: ["src/App.css", "src/Fehlt.tsx"],
        target: "react",
      }),
    ).toEqual([]);
  });
});

function testWorkspace(): { sources: Map<string, string>; task: MigrationTaskManifest } {
  const workspace = path.join(freshRoot(), "workspace");
  fs.mkdirSync(path.join(workspace, "test"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "test", "a.test.ts"), "test('a', () => {});\n");
  fs.writeFileSync(path.join(workspace, "test", "b.test.ts"), "test('b', () => {});\n");
  const task = {
    tests: { files: ["test/a.test.ts", "test/b.test.ts"] },
  } as MigrationTaskManifest;
  return { sources: readTestSources(workspace, task), task };
}

describe("Sichtbarkeit der Zieltests", () => {
  it("zeigt bei always alle Zieltests, sonst nichts", () => {
    const { sources } = testWorkspace();

    const block = visibleTestsBlock(sources, "always");
    expect(block).toContain("Zieltests (müssen nach der Migration unverändert bestehen):");
    expect(block).toContain("Diese Dateien dürfen nicht verändert werden.");
    expect(block).toContain("### test/a.test.ts");
    expect(block).toContain("test('b', () => {});");
    expect(visibleTestsBlock(sources, "none")).toBe("");
    expect(visibleTestsBlock(sources, "on-failure")).toBe("");
    expect(visibleTestsBlock(new Map(), "always")).toBe("");
  });

  it("zeigt bei tests-only denselben Block wie bei always", () => {
    const { sources, task } = testWorkspace();

    expect(visibleTestsBlock(sources, "tests-only")).toBe(visibleTestsBlock(sources, "always"));
    expect(visibleTestsBlock(sources, "tests-only")).toContain("### test/a.test.ts");
    expect(failingTestSourcesBlock(sources, task, "tests-only", ["test/b.test.ts"])).toBe("");
  });

  it("zeigt bei on-failure nur die fehlgeschlagenen Testdateien", () => {
    const { sources, task } = testWorkspace();

    const block = failingTestSourcesBlock(sources, task, "on-failure", ["test/b.test.ts"]);
    expect(block).toContain("Quelltext der fehlgeschlagenen Testdateien:");
    expect(block).toContain("### test/b.test.ts");
    expect(block).not.toContain("### test/a.test.ts");
    expect(failingTestSourcesBlock(sources, task, "none", ["test/b.test.ts"])).toBe("");
    expect(failingTestSourcesBlock(sources, task, "always", ["test/b.test.ts"])).toBe("");
  });

  it("fällt ohne zugeordnete Testdateien auf alle Zieltests zurück", () => {
    const { sources, task } = testWorkspace();

    for (const failed of [undefined, [], ["test/fremd.test.ts"]]) {
      const block = failingTestSourcesBlock(sources, task, "on-failure", failed);
      expect(block).toContain("### test/a.test.ts");
      expect(block).toContain("### test/b.test.ts");
    }
  });
});

describe("Prompt des Arms framework50x2-qwen27b-always-15", () => {
  const TEMPLATES = ["initial", "retryStatic", "retryAssertion"] as const;
  const prompt = (experiment: string): Record<(typeof TEMPLATES)[number], string> =>
    JSON.parse(
      fs.readFileSync(
        path.resolve(import.meta.dirname, "../../experiments", experiment, "prompt.json"),
        "utf8",
      ),
    );
  const render = (template: string, visibility: TestVisibility): string => {
    const { sources, task } = testWorkspace();
    return renderMigrationPromptTemplate(template, {
      error: "fehler",
      failures: ["a: 1 vs. 2"],
      currentFiles: "aktuell",
      visibleTests: visibleTestsBlock(sources, visibility),
      failingTestSources: failingTestSourcesBlock(sources, task, visibility, ["test/b.test.ts"]),
    });
  };

  it("rendert bei none und on-failure byteidentisch zum Prompt der Vergleichsarme", () => {
    const arm = prompt("framework50x2-qwen27b-always-15");
    const vergleich = prompt("framework50x2-qwen27b-onfail-04");

    for (const visibility of ["none", "on-failure"] as const) {
      for (const template of TEMPLATES) {
        expect(render(arm[template], visibility)).toBe(render(vergleich[template], visibility));
      }
    }
    expect(render(arm.retryAssertion, "on-failure")).toContain("### test/b.test.ts");
  });

  it("zeigt bei always alle Zieltests im Initialprompt und in beiden Reparaturprompts", () => {
    const arm = prompt("framework50x2-qwen27b-always-15");
    const { sources } = testWorkspace();
    const block = visibleTestsBlock(sources, "always");

    for (const template of TEMPLATES) {
      const rendered = render(arm[template], "always");
      expect(rendered.split(block).length - 1).toBe(1);
      expect(rendered).not.toContain("Quelltext der fehlgeschlagenen Testdateien:");
    }
  });
});

describe("Prompt des Arms framework130x2v43s65x2-qwen36-27b-edits-testsonly-05", () => {
  const TEMPLATES = ["initial", "retryStatic", "retryAssertion"] as const;
  const arm: Record<(typeof TEMPLATES)[number], string> = JSON.parse(
    fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../experiments/framework130x2v43s65x2-qwen36-27b-edits-testsonly-05/prompt.json",
      ),
      "utf8",
    ),
  );

  it("zeigt bei tests-only alle Zieltests im Initialprompt und in beiden Reparaturprompts", () => {
    const { sources, task } = testWorkspace();
    const block = visibleTestsBlock(sources, "tests-only");

    for (const template of TEMPLATES) {
      const rendered = renderMigrationPromptTemplate(arm[template], {
        error: "fehler",
        failures: ["a: 1 vs. 2"],
        currentFiles: "aktuell",
        visibleTests: block,
        failingTestSources: failingTestSourcesBlock(sources, task, "tests-only", [
          "test/b.test.ts",
        ]),
      });
      expect(rendered.split(block).length - 1).toBe(1);
      expect(rendered).not.toContain("Quelltext der fehlgeschlagenen Testdateien:");
    }
  });

  it("lässt den Arbeitsbaum nur im Versionsstrang stubben", () => {
    const task = (source: string, target: string) =>
      ({
        objective: { source: { name: source }, target: { name: target } },
      }) as MigrationTaskManifest;

    expect(isFrameworkMigration(task("react", "vue"))).toBe(true);
    expect(isFrameworkMigration(task("vue", "react"))).toBe(true);
    expect(isFrameworkMigration(task("vue", "vue"))).toBe(false);
    expect(isFrameworkMigration(task("react", "react"))).toBe(false);
  });
});

describe("applyResponse mit gezeigten Dateien früherer Stufen", () => {
  function stagedTask(): MigrationTaskManifest {
    return {
      taskId: "unit",
      allowedFiles: ["src/useCounter.tsx"],
      response: {
        format: "full-files",
        allowFullFileFallback: false,
        allowAdditionalStyleFiles: true,
      },
    } as unknown as MigrationTaskManifest;
  }

  const antwort =
    "// === FILE: src/useCounter.tsx ===\nexport const useCounter = () => 1;\n" +
    "// === FILE: src/inner.tsx ===\nexport interface Props { onClick?: () => void }\n";

  it("nimmt eine Datei früherer Stufen an und schreibt sie", () => {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });

    const applied = applyResponse(antwort, workspace, stagedTask(), ["src/inner.tsx"]);

    expect(applied.receivedFiles).toEqual(["src/inner.tsx", "src/useCounter.tsx"]);
    expect(applied.unexpectedFiles).toEqual([]);
    expect(fs.readFileSync(path.join(workspace, "src", "inner.tsx"), "utf8")).toContain("onClick");
  });

  it("lehnt dieselbe Datei ab, wenn die Stufe sie nicht gezeigt bekam", () => {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });

    const applied = applyResponse(antwort, workspace, stagedTask());

    expect(applied.receivedFiles).toEqual(["src/useCounter.tsx"]);
    expect(applied.unexpectedFiles).toEqual(["src/inner.tsx"]);
    expect(fs.existsSync(path.join(workspace, "src", "inner.tsx"))).toBe(false);
  });
});

describe("applyResponse mit helperFiles=on", () => {
  function helperTask(): MigrationTaskManifest {
    return {
      taskId: "unit",
      allowedFiles: ["src/useCounter.tsx"],
      response: {
        format: "full-files",
        allowFullFileFallback: false,
        allowAdditionalStyleFiles: true,
        helperFiles: "on",
      },
    } as unknown as MigrationTaskManifest;
  }

  const ziel = "// === FILE: src/useCounter.tsx ===\nexport const useCounter = () => 1;\n";

  function vorbereiteterWorkspace(): string {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    return workspace;
  }

  it("nimmt eine neue Hilfsdatei an und meldet sie getrennt", () => {
    const workspace = vorbereiteterWorkspace();

    const applied = applyResponse(
      ziel + "// === FILE: src/types/counter.d.ts ===\nexport type Counter = number;\n",
      workspace,
      helperTask(),
    );

    expect(applied.receivedFiles).toEqual(["src/types/counter.d.ts", "src/useCounter.tsx"]);
    expect(applied.helperFiles).toEqual(["src/types/counter.d.ts"]);
    expect(applied.unexpectedFiles).toEqual([]);
    expect(fs.readFileSync(path.join(workspace, "src/types/counter.d.ts"), "utf8")).toContain(
      "Counter",
    );
  });

  it("überschreibt keine bestehende Datei außerhalb der erlaubten Liste", () => {
    const workspace = vorbereiteterWorkspace();
    fs.writeFileSync(path.join(workspace, "src", "bestehend.ts"), "alt\n");

    const applied = applyResponse(
      ziel + "// === FILE: src/bestehend.ts ===\nneu\n",
      workspace,
      helperTask(),
    );

    expect(applied.unexpectedFiles).toEqual(["src/bestehend.ts"]);
    expect(applied.helperFiles).toBeUndefined();
    expect(fs.readFileSync(path.join(workspace, "src", "bestehend.ts"), "utf8")).toBe("alt\n");
  });

  it("weist Testdateien und Abhängigkeitspfade ab", () => {
    const workspace = vorbereiteterWorkspace();

    const applied = applyResponse(
      ziel +
        '// === FILE: src/x.test.ts ===\nit("x", () => {});\n' +
        "// === FILE: node_modules/foo/index.ts ===\nexport const foo = 1;\n",
      workspace,
      helperTask(),
    );

    expect(applied.unexpectedFiles).toEqual(["node_modules/foo/index.ts", "src/x.test.ts"]);
    expect(applied.helperFiles).toBeUndefined();
    expect(fs.existsSync(path.join(workspace, "src", "x.test.ts"))).toBe(false);
  });

  it("erlaubt einer bekannten Hilfsdatei die Neuausgabe in einer späteren Runde", () => {
    const workspace = vorbereiteterWorkspace();
    const helfer = "// === FILE: src/helper.ts ===\nexport const helper = 1;\n";
    applyResponse(ziel + helfer, workspace, helperTask());

    const applied = applyResponse(
      ziel + "// === FILE: src/helper.ts ===\nexport const helper = 2;\n",
      workspace,
      helperTask(),
      [],
      new Map(),
      new Set(["src/helper.ts"]),
    );

    expect(applied.helperFiles).toEqual(["src/helper.ts"]);
    expect(applied.unexpectedFiles).toEqual([]);
    expect(fs.readFileSync(path.join(workspace, "src", "helper.ts"), "utf8")).toContain("= 2");
  });

  it("ohne den Schalter bleibt die Hilfsdatei unerwartet", () => {
    const workspace = vorbereiteterWorkspace();
    const task = helperTask();
    delete (task.response as Record<string, unknown>).helperFiles;

    const applied = applyResponse(
      ziel + "// === FILE: src/helper.ts ===\nexport const helper = 1;\n",
      workspace,
      task,
    );

    expect(applied.unexpectedFiles).toEqual(["src/helper.ts"]);
    expect(fs.existsSync(path.join(workspace, "src", "helper.ts"))).toBe(false);
  });
});

describe("applyResponse mit Import-Umschreibung", () => {
  function rewriteTask(): MigrationTaskManifest {
    return {
      taskId: "unit",
      allowedFiles: ["src/Ziel.vue"],
      response: {
        format: "full-files",
        allowFullFileFallback: false,
        allowAdditionalStyleFiles: true,
        importRewrite: {
          aliases: [{ prefix: "@/", target: "src" }],
          modulePaths: [
            "src/components/rich/index.vue",
            "src/components/panel/index.tsx",
            "src/components/Card.vue",
            "src/components/list/index.vue",
          ],
          preservedExtensions: [".vue"],
          fallbackExtensions: [],
        },
      },
    } as unknown as MigrationTaskManifest;
  }

  function umgeschrieben(importZeilen: string): string {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    applyResponse(`// === FILE: src/Ziel.vue ===\n${importZeilen}\n`, workspace, rewriteTask());
    return fs.readFileSync(path.join(workspace, "src", "Ziel.vue"), "utf8");
  }

  it("schreibt einen Ordner-Import auf index.vue mit /index aus", () => {
    expect(umgeschrieben("import Rich from '@/components/rich';")).toContain(
      "from '@/components/rich/index.vue'",
    );
    expect(umgeschrieben("import Rich from './components/rich';")).toContain(
      "from './components/rich/index.vue'",
    );
  });

  it("lässt einen Ordner-Import auf index.tsx als Verzeichnisimport stehen", () => {
    expect(umgeschrieben("import Panel from '@/components/panel';")).toContain(
      "from '@/components/panel'",
    );
  });

  it("behält Datei-Importe und explizite index-Importe bei", () => {
    expect(umgeschrieben("import Card from '@/components/Card';")).toContain(
      "from '@/components/Card.vue'",
    );
    expect(umgeschrieben("import List from '@/components/list/index';")).toContain(
      "from '@/components/list/index.vue'",
    );
  });
});

describe("applyResponse: Endungs-Umschreibung ohne Zielwechsel", () => {
  function task(allowedFiles: string[], modulePaths: string[]): MigrationTaskManifest {
    return {
      taskId: "unit",
      allowedFiles,
      response: {
        format: "full-files",
        allowFullFileFallback: false,
        allowAdditionalStyleFiles: true,
        importRewrite: {
          aliases: [],
          modulePaths,
          preservedExtensions: [".vue"],
          fallbackExtensions: [],
        },
      },
    } as unknown as MigrationTaskManifest;
  }

  function schreibe(t: MigrationTaskManifest, file: string, inhalt: string): string {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    applyResponse(`// === FILE: ${file} ===\n${inhalt}\n`, workspace, t);
    return fs.readFileSync(path.join(workspace, file), "utf8");
  }

  it("behält .tsx, wenn der Import ohne Endung die gleichnamige .ts-Datei träfe (divider, switch)", () => {
    const t = task(["src/divider.ts"], ["src/divider.ts", "src/divider.tsx", "src/index.ts"]);
    expect(schreibe(t, "src/divider.ts", "export { default } from './divider.tsx';")).toContain(
      "from './divider.tsx'",
    );
    expect(schreibe(t, "src/divider.ts", "export * from './index.ts';")).toContain(
      "from './index'",
    );
  });

  it("macht aus .vue.ts kein .vue.vue (ofnotes)", () => {
    const t = task(["src/Note.vue"], ["src/Note.vue", "src/hooks/useSidebarContext.vue"]);
    const inhalt = schreibe(
      t,
      "src/Note.vue",
      "<script lang=\"ts\">\nimport { SideBarContext } from './hooks/useSidebarContext.vue.ts';\n</script>",
    );
    expect(inhalt).toContain("from './hooks/useSidebarContext.vue'");
    expect(inhalt).not.toContain(".vue.vue");
  });
});

describe("applyResponse mit Ausgabepfad außerhalb des Arbeitsbaums", () => {
  function styleTask(): MigrationTaskManifest {
    return {
      taskId: "unit",
      allowedFiles: ["src/pages/EditPage.tsx"],
      response: {
        format: "full-files",
        allowFullFileFallback: false,
        allowAdditionalStyleFiles: true,
        helperFiles: "on",
      },
    } as unknown as MigrationTaskManifest;
  }

  it("wertet eine Style-Datei mit relativem Importpfad als unerwartete Ausgabe", () => {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src", "pages"), { recursive: true });

    const applied = applyResponse(
      "// === FILE: src/pages/EditPage.tsx ===\nexport const EditPage = () => null;\n" +
        "// === FILE: ../../scss/mdx.module.scss ===\n.x { color: red; }\n",
      workspace,
      styleTask(),
    );

    expect(applied.receivedFiles).toEqual(["src/pages/EditPage.tsx"]);
    expect(applied.unexpectedFiles).toEqual(["../../scss/mdx.module.scss"]);
    expect(fs.existsSync(path.resolve(workspace, "../../scss/mdx.module.scss"))).toBe(false);
  });

  it("meldet bei fehlender Zieldatei missing-output statt einer Harness-Ausnahme", () => {
    const workspace = freshRoot();

    expect(() =>
      applyResponse(
        "// === FILE: ../outside.scss ===\n.x {}\n// === FILE: /etc/abs.ts ===\nx\n",
        workspace,
        styleTask(),
      ),
    ).toThrow(MigrationResponseError);
  });
});

describe("applyResponse nach einer JSX-Umbenennung", () => {
  function renamedTask(): MigrationTaskManifest {
    return {
      taskId: "unit",
      allowedFiles: ["src/useCounter.tsx"],
      response: {
        format: "full-files",
        allowFullFileFallback: false,
        allowAdditionalStyleFiles: true,
      },
    } as unknown as MigrationTaskManifest;
  }

  const aliases = new Map([["src/useCounter.ts", "src/useCounter.tsx"]]);

  it("zählt die Ausgabe unter dem alten Pfad für die umbenannte Datei", () => {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });

    const applied = applyResponse(
      "// === FILE: src/useCounter.ts ===\nexport const useCounter = () => <div />;\n",
      workspace,
      renamedTask(),
      [],
      aliases,
    );

    expect(applied.receivedFiles).toEqual(["src/useCounter.tsx"]);
    expect(applied.unexpectedFiles).toEqual([]);
    expect(fs.existsSync(path.join(workspace, "src", "useCounter.ts"))).toBe(false);
  });

  it("bevorzugt die bereits umbenannte Fassung, wenn beide geliefert werden", () => {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });

    const applied = applyResponse(
      "// === FILE: src/useCounter.ts ===\nalt\n" + "// === FILE: src/useCounter.tsx ===\nneu\n",
      workspace,
      renamedTask(),
      [],
      aliases,
    );

    expect(applied.receivedFiles).toEqual(["src/useCounter.tsx"]);
    expect(applied.unexpectedFiles).toEqual([]);
    expect(fs.readFileSync(path.join(workspace, "src", "useCounter.tsx"), "utf8")).toBe("neu\n");
  });

  it("ohne Umbenennung bleibt der alte Pfad unerwartet", () => {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });

    expect(() =>
      applyResponse(
        "// === FILE: src/useCounter.ts ===\nexport const useCounter = () => 1;\n",
        workspace,
        renamedTask(),
      ),
    ).toThrow(/lässt erwartete Dateien aus/);
  });
});

describe("applyRepairEdits: bare code block as the first answer of a version task", () => {
  function versionTask(allowedFiles: string[]): MigrationTaskManifest {
    return {
      taskId: "unit",
      allowedFiles,
      objective: { source: { name: "vue", version: "2" }, target: { name: "vue", version: "3" } },
      response: {
        format: "search-replace",
        allowFullFileFallback: true,
        allowAdditionalStyleFiles: false,
        importRewrite: null,
        repairResponseFormat: "search-replace",
      },
    } as unknown as MigrationTaskManifest;
  }

  function workspace(): string {
    const root = freshRoot();
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(root, "src", "b.ts"), "export const b = 1;\n");
    return root;
  }

  const bare = "```ts\nexport const a = 2;\n```\n";

  it("accepts a single-file bare block when the fallback is on", () => {
    const root = workspace();
    const task = versionTask(["src/a.ts"]);
    const applied = applyRepairEdits(bare, root, task, [], new Map(), new Set(), new Set(), true);
    expect(applied.receivedFiles).toEqual(["src/a.ts"]);
    expect(applied.mode).toBe("full-file-fallback");
    expect(fs.readFileSync(path.join(root, "src", "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(modelFileBlocks(bare, true, task, new Map(), true)).toEqual(
      new Map([["src/a.ts", "export const a = 2;\n"]]),
    );
  });

  it("rejects the bare block without the fallback, with several files or next to edit markers", () => {
    const root = workspace();
    expect(() => applyRepairEdits(bare, root, versionTask(["src/a.ts"]))).toThrow(
      MigrationResponseError,
    );
    expect(() =>
      applyRepairEdits(
        bare,
        root,
        versionTask(["src/a.ts", "src/b.ts"]),
        [],
        new Map(),
        new Set(),
        new Set(),
        true,
      ),
    ).toThrow(MigrationResponseError);
    expect(() =>
      applyRepairEdits(
        "```ts\n<<<<<<< SEARCH\nexport const a = 1;\n```\n",
        root,
        versionTask(["src/a.ts"]),
        [],
        new Map(),
        new Set(),
        new Set(),
        true,
      ),
    ).toThrow(MigrationResponseError);
    expect(modelFileBlocks(bare, true, versionTask(["src/a.ts"]), new Map())).toEqual(new Map());
  });

  it("rejects a prose-only first answer as missing output and leaves the target file alone", () => {
    const root = workspace();
    const task = versionTask(["src/a.ts"]);
    const prose =
      "Für `a.ts` sind keine Änderungen erforderlich: der Code ist kompatibel, ich gebe keine Änderungen aus.";
    let error: unknown;
    try {
      applyRepairEdits(prose, root, task, [], new Map(), new Set(), new Set(), true);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(MigrationResponseError);
    expect((error as MigrationResponseError).kind).toBe("missing-output");
    expect(fs.readFileSync(path.join(root, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(modelFileBlocks(prose, true, task, new Map(), true)).toEqual(new Map());
  });

  it("accepts FILE blocks for every target file of a multi-file task", () => {
    const root = workspace();
    const applied = applyRepairEdits(
      "// === FILE: src/a.ts ===\nexport const a = 3;\n\n// === FILE: src/b.ts ===\nexport const b = 3;\n",
      root,
      versionTask(["src/a.ts", "src/b.ts"]),
      [],
      new Map(),
      new Set(),
      new Set(),
      true,
    );
    expect(applied.receivedFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(fs.readFileSync(path.join(root, "src", "b.ts"), "utf8")).toBe("export const b = 3;\n");
  });
});

describe("applyRepairEdits (repairResponseFormat=search-replace)", () => {
  function editTask(response: Record<string, unknown> = {}): MigrationTaskManifest {
    return {
      taskId: "unit",
      allowedFiles: ["src/Card.tsx", "src/useCounter.ts"],
      response: {
        format: "full-files",
        allowFullFileFallback: false,
        allowAdditionalStyleFiles: true,
        importRewrite: null,
        repairResponseFormat: "search-replace",
        ...response,
      },
    } as unknown as MigrationTaskManifest;
  }

  const CARD =
    'import "./Card.css";\nexport const Card = () => {\n  return <div className="card" />;\n};\n';
  const COUNTER = "export const useCounter = () => 1;\n";
  const STYLE = ".card { color: red; }\n";

  function workspaceNachRunde1(): string {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "src", "Card.tsx"), CARD);
    fs.writeFileSync(path.join(workspace, "src", "useCounter.ts"), COUNTER);
    fs.writeFileSync(path.join(workspace, "src", "Card.css"), STYLE);
    return workspace;
  }

  const lies = (workspace: string, file: string): string =>
    fs.readFileSync(path.join(workspace, file), "utf8");

  function edit(file: string, search: string, replacement: string): string {
    return `// === EDIT: ${file} ===\n<<<<<<< SEARCH\n${search}\n=======\n${replacement}\n>>>>>>> REPLACE\n`;
  }

  function fehler(run: () => unknown): MigrationResponseError {
    try {
      run();
    } catch (error) {
      if (error instanceof MigrationResponseError) return error;
      throw error;
    }
    throw new Error("MigrationResponseError erwartet");
  }

  it("wendet Edits an und lässt nicht genannte Dateien samt Style-Datei unverändert", () => {
    const workspace = workspaceNachRunde1();

    const applied = applyRepairEdits(
      edit(
        "src/Card.tsx",
        '  return <div className="card" />;',
        '  return <div className="card">x</div>;',
      ),
      workspace,
      editTask(),
    );

    expect(applied).toEqual({
      receivedFiles: ["src/Card.tsx"],
      unexpectedFiles: [],
      mode: "search-replace",
      angewendeteBloecke: 1,
    });
    expect(lies(workspace, "src/Card.tsx")).toContain('<div className="card">x</div>');
    expect(lies(workspace, "src/useCounter.ts")).toBe(COUNTER);
    expect(lies(workspace, "src/Card.css")).toBe(STYLE);
  });

  it("wendet einen Edit an, dessen Kopfzeile hinter Fließtext steht", () => {
    const workspace = workspaceNachRunde1();

    const applied = applyRepairEdits(
      "Der Zähler liefert jetzt 2.".concat(
        edit(
          "src/useCounter.ts",
          "export const useCounter = () => 1;",
          "export const useCounter = () => 2;",
        ),
      ),
      workspace,
      editTask(),
    );

    expect(applied.angewendeteBloecke).toBe(1);
    expect(applied.ungeparsteBloecke).toBeUndefined();
    expect(lies(workspace, "src/useCounter.ts")).toBe("export const useCounter = () => 2;\n");
  });

  it("meldet SEARCH-Blöcke, die neben angewendeten Edits nicht geparst wurden", () => {
    const workspace = workspaceNachRunde1();

    const applied = applyRepairEdits(
      edit(
        "src/useCounter.ts",
        "export const useCounter = () => 1;",
        "export const useCounter = () => 2;",
      ) +
        "\n// EDIT src/Card.tsx\n<<<<<<< SEARCH\n  return <div />;\n=======\n  return null;\n>>>>>>> REPLACE\n",
      workspace,
      editTask(),
    );

    expect(applied.angewendeteBloecke).toBe(1);
    expect(applied.ungeparsteBloecke).toEqual(["// EDIT src/Card.tsx"]);
    expect(lies(workspace, "src/Card.tsx")).toBe(CARD);
  });

  it("nimmt eine gemischte Antwort aus Edit und neuer Style-Datei an", () => {
    const workspace = workspaceNachRunde1();

    const applied = applyRepairEdits(
      edit("src/Card.tsx", 'import "./Card.css";', 'import "./Card.css";\nimport "./extra.css";') +
        "\n```css\n// === FILE: src/extra.css ===\n.extra { margin: 0; }\n```\n",
      workspace,
      editTask(),
    );

    expect(applied.mode).toBe("search-replace");
    expect(applied.receivedFiles).toEqual(["src/Card.tsx", "src/extra.css"]);
    expect(applied.ersetzteDateien).toEqual(["src/extra.css"]);
    expect(lies(workspace, "src/extra.css")).toBe(".extra { margin: 0; }\n");
    expect(lies(workspace, "src/Card.tsx")).toContain('import "./extra.css";');
  });

  it("liest einen FILE-Block vor einem EDIT-Block nicht in die Datei hinein", () => {
    const workspace = workspaceNachRunde1();

    applyRepairEdits(
      "// === FILE: src/extra.css ===\n.extra { margin: 0; }\n\n" +
        edit(
          "src/useCounter.ts",
          "export const useCounter = () => 1;",
          "export const useCounter = () => 2;",
        ),
      workspace,
      editTask(),
    );

    expect(lies(workspace, "src/extra.css")).toBe(".extra { margin: 0; }\n");
    expect(lies(workspace, "src/useCounter.ts")).toBe("export const useCounter = () => 2;\n");
  });

  it("ersetzt eine zulässige Datei vollständig per FILE-Block", () => {
    const workspace = workspaceNachRunde1();

    const applied = applyRepairEdits(
      "// === FILE: src/useCounter.ts ===\nexport const useCounter = () => 42;\n",
      workspace,
      editTask(),
    );

    expect(applied.mode).toBe("full-file-fallback");
    expect(applied.receivedFiles).toEqual(["src/useCounter.ts"]);
    expect(applied.angewendeteBloecke).toBeUndefined();
    expect(lies(workspace, "src/useCounter.ts")).toBe("export const useCounter = () => 42;\n");
    expect(lies(workspace, "src/Card.tsx")).toBe(CARD);
  });

  it("weist EDIT und FILE für dieselbe Datei als invalid-edit ab", () => {
    const workspace = workspaceNachRunde1();

    const error = fehler(() =>
      applyRepairEdits(
        edit("src/useCounter.ts", "() => 1", "() => 2") +
          "// === FILE: src/useCounter.ts ===\nexport const useCounter = () => 3;\n",
        workspace,
        editTask(),
      ),
    );

    expect(error.kind).toBe("invalid-edit");
    expect(error.editFehler).toEqual({
      klasse: "edit-und-datei",
      stage: "validate",
      datei: "src/useCounter.ts",
    });
    expect(lies(workspace, "src/useCounter.ts")).toBe(COUNTER);
  });

  it("schreibt nichts, wenn ein SEARCH-Block nicht passt", () => {
    const workspace = workspaceNachRunde1();

    const error = fehler(() =>
      applyRepairEdits(
        edit("src/useCounter.ts", "() => 1", "() => 2") +
          edit("src/Card.tsx", "gibt es nicht", "egal") +
          "// === FILE: src/extra.css ===\n.extra { margin: 0; }\n",
        workspace,
        editTask(),
      ),
    );

    expect(error.kind).toBe("invalid-edit");
    expect(error.editFehler).toMatchObject({
      klasse: "search-nicht-gefunden",
      stage: "apply",
      datei: "src/Card.tsx",
    });
    expect(lies(workspace, "src/useCounter.ts")).toBe(COUNTER);
    expect(lies(workspace, "src/Card.tsx")).toBe(CARD);
    expect(fs.existsSync(path.join(workspace, "src", "extra.css"))).toBe(false);
  });

  it("meldet unvollständige Marker als invalid-edit, auch neben einem FILE-Block", () => {
    const workspace = workspaceNachRunde1();
    const kaputt =
      "// === EDIT: src/useCounter.ts ===\n<<<<<<< SEARCH\n() => 1\n=======\n() => 2\n";

    for (const output of [
      kaputt,
      `${kaputt}// === FILE: src/extra.css ===\n.extra { margin: 0; }\n`,
      "<<<<<<< SEARCH\n() => 1\n=======\n() => 2\n>>>>>>> REPLACE\n",
    ]) {
      const error = fehler(() => applyRepairEdits(output, workspace, editTask()));
      expect(error.kind).toBe("invalid-edit");
      expect(error.editFehler).toEqual({ klasse: "marker-unvollstaendig", stage: "validate" });
    }
    expect(lies(workspace, "src/useCounter.ts")).toBe(COUNTER);
    expect(fs.existsSync(path.join(workspace, "src", "extra.css"))).toBe(false);
  });

  it("wendet einen Edit unter dem alten Pfad auf die umbenannte Datei an", () => {
    const workspace = workspaceNachRunde1();
    fs.renameSync(
      path.join(workspace, "src", "useCounter.ts"),
      path.join(workspace, "src", "useCounter.tsx"),
    );
    const task = editTask();
    task.allowedFiles = ["src/Card.tsx", "src/useCounter.tsx"];

    const applied = applyRepairEdits(
      edit("src/useCounter.ts", "() => 1", "() => <b />"),
      workspace,
      task,
      [],
      new Map([["src/useCounter.ts", "src/useCounter.tsx"]]),
    );

    expect(applied.receivedFiles).toEqual(["src/useCounter.tsx"]);
    expect(lies(workspace, "src/useCounter.tsx")).toBe("export const useCounter = () => <b />;\n");
    expect(fs.existsSync(path.join(workspace, "src", "useCounter.ts"))).toBe(false);
  });

  it("schreibt Importe auf dem Ergebnis um, auch die nicht editierten Zeilen der Datei", () => {
    const workspace = workspaceNachRunde1();
    const importRewrite = {
      aliases: [{ prefix: "@/", target: "src" }],
      modulePaths: ["src/Card.tsx", "src/useCounter.ts", "src/Panel.vue"],
      preservedExtensions: [".vue"],
      fallbackExtensions: [],
    };

    applyRepairEdits(
      edit(
        "src/Card.tsx",
        'import "./Card.css";',
        'import "./Card.css";\nimport { useCounter } from "@/useCounter.ts";\nimport Panel from "./Panel";',
      ),
      workspace,
      editTask({ importRewrite }),
    );

    const einmal = lies(workspace, "src/Card.tsx");
    expect(einmal).toContain('from "@/useCounter";');
    expect(einmal).toContain('from "./Panel.vue";');

    // Idempotenz: der Folge-Edit läuft über bereits umgeschriebenen Inhalt.
    applyRepairEdits(
      edit("src/Card.tsx", '  return <div className="card" />;', "  return null;"),
      workspace,
      editTask({ importRewrite }),
    );
    expect(lies(workspace, "src/Card.tsx")).toBe(
      einmal.replace('  return <div className="card" />;', "  return null;"),
    );
  });

  it("editiert bekannte Style- und Hilfsdateien, fremde Dateien bleiben unerwartet", () => {
    const workspace = workspaceNachRunde1();
    fs.writeFileSync(path.join(workspace, "src", "helper.ts"), "export const helper = 1;\n");
    fs.writeFileSync(path.join(workspace, "src", "fremd.ts"), "export const fremd = 1;\n");

    const applied = applyRepairEdits(
      edit("src/Card.css", "color: red;", "color: blue;") +
        edit("src/helper.ts", "= 1;", "= 2;") +
        edit("src/fremd.ts", "= 1;", "= 2;"),
      workspace,
      editTask({ helperFiles: "on" }),
      [],
      new Map(),
      new Set(["src/helper.ts"]),
      new Set(["src/Card.css"]),
    );

    expect(applied.receivedFiles).toEqual(["src/Card.css", "src/helper.ts"]);
    expect(applied.unexpectedFiles).toEqual(["src/fremd.ts"]);
    expect(applied.angewendeteBloecke).toBe(2);
    expect(lies(workspace, "src/fremd.ts")).toBe("export const fremd = 1;\n");
  });

  it("meldet missing-output ohne zulässige Änderung und bei weiter fehlender Zieldatei", () => {
    const workspace = workspaceNachRunde1();

    const leer = fehler(() =>
      applyRepairEdits(edit("src/fremd.ts", "a", "b"), workspace, editTask()),
    );
    expect(leer.kind).toBe("missing-output");
    expect(leer.unexpected).toEqual(["src/fremd.ts"]);

    fs.rmSync(path.join(workspace, "src", "useCounter.ts"));
    const fehlend = fehler(() =>
      applyRepairEdits(edit("src/Card.tsx", "card", "karte"), workspace, editTask()),
    );
    expect(fehlend.kind).toBe("missing-output");
    expect(fehlend.message).toContain("src/useCounter.ts");
    expect(lies(workspace, "src/Card.tsx")).toBe(CARD);

    applyRepairEdits(
      "// === FILE: src/useCounter.ts ===\nexport const useCounter = () => 5;\n",
      workspace,
      editTask(),
    );
    expect(lies(workspace, "src/useCounter.ts")).toBe("export const useCounter = () => 5;\n");
  });

  it("protokolliert unter editMatching=tolerant die Suchstufe", () => {
    const workspace = workspaceNachRunde1();

    const applied = applyRepairEdits(
      edit("src/Card.tsx", '      return <div className="card" />;', "  return null;"),
      workspace,
      editTask({ editMatching: "tolerant" }),
    );

    expect(applied.matchStufen).toEqual([{ datei: "src/Card.tsx", matchStufe: 2 }]);
  });

  it("applyResponse bleibt für denselben Task Vollausgabe", () => {
    const workspace = workspaceNachRunde1();

    const error = fehler(() =>
      applyResponse(edit("src/Card.tsx", "card", "karte"), workspace, editTask()),
    );
    expect(error.kind).toBe("missing-output");

    const applied = applyResponse(
      "// === FILE: src/Card.tsx ===\nexport const Card = 1;\n" +
        "// === FILE: src/useCounter.ts ===\nexport const useCounter = 2;\n",
      workspace,
      editTask(),
    );
    expect(applied.mode).toBe("full-files");
    expect(applied.receivedFiles).toEqual(["src/Card.tsx", "src/useCounter.ts"]);
  });
});

describe("splitRepairResponse", () => {
  it("ordnet die Fence-Zeile vor einer Kopfzeile dem folgenden Abschnitt zu", () => {
    const { fileText, editText } = splitRepairResponse(
      [
        "Vorrede",
        "// === EDIT: a.ts ===",
        "<<<<<<< SEARCH",
        "a",
        "=======",
        "b",
        ">>>>>>> REPLACE",
        "```css",
        "// === FILE: a.css ===",
        ".a {}",
        "```",
        "// === EDIT: b.ts ===",
        "rest",
      ].join("\n"),
    );

    expect(fileText).toBe("```css\n// === FILE: a.css ===\n.a {}");
    expect(editText.split("\n")).toEqual([
      "Vorrede",
      "// === EDIT: a.ts ===",
      "<<<<<<< SEARCH",
      "a",
      "=======",
      "b",
      ">>>>>>> REPLACE",
      "```",
      "// === EDIT: b.ts ===",
      "rest",
    ]);
  });
});

describe("normalizeWorkspaceImports", () => {
  function seedWorkspace(files: Record<string, string>): string {
    const workspace = freshRoot();
    for (const [file, content] of Object.entries(files)) {
      const absolute = path.join(workspace, file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
    }
    return workspace;
  }

  it("korrigiert einen kaputten relativen Import und meldet ihn", () => {
    const workspace = seedWorkspace({
      "src/index.ts": 'export { default } from "./FourOhFour";\n',
      "src/FourOhFour.vue": "<template><p /></template>\n",
    });

    const rewrites = normalizeWorkspaceImports(
      workspace,
      ["src/index.ts"],
      new Set(["src/index.ts", "src/FourOhFour.vue"]),
      "vue",
    );

    expect(rewrites).toEqual([
      { file: "src/index.ts", from: "./FourOhFour", to: "./FourOhFour.vue" },
    ]);
    expect(fs.readFileSync(path.join(workspace, "src", "index.ts"), "utf8")).toBe(
      'export { default } from "./FourOhFour.vue";\n',
    );
  });

  it("lässt auflösende Importe und fremde Dateien unangetastet", () => {
    const quelle = 'import { fmt } from "./format";\nimport React from "react";\n';
    const workspace = seedWorkspace({
      "src/App.tsx": quelle,
      "src/format.ts": "export const fmt = () => 1;\n",
      "src/App.css": '@import "./x.vue";\n',
    });

    const rewrites = normalizeWorkspaceImports(
      workspace,
      ["src/App.tsx", "src/App.css", "src/fehlt.tsx"],
      new Set(["src/App.tsx", "src/format.ts"]),
      "react",
    );

    expect(rewrites).toEqual([]);
    expect(fs.readFileSync(path.join(workspace, "src", "App.tsx"), "utf8")).toBe(quelle);
    expect(fs.readFileSync(path.join(workspace, "src", "App.css"), "utf8")).toBe(
      '@import "./x.vue";\n',
    );
  });
});

describe("Import-Normalisierung der initialisierten agnostischen Module", () => {
  // Nachbau des Runner-Ablaufs: workspace.initialization kopiert die agnostischen Module
  // unverändert aus der Quelle, ihre Importe zeigen deshalb auf die Quellendung.
  const barrel = 'export * from "./LatestVideos";\n';
  const initialization = ["src/components/LatestVideos/index.ts"];
  const targets = new Set([
    "src/components/LatestVideos/index.ts",
    "src/components/LatestVideos/LatestVideos.vue",
  ]);

  function initializedWorkspace(): string {
    const workspace = freshRoot();
    const absolute = path.join(workspace, initialization[0]);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, barrel);
    return workspace;
  }

  it("korrigiert den Barrel-Import bei on", () => {
    const workspace = initializedWorkspace();

    const rewrites = normalizeWorkspaceImports(workspace, initialization, targets, "vue");

    expect(rewrites).toEqual([
      {
        file: "src/components/LatestVideos/index.ts",
        from: "./LatestVideos",
        to: "./LatestVideos.vue",
      },
    ]);
    expect(fs.readFileSync(path.join(workspace, initialization[0]), "utf8")).toBe(
      'export * from "./LatestVideos.vue";\n',
    );
  });

  it("lässt die Datei ohne den Aufruf unverändert", () => {
    const workspace = initializedWorkspace();
    expect(fs.readFileSync(path.join(workspace, initialization[0]), "utf8")).toBe(barrel);
  });
});

describe("runPreScript", () => {
  const spawnResult = (overrides: Partial<SpawnSyncReturns<string>>): SpawnSyncReturns<string> => ({
    pid: 1,
    output: [null, "", ""],
    stdout: "",
    stderr: "",
    status: 0,
    signal: null,
    ...overrides,
  });

  function scriptedSpawn(results: Array<SpawnSyncReturns<string>>) {
    const environments: Array<NodeJS.ProcessEnv | undefined> = [];
    const spawn = async (
      _command: string,
      _args: string[],
      options: { env?: NodeJS.ProcessEnv } = {},
    ): Promise<SpawnSyncReturns<string>> => {
      environments.push(options.env);
      return results.shift()!;
    };
    return { spawn, environments };
  }

  it("wiederholt einen abgestürzten Toolchain-Aufruf still bis zum Erfolg", async () => {
    const { spawn, environments } = scriptedSpawn([
      spawnResult({ status: null, signal: "SIGABRT", stderr: UV_THREAD_CRASH }),
      spawnResult({ status: 0, stdout: "typecheck ok\n" }),
    ]);
    const check = await runPreScript(freshRoot(), ".", "typecheck", 1000, spawn, NO_BACKOFF);

    expect(check.ok).toBe(true);
    expect(check.message).toBe("");
    expect(check.infrastructure).toBe(false);
    expect(check.infrastructureRetries).toBe(1);
    expect(environments[0]?.UV_THREADPOOL_SIZE).toBe(String(VALIDATION_CPU_LIMIT));
  });

  it("wiederholt einen OpenSSL-3-Abbruch einmal mit Legacy-Provider und hält das fest", async () => {
    const { spawn, environments } = scriptedSpawn([
      spawnResult({
        status: 1,
        stderr: "Error: error:0308010C:digital envelope routines::unsupported\n",
      }),
      spawnResult({ status: 0, stdout: "build ok\n" }),
    ]);
    const check = await runPreScript(freshRoot(), ".", "build", 1000, spawn, NO_BACKOFF);

    expect(check.ok).toBe(true);
    expect(check.environmentRepairs).toEqual(["openssl-legacy-provider"]);
    expect(environments[0]?.NODE_OPTIONS).not.toContain("--openssl-legacy-provider");
    expect(environments[1]?.NODE_OPTIONS).toContain("--openssl-legacy-provider");
  });

  it("lässt einen gewöhnlichen Build-Fehler ohne Umgebungsreparatur rot", async () => {
    const { spawn, environments } = scriptedSpawn([
      spawnResult({ status: 1, stderr: "error TS2322: Type 'string' is not assignable\n" }),
    ]);
    const check = await runPreScript(freshRoot(), ".", "build", 1000, spawn, NO_BACKOFF);

    expect(check.ok).toBe(false);
    expect(check.environmentRepairs).toBeUndefined();
    expect(environments).toHaveLength(1);
  });

  it("meldet nach erschöpften Wiederholungen einen Infrastrukturfehler", async () => {
    const { spawn } = scriptedSpawn(
      Array.from({ length: 3 }, () =>
        spawnResult({ status: null, signal: "SIGABRT", stderr: UV_THREAD_CRASH }),
      ),
    );

    const check = await runPreScript(freshRoot(), ".", "typecheck", 1000, spawn, NO_BACKOFF);

    expect(check.ok).toBe(false);
    expect(check.infrastructure).toBe(true);
    expect(check.infrastructureRetries).toBe(2);
  });

  it("räumt vor jeder Wiederholung die Reste des Arbeitsbaums ab", async () => {
    const { spawn } = scriptedSpawn([
      spawnResult({ status: null, signal: "SIGABRT", stderr: UV_THREAD_CRASH }),
      spawnResult({ status: null, signal: "SIGABRT", stderr: UV_THREAD_CRASH }),
      spawnResult({ status: 0, stdout: "typecheck ok\n" }),
    ]);
    let sweeps = 0;

    const check = await runPreScript(freshRoot(), ".", "typecheck", 1000, spawn, NO_BACKOFF, () => {
      sweeps += 1;
    });

    expect(check.ok).toBe(true);
    expect(check.infrastructureRetries).toBe(2);
    expect(sweeps).toBe(2);
  });

  it("meldet einen stillen Signal-Kill strukturiert statt nur als Text", async () => {
    const { spawn } = scriptedSpawn(
      Array.from({ length: 3 }, () => spawnResult({ status: null, signal: "SIGKILL" })),
    );

    const check = await runPreScript(freshRoot(), ".", "typecheck", 1000, spawn, NO_BACKOFF);

    expect(check.infrastructure).toBe(true);
    expect(check.message).toBe("npm run typecheck endete mit null");
    expect(check.execution).toEqual({
      script: "typecheck",
      status: null,
      signal: "SIGKILL",
      spawnErrorCode: null,
      timedOut: false,
      retries: 2,
    });
  });

  it("runs a compiled checker command from node_modules/.bin up to the workspace root", async () => {
    const root = freshRoot();
    fs.mkdirSync(path.join(root, "node_modules", ".bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", ".bin", "vue-tsc"), "");
    fs.mkdirSync(path.join(root, "packages", "ui"), { recursive: true });
    const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];
    const spawn = async (
      command: string,
      args: string[],
      options: { cwd?: string } = {},
    ): Promise<SpawnSyncReturns<string>> => {
      calls.push({ command, args, cwd: options.cwd });
      return spawnResult({ status: 2, stdout: "src/A.vue(1,1): error TS2322: x\n" });
    };
    const check = await runPreScript(
      root,
      "packages/ui",
      {
        script: "typecheck",
        command: ["vue-tsc", "--noEmit", "-p", "tsconfig.json", "--pretty", "false"],
      },
      1000,
      spawn,
      NO_BACKOFF,
    );
    expect(calls).toEqual([
      {
        command: path.join(root, "node_modules", ".bin", "vue-tsc"),
        args: ["--noEmit", "-p", "tsconfig.json", "--pretty", "false"],
        cwd: path.join(root, "packages", "ui"),
      },
    ]);
    expect(check.ok).toBe(false);
    expect(check.infrastructure).toBe(false);
    expect(check.execution.script).toBe("typecheck");
  });

  it("adds the noEmit overrides for a composite config under TypeScript 3.8", async () => {
    const root = freshRoot();
    fs.mkdirSync(path.join(root, "node_modules", ".bin"), { recursive: true });
    fs.mkdirSync(path.join(root, "node_modules", "typescript"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", ".bin", "tsc"), "");
    fs.writeFileSync(
      path.join(root, "node_modules", "typescript", "package.json"),
      '{"version":"3.8.3"}',
    );
    fs.writeFileSync(path.join(root, "tsconfig.json"), '{"compilerOptions":{"composite":true}}');
    const calls: string[][] = [];
    const spawn = async (_command: string, args: string[]): Promise<SpawnSyncReturns<string>> => {
      calls.push(args);
      return spawnResult({ status: 0, stdout: "" });
    };
    await runPreScript(
      root,
      ".",
      {
        script: "typecheck",
        command: ["tsc", "--noEmit", "-p", "tsconfig.json", "--pretty", "false"],
      },
      1000,
      spawn,
      NO_BACKOFF,
    );
    expect(calls).toEqual([
      ["--noEmit", "-p", "tsconfig.json", "--pretty", "false", "--composite", "false"],
    ]);
  });

  it("reports an unresolvable checker as infrastructure without spawning", async () => {
    const { spawn } = scriptedSpawn([]);
    const check = await runPreScript(
      freshRoot(),
      ".",
      { script: "typecheck", command: ["tsc", "--noEmit", "-p", "tsconfig.json"] },
      1000,
      spawn,
      NO_BACKOFF,
    );
    expect(check.ok).toBe(false);
    expect(check.infrastructure).toBe(true);
    expect(check.infrastructureRetries).toBe(0);
    expect(check.message).toMatch(/tsc not found in node_modules\/\.bin/);
    expect(check.checkerMissing).toBe(true);
  });

  it("runs the checker script under the task's installed Node runtime", async () => {
    const root = freshRoot();
    const runtimeRoot = freshRoot();
    const runtimeBin = path.join(runtimeRoot, "node-14", "node_modules", ".bin");
    fs.mkdirSync(runtimeBin, { recursive: true });
    fs.writeFileSync(path.join(runtimeBin, "node"), "");
    fs.writeFileSync(path.join(runtimeBin, "npm"), "");
    fs.writeFileSync(path.join(root, "package-lock.json"), "{}");
    fs.writeFileSync(path.join(root, ".vh-installed"), JSON.stringify({ node: "node@14.21.3" }));
    const tscScript = path.join(root, "node_modules", "typescript", "bin", "tsc");
    fs.mkdirSync(path.dirname(tscScript), { recursive: true });
    fs.writeFileSync(tscScript, "#!/usr/bin/env node\n");
    fs.mkdirSync(path.join(root, "node_modules", ".bin"), { recursive: true });
    fs.symlinkSync("../typescript/bin/tsc", path.join(root, "node_modules", ".bin", "tsc"));
    const calls: Array<{ command: string; args: string[] }> = [];
    const spawn = async (command: string, args: string[]): Promise<SpawnSyncReturns<string>> => {
      calls.push({ command, args });
      return spawnResult({ status: 0 });
    };
    const previous = process.env.MIGRATION_RUNTIME_ROOT;
    process.env.MIGRATION_RUNTIME_ROOT = runtimeRoot;
    try {
      const check = await runPreScript(
        root,
        ".",
        { script: "typecheck", command: ["tsc", "--noEmit", "-p", "tsconfig.json"] },
        1000,
        spawn,
        NO_BACKOFF,
      );
      expect(check.ok).toBe(true);
      expect(typeof check.durationMs).toBe("number");
    } finally {
      if (previous === undefined) delete process.env.MIGRATION_RUNTIME_ROOT;
      else process.env.MIGRATION_RUNTIME_ROOT = previous;
    }
    expect(calls).toEqual([
      {
        command: "env",
        args: [
          expect.stringMatching(new RegExp(`^PATH=${runtimeBin}:`)),
          "node",
          fs.realpathSync(tscScript),
          "--noEmit",
          "-p",
          "tsconfig.json",
        ],
      },
    ]);
  });

  it("uses the checker command only for typecheck and only when the task carries one", () => {
    const typecheck = { checker: "tsc" as const, tsconfig: "tsconfig.json", command: ["tsc"] };
    const tests = (extra = {}) => ({ tests: { ...extra } }) as any;
    expect(preScriptInvocation(tests({ typecheck }), "typecheck")).toEqual({
      script: "typecheck",
      command: ["tsc"],
    });
    expect(preScriptInvocation(tests({ typecheck }), "build")).toBe("build");
    expect(preScriptInvocation(tests(), "typecheck")).toBe("typecheck");
  });

  it("wiederholt einen echten Typfehler nicht", async () => {
    const { spawn } = scriptedSpawn([
      spawnResult({ status: 2, stdout: "src/app.tsx(1,1): error TS2307: Cannot find module.\n" }),
    ]);

    const check = await runPreScript(freshRoot(), ".", "typecheck", 1000, spawn, NO_BACKOFF);

    expect(check.ok).toBe(false);
    expect(check.infrastructure).toBe(false);
    expect(check.infrastructureRetries).toBe(0);
  });
});

describe("testEvaluation", () => {
  // testEvaluation liest im Fehlerzweig nur diese vier Felder.
  const failedRun = (stderr: string): ScopedRun => {
    const run: Partial<ScopedRun> = {
      execError: true,
      execErrorKind: "process-signal",
      collectionErrors: [],
      stderr,
    };
    return run as ScopedRun;
  };

  const applied = { receivedFiles: [], unexpectedFiles: [], mode: "full-files" };

  it("wertet einen an der Node-Laufzeit abgestürzten Testlauf als Infrastrukturfehler", () => {
    const evaluation = testEvaluation(failedRun(UV_THREAD_CRASH), applied);

    expect(evaluation.kind).toBe("infrastructure");
  });

  it("lässt einen gewöhnlichen Ausführungsfehler statisch", () => {
    const evaluation = testEvaluation(
      failedRun("FATAL ERROR: JavaScript heap out of memory\n"),
      applied,
    );

    expect(evaluation.kind).toBe("static");
    expect(evaluation).toMatchObject({ errorKind: "process-signal" });
  });

  const SNAPSHOT_STDERR = fs.readFileSync(
    path.join(import.meta.dirname, "../../version-harness/src/fixtures/vitest-snapshot-stderr.txt"),
    "utf8",
  );
  const snapshotRun = (): ScopedRun => {
    const run: Partial<ScopedRun> = {
      ok: false,
      execError: false,
      numTests: 1,
      numPassed: 0,
      numFailed: 1,
      assertionFailures: ["mount component: Error: Snapshot `mount component 1` mismatched"],
      failedTestFiles: ["tests/unit/components/Login.spec.js"],
      stderr: SNAPSHOT_STDERR,
    };
    return run as ScopedRun;
  };

  it("reicht die Rohmeldungen im Default snapshotFeedback=message unverändert durch", () => {
    const run = snapshotRun();

    const evaluation = testEvaluation(run, applied) as AssertionRoundEvaluation;

    expect(evaluation.failures).toBe(run.assertionFailures);
    expect(evaluation.details).toBe(applied);
  });

  it("hängt unter snapshotFeedback=diff den Diff an und zählt die Anreicherungen", () => {
    const run = snapshotRun();

    const evaluation = testEvaluation(run, applied, "diff") as AssertionRoundEvaluation;

    expect(evaluation.failures[0]).toContain("Snapshot-Diff (- Expected / + Received):");
    expect(evaluation.failures[0]).toContain("text-red-darken-3");
    expect(evaluation.details).toMatchObject({ snapshotDiffs: 1 });
    // Der persistierte Testlauf behält die Rohmeldung.
    expect(run.assertionFailures[0]).toBe(
      "mount component: Error: Snapshot `mount component 1` mismatched",
    );
  });

  it("appends the stack frames of a run after the snapshot diff, entry by entry", () => {
    const run = {
      ...snapshotRun(),
      numTests: 2,
      numFailed: 2,
      assertionFailures: [...snapshotRun().assertionFailures, "plain: expected 1 to be 2"],
      failureStackFrames: [["    at setup (src/Login.vue:12:5)"], []],
    } as ScopedRun;

    const evaluation = testEvaluation(run, applied, "diff") as AssertionRoundEvaluation;

    expect(evaluation.failures[0]).toContain("Snapshot-Diff (- Expected / + Received):");
    expect(evaluation.failures[0].endsWith("\n    at setup (src/Login.vue:12:5)")).toBe(true);
    expect(evaluation.failures[1]).toBe("plain: expected 1 to be 2");
    expect(evaluation.details).toMatchObject({ snapshotDiffs: 1 });
    expect((testEvaluation(run, applied) as AssertionRoundEvaluation).failures).toEqual([
      `${run.assertionFailures[0]}\n    at setup (src/Login.vue:12:5)`,
      "plain: expected 1 to be 2",
    ]);
  });
});

describe("applyResponse mit SEARCH/REPLACE-Edits", () => {
  function editTask(editMatching?: "exact" | "tolerant"): MigrationTaskManifest {
    return {
      taskId: "unit",
      allowedFiles: ["src/a.ts"],
      response: {
        format: "search-replace",
        allowFullFileFallback: false,
        allowAdditionalStyleFiles: false,
        ...(editMatching ? { editMatching } : {}),
      },
    } as unknown as MigrationTaskManifest;
  }

  function antwort(search: string, replacement: string): string {
    return `// === EDIT: src/a.ts ===\n<<<<<<< SEARCH\n${search}\n=======\n${replacement}\n>>>>>>> REPLACE\n`;
  }

  function workspaceMit(inhalt: string): string {
    const workspace = freshRoot();
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "src", "a.ts"), inhalt);
    return workspace;
  }

  it("weist die Zahl der angewendeten Blöcke aus", () => {
    const workspace = workspaceMit("const a = 1;\n");

    const applied = applyResponse(antwort("const a = 1;", "const a = 2;"), workspace, editTask());

    expect(applied.angewendeteBloecke).toBe(1);
    expect(applied.matchStufen).toBeUndefined();
  });

  it("scheitert im Default exakt und liefert Fehlerklasse samt Diagnose", () => {
    const workspace = workspaceMit("if (a) {\n    run();\n}\n");

    try {
      applyResponse(
        antwort("if (a) {\n  run();\n}", "if (a) {\n  walk();\n}"),
        workspace,
        editTask(),
      );
      throw new Error("Erwarteter MigrationResponseError blieb aus");
    } catch (error) {
      expect(error).toBeInstanceOf(MigrationResponseError);
      const fehler = (error as MigrationResponseError).editFehler!;
      expect(fehler).toEqual({
        klasse: "search-nicht-gefunden",
        stage: "apply",
        datei: "src/a.ts",
        tolerantHaetteGetroffen: true,
      });
    }
    expect(fs.readFileSync(path.join(workspace, "src", "a.ts"), "utf8")).toBe(
      "if (a) {\n    run();\n}\n",
    );
  });

  it("wendet denselben Edit unter editMatching=tolerant auf Stufe 2 an", () => {
    const workspace = workspaceMit("if (a) {\n    run();\n}\n");

    const applied = applyResponse(
      antwort("if (a) {\n  run();\n}", "if (a) {\n  walk();\n}"),
      workspace,
      editTask("tolerant"),
    );

    expect(applied.angewendeteBloecke).toBe(1);
    expect(applied.matchStufen).toEqual([{ datei: "src/a.ts", matchStufe: 2 }]);
    // Stufe 2 übernimmt die Einrückung der getroffenen ersten Zeile — die ist hier leer.
    expect(fs.readFileSync(path.join(workspace, "src", "a.ts"), "utf8")).toBe(
      "if (a) {\n  walk();\n}\n",
    );
  });
});

describe("Rundenantworten im Artefakt-Snapshot", () => {
  it("nimmt rounds/<n>/response.txt als Kategorie response auf", () => {
    const root = freshRoot();
    const workspace = path.join(root, "workspace");
    const taskWork = path.join(root, "work");
    const runDir = path.join(root, "run");
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "src", "a.ts"), "const a = 1;\n");
    fs.mkdirSync(path.join(taskWork, "rounds", "1"), { recursive: true });
    fs.writeFileSync(path.join(taskWork, "rounds", "1", "response.txt"), "sichtbare Antwort\n");
    fs.mkdirSync(runDir, { recursive: true });

    const snapshot = snapshotTaskArtifacts({
      bundleRoot: root,
      workspace,
      runDir,
      task: {
        allowedFiles: ["src/a.ts"],
        sourceFiles: [],
        qualification: { protectedFiles: [] },
      } as unknown as MigrationTaskManifest,
      generatedFiles: [],
      taskWork,
      responseFiles: ["rounds/1/response.txt"],
    });

    expect(snapshot.files).toContainEqual(
      expect.objectContaining({ path: "rounds/1/response.txt", category: "response" }),
    );
    expect(
      fs.readFileSync(path.join(runDir, "artifacts", "rounds", "1", "response.txt"), "utf8"),
    ).toBe("sichtbare Antwort\n");
  });
});
