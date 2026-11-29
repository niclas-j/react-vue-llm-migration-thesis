import assert from "node:assert/strict";
import { test } from "vitest";
import { frameworkSpec } from "./framework-spec.js";
import {
  buildCandidate,
  comparePackagePairs,
  dependencyState,
  detectTransitions,
  implementationFilesBelow,
  isTrackedManifest,
  packageRootKind,
  pairRejection,
  rangeMajor,
  settledAfter,
  type FirstParentCommit,
  type PackageEvent,
  type PackagePair,
} from "./package-history.js";
import { declaredMajor } from "./version-range.js";

const VUE = frameworkSpec("vue");
const REACT = frameworkSpec("react");

function pkg(vue: string | null, extra: Record<string, unknown> = {}): any {
  return {
    scripts: { build: "vite build", test: "vitest run" },
    ...(vue === null ? {} : { dependencies: { vue } }),
    devDependencies: { vitest: "^1.0.0", typescript: "^5.0.0" },
    ...extra,
  };
}

function events(entries: [number, any | null][]): PackageEvent[] {
  return entries.map(([position, value]) => ({
    position,
    pkg: value,
    state: dependencyState(value, "vue"),
  }));
}

test("rangeMajor liefert den Major der kleinsten zulässigen Version", () => {
  assert.equal(rangeMajor("^2.6.x", "vue"), 2);
  assert.equal(rangeMajor("~2", "vue"), 2);
  assert.equal(rangeMajor("2.x", "vue"), 2);
  assert.equal(rangeMajor(">=2", "vue"), 2);
  assert.equal(rangeMajor(">= 2.6.14 < 4", "vue"), 2);
  assert.equal(rangeMajor("^3.2.47", "vue"), 3);
  assert.equal(rangeMajor("3.0.0-rc.5", "vue"), 3);
  assert.equal(rangeMajor("^2.6.0 || ^3.0.0", "vue"), 2);
  assert.equal(rangeMajor("2.0.0 - 3.1.0", "vue"), 2);
  assert.equal(rangeMajor(">2", "vue"), 3);
  assert.equal(rangeMajor(">2.5", "vue"), 2);
  assert.equal(rangeMajor("v2.7.14", "vue"), 2);
  assert.equal(rangeMajor("npm:vue@^2.7.16", "vue"), 2);
});

test("rangeMajor lässt nicht auflösbare Quellen unbestimmt", () => {
  for (const range of [
    "latest",
    "next",
    "*",
    "x",
    "",
    "<3",
    "workspace:*",
    "workspace:^3.0.0",
    "npm:@vue/compat@^3.1.0",
    "github:vuejs/vue",
    "file:../vue",
    "https://example.com/vue.tgz",
  ]) {
    assert.equal(rangeMajor(range, "vue"), null, range);
  }
  assert.equal(rangeMajor(null, "vue"), null);
});

test("dependencyState unterscheidet fehlendes Manifest, fehlende und unbestimmte Abhängigkeit", () => {
  assert.deepEqual(dependencyState(null, "vue"), { kind: "absent" });
  assert.deepEqual(dependencyState({ dependencies: {} }, "vue"), { kind: "missing" });
  assert.deepEqual(dependencyState(pkg("latest"), "vue"), { kind: "unknown", range: "latest" });
  assert.deepEqual(dependencyState({ peerDependencies: { vue: "^2.6.0" } }, "vue"), {
    kind: "major",
    major: 2,
    range: "^2.6.0",
  });
});

test("einfacher Übergang: before ist der First-Parent-Vorgänger des ersten Major-3-Commits", () => {
  const result = detectTransitions(
    events([
      [0, pkg("^2.6.0")],
      [4, pkg("^2.7.0")],
      [9, pkg("^3.2.0")],
      [12, pkg("^3.3.0")],
    ]),
    2,
    3,
  );
  assert.ok(result.ok);
  assert.equal(result.final.beforePosition, 8);
  assert.equal(result.final.afterPosition, 9);
  assert.deepEqual(result.final.intermediate, []);
  assert.equal(result.transitions.length, 1);
});

test("Zwischenzustände verschieben before auf den letzten Major-2-Commit", () => {
  const result = detectTransitions(
    events([
      [0, pkg("^2.6.0")],
      [5, pkg("next")],
      [7, pkg("^3.0.0")],
    ]),
    2,
    3,
  );
  assert.ok(result.ok);
  assert.equal(result.final.beforePosition, 4);
  assert.equal(result.final.afterPosition, 7);
  assert.deepEqual(result.final.intermediate, ["?(next)"]);
});

test("Hin und Her: der letzte stabile Übergang ist primär, frühere bleiben erfasst", () => {
  const result = detectTransitions(
    events([
      [0, pkg("^2.6.0")],
      [3, pkg("^3.0.0-beta.1")],
      [6, pkg("^2.6.12")],
      [10, pkg("^3.2.0")],
    ]),
    2,
    3,
  );
  assert.ok(result.ok);
  assert.equal(result.transitions.length, 2);
  assert.equal(result.final.beforePosition, 9);
  assert.equal(result.final.afterPosition, 10);
});

test("Rückfall auf Major 2 nach dem letzten Übergang wird abgelehnt", () => {
  const result = detectTransitions(
    events([
      [0, pkg("^2.6.0")],
      [3, pkg("^3.0.0")],
      [6, pkg("^2.6.12")],
    ]),
    2,
    3,
  );
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.reason : "", /Rückfall/);
});

test("fehlende Abhängigkeit, nur Major 3 oder Major 3 vor Major 2 liefern kein Paar", () => {
  const none = detectTransitions(events([[0, pkg(null)]]), 2, 3);
  assert.equal(!none.ok && none.reason, "keine Framework-Abhängigkeit");
  const onlyThree = detectTransitions(events([[0, pkg("^3.0.0")]]), 2, 3);
  assert.equal(!onlyThree.ok && onlyThree.reason, "nie Major 2 deklariert");
  const onlyTwo = detectTransitions(events([[0, pkg("^2.0.0")]]), 2, 3);
  assert.equal(!onlyTwo.ok && onlyTwo.reason, "nie Major 3 deklariert");
  const reversed = detectTransitions(
    events([
      [0, pkg("^3.0.0")],
      [2, pkg("^2.0.0")],
    ]),
    2,
    3,
  );
  assert.equal(!reversed.ok && reversed.reason, "Major 3 nur vor Major 2");
});

test("gelöschtes und neu angelegtes Workspace-Manifest überbrückt den Übergang", () => {
  const result = detectTransitions(
    events([
      [1, pkg("^2.6.0")],
      [4, null],
      [8, pkg("^3.0.0")],
    ]),
    2,
    3,
  );
  assert.ok(result.ok);
  assert.equal(result.final.beforePosition, 3);
  assert.deepEqual(result.final.intermediate, ["absent"]);
});

test("settled after endet vor der nächsten Abhängigkeitsänderung oder nach 20 Commits", () => {
  const history = events([
    [0, pkg("^2.6.0")],
    [5, pkg("^3.0.0")],
    [9, pkg("^3.2.0")],
    [40, pkg("^4.0.0")],
  ]);
  const result = detectTransitions(history, 2, 3);
  assert.ok(result.ok);
  assert.deepEqual(settledAfter(history, result.final, 3, 100), {
    position: 25,
    commitsAfterDirect: 20,
    reason: "cap",
  });
  const short = events([
    [0, pkg("^2.6.0")],
    [5, pkg("^3.0.0")],
    [8, null],
  ]);
  const shortResult = detectTransitions(short, 2, 3);
  assert.ok(shortResult.ok);
  assert.deepEqual(settledAfter(short, shortResult.final, 3, 100), {
    position: 7,
    commitsAfterDirect: 2,
    reason: "next-dependency-change",
  });
  assert.equal(settledAfter(short, shortResult.final, 3, 6).reason, "branch-head");
});

test("Manifest- und Paketroot-Klassifikation", () => {
  assert.equal(isTrackedManifest("package.json"), true);
  assert.equal(isTrackedManifest("packages/ui/package.json"), true);
  assert.equal(isTrackedManifest("node_modules/vue/package.json"), false);
  assert.equal(isTrackedManifest("packages/ui/package.json.bak"), false);
  assert.equal(packageRootKind("."), "root");
  assert.equal(packageRootKind("packages/ui"), "workspace");
  assert.equal(packageRootKind("examples/basic"), "example");
  assert.equal(packageRootKind("docs"), "docs");
  assert.equal(packageRootKind("test/fixtures/app"), "fixture");
  assert.equal(
    implementationFilesBelow(VUE, "packages/ui", [
      "packages/ui/src/A.vue",
      "packages/ui/test/a.ts",
      "src/b.ts",
    ]),
    1,
  );
  assert.equal(implementationFilesBelow(REACT, ".", ["src/A.vue", "src/B.tsx"]), 1);
});

test("Paargates entsprechen dem PR-Pfad", () => {
  const files = ["src/App.vue", "package.json"];
  assert.equal(
    pairRejection(
      VUE,
      { beforePkg: pkg("^2.6.0"), afterPkg: pkg("^3.0.0"), changedImplementationFiles: 1 },
      files,
    ),
    null,
  );
  assert.match(
    pairRejection(
      VUE,
      {
        beforePkg: pkg("^2.6.0", { scripts: { test: "vitest" } }),
        afterPkg: pkg("^3.0.0"),
        changedImplementationFiles: 1,
      },
      files,
    )!,
    /Build/,
  );
  assert.match(
    pairRejection(
      VUE,
      { beforePkg: pkg("^2.6.0"), afterPkg: pkg("^3.0.0"), changedImplementationFiles: 0 },
      ["package.json"],
    )!,
    /Implementierungsdatei/,
  );
  assert.match(
    pairRejection(
      VUE,
      { beforePkg: pkg(">1.9"), afterPkg: pkg("^3.0.0"), changedImplementationFiles: 1 },
      files,
    )!,
    /Versionsbereich/,
  );
});

test("Kandidat entspricht dem Manifestschema version-candidate-v2", () => {
  const commits: FirstParentCommit[] = Array.from({ length: 12 }, (_, i) => ({
    sha: String(i).padStart(40, "a"),
    committedAt: `2021-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
    subject: `commit ${i}`,
  }));
  const history = events([
    [0, pkg("^2.6.0")],
    [7, pkg("^3.0.0")],
  ]);
  const detected = detectTransitions(history, 2, 3);
  assert.ok(detected.ok);
  const pair: PackagePair = {
    packagePath: "packages/ui/package.json",
    root: "packages/ui",
    transition: detected.final,
    transitions: detected.transitions,
    beforePkg: history[0].pkg,
    afterPkg: history[1].pkg,
    beforeRange: "^2.6.0",
    afterRange: "^3.0.0",
    beforeScripts: { test: "vitest run", build: "vite build" },
    afterScripts: { test: "vitest run", build: "vite build" },
    changedImplementationFiles: 4,
    settled: {
      ...settledAfter(history, detected.final, 3, commits.length),
      changedImplementationFiles: 5,
    },
  };
  const candidate = buildCandidate({
    spec: VUE,
    repo: {
      full_name: "owner/repo",
      url: "https://github.com/owner/repo",
      stars: 42,
      license: "MIT",
      defaultBranch: "main",
    },
    pair,
    commits,
    distance: { commits: 1, filesChanged: 7, additions: 10, deletions: 3 },
    snapshot: "2026-09-26-package-history",
    sources: ["shortlist.json"],
    discoveredAt: "2026-09-26T00:00:00.000Z",
  });
  assert.deepEqual(Object.keys(candidate).sort(), [
    "after",
    "before",
    "discoveredAt",
    "discovery",
    "distance",
    "framework",
    "full_name",
    "license",
    "packageRoot",
    "schemaVersion",
    "scripts",
    "stars",
    "typescriptHint",
    "url",
  ]);
  assert.equal(candidate.schemaVersion, "version-candidate-v2");
  assert.equal(candidate.discovery.pairDiscovery, "package_history");
  assert.equal(candidate.before.sha, commits[6].sha);
  assert.equal(candidate.after.sha, commits[7].sha);
  assert.equal(candidate.after.committedAt, commits[7].committedAt);
  assert.equal(declaredMajor(candidate.before.version), 2);
  assert.equal(declaredMajor(candidate.after.version), 3);
  assert.deepEqual(Object.keys(candidate.before).sort(), ["committedAt", "ref", "sha", "version"]);
  assert.deepEqual(Object.keys(candidate.distance).sort(), [
    "additions",
    "commits",
    "deletions",
    "filesChanged",
  ]);
  assert.deepEqual(candidate.scripts.before, { test: "vitest run", build: "vite build" });
  assert.equal(candidate.typescriptHint, true);
  assert.equal(candidate.discovery.changedImplementationFiles, 4);
  assert.equal(
    candidate.discovery.evidence?.[0].url,
    `https://github.com/owner/repo/commit/${commits[7].sha}`,
  );
  assert.equal(candidate.discovery.packageHistory?.settledAfter.sha, commits[11].sha);
  assert.equal(candidate.discovery.packageHistory?.packageRootKind, "workspace");
  assert.deepEqual(JSON.parse(JSON.stringify(candidate)), candidate);
});

test("Paarauswahl bevorzugt höheren Implementierungsertrag, dann flacheren Root", () => {
  const base = { changedImplementationFiles: 3, root: "packages/a" } as PackagePair;
  const root = { changedImplementationFiles: 3, root: "." } as PackagePair;
  const richer = { changedImplementationFiles: 9, root: "packages/b" } as PackagePair;
  assert.deepEqual(
    [base, root, richer].sort(comparePackagePairs).map((p) => p.root),
    ["packages/b", ".", "packages/a"],
  );
});
