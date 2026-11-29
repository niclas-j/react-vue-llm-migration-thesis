import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { readJsonFile } from "../../experiment-core/src/fs.js";
import {
  FRAMEWORK_ELIGIBILITY_POLICY,
  FRAMEWORK_ELIGIBILITY_POLICY_K1B,
  FRAMEWORK_ELIGIBILITY_POLICY_K1C,
  type FrameworkEligibilityArtifact,
  verifyFrameworkEligibility,
  writeFrameworkQualification,
  writeFrameworkQualificationIndex,
} from "./framework-eligibility.js";
import { repoRuntimeEnv } from "./pm.js";
import type { DiscoveryOutput } from "./types.js";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "framework-eligibility-test-"));
  const repoRoot = path.join(root, "owner__repo");
  const outputRoot = path.join(root, "out", "owner__repo");
  fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "tests"), { recursive: true });
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "package.json"),
    JSON.stringify({
      dependencies: { react: "18.3.1" },
      devDependencies: { vitest: "2.1.8" },
    }),
  );
  fs.writeFileSync(
    path.join(repoRoot, "src", "Widget.tsx"),
    "export function Widget() { return <button>ok</button>; }\n",
  );
  fs.writeFileSync(
    path.join(repoRoot, "tests", "Widget.test.tsx"),
    "import { Widget } from '../src/Widget'; test('Widget', () => expect(Widget).toBeTruthy());\n",
  );
  const discovery: DiscoveryOutput = {
    meta: {
      repo: "owner/repo",
      framework: "react",
      direction: "react->vue",
      accessDate: "2026-07-30",
      extractorVersion: "test",
      repoCommit: "abc123",
      packageRoot: ".",
      note: "fixture",
      counts: {},
    },
    symbols: [
      {
        id: "S2:src/Widget.tsx#Widget",
        stufe: "S2",
        symbolName: "Widget",
        entryFile: "src/Widget.tsx",
        markers: ["props-events"],
        locEntry: 12,
        locBundle: 12,
        closureFiles: ["src/Widget.tsx"],
        closureDepth: 0,
        cyclomaticApprox: 1,
        tokensBundle: 20,
        tokensBundleTests: 40,
        tests: {
          files: ["tests/Widget.test.tsx"],
          supportFiles: [],
          numTests: 1,
          numAssertions: 1,
          portierungsdistanz: "dom-zentriert",
          mocksOnClosure: [],
          tokensTests: 20,
          coverageEntryPct: 80,
          coverageEntryBranchesPct: 62.5,
        },
        flags: {
          frameworkCoupledDeps: [],
          thirdPartyDeps: [],
          unresolvedImports: [],
        },
        gates: {
          minLocEntry: true,
          tokenBudget: true,
          hasDirectTest: true,
          coverageVerified: true,
          eigenstaendig: true,
        },
      },
    ],
  };
  const discoveryPath = path.join(outputRoot, "symbols-verified.json");
  const summaryPath = path.join(outputRoot, "summary.json");
  fs.writeFileSync(discoveryPath, JSON.stringify(discovery));
  fs.writeFileSync(
    summaryPath,
    JSON.stringify({
      deepCheckVersion: "0.1.0",
      repoCommit: "abc123",
      testsuite: {
        command: "npm test",
        exitCode: 0,
        gruen: true,
        passed: 1,
        failed: 0,
        total: 1,
        durationSec: 1,
      },
    }),
  );
  return { root, repoRoot, outputRoot, discoveryPath, summaryPath };
}

test("schreibt source-qualified Eligibility und erkennt spätere Quelldrift", () => {
  const f = fixture();
  try {
    const qualification = writeFrameworkQualification({
      runId: "runde3-test",
      repoRoot: f.repoRoot,
      repoOutputDir: f.outputRoot,
      cacheKey: "repos/owner__repo",
      discoveryPath: f.discoveryPath,
      summaryPath: f.summaryPath,
      qualificationGitSha: "deadbeef",
      qualificationGitDirty: false,
    });
    assert.equal(qualification.counts.eligible, 1);
    const artifactPath = path.join(f.outputRoot, qualification.symbols[0].artifact);
    const artifact = readJsonFile<FrameworkEligibilityArtifact>(artifactPath);
    assert.equal(artifact.status, "eligible");
    assert.equal(artifact.evidence.coverageEntryPct, 80);
    assert.equal(artifact.evidence.coverageEntryBranchesPct, 62.5);
    assert.equal(artifact.evidence.coverageStatus, "measured");
    verifyFrameworkEligibility({
      artifact,
      repoRoot: f.repoRoot,
      discoveryPath: f.discoveryPath,
      summaryPath: f.summaryPath,
    });

    fs.appendFileSync(path.join(f.repoRoot, "src", "Widget.tsx"), "// drift\n");
    assert.throws(
      () =>
        verifyFrameworkEligibility({
          artifact,
          repoRoot: f.repoRoot,
          discoveryPath: f.discoveryPath,
          summaryPath: f.summaryPath,
        }),
      /Quelldatei weicht ab/,
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("rote Quellsuite bleibt fachlich ausgeschlossen und wird nicht eligible", () => {
  const f = fixture();
  try {
    // Ohne eigenen gruenen Symbol-Testlauf (K1-C) bleibt allein die rote Repo-Suite massgeblich.
    const discovery = readJsonFile<DiscoveryOutput>(f.discoveryPath);
    discovery.symbols[0].gates.coverageVerified = null;
    fs.writeFileSync(f.discoveryPath, JSON.stringify(discovery));
    fs.writeFileSync(
      f.summaryPath,
      JSON.stringify({
        deepCheckVersion: "0.1.0",
        repoCommit: "abc123",
        testsuite: { command: "npm test", exitCode: 1, gruen: false },
      }),
    );
    const qualification = writeFrameworkQualification({
      runId: "runde3-test",
      repoRoot: f.repoRoot,
      repoOutputDir: f.outputRoot,
      cacheKey: "repos/owner__repo",
      discoveryPath: f.discoveryPath,
      summaryPath: f.summaryPath,
      qualificationGitSha: "deadbeef",
      qualificationGitDirty: false,
    });
    assert.equal(qualification.counts.eligible, 0);
    assert.equal(qualification.counts.excluded, 1);
    const artifact = readJsonFile<FrameworkEligibilityArtifact>(
      path.join(f.outputRoot, qualification.symbols[0].artifact),
    );
    assert.deepEqual(artifact.eligibility.reasons, ["source-tests-red"]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("alte Paketmanager laufen isoliert mit Node 18, moderne Engine-Pins nicht", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "framework-node-runtime-test-"));
  try {
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ packageManager: "pnpm@6.32.12" }),
    );
    assert.match(
      repoRuntimeEnv(root).PATH ?? "",
      /^\/home\/ubuntu\/\.nvm\/versions\/node\/v18\.20\.8\/bin:/,
    );

    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        packageManager: "pnpm@9.15.0",
        engines: { node: ">=20" },
      }),
    );
    assert.doesNotMatch(
      repoRuntimeEnv(root).PATH ?? "",
      /^\/home\/ubuntu\/\.nvm\/versions\/node\/v18\.20\.8\/bin:/,
    );
    assert.equal(repoRuntimeEnv(root).NPM_CONFIG_USERCONFIG, "/dev/null");
    assert.equal(repoRuntimeEnv(root).NPM_CONFIG_LEGACY_PEER_DEPS, "true");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Qualification-Index überlebt leere Summary und markiert das Repo als offen", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "framework-index-malformed-test-"));
  try {
    const repoDir = path.join(root, "owner__broken");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "summary.json"), "");
    const shortlist = path.join(root, "shortlist.json");
    fs.writeFileSync(shortlist, "[]");
    writeFrameworkQualificationIndex({
      runId: "runde3-test",
      qualificationRoot: root,
      shortlistPath: shortlist,
      cacheRoot: path.join(root, "cache"),
    });
    const index = readJsonFile<{
      counts: { openRepositories: number };
      openRepositories: Array<{ repo: string; status: string }>;
    }>(path.join(root, "qualification-index.json"));
    assert.equal(index.counts.openRepositories, 1);
    assert.deepEqual(index.openRepositories[0], {
      repo: "owner/broken",
      status: "malformed-summary",
      error: "summary.json ungültig: Unexpected end of JSON input",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Qualification-Index bindet Monorepo-Pakete an ihr Artefaktverzeichnis", () => {
  const f = fixture();
  try {
    writeFrameworkQualification({
      runId: "runde3-test",
      repoRoot: f.repoRoot,
      repoOutputDir: f.outputRoot,
      cacheKey: "repos/owner__repo",
      discoveryPath: f.discoveryPath,
      summaryPath: f.summaryPath,
      qualificationGitSha: "deadbeef",
      qualificationGitDirty: false,
    });
    const qualificationPath = path.join(f.outputRoot, "qualification.json");
    const qualification = readJsonFile<Record<string, unknown>>(qualificationPath);
    fs.writeFileSync(
      qualificationPath,
      JSON.stringify({ ...qualification, repo: "workspace-package" }),
    );
    const shortlist = path.join(f.root, "shortlist.json");
    fs.writeFileSync(shortlist, "[]");
    const qualificationRoot = path.join(f.root, "out");
    writeFrameworkQualificationIndex({
      runId: "runde3-test",
      qualificationRoot,
      shortlistPath: shortlist,
      cacheRoot: path.join(f.root, "cache"),
    });
    const index = readJsonFile<{
      repositories: Array<{ repo: string; qualification: string }>;
    }>(path.join(qualificationRoot, "qualification-index.json"));
    assert.equal(index.repositories.length, 1);
    assert.equal(index.repositories[0].repo, "workspace-package");
    assert.equal(index.repositories[0].qualification, "owner__repo/qualification.json");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

function k1bFixture(options: {
  testdateien?: string[];
  closureFiles?: string[];
  suite?: Record<string, unknown>;
  ausnahme?: Record<string, unknown> | null;
  coverageVerified?: boolean | null;
}) {
  const f = fixture();
  const discovery = readJsonFile<DiscoveryOutput>(f.discoveryPath);
  const symbol = discovery.symbols[0];
  if (options.testdateien) symbol.tests.files = options.testdateien;
  if (options.closureFiles) symbol.closureFiles = options.closureFiles;
  // Default nicht-true, damit die K1-B-Faelle unabhaengig von K1-C bleiben.
  symbol.gates.coverageVerified = options.coverageVerified ?? null;
  for (const datei of [...symbol.tests.files, ...symbol.closureFiles]) {
    const absolut = path.join(f.repoRoot, datei);
    fs.mkdirSync(path.dirname(absolut), { recursive: true });
    if (!fs.existsSync(absolut)) fs.writeFileSync(absolut, "// fixture\n");
  }
  fs.writeFileSync(f.discoveryPath, JSON.stringify(discovery));
  fs.writeFileSync(
    f.summaryPath,
    JSON.stringify({
      deepCheckVersion: "0.1.0",
      repoCommit: "abc123",
      testsuite: options.suite ?? {
        command: "npm test",
        exitCode: 1,
        gruen: false,
        passed: 9,
        failed: 1,
        total: 10,
        durationSec: 1,
      },
    }),
  );
  const ausnahmenPfad = path.join(f.root, "k1b-ausnahmen.json");
  if (options.ausnahme !== null) {
    fs.writeFileSync(
      ausnahmenPfad,
      JSON.stringify({
        schemaVersion: "k1b-rote-teilsuiten-v1",
        ausnahmen: [
          {
            repo: "owner__repo",
            repoCommit: "abc123",
            roteTestdateien: ["tests/Kaputt.test.tsx"],
            defekteModule: ["src/kaputt.ts"],
            begruendung: "Fixture",
            ...options.ausnahme,
          },
        ],
      }),
    );
  }
  return { ...f, ausnahmenPfad };
}

function laufeK1b(f: ReturnType<typeof k1bFixture>): FrameworkEligibilityArtifact {
  const qualification = writeFrameworkQualification({
    runId: "runde3-test",
    repoRoot: f.repoRoot,
    repoOutputDir: f.outputRoot,
    cacheKey: "repos/owner__repo",
    discoveryPath: f.discoveryPath,
    summaryPath: f.summaryPath,
    qualificationGitSha: "deadbeef",
    qualificationGitDirty: false,
    k1bAusnahmenPfad: f.ausnahmenPfad,
  });
  return readJsonFile<FrameworkEligibilityArtifact>(
    path.join(f.outputRoot, qualification.symbols[0].artifact),
  );
}

test("K1-B laesst gruene Repos unveraendert bei Policy v1 ohne k1b-Feld", () => {
  const f = k1bFixture({
    suite: {
      command: "npm test",
      exitCode: 0,
      gruen: true,
      passed: 1,
      failed: 0,
      total: 1,
      durationSec: 1,
    },
  });
  try {
    const artifact = laufeK1b(f);
    assert.equal(artifact.status, "eligible");
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY);
    assert.ok(!("k1b" in artifact.evidence));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-B greift ohne Ausnahmeeintrag nicht und laesst source-tests-red stehen", () => {
  const f = k1bFixture({ ausnahme: null });
  try {
    const artifact = laufeK1b(f);
    assert.deepEqual(artifact.eligibility.reasons, ["source-tests-red"]);
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY);
    assert.ok(!("k1b" in artifact.evidence));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-B hebt source-tests-red fuer ein disjunktes Symbol auf", () => {
  const f = k1bFixture({});
  try {
    const artifact = laufeK1b(f);
    assert.deepEqual(artifact.eligibility.reasons, []);
    assert.equal(artifact.status, "eligible");
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY_K1B);
    assert.equal(artifact.evidence.k1b?.angewendet, true);
    assert.equal(artifact.evidence.k1b?.disjunkt, true);
    assert.equal(artifact.evidence.sourceSuite.green, false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-B bleibt gesperrt, wenn das Symbol die rote Testdatei selbst nutzt", () => {
  const f = k1bFixture({ testdateien: ["tests/Kaputt.test.tsx"] });
  try {
    const artifact = laufeK1b(f);
    assert.deepEqual(artifact.eligibility.reasons, ["source-tests-red"]);
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY);
    assert.equal(artifact.evidence.k1b?.angewendet, false);
    assert.equal(artifact.evidence.k1b?.disjunkt, false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-B bleibt gesperrt, wenn ein defektes Modul in der Closure haengt", () => {
  const f = k1bFixture({ closureFiles: ["src/Widget.tsx", "src/kaputt.ts"] });
  try {
    const artifact = laufeK1b(f);
    assert.deepEqual(artifact.eligibility.reasons, ["source-tests-red"]);
    assert.equal(artifact.evidence.k1b?.disjunkt, false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-B bleibt bei abgestuerzter Quellsuite gesperrt", () => {
  const f = k1bFixture({
    suite: { command: "npm test", exitCode: 1, gruen: false, total: null },
  });
  try {
    const artifact = laufeK1b(f);
    assert.deepEqual(artifact.eligibility.reasons, ["source-tests-red"]);
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY);
    assert.ok(!("k1b" in artifact.evidence));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-B greift nicht bei abweichendem repoCommit", () => {
  const f = k1bFixture({ ausnahme: { repoCommit: "ffffff" } });
  try {
    const artifact = laufeK1b(f);
    assert.deepEqual(artifact.eligibility.reasons, ["source-tests-red"]);
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY);
    assert.ok(!("k1b" in artifact.evidence));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-C hebt source-tests-red auf, wenn der eigene Testlauf des Symbols bestanden ist", () => {
  const f = k1bFixture({ ausnahme: null, coverageVerified: true });
  try {
    const artifact = laufeK1b(f);
    assert.deepEqual(artifact.eligibility.reasons, []);
    assert.equal(artifact.status, "eligible");
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY_K1C);
    assert.equal(artifact.evidence.k1c?.angewendet, true);
    assert.deepEqual(artifact.evidence.k1c?.direkteTestdateien, ["tests/Widget.test.tsx"]);
    assert.equal(artifact.evidence.sourceSuite.green, false);
    assert.ok(!("k1b" in artifact.evidence));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-C greift nicht bei nicht ausgefuehrtem oder fehlgeschlagenem Symbol-Testlauf", () => {
  const offen = k1bFixture({ ausnahme: null, coverageVerified: null });
  try {
    const artifact = laufeK1b(offen);
    assert.deepEqual(artifact.eligibility.reasons, ["source-tests-red"]);
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY);
    assert.ok(!("k1c" in artifact.evidence));
  } finally {
    fs.rmSync(offen.root, { recursive: true, force: true });
  }

  const rot = k1bFixture({ ausnahme: null, coverageVerified: false });
  try {
    const artifact = laufeK1b(rot);
    assert.deepEqual(artifact.eligibility.reasons, ["source-tests-red", "entry-not-executed"]);
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY);
    assert.ok(!("k1c" in artifact.evidence));
  } finally {
    fs.rmSync(rot.root, { recursive: true, force: true });
  }
});

test("K1-C aendert gruene Repos nicht", () => {
  const f = k1bFixture({
    ausnahme: null,
    coverageVerified: true,
    suite: {
      command: "npm test",
      exitCode: 0,
      gruen: true,
      passed: 1,
      failed: 0,
      total: 1,
      durationSec: 1,
    },
  });
  try {
    const artifact = laufeK1b(f);
    assert.equal(artifact.status, "eligible");
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY);
    assert.ok(!("k1c" in artifact.evidence));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-B hat Vorrang vor K1-C", () => {
  const f = k1bFixture({ coverageVerified: true });
  try {
    const artifact = laufeK1b(f);
    assert.equal(artifact.input.policy, FRAMEWORK_ELIGIBILITY_POLICY_K1B);
    assert.equal(artifact.evidence.k1b?.angewendet, true);
    assert.ok(!("k1c" in artifact.evidence));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("K1-C aendert den Eligibility-Fingerprint gegenueber dem ungepruefiten Symbol", () => {
  const offen = k1bFixture({ ausnahme: null, coverageVerified: null });
  const gruen = k1bFixture({ ausnahme: null, coverageVerified: true });
  try {
    assert.notEqual(
      laufeK1b(offen).input.fingerprintSha256,
      laufeK1b(gruen).input.fingerprintSha256,
    );
  } finally {
    fs.rmSync(offen.root, { recursive: true, force: true });
    fs.rmSync(gruen.root, { recursive: true, force: true });
  }
});
