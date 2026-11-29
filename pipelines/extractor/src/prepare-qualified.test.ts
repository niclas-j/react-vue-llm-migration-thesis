import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  cleanupBundleWorkspace,
  frameworkPortTuningArgs,
  naechsteStartbare,
  parseTaskKeyList,
  taskKey,
  rangReihenfolge,
  readPrepareState,
  rundenweiseReihenfolge,
  type PrepareState,
} from "./prepare-qualified.js";

test("reicht maxout und Budgetgrenzen an den Portierlauf weiter", () => {
  assert.deepEqual(frameworkPortTuningArgs(["--maxout=65536", "--capN=10", "--capM=3"]), [
    "--maxout=65536",
    "--capN=10",
    "--capM=3",
  ]);
});

test("reicht Helfer-Cache, Provider-Routing und Attempt-Grenzen unverändert weiter", () => {
  assert.deepEqual(
    frameworkPortTuningArgs([
      "--maxout=32768",
      '--provider-routing={"sort":"price"}',
      "--llm-max-attempts=6",
    ]),
    ["--maxout=32768", '--provider-routing={"sort":"price"}', "--llm-max-attempts=6"],
  );
});

test("übernimmt beim Übergang von Materialisierung zu Execute den Seal-Root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prepare-state-"));
  const statePath = path.join(root, "prepare-state.json");
  const qualificationRoot = path.join(root, "qualification");
  const cacheRoot = path.join(root, "cache");
  const state: PrepareState = {
    schemaVersion: "framework-prepare-state-v1",
    runId: "run-1",
    qualificationRoot,
    cacheRoot,
    sealedRoot: null,
    capPerRepository: null,
    updatedAt: "2026-08-02T00:00:00.000Z",
    entries: [],
  };
  fs.writeFileSync(statePath, JSON.stringify(state));

  const resumed = readPrepareState(statePath, {
    schemaVersion: "framework-prepare-state-v1",
    runId: "run-1",
    qualificationRoot,
    cacheRoot,
    sealedRoot: path.join(root, "sealed"),
    capPerRepository: null,
  });

  assert.equal(resumed.sealedRoot, path.join(root, "sealed"));
});

test("verweigert einen abweichenden bereits gebundenen Seal-Root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prepare-state-"));
  const statePath = path.join(root, "prepare-state.json");
  const qualificationRoot = path.join(root, "qualification");
  const cacheRoot = path.join(root, "cache");
  const state: PrepareState = {
    schemaVersion: "framework-prepare-state-v1",
    runId: "run-1",
    qualificationRoot,
    cacheRoot,
    sealedRoot: path.join(root, "sealed-a"),
    capPerRepository: null,
    updatedAt: "2026-08-02T00:00:00.000Z",
    entries: [],
  };
  fs.writeFileSync(statePath, JSON.stringify(state));

  assert.throws(
    () =>
      readPrepareState(statePath, {
        schemaVersion: "framework-prepare-state-v1",
        runId: "run-1",
        qualificationRoot,
        cacheRoot,
        sealedRoot: path.join(root, "sealed-b"),
        capPerRepository: null,
      }),
    /anderen Konfiguration/,
  );
});

test("verweigert ein abweichendes bereits gebundenes Cap je Repository", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prepare-state-"));
  const statePath = path.join(root, "prepare-state.json");
  const qualificationRoot = path.join(root, "qualification");
  const cacheRoot = path.join(root, "cache");
  const state: PrepareState = {
    schemaVersion: "framework-prepare-state-v1",
    runId: "run-1",
    qualificationRoot,
    cacheRoot,
    sealedRoot: null,
    capPerRepository: 2,
    updatedAt: "2026-08-02T00:00:00.000Z",
    entries: [],
  };
  fs.writeFileSync(statePath, JSON.stringify(state));

  assert.throws(
    () =>
      readPrepareState(statePath, {
        schemaVersion: "framework-prepare-state-v1",
        runId: "run-1",
        qualificationRoot,
        cacheRoot,
        sealedRoot: null,
        capPerRepository: 3,
      }),
    /anderen Konfiguration/,
  );
});

const aufgaben = [
  { key: "a1", repo: "org/a" },
  { key: "a2", repo: "org/a" },
  { key: "a3", repo: "org/a" },
  { key: "b1", repo: "org/b" },
  { key: "b2", repo: "org/b" },
  { key: "c1", repo: "org/c" },
];
const raenge: Record<string, string> = {
  a1: "10",
  a2: "20",
  a3: "60",
  b1: "30",
  b2: "40",
  c1: "50",
};
const rang = (task: { key: string }): string => raenge[task.key]!;

test("ordnet rundenweise: jedes Repository einmal, bevor die zweite Runde beginnt", () => {
  assert.deepEqual(
    rundenweiseReihenfolge(aufgaben, rang).map((task) => task.key),
    ["a1", "b1", "c1", "a2", "b2", "a3"],
  );
});

test("ohne Cap bleibt die globale Rangreihenfolge unverändert", () => {
  assert.deepEqual(
    rangReihenfolge(aufgaben, rang).map((task) => task.key),
    ["a1", "a2", "b1", "b2", "c1", "a3"],
  );
  const einesProRepo = aufgaben.filter((task) => ["a1", "b1", "c1"].includes(task.key));
  assert.deepEqual(rundenweiseReihenfolge(einesProRepo, rang), rangReihenfolge(einesProRepo, rang));
});

test("überspringt ausgeschöpfte Repositories und lässt nach Fehlschlägen nachrücken", () => {
  const reihenfolge = rundenweiseReihenfolge(aufgaben, rang);
  const vergeben = new Set<string>();
  const belegtProRepository = new Map<string, number>();
  const starten = (erwartet: string | undefined) => {
    const task = naechsteStartbare(reihenfolge, { vergeben, belegtProRepository }, 1);
    assert.equal(task?.key, erwartet);
    if (!task) return;
    vergeben.add(task.key);
    belegtProRepository.set(task.repo, (belegtProRepository.get(task.repo) ?? 0) + 1);
  };

  starten("a1");
  starten("b1");
  starten("c1");
  // Alle Repositories sind mit je einem laufenden Symbol ausgeschöpft.
  assert.equal(naechsteStartbare(reihenfolge, { vergeben, belegtProRepository }, 1), undefined);

  belegtProRepository.set("org/a", 0);
  starten("a2");

  belegtProRepository.set("org/b", 0);
  starten("b2");
});

test("ohne Cap wählt der Dispatch die nächste Aufgabe der Liste", () => {
  const vergeben = new Set(["a1"]);
  assert.equal(
    naechsteStartbare(aufgaben, { vergeben, belegtProRepository: new Map() }, undefined)?.key,
    "a2",
  );
});

test("Cap-Ausnahmen starten trotz ausgeschöpftem Repository, andere Aufgaben nicht", () => {
  const reihenfolge = rundenweiseReihenfolge(aufgaben, rang);
  const belegtProRepository = new Map([
    ["org/a", 2],
    ["org/b", 2],
    ["org/c", 2],
  ]);
  const vergeben = new Set<string>();
  assert.equal(naechsteStartbare(reihenfolge, { vergeben, belegtProRepository }, 2), undefined);
  const capAusgenommen = new Set(["a3"]);
  assert.equal(
    naechsteStartbare(reihenfolge, { vergeben, belegtProRepository, capAusgenommen }, 2)?.key,
    "a3",
  );
  vergeben.add("a3");
  assert.equal(
    naechsteStartbare(reihenfolge, { vergeben, belegtProRepository, capAusgenommen }, 2),
    undefined,
  );
});

test("Aufgabenliste akzeptiert Task-Keys und repo<TAB>symbolId", () => {
  const keys = parseTaskKeyList(
    ["# Kommentar", "", "org__a--S1_x--0123456789ab", "org/b\tS2:src/B.tsx#B", ""].join("\n"),
  );
  assert.deepEqual([...keys], ["org__a--S1_x--0123456789ab", taskKey("org/b", "S2:src/B.tsx#B")]);
});

test("Aufräumen entfernt nur das Arbeits-Scaffold eines Bündels", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prepare-cleanup-"));
  try {
    fs.mkdirSync(path.join(dir, "target_scaffold", "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "target_scaffold", "src", "x.ts"), "");
    fs.writeFileSync(path.join(dir, "port-result.json"), "{}");
    fs.mkdirSync(path.join(dir, "closure"));
    cleanupBundleWorkspace(dir);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["closure", "port-result.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
