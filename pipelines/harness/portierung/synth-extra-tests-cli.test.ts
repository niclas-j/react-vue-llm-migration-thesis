import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Bytes } from "../../experiment-core/src/fs.js";
import { SYNTH_PORT_RESULT_FILE } from "./port-synth.js";
import {
  BEIPACK_FILE,
  buildBeipack,
  collisionWith,
  pruneNonSensitive,
} from "./synth-extra-tests-cli.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const PORT = 'test("erhöht", () => expect(1).toBe(1));\n';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "synth-beipack-"));
  roots.push(root);
  return { root, bundle: path.join(root, "bundle"), ports: path.join(root, "ports") };
}

function seal(bundle: string, sealId: string, scaffold: Record<string, string> = {}): string {
  const sealDir = path.join(bundle, "seals", sealId);
  write(
    sealDir,
    "freeze.json",
    JSON.stringify({
      sealId,
      testsFrozenHashes: { "src/a.test.tsx": "x", "src/helpers.tsx": "y" },
    }),
  );
  write(
    sealDir,
    "test-contract.json",
    JSON.stringify({
      schemaVersion: "test-contract-v1",
      records: [{ side: "target", artifact: "target_scaffold/src/a.test.tsx" }],
    }),
  );
  write(sealDir, "target_scaffold/src/a.test.tsx", "alt\n");
  for (const [rel, content] of Object.entries(scaffold))
    write(sealDir, `target_scaffold/${rel}`, content);
  return sealDir;
}

function port(
  ports: string,
  sealId: string,
  targetRel: string,
  overrides: Record<string, unknown> = {},
  code = PORT,
): void {
  write(path.join(ports, sealId), targetRel, code);
  write(
    path.join(ports, sealId),
    SYNTH_PORT_RESULT_FILE,
    JSON.stringify({
      sealId,
      taskId: sealId,
      status: "ported",
      targetTestRel: targetRel,
      gateVersion: "framework-port-gates-v9",
      promptVersion: "framework-port-prompt-v3.2",
      gates: { c3: { portedNumTests: 1, portedNumAssertions: 1 } },
      c2Sensitivity: [{ file: targetRel, title: "erhöht", sensitive: true }],
      hashes: { portedTestSha256: sha256Bytes(code) },
      provenance: {
        provider: "openai-compatible",
        model: "modell",
        promptSha256: { system: "s", firstPrompt: "p" },
        synthesisManifestSha256: "m",
        harnessGit: { head: "abc" },
        portedAt: "2026-10-07T00:00:00.000Z",
      },
      ...overrides,
    }),
  );
}

describe("Beipack der Zusatztests", () => {
  it("legt portierte Zusatztests unter <taskId>/<zielpfad> ab und führt sie im Verzeichnis auf", () => {
    const env = setup();
    seal(env.bundle, "repo__a__vue-to-react");
    seal(env.bundle, "repo__b__vue-to-react");
    port(env.ports, "repo__a__vue-to-react", "src/a.synth.test.tsx");
    port(env.ports, "repo__b__vue-to-react", "src/b.synth.test.tsx", { status: "c2-failed" });
    const out = path.join(env.root, "beipack");

    const beipack = buildBeipack({ portsRoot: env.ports, bundleRoot: env.bundle, outRoot: out });

    expect(
      fs.readFileSync(path.join(out, "repo__a__vue-to-react/src/a.synth.test.tsx"), "utf8"),
    ).toBe(PORT);
    expect(fs.existsSync(path.join(out, "repo__b__vue-to-react"))).toBe(false);
    expect(beipack.tasks).toEqual([
      {
        taskId: "repo__a__vue-to-react",
        sealId: "repo__a__vue-to-react",
        file: "src/a.synth.test.tsx",
        sha256: sha256Bytes(PORT),
        numTests: 1,
        numAssertions: 1,
        sensitiveTests: 1,
        tests: {
          ported: 1,
          sensitive: 1,
          removedNonSensitive: [],
          pruneError: null,
          notPortable: { count: 0, tests: [] },
        },
        provenance: {
          provider: "openai-compatible",
          model: "modell",
          promptVersion: "framework-port-prompt-v3.2",
          gateVersion: "framework-port-gates-v9",
          promptSha256: { system: "s", firstPrompt: "p" },
          synthesisManifestSha256: "m",
          harnessHead: "abc",
          portedAt: "2026-10-07T00:00:00.000Z",
        },
      },
    ]);
    expect(beipack.skipped).toEqual([{ sealId: "repo__b__vue-to-react", status: "c2-failed" }]);
    expect(JSON.parse(fs.readFileSync(path.join(out, BEIPACK_FILE), "utf8")).tasks).toHaveLength(1);
  });

  it("führt als nicht portierbar gemeldete Tests je Task und überspringt nothing-portable", () => {
    const env = setup();
    seal(env.bundle, "repo__a__vue-to-react");
    seal(env.bundle, "repo__b__vue-to-react");
    const notPortable = [{ title: "rendert neu", reason: "rerender-nicht-reaktiv" }];
    port(env.ports, "repo__a__vue-to-react", "src/a.synth.test.tsx", {
      notPortable,
      notPortableShareHigh: false,
    });
    port(env.ports, "repo__b__vue-to-react", "src/b.synth.test.tsx", {
      status: "nothing-portable",
      notPortable,
      notPortableShareHigh: true,
    });
    const out = path.join(env.root, "beipack");

    const beipack = buildBeipack({ portsRoot: env.ports, bundleRoot: env.bundle, outRoot: out });

    expect(beipack.tasks).toHaveLength(1);
    expect(beipack.tasks[0].tests.notPortable).toEqual({ count: 1, tests: notPortable });
    expect(beipack.skipped).toEqual([
      { sealId: "repo__b__vue-to-react", status: "nothing-portable" },
    ]);
  });

  it("lehnt Kollisionen mit Gerüstdateien, Zieltests und deren .ts/.tsx-Zwilling ab", () => {
    const env = setup();
    const sealDir = seal(env.bundle, "repo__a__vue-to-react", {
      "src/vorhanden.synth.test.tsx": "alt\n",
    });
    expect(collisionWith(sealDir, "src/a.test.tsx")).toMatch(/Zieltest des Seals/);
    expect(collisionWith(sealDir, "src/a.test.ts")).toMatch(
      /Zieltest des Seals: src\/a\.test\.tsx/,
    );
    expect(collisionWith(sealDir, "src/vorhanden.synth.test.ts")).toMatch(/target_scaffold/);
    expect(collisionWith(sealDir, "src/a.synth.test.tsx")).toBeNull();

    port(env.ports, "repo__a__vue-to-react", "src/vorhanden.synth.test.tsx");
    const out = path.join(env.root, "beipack");
    const beipack = buildBeipack({ portsRoot: env.ports, bundleRoot: env.bundle, outRoot: out });

    expect(beipack.tasks).toEqual([]);
    expect(beipack.rejected).toEqual([
      {
        sealId: "repo__a__vue-to-react",
        reason: "Kollision mit Datei im target_scaffold: src/vorhanden.synth.test.tsx",
      },
    ]);
    expect(fs.existsSync(path.join(out, "repo__a__vue-to-react"))).toBe(false);
  });

  it("nimmt nur Testdateien mit unverändertem Hash auf", () => {
    const env = setup();
    seal(env.bundle, "repo__a__vue-to-react");
    seal(env.bundle, "repo__b__vue-to-react");
    port(env.ports, "repo__a__vue-to-react", "src/helper.tsx");
    port(env.ports, "repo__b__vue-to-react", "src/b.synth.test.tsx", {
      hashes: { portedTestSha256: "0".repeat(64) },
    });

    const beipack = buildBeipack({
      portsRoot: env.ports,
      bundleRoot: env.bundle,
      outRoot: path.join(env.root, "beipack"),
    });

    expect(beipack.tasks).toEqual([]);
    expect(beipack.rejected.map((entry) => entry.reason)).toEqual([
      "kein Testpfad: src/helper.tsx",
      "portierte Testdatei weicht vom Ergebnis-Hash ab: src/b.synth.test.tsx",
    ]);
  });

  it("überschreibt einen vorhandenen Beipack nur mit --force", () => {
    const env = setup();
    seal(env.bundle, "repo__a__vue-to-react");
    port(env.ports, "repo__a__vue-to-react", "src/a.synth.test.tsx");
    const out = path.join(env.root, "beipack");
    write(out, "alt/datei.txt", "alt");
    const options = { portsRoot: env.ports, bundleRoot: env.bundle, outRoot: out };

    expect(() => buildBeipack(options)).toThrow(/nicht leer/);
    buildBeipack({ ...options, force: true });
    expect(fs.existsSync(path.join(out, "alt"))).toBe(false);
    expect(fs.existsSync(path.join(out, "repo__a__vue-to-react/src/a.synth.test.tsx"))).toBe(true);
  });

  const MIXED = [
    'describe("suite", () => {',
    '  it("erhöht", () => {',
    "    expect(1).toBe(1);",
    "  });",
    "",
    '  it("exportiert", () => {',
    "    expect(typeof x).toBe('function');",
    "    expect(2).toBe(2);",
    "  });",
    "});",
    "",
  ].join("\n");
  const mixedSensitivity = [
    { file: "src/a.synth.test.tsx", title: "erhöht", sensitive: true },
    { file: "src/a.synth.test.tsx", title: "exportiert", sensitive: false },
  ];
  const mixedGates = { c3: { portedNumTests: 2, portedNumAssertions: 3 } };
  const mixedPort = (env: ReturnType<typeof setup>, code = MIXED): string => {
    seal(env.bundle, "repo__a__vue-to-react");
    port(
      env.ports,
      "repo__a__vue-to-react",
      "src/a.synth.test.tsx",
      { c2Sensitivity: mixedSensitivity, gates: mixedGates },
      code,
    );
    return path.join(env.root, "beipack");
  };
  const beipackFile = (out: string): string =>
    fs.readFileSync(path.join(out, "repo__a__vue-to-react/src/a.synth.test.tsx"), "utf8");

  it("entfernt nicht sensitive Tests aus der Beipack-Datei", () => {
    const env = setup();
    const out = mixedPort(env);

    const beipack = buildBeipack({ portsRoot: env.ports, bundleRoot: env.bundle, outRoot: out });

    const written = beipackFile(out);
    expect(written).toContain('it("erhöht"');
    expect(written).not.toContain("exportiert");
    expect(beipack.tasks[0]).toMatchObject({
      sha256: sha256Bytes(written),
      numTests: 1,
      numAssertions: 1,
      sensitiveTests: 1,
      tests: { ported: 2, sensitive: 1, removedNonSensitive: ["exportiert"], pruneError: null },
    });
  });

  it("behält nicht sensitive Tests mit --keep-non-sensitive", () => {
    const env = setup();
    const out = mixedPort(env);

    const beipack = buildBeipack({
      portsRoot: env.ports,
      bundleRoot: env.bundle,
      outRoot: out,
      keepNonSensitive: true,
    });

    expect(beipackFile(out)).toBe(MIXED);
    expect(beipack.tasks[0]).toMatchObject({
      sha256: sha256Bytes(MIXED),
      numTests: 2,
      tests: { ported: 2, sensitive: 1, removedNonSensitive: [], pruneError: null },
    });
  });

  it("übernimmt die Datei unverändert, wenn das Entfernen nicht eindeutig ist", () => {
    const env = setup();
    const doppelt = MIXED.replace('it("erhöht"', 'it("exportiert"');
    const out = mixedPort(env, doppelt);

    const beipack = buildBeipack({ portsRoot: env.ports, bundleRoot: env.bundle, outRoot: out });

    expect(beipackFile(out)).toBe(doppelt);
    expect(beipack.tasks[0].tests).toEqual({
      ported: 2,
      sensitive: 1,
      removedNonSensitive: [],
      pruneError: "mehrdeutige Titel: exportiert",
      notPortable: { count: 0, tests: [] },
    });
    expect(beipack.tasks[0].sha256).toBe(sha256Bytes(doppelt));
  });

  it("meldet nicht auffindbare Titel, statt halb zu entfernen", () => {
    expect(
      pruneNonSensitive(MIXED, "a.test.tsx", [{ title: "unbekannt", sensitive: false }]),
    ).toEqual({ code: MIXED, removed: [], error: "Titel nicht gefunden: unbekannt" });
    expect(pruneNonSensitive(MIXED, "a.test.tsx", [{ title: "erhöht", sensitive: true }])).toEqual({
      code: MIXED,
      removed: [],
      error: null,
    });
  });

  it("nimmt einen Task ohne sensitiven Test nicht auf", () => {
    const env = setup();
    seal(env.bundle, "repo__a__vue-to-react");
    port(env.ports, "repo__a__vue-to-react", "src/a.synth.test.tsx", {
      c2Sensitivity: [{ file: "src/a.synth.test.tsx", title: "erhöht", sensitive: false }],
    });
    const out = path.join(env.root, "beipack");

    const beipack = buildBeipack({ portsRoot: env.ports, bundleRoot: env.bundle, outRoot: out });

    expect(beipack.tasks).toEqual([]);
    expect(beipack.rejected).toEqual([
      { sealId: "repo__a__vue-to-react", reason: "kein sensitiver Test" },
    ]);
    expect(fs.existsSync(path.join(out, "repo__a__vue-to-react"))).toBe(false);
  });
});
