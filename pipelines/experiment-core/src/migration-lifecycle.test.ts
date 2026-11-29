import { strict as assert } from "node:assert";
import { test } from "vitest";
import {
  MIGRATION_DATASET_REGISTRY_SCHEMA,
  MIGRATION_SYMBOL_INVENTORY_SCHEMA,
  frameworkPreparationRank,
  parseMigrationCorpus,
  parseMigrationDatasetRegistry,
  parseMigrationSymbolInventory,
  previewMigrationCorpus,
  stableJsonSha256,
  type MigrationDatasetRegistry,
  type MigrationSymbolInventory,
} from "./migration-lifecycle.js";
import type { MigrationDirectionId } from "./migration-direction.js";

function registry(): MigrationDatasetRegistry {
  return parseMigrationDatasetRegistry({
    schemaVersion: MIGRATION_DATASET_REGISTRY_SCHEMA,
    createdAt: "2026-08-01T00:00:00.000Z",
    datasets: [
      {
        datasetId: "react-framework-active-v1",
        direction: "react->vue",
        role: "active",
        eligibleForNewCorpora: true,
        artifacts: [
          {
            kind: "qualification",
            adapter: "framework-source-eligibility-v1",
            path: "deep-check-runde3-v2/qualification-index.json",
            sha256: null,
          },
          {
            kind: "seals",
            adapter: "framework-seals-v1",
            path: "sealed",
            sha256: null,
          },
        ],
        note: null,
      },
      {
        datasetId: "react-framework-demo",
        direction: "react->vue",
        role: "historical",
        eligibleForNewCorpora: false,
        artifacts: [
          {
            kind: "seals",
            adapter: "legacy-framework-seals",
            path: "sealed-maschinell",
            sha256: null,
          },
        ],
        note: "Nur historische Anzeige",
      },
    ],
  });
}

function inventory(source: MigrationDatasetRegistry): MigrationSymbolInventory {
  const make = (symbolId: string) => ({
    symbolId,
    direction: "react->vue",
    datasetId: "react-framework-active-v1",
    datasetRole: "active",
    identity: {
      repository: "org/repo",
      path: `src/${symbolId}.tsx`,
      symbol: symbolId,
      stage: "S2",
    },
    provenance: {
      adapter: "framework-source-eligibility-v1",
      artifactPath: "deep-check-runde3-v2/qualification-index.json",
      artifactSha256: null,
    },
    qualification: "eligible",
    readiness: "sealed",
    experiment: "unplanned",
    sizeGate: { status: "safe", measured: 100, limit: 200 },
    sealId: `seal-${symbolId}`,
  });
  return parseMigrationSymbolInventory({
    schemaVersion: MIGRATION_SYMBOL_INVENTORY_SCHEMA,
    createdAt: "2026-08-01T00:00:00.000Z",
    registrySha256: stableJsonSha256(source),
    symbols: [make("a"), make("b"), make("c")],
  });
}

test("Registry blockiert implizite Legacy-Freigaben und doppelte aktive Datensätze", () => {
  const valid = registry();
  assert.equal(valid.datasets.length, 2);
  const historical = structuredClone(valid);
  historical.datasets[1].eligibleForNewCorpora = true;
  assert.throws(() => parseMigrationDatasetRegistry(historical), /Historischer Datensatz/);
  const duplicate = structuredClone(valid);
  duplicate.datasets.push({ ...duplicate.datasets[0], datasetId: "second-active" });
  assert.throws(() => parseMigrationDatasetRegistry(duplicate), /Mehr als ein aktiver Datensatz/);
});

test("Inventar hält die drei Achsen getrennt und blockiert widersprüchliche Seals", () => {
  const source = registry();
  const valid = inventory(source);
  assert.equal(valid.symbols[0].experiment, "unplanned");
  const invalid = structuredClone(valid);
  invalid.symbols[0].qualification = "excluded";
  assert.throws(
    () => parseMigrationSymbolInventory(invalid),
    /sealed setzt qualification=eligible/,
  );
});

test("Inventar akzeptiert ausgeführte Symbole, die inzwischen ausgeschlossen sind", () => {
  const historisch = structuredClone(inventory(registry()));
  historisch.symbols[0].qualification = "excluded";
  historisch.symbols[0].readiness = "unprepared";
  historisch.symbols[0].sealId = null;
  historisch.symbols[0].experiment = "executed";
  assert.equal(parseMigrationSymbolInventory(historisch).symbols[0].experiment, "executed");
});

test("Korpusvorschau ist seed-deterministisch und nur aus aktiven, versiegelten Quellen", () => {
  const source = registry();
  const symbols = inventory(source);
  const options = {
    inventory: symbols,
    registry: source,
    directions: ["react->vue" as const],
    perDirection: 2,
    reservePerDirection: 1,
    seed: "pilot-1",
  };
  const first = previewMigrationCorpus(options);
  const second = previewMigrationCorpus(options);
  assert.deepEqual(first, second);
  assert.equal(first.selected.length, 2);
  assert.equal(first.reserve.length, 1);
  assert.doesNotThrow(() =>
    parseMigrationCorpus({ corpusId: "pilot-1", createdAt: "2026-08-01T00:00:00.000Z", ...first }),
  );
});

test("Framework-Freeze verwendet exakt dieselbe Reihenfolge wie Prepare", () => {
  const source = registry();
  const symbols = inventory(source);
  const seed = "prepare-und-freeze";
  const expected = [...symbols.symbols].sort((left, right) => {
    const rank = (symbol: (typeof symbols.symbols)[number]) =>
      frameworkPreparationRank(
        seed,
        "react->vue",
        symbol.identity.repository,
        `${symbol.identity.stage}:${symbol.identity.path}#${symbol.identity.symbol}`,
      );
    return rank(left).localeCompare(rank(right));
  });

  const preview = previewMigrationCorpus({
    inventory: symbols,
    registry: source,
    directions: ["react->vue"],
    perDirection: 2,
    reservePerDirection: 1,
    seed,
  });

  assert.deepEqual(
    [...preview.selected, ...preview.reserve].map((entry) => entry.symbolId),
    expected.map((symbol) => symbol.symbolId),
  );
});

test("ein Korpus kann alle vier Richtungen mit gemeinsamer Reserve einfrieren", () => {
  const directions = ["react->vue", "vue->react", "react@17->react@18", "vue@2->vue@3"] as const;
  const source = parseMigrationDatasetRegistry({
    schemaVersion: MIGRATION_DATASET_REGISTRY_SCHEMA,
    createdAt: "2026-08-01T00:00:00.000Z",
    datasets: directions.map((direction, index) => ({
      datasetId: `dataset-${index}`,
      direction,
      role: "active",
      eligibleForNewCorpora: true,
      artifacts: direction.includes("@")
        ? [
            {
              kind: "corpus",
              adapter: "version-corpus-v4",
              path: `fixtures/${index}.json`,
              sha256: null,
            },
          ]
        : [
            {
              kind: "qualification",
              adapter: "framework-source-eligibility-v1",
              path: `fixtures/${index}-qualification.json`,
              sha256: null,
            },
            {
              kind: "seals",
              adapter: "framework-seals-v1",
              path: `fixtures/${index}-seals`,
              sha256: null,
            },
          ],
      note: null,
    })),
  });
  const symbols = directions.flatMap((direction, directionIndex) =>
    [0, 1].map((index) => ({
      symbolId: `symbol-${directionIndex}-${index}`,
      direction,
      datasetId: `dataset-${directionIndex}`,
      datasetRole: "active",
      identity: {
        repository: `org/repo-${directionIndex}`,
        path: `src/${index}.ts`,
        symbol: `symbol${index}`,
        stage: "S1",
      },
      provenance: {
        adapter: direction.includes("@") ? "version-corpus-v4" : "framework-source-eligibility-v1",
        artifactPath: `fixtures/${directionIndex}.json`,
        artifactSha256: null,
      },
      qualification: "eligible",
      readiness: "sealed",
      experiment: "unplanned",
      sizeGate: { status: "safe", measured: 10, limit: 100 },
      sealId: direction.includes("@") ? null : `seal-${directionIndex}-${index}`,
    })),
  );
  const inventory = parseMigrationSymbolInventory({
    schemaVersion: MIGRATION_SYMBOL_INVENTORY_SCHEMA,
    createdAt: "2026-08-01T00:00:00.000Z",
    registrySha256: stableJsonSha256(source),
    symbols,
  });
  const preview = previewMigrationCorpus({
    inventory,
    registry: source,
    directions: [...directions],
    perDirection: 1,
    reservePerDirection: 1,
    seed: "all-four",
  });
  assert.equal(preview.selected.length, 4);
  assert.equal(preview.reserve.length, 4);
  assert.deepEqual(new Set(preview.selected.map((entry) => entry.direction)), new Set(directions));
});

test("Repository-Sampling wählt ertragreiche Repos und kappt Hauptsymbole deterministisch", () => {
  const source = registry();
  const counts = [12, 10, 8, 6, 4, 2];
  const symbols = counts.flatMap((count, repositoryIndex) =>
    Array.from({ length: count }, (_, symbolIndex) => ({
      symbolId: `repo-${repositoryIndex}-symbol-${symbolIndex}`,
      direction: "react->vue" as const,
      datasetId: "react-framework-active-v1",
      datasetRole: "active" as const,
      identity: {
        repository: `org/repo-${repositoryIndex}`,
        path: `src/${symbolIndex}.tsx`,
        symbol: `symbol-${symbolIndex}`,
        stage: "S2" as const,
      },
      provenance: {
        adapter: "framework-source-eligibility-v1" as const,
        artifactPath: "deep-check-runde3-v2/qualification-index.json",
        artifactSha256: null,
      },
      qualification: "eligible" as const,
      readiness: "sealed" as const,
      experiment: "unplanned" as const,
      sizeGate: { status: "safe" as const, measured: 100, limit: 200 },
      sealId: `seal-${repositoryIndex}-${symbolIndex}`,
    })),
  );
  const inventory = parseMigrationSymbolInventory({
    schemaVersion: MIGRATION_SYMBOL_INVENTORY_SCHEMA,
    createdAt: "2026-08-02T00:00:00.000Z",
    registrySha256: stableJsonSha256(source),
    symbols,
  });
  const preview = previewMigrationCorpus({
    inventory,
    registry: source,
    directions: ["react->vue"],
    perDirection: 15,
    reservePerDirection: 3,
    seed: "repo-sampling",
    repositorySampling: {
      repositorySelection: "highest-yield",
      repositoriesPerDirection: 5,
      maxSelectedPerRepository: 4,
    },
  });
  const byId = new Map(inventory.symbols.map((symbol) => [symbol.symbolId, symbol]));
  const selectedCounts = new Map<string, number>();
  for (const entry of preview.selected) {
    const repository = byId.get(entry.symbolId)!.identity.repository;
    selectedCounts.set(repository, (selectedCounts.get(repository) ?? 0) + 1);
  }

  assert.equal(selectedCounts.size, 5);
  assert.ok([...selectedCounts.values()].every((count) => count <= 4));
  assert.ok(!selectedCounts.has("org/repo-5"));
  assert.equal(preview.reserve.length, 3);
  assert.deepEqual(
    preview,
    previewMigrationCorpus({
      inventory,
      registry: source,
      directions: ["react->vue"],
      perDirection: 15,
      reservePerDirection: 3,
      seed: "repo-sampling",
      repositorySampling: preview.sampling,
    }),
  );
  assert.doesNotThrow(() =>
    parseMigrationCorpus({
      corpusId: "repo-sampling",
      createdAt: "2026-08-02T00:00:00.000Z",
      ...preview,
    }),
  );
});

test("Holdout-Skip überspringt ein Präfix derselben deterministischen Reihenfolge", () => {
  const source = registry();
  const symbols = inventory(source);
  const gesamt = previewMigrationCorpus({
    inventory: symbols,
    registry: source,
    directions: ["react->vue"],
    perDirection: 3,
    reservePerDirection: 0,
    seed: "holdout",
  });
  const rest = previewMigrationCorpus({
    inventory: symbols,
    registry: source,
    directions: ["react->vue"],
    perDirection: 1,
    reservePerDirection: 0,
    seed: "holdout",
    skipPerDirection: 2,
  });
  assert.deepEqual(rest.selected, gesamt.selected.slice(2));
  assert.equal(rest.skipPerDirection, 2);
  assert.ok(!("skipPerDirection" in gesamt));
});

test("Holdout-Skip ist mit Repository-Sampling unvereinbar", () => {
  const source = registry();
  const symbols = inventory(source);
  assert.throws(
    () =>
      previewMigrationCorpus({
        inventory: symbols,
        registry: source,
        directions: ["react->vue"],
        perDirection: 1,
        reservePerDirection: 0,
        seed: "holdout",
        skipPerDirection: 1,
        repositorySampling: {
          repositorySelection: "highest-yield",
          repositoriesPerDirection: 1,
          maxSelectedPerRepository: 1,
        },
      }),
    /nicht kombinierbar/,
  );
});

test("Korpusschema akzeptiert skipPerDirection nur als ganze Zahl >= 1", () => {
  const source = registry();
  const symbols = inventory(source);
  const preview = previewMigrationCorpus({
    inventory: symbols,
    registry: source,
    directions: ["react->vue"],
    perDirection: 1,
    reservePerDirection: 0,
    seed: "holdout",
  });
  const korpus = { corpusId: "holdout", createdAt: "2026-08-01T00:00:00.000Z", ...preview };
  assert.equal(parseMigrationCorpus({ ...korpus, skipPerDirection: 20 }).skipPerDirection, 20);
  assert.throws(() => parseMigrationCorpus({ ...korpus, skipPerDirection: 0 }), /skipPerDirection/);
  assert.throws(
    () => parseMigrationCorpus({ ...korpus, skipPerDirection: 1.5 }),
    /skipPerDirection/,
  );
});

function repositoryInventar(
  source: MigrationDatasetRegistry,
  verteilung: Record<string, number>,
): MigrationSymbolInventory {
  const symbols = Object.entries(verteilung).flatMap(([repository, count]) =>
    Array.from({ length: count }, (_, symbolIndex) => ({
      symbolId: `${repository}-symbol-${symbolIndex}`,
      direction: "react->vue" as const,
      datasetId: "react-framework-active-v1",
      datasetRole: "active" as const,
      identity: {
        repository: `org/${repository}`,
        path: `src/${symbolIndex}.tsx`,
        symbol: `symbol-${symbolIndex}`,
        stage: "S2" as const,
      },
      provenance: {
        adapter: "framework-source-eligibility-v1" as const,
        artifactPath: "deep-check-runde3-v2/qualification-index.json",
        artifactSha256: null,
      },
      qualification: "eligible" as const,
      readiness: "sealed" as const,
      experiment: "unplanned" as const,
      sizeGate: { status: "safe" as const, measured: 100, limit: 200 },
      sealId: `seal-${repository}-${symbolIndex}`,
    })),
  );
  return parseMigrationSymbolInventory({
    schemaVersion: MIGRATION_SYMBOL_INVENTORY_SCHEMA,
    createdAt: "2026-08-03T00:00:00.000Z",
    registrySha256: stableJsonSha256(source),
    symbols,
  });
}

test("Repo-Cap begrenzt Auswahl und Reserve gemeinsam und bleibt seed-deterministisch", () => {
  const source = registry();
  const symbols = repositoryInventar(source, { "repo-a": 7, "repo-b": 3, "repo-c": 2 });
  const options = {
    inventory: symbols,
    registry: source,
    directions: ["react->vue" as const],
    perDirection: 8,
    reservePerDirection: 2,
    seed: "cap",
    capPerRepository: 5,
  };
  const preview = previewMigrationCorpus(options);
  const byId = new Map(symbols.symbols.map((symbol) => [symbol.symbolId, symbol]));
  const counts = new Map<string, number>();
  for (const entry of [...preview.selected, ...preview.reserve]) {
    const repository = byId.get(entry.symbolId)!.identity.repository;
    counts.set(repository, (counts.get(repository) ?? 0) + 1);
  }
  assert.equal(preview.selected.length, 8);
  assert.equal(preview.reserve.length, 2);
  assert.equal(counts.get("org/repo-a"), 5);
  assert.equal(counts.get("org/repo-b"), 3);
  assert.equal(counts.get("org/repo-c"), 2);
  assert.equal(preview.capPerRepository, 5);
  assert.deepEqual(preview, previewMigrationCorpus(options));
  assert.doesNotThrow(() =>
    parseMigrationCorpus({ corpusId: "cap", createdAt: "2026-08-03T00:00:00.000Z", ...preview }),
  );
});

test("Repo-Cap meldet fehlende Kapazität mit Richtung und Grenze", () => {
  const source = registry();
  const symbols = repositoryInventar(source, { "repo-a": 7, "repo-b": 3, "repo-c": 2 });
  assert.throws(
    () =>
      previewMigrationCorpus({
        inventory: symbols,
        registry: source,
        directions: ["react->vue"],
        perDirection: 8,
        reservePerDirection: 2,
        seed: "cap",
        capPerRepository: 2,
      }),
    /react->vue: Höchstens 2 Symbole pro Repository liefern 6 von 10 benötigten Symbolen/,
  );
});

test("Repo-Cap ist mit Repository-Sampling und mit Skip unvereinbar", () => {
  const source = registry();
  const symbols = repositoryInventar(source, { "repo-a": 7, "repo-b": 3 });
  const basis = {
    inventory: symbols,
    registry: source,
    directions: ["react->vue" as const],
    perDirection: 2,
    reservePerDirection: 0,
    seed: "cap",
    capPerRepository: 1,
  };
  assert.throws(
    () =>
      previewMigrationCorpus({
        ...basis,
        repositorySampling: {
          repositorySelection: "highest-yield",
          repositoriesPerDirection: 1,
          maxSelectedPerRepository: 1,
        },
      }),
    /--cap-pro-repo ist mit Repository-Sampling nicht kombinierbar/,
  );
  assert.throws(
    () => previewMigrationCorpus({ ...basis, skipPerDirection: 1 }),
    /--cap-pro-repo ist mit --skip nicht kombinierbar/,
  );
});

test("Exclusion entfernt Symbole vor dem Ranking und lässt Nachrücker aufrücken", () => {
  const source = registry();
  const symbols = inventory(source);
  const basis = {
    inventory: symbols,
    registry: source,
    directions: ["react->vue" as const],
    perDirection: 2,
    reservePerDirection: 0,
    seed: "exclusion",
  };
  const gesamt = previewMigrationCorpus({ ...basis, reservePerDirection: 1 });
  const erster = gesamt.selected[0].symbolId;
  const warnings: string[] = [];
  const gefiltert = previewMigrationCorpus({
    ...basis,
    excludeSymbolIds: new Set([erster, "0-nicht-im-inventar"]),
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(warnings, [
    "warning: 1 excluded symbol id(s) match no inventory symbol: 0-nicht-im-inventar",
  ]);
  const ids = [...gefiltert.selected, ...gefiltert.reserve].map((entry) => entry.symbolId);
  assert.ok(!ids.includes(erster));
  assert.deepEqual(
    ids,
    [...gesamt.selected, ...gesamt.reserve]
      .map((entry) => entry.symbolId)
      .filter((symbolId) => symbolId !== erster)
      .slice(0, 2),
  );
  assert.deepEqual(gefiltert.excludedSymbolIds, ["0-nicht-im-inventar", erster]);
  assert.ok(!("excludedSymbolIds" in gesamt));
  assert.doesNotThrow(() =>
    parseMigrationCorpus({
      corpusId: "exclusion",
      createdAt: "2026-08-03T00:00:00.000Z",
      ...gefiltert,
    }),
  );
});

function zweiRichtungenInventar(): {
  source: MigrationDatasetRegistry;
  symbols: MigrationSymbolInventory;
} {
  const source = parseMigrationDatasetRegistry({
    schemaVersion: MIGRATION_DATASET_REGISTRY_SCHEMA,
    createdAt: "2026-08-02T00:00:00.000Z",
    datasets: (["vue@2->vue@3", "react@17->react@18"] as const).map((direction) => ({
      datasetId: `${direction.startsWith("vue") ? "vue" : "react"}-version-v1`,
      direction,
      role: "active",
      eligibleForNewCorpora: true,
      artifacts: [
        { kind: "corpus", adapter: "version-corpus-v4", path: `${direction}.json`, sha256: null },
      ],
      note: null,
    })),
  });
  const symbols = (["vue@2->vue@3", "react@17->react@18"] as const).flatMap((direction) =>
    ["a", "b", "c"].flatMap((repository) =>
      Array.from({ length: 3 }, (_, index) => ({
        symbolId: `${direction}-${repository}-${index}`,
        direction,
        datasetId: `${direction.startsWith("vue") ? "vue" : "react"}-version-v1`,
        datasetRole: "active" as const,
        identity: {
          repository: `org/${repository}`,
          path: `src/${index}.ts`,
          symbol: `s${index}`,
          stage: "S1" as const,
        },
        provenance: {
          adapter: "version-corpus-v4" as const,
          artifactPath: `${direction}.json`,
          artifactSha256: null,
        },
        qualification: "eligible" as const,
        readiness: "sealed" as const,
        experiment: "unplanned" as const,
        sizeGate: { status: "safe" as const, measured: 1, limit: 2 },
        sealId: null,
      })),
    ),
  );
  return {
    source,
    symbols: parseMigrationSymbolInventory({
      schemaVersion: MIGRATION_SYMBOL_INVENTORY_SCHEMA,
      createdAt: "2026-08-03T00:00:00.000Z",
      registrySha256: stableJsonSha256(source),
      symbols,
    }),
  };
}

test("per-direction n and cap draw each direction with its own size and cap", () => {
  const { source, symbols } = zweiRichtungenInventar();
  const preview = previewMigrationCorpus({
    inventory: symbols,
    registry: source,
    directions: ["vue@2->vue@3", "react@17->react@18"],
    perDirection: { "vue@2->vue@3": 6, "react@17->react@18": 3 },
    reservePerDirection: 0,
    seed: "per-direction",
    capPerRepository: { "vue@2->vue@3": 2, "react@17->react@18": 1 },
  });
  const byId = new Map(symbols.symbols.map((symbol) => [symbol.symbolId, symbol]));
  const counts = (direction: string) => {
    const result = new Map<string, number>();
    for (const entry of preview.selected.filter((entry) => entry.direction === direction)) {
      const repository = byId.get(entry.symbolId)!.identity.repository;
      result.set(repository, (result.get(repository) ?? 0) + 1);
    }
    return result;
  };
  assert.deepEqual([...counts("vue@2->vue@3").values()], [2, 2, 2]);
  assert.deepEqual([...counts("react@17->react@18").values()], [1, 1, 1]);
  assert.deepEqual(preview.nPerDirection, { "vue@2->vue@3": 6, "react@17->react@18": 3 });
  assert.deepEqual(preview.capPerRepositoryPerDirection, {
    "vue@2->vue@3": 2,
    "react@17->react@18": 1,
  });
  assert.ok(!("capPerRepository" in preview));
  const parsed = parseMigrationCorpus({
    corpusId: "per-direction",
    createdAt: "2026-08-03T00:00:00.000Z",
    ...preview,
  });
  assert.deepEqual(parsed.nPerDirection, preview.nPerDirection);
  assert.deepEqual(parsed.capPerRepositoryPerDirection, preview.capPerRepositoryPerDirection);
});

test("scalar n and cap keep the corpus fields unchanged and match the per-direction draw", () => {
  const { source, symbols } = zweiRichtungenInventar();
  const basis = {
    inventory: symbols,
    registry: source,
    directions: ["vue@2->vue@3", "react@17->react@18"] as MigrationDirectionId[],
    reservePerDirection: 0,
    seed: "scalar",
  };
  const scalar = previewMigrationCorpus({ ...basis, perDirection: 4, capPerRepository: 2 });
  assert.deepEqual(Object.keys(scalar), [
    "schemaVersion",
    "seed",
    "registrySha256",
    "inventorySha256",
    "directions",
    "requirements",
    "capPerRepository",
    "selected",
    "reserve",
  ]);
  const perDirection = previewMigrationCorpus({
    ...basis,
    perDirection: { "vue@2->vue@3": 4, "react@17->react@18": 4 },
    capPerRepository: { "vue@2->vue@3": 2, "react@17->react@18": 2 },
  });
  assert.deepEqual(perDirection.selected, scalar.selected);
});

test("per-direction values must name exactly the requested directions", () => {
  const { source, symbols } = zweiRichtungenInventar();
  const basis = {
    inventory: symbols,
    registry: source,
    directions: ["vue@2->vue@3"] as MigrationDirectionId[],
    reservePerDirection: 0,
    seed: "keys",
  };
  assert.throws(
    () => previewMigrationCorpus({ ...basis, perDirection: { "react@17->react@18": 2 } }),
    /--n: Richtung react@17->react@18 ist nicht angefordert/,
  );
  assert.throws(
    () =>
      previewMigrationCorpus({
        ...basis,
        directions: ["vue@2->vue@3", "react@17->react@18"],
        perDirection: 2,
        capPerRepository: { "vue@2->vue@3": 2 },
      }),
    /--cap-pro-repo: kein Wert für react@17->react@18/,
  );
  const korpus = {
    corpusId: "keys",
    createdAt: "2026-08-03T00:00:00.000Z",
    ...previewMigrationCorpus({ ...basis, perDirection: 1 }),
  };
  assert.throws(
    () => parseMigrationCorpus({ ...korpus, nPerDirection: { "react@17->react@18": 1 } }),
    /nPerDirection enthält eine unbekannte Richtung/,
  );
  assert.throws(
    () =>
      parseMigrationCorpus({
        ...korpus,
        capPerRepository: 2,
        capPerRepositoryPerDirection: { "vue@2->vue@3": 2 },
      }),
    /schließen sich aus/,
  );
});
