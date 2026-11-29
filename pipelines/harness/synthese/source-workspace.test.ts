import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FrameworkSynthTask } from "./framework-dataset.js";
import {
  baselineWithNodeFallback,
  checkoutGaps,
  installWithNodeFallback,
  materializeUnsealedSubmodules,
  playwrightBrowserNames,
  readCheckoutHead,
  submoduleCommit,
  submodulePaths,
  submoduleUrl,
  unsealedEmptySubmodules,
  verifyCheckout,
} from "./source-workspace.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "synthese-workspace-"));
  roots.push(root);
  return root;
}

function write(root: string, file: string, content: string): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const sha = (content: string) => createHash("sha256").update(content).digest("hex");
const commit = "a".repeat(40);
const GITMODULES =
  '[submodule "src/_common"]\n\tpath = src/_common\n\turl = https://example.invalid/acme/common.git\n';

function synthTask(files: Array<{ path: string; sha256: string }>): FrameworkSynthTask {
  return { repoCommit: commit, sourceFileHashes: files } as unknown as FrameworkSynthTask;
}

describe("Submodule des Pins", () => {
  function checkout(): string {
    const dir = tempDir();
    write(dir, ".git/HEAD", `${commit}\n`);
    write(dir, ".gitmodules", GITMODULES);
    fs.mkdirSync(path.join(dir, "src/_common"), { recursive: true });
    return dir;
  }
  const inSubmodule = { path: "src/_common/js/utils.ts", sha256: sha("export {};\n") };

  it("stellt Dateien eines leeren Submodul-Verzeichnisses zurück statt abzubrechen", () => {
    const dir = checkout();
    expect(submodulePaths(dir)).toEqual(["src/_common"]);
    const gaps = checkoutGaps(dir, synthTask([inSubmodule]));
    expect(gaps.missingLockfiles).toEqual([]);
    expect([...gaps.submoduleFiles]).toEqual([["src/_common", [inSubmodule]]]);
    expect(() => verifyCheckout(dir, synthTask([inSubmodule]))).toThrow(/Quelldatei fehlt/);
  });

  it("lässt fehlende Dateien außerhalb und in ausgecheckten Submodulen nicht durch", () => {
    const dir = checkout();
    expect(() => checkoutGaps(dir, synthTask([{ path: "src/Fehlt.ts", sha256: "00" }]))).toThrow(
      /Quelldatei fehlt/,
    );
    write(dir, "src/_common/README.md", "x\n");
    expect(() => checkoutGaps(dir, synthTask([inSubmodule]))).toThrow(/Quelldatei fehlt/);
  });

  it("liest URL und festgelegten Commit des Submoduls", () => {
    const dir = tempDir();
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
    };
    const pinned = "b".repeat(40);
    git("init", "-q");
    write(dir, ".gitmodules", GITMODULES);
    git("add", ".gitmodules");
    git("update-index", "--add", "--cacheinfo", `160000,${pinned},src/_common`);
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "pin");
    expect(submoduleCommit(dir, "src/_common")).toBe(pinned);
    expect(submoduleUrl(dir, "src/_common")).toBe("https://example.invalid/acme/common.git");
    expect(() => submoduleCommit(dir, "src/anders")).toThrow(/nicht lesbar/);
    expect(() => submoduleUrl(dir, "src/anders")).toThrow(/nicht lesbar/);
  });

  it("nimmt keine Submodul-URL, die auf einen lokalen Pfad zeigt", () => {
    const dir = tempDir();
    write(dir, ".gitmodules", '[submodule "x"]\n\tpath = x\n\turl = ../geschwister.git\n');
    expect(() => submoduleUrl(dir, "x")).toThrow(/nicht lesbar/);
  });
});

describe("Checkout ohne Commit", () => {
  it("benennt den unvollständig angelegten Checkout", () => {
    const dir = tempDir();
    write(dir, ".git/HEAD", "ref: refs/heads/master\n");
    expect(() => readCheckoutHead(dir)).toThrow(/ohne ausgecheckten Commit/);
  });
});

const identity = (major: number) => major;

describe("Installation mit Ausweichversion", () => {
  function attempt(failUnder: number[], repository: number | null, nodeMajor: number | null = 18) {
    const installs: Array<number | null> = [];
    let resets = 0;
    const result = () =>
      installWithNodeFallback({
        nodeMajor,
        repositoryNodeMajor: () => repository,
        install: (major) => {
          installs.push(major);
          if (major !== null && failUnder.includes(major)) throw new Error(`Node ${major}`);
        },
        reset: () => {
          resets += 1;
        },
        installedMajor: identity,
      });
    return { result, installs, resets: () => resets };
  }

  it("bleibt bei der Version der Qualifikation, wenn die Installation gelingt", () => {
    const run = attempt([], 24);
    expect(run.result()).toBe(18);
    expect(run.installs).toEqual([18]);
    expect(run.resets()).toBe(0);
  });

  it("wiederholt einmal auf frischer Kopie unter der Version des Repositories", () => {
    const run = attempt([18], 24);
    expect(run.result()).toBe(24);
    expect(run.installs).toEqual([18, 24]);
    expect(run.resets()).toBe(1);
  });

  it("meldet den ersten Fehler, wenn es keine andere Version gibt oder auch sie scheitert", () => {
    expect(() => attempt([18], null).result()).toThrow("Node 18");
    expect(() => attempt([18], 18).result()).toThrow("Node 18");
    expect(() => attempt([18, 24], 24).result()).toThrow("Node 18");
  });
});

describe("Baseline mit Ausweichversion", () => {
  type Run = { numTests: number; green: boolean };
  function settle(options: {
    suiteGreen: boolean;
    results: Record<number, Run>;
    repository: number | null;
  }) {
    const runs: Array<number | null> = [];
    const settled = baselineWithNodeFallback<Run>({
      suiteGreen: options.suiteGreen,
      nodeMajor: 18,
      repositoryNodeMajor: () => options.repository,
      run: (major) => {
        runs.push(major);
        return options.results[major as number];
      },
      green: (result) => result.green,
      installedMajor: identity,
    });
    return { settled, runs };
  }
  const unloadable = { numTests: 0, green: false };
  const green = { numTests: 5, green: true };
  const red = { numTests: 5, green: false };

  it("weicht aus, wenn das Seal keine grüne Suite belegt und kein Test lädt", () => {
    const { settled, runs } = settle({
      suiteGreen: false,
      results: { 18: unloadable, 24: green },
      repository: 24,
    });
    expect(runs).toEqual([18, 24]);
    expect(settled).toEqual({ result: green, nodeMajor: 24, fallbackFrom: 18 });
  });

  it("bleibt bei belegter grüner Suite und bei roten Tests auf der Version des Seals", () => {
    const sealed = settle({
      suiteGreen: true,
      results: { 18: unloadable, 24: green },
      repository: 24,
    });
    expect(sealed.runs).toEqual([18]);
    expect(sealed.settled.fallbackFrom).toBeNull();
    const failing = settle({ suiteGreen: false, results: { 18: red, 24: green }, repository: 24 });
    expect(failing.runs).toEqual([18]);
    expect(failing.settled).toEqual({ result: red, nodeMajor: 18, fallbackFrom: null });
  });

  it("verwirft den zweiten Lauf, wenn er nicht grün ist", () => {
    const { settled, runs } = settle({
      suiteGreen: false,
      results: { 18: unloadable, 24: red },
      repository: 24,
    });
    expect(runs).toEqual([18, 24]);
    expect(settled).toEqual({ result: unloadable, nodeMajor: 18, fallbackFrom: null });
  });

  it("läuft nicht doppelt, wenn das Repository dieselbe oder keine Version vorgibt", () => {
    for (const repository of [18, null]) {
      const { runs } = settle({ suiteGreen: false, results: { 18: unloadable }, repository });
      expect(runs).toEqual([18]);
    }
  });
});

describe("Submodule ohne Seal-Datei", () => {
  const TWO =
    GITMODULES +
    '[submodule "docs/theme"]\n\tpath = docs/theme\n\turl = https://example.invalid/acme/theme.git\n';

  it("nennt leere Submodule, die das Seal nicht schon geladen hat", () => {
    const checkout = tempDir();
    write(checkout, ".gitmodules", TWO);
    fs.mkdirSync(path.join(checkout, "src/_common"), { recursive: true });
    expect(unsealedEmptySubmodules(checkout, [])).toEqual(["src/_common", "docs/theme"]);
    expect(unsealedEmptySubmodules(checkout, ["src/_common"])).toEqual(["docs/theme"]);
    write(checkout, "docs/theme/index.css", "");
    expect(unsealedEmptySubmodules(checkout, [])).toEqual(["src/_common"]);
    expect(unsealedEmptySubmodules(tempDir(), [])).toEqual([]);
  });

  it("überspringt ein nicht ladbares Submodul und räumt dessen Verzeichnis leer", () => {
    const repo = tempDir();
    const loaded = materializeUnsealedSubmodules("/nirgends", repo, ["a", "b"], (submodule) => {
      write(repo, `${submodule}/teil.txt`, "x");
      if (submodule === "a") throw new Error("nicht erreichbar");
    });
    expect(loaded).toEqual(["b"]);
    expect(fs.readdirSync(path.join(repo, "a"))).toEqual([]);
    expect(fs.existsSync(path.join(repo, "b/teil.txt"))).toBe(true);
  });
});

describe("Browser der Runner-Konfiguration", () => {
  it("liest die genannten Playwright-Browser und überliest Kommentare", () => {
    const config = [
      "export default defineConfig({ test: { browser: {",
      "  provider: playwright(), // { browser: 'firefox' }",
      "  /* instances: [{ browser: 'webkit' }] */",
      "  instances: [{ browser: 'chromium' }, { browser: \"webkit\" }],",
      "  api: 'http://localhost:1',",
      "} } });",
    ].join("\n");
    expect(playwrightBrowserNames([config])).toEqual(["chromium", "webkit"]);
    expect(playwrightBrowserNames(["test: { browser: { enabled: true } }"])).toEqual(["chromium"]);
    expect(playwrightBrowserNames([])).toEqual(["chromium"]);
  });
});
