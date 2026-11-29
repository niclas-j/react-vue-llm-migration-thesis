import { sha256Bytes } from "./fs.js";
import { stableJsonSha256 } from "./matrix.js";
import {
  MIGRATION_DIRECTIONS,
  resolveMigrationDirection,
  type MigrationDirectionId,
} from "./migration-direction.js";
import { SYMBOL_STAGES, type SymbolStage } from "./symbol-stage.js";
import {
  assertExactKeys as exact,
  enumValue,
  isoDate as timestamp,
  record as object,
  relativePath,
  string as text,
} from "./schema.js";

export const MIGRATION_DATASET_REGISTRY_SCHEMA = "migration-dataset-registry-v1" as const;
export const MIGRATION_SYMBOL_INVENTORY_SCHEMA = "migration-symbol-inventory-v1" as const;
export const MIGRATION_CORPUS_SCHEMA = "migration-corpus-v1" as const;

export type DatasetRole = "active" | "historical";
export type QualificationState = "pending" | "eligible" | "excluded" | "technical-error";
export type ReadinessState = "unprepared" | "preparing" | "sealed";
export type ExperimentState = "unplanned" | "planned" | "executed";

export interface MigrationDatasetArtifact {
  kind: "inventory" | "qualification" | "corpus" | "seals" | "runs";
  adapter:
    | "version-corpus-v4"
    | "framework-source-eligibility-v1"
    | "qualification-index-legacy"
    | "framework-seals-v1"
    | "legacy-framework-seals"
    | "result-store-v1";
  path: string;
  sha256: string | null;
}

export interface MigrationDatasetDefinition {
  datasetId: string;
  direction: MigrationDirectionId;
  role: DatasetRole;
  eligibleForNewCorpora: boolean;
  artifacts: MigrationDatasetArtifact[];
  note: string | null;
}

export interface MigrationDatasetRegistry {
  schemaVersion: typeof MIGRATION_DATASET_REGISTRY_SCHEMA;
  createdAt: string;
  datasets: MigrationDatasetDefinition[];
}

export interface MigrationInventorySymbol {
  symbolId: string;
  direction: MigrationDirectionId;
  datasetId: string;
  datasetRole: DatasetRole;
  identity: { repository: string; path: string; symbol: string; stage: SymbolStage };
  provenance: {
    adapter: MigrationDatasetArtifact["adapter"];
    artifactPath: string;
    artifactSha256: string | null;
  };
  qualification: QualificationState;
  readiness: ReadinessState;
  experiment: ExperimentState;
  sizeGate: {
    status: "pending" | "safe" | "oversized";
    measured: number | null;
    limit: number | null;
  };
  sealId: string | null;
}

export interface MigrationSymbolInventory {
  schemaVersion: typeof MIGRATION_SYMBOL_INVENTORY_SCHEMA;
  createdAt: string;
  registrySha256: string;
  symbols: MigrationInventorySymbol[];
}

export interface MigrationCorpusEntry {
  symbolId: string;
  direction: MigrationDirectionId;
  datasetId: string;
  evidenceSha256: string;
  sealId: string | null;
}

export interface MigrationCorpus {
  schemaVersion: typeof MIGRATION_CORPUS_SCHEMA;
  corpusId: string;
  createdAt: string;
  seed: string;
  registrySha256: string;
  inventorySha256: string;
  directions: MigrationDirectionId[];
  requirements: { qualification: "eligible"; frameworkReadiness: "sealed"; sizeGate: "safe" };
  sampling?: {
    repositorySelection: "highest-yield";
    repositoriesPerDirection: number;
    maxSelectedPerRepository: number;
  };
  skipPerDirection?: number;
  capPerRepository?: number;
  /** Selected size per direction; only recorded when `--n` was given per direction. */
  nPerDirection?: Partial<Record<MigrationDirectionId, number>>;
  /** Per-repository cap per direction; only recorded when `--cap-pro-repo` was given per direction. */
  capPerRepositoryPerDirection?: Partial<Record<MigrationDirectionId, number>>;
  excludedSymbolIds?: string[];
  /** SHA-256 of the exclusion file the ids came from (`--exclude-symbols`). */
  excludedSymbolsSha256?: string;
  selected: MigrationCorpusEntry[];
  reserve: MigrationCorpusEntry[];
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ARTIFACT_KINDS = ["inventory", "qualification", "corpus", "seals", "runs"] as const;
const ADAPTERS = [
  "version-corpus-v4",
  "framework-source-eligibility-v1",
  "qualification-index-legacy",
  "framework-seals-v1",
  "legacy-framework-seals",
  "result-store-v1",
] as const;

function sha(value: unknown, label: string, nullable = false): string | null {
  if (nullable && value === null) return null;
  const parsed = text(value, label);
  if (!SHA256.test(parsed)) throw new Error(`${label} ist kein SHA-256-Hash`);
  return parsed;
}

function safePath(value: unknown, label: string): string {
  return relativePath(value, label, { allowDot: true, allowDotSegments: true });
}

export { stableJsonSha256 };

/** Gemeinsame seed-basierte Reihenfolge für Framework-Prepare und Korpus-Freeze. */
export function frameworkPreparationRank(
  seed: string,
  direction: MigrationDirectionId,
  repository: string,
  rawSymbolId: string,
): string {
  return sha256Bytes(`${seed}\0${direction}\0${repository}\0${rawSymbolId}`);
}

/** Symbol-ID in der Schreibweise der Korpusartefakte (ohne Inventar-Präfixe). */
export function rawSymbolId(symbol: MigrationSymbolInventory["symbols"][number]): string {
  return `${symbol.identity.stage}:${symbol.identity.path}#${symbol.identity.symbol}`;
}

/** Zeitstempel ist Snapshot-Metadatum und kein Bestandteil des evidenztragenden Inventars. */
export function migrationInventoryEvidenceSha256(inventory: MigrationSymbolInventory): string {
  const { createdAt: _createdAt, ...evidence } = inventory;
  return stableJsonSha256({
    ...evidence,
    symbols: evidence.symbols.map((symbol) => ({ ...symbol, experiment: "unplanned" })),
  });
}

export function parseMigrationDatasetRegistry(value: unknown): MigrationDatasetRegistry {
  const source = object(value, "Dataset-Registry");
  exact(source, ["schemaVersion", "createdAt", "datasets"], "Dataset-Registry");
  if (source.schemaVersion !== MIGRATION_DATASET_REGISTRY_SCHEMA)
    throw new Error(`Dataset-Registry benötigt schemaVersion=${MIGRATION_DATASET_REGISTRY_SCHEMA}`);
  if (!Array.isArray(source.datasets))
    throw new Error("Dataset-Registry.datasets muss eine Liste sein");
  const ids = new Set<string>();
  const active = new Set<string>();
  const datasets = source.datasets.map((entry, index): MigrationDatasetDefinition => {
    const item = object(entry, `datasets[${index}]`);
    exact(
      item,
      ["datasetId", "direction", "role", "eligibleForNewCorpora", "artifacts", "note"],
      `datasets[${index}]`,
    );
    const datasetId = text(item.datasetId, `datasets[${index}].datasetId`);
    if (!ID.test(datasetId) || ids.has(datasetId))
      throw new Error(`datasets[${index}].datasetId ist ungültig oder doppelt`);
    ids.add(datasetId);
    const directionDefinition = resolveMigrationDirection(
      text(item.direction, `datasets[${index}].direction`),
    );
    const direction = directionDefinition.canonical;
    const role = enumValue(item.role, ["active", "historical"] as const, `datasets[${index}].role`);
    if (role === "active" && active.has(direction))
      throw new Error(`Mehr als ein aktiver Datensatz für ${direction}`);
    if (role === "active") active.add(direction);
    if (typeof item.eligibleForNewCorpora !== "boolean")
      throw new Error(`datasets[${index}].eligibleForNewCorpora muss boolesch sein`);
    if (role === "historical" && item.eligibleForNewCorpora)
      throw new Error(
        `Historischer Datensatz ${datasetId} darf nicht für neue Korpora freigegeben sein`,
      );
    if (!Array.isArray(item.artifacts) || item.artifacts.length === 0)
      throw new Error(`datasets[${index}].artifacts muss eine nichtleere Liste sein`);
    const artifactKeys = new Set<string>();
    const artifacts = item.artifacts.map((artifact, artifactIndex): MigrationDatasetArtifact => {
      const parsed = object(artifact, `datasets[${index}].artifacts[${artifactIndex}]`);
      exact(
        parsed,
        ["kind", "adapter", "path", "sha256"],
        `datasets[${index}].artifacts[${artifactIndex}]`,
      );
      const kind = enumValue(
        parsed.kind,
        ARTIFACT_KINDS,
        `datasets[${index}].artifacts[${artifactIndex}].kind`,
      );
      const adapter = enumValue(
        parsed.adapter,
        ADAPTERS,
        `datasets[${index}].artifacts[${artifactIndex}].adapter`,
      );
      const key = `${kind}:${adapter}`;
      if (artifactKeys.has(key))
        throw new Error(`Datensatz ${datasetId} enthält das Artefakt ${key} doppelt`);
      artifactKeys.add(key);
      return {
        kind,
        adapter,
        path: safePath(parsed.path, `datasets[${index}].artifacts[${artifactIndex}].path`),
        sha256: sha(parsed.sha256, `datasets[${index}].artifacts[${artifactIndex}].sha256`, true),
      };
    });
    if (
      role === "active" &&
      directionDefinition.strand === "version" &&
      !artifacts.some((artifact) => artifact.adapter === "version-corpus-v4")
    ) {
      throw new Error(`Aktiver Versionsdatensatz ${datasetId} benötigt version-corpus-v4`);
    }
    if (role === "active" && directionDefinition.strand === "framework") {
      if (!artifacts.some((artifact) => artifact.adapter === "framework-source-eligibility-v1"))
        throw new Error(
          `Aktiver Framework-Datensatz ${datasetId} benötigt framework-source-eligibility-v1`,
        );
      if (!artifacts.some((artifact) => artifact.adapter === "framework-seals-v1"))
        throw new Error(`Aktiver Framework-Datensatz ${datasetId} benötigt framework-seals-v1`);
    }
    return {
      datasetId,
      direction,
      role,
      eligibleForNewCorpora: item.eligibleForNewCorpora,
      artifacts,
      note: item.note === null ? null : text(item.note, `datasets[${index}].note`),
    };
  });
  return {
    schemaVersion: MIGRATION_DATASET_REGISTRY_SCHEMA,
    createdAt: timestamp(source.createdAt, "Dataset-Registry.createdAt"),
    datasets,
  };
}

export function parseMigrationSymbolInventory(value: unknown): MigrationSymbolInventory {
  const source = object(value, "Symbol-Inventar");
  exact(source, ["schemaVersion", "createdAt", "registrySha256", "symbols"], "Symbol-Inventar");
  if (source.schemaVersion !== MIGRATION_SYMBOL_INVENTORY_SCHEMA)
    throw new Error(`Symbol-Inventar benötigt schemaVersion=${MIGRATION_SYMBOL_INVENTORY_SCHEMA}`);
  if (!Array.isArray(source.symbols))
    throw new Error("Symbol-Inventar.symbols muss eine Liste sein");
  const ids = new Set<string>();
  const symbols = source.symbols.map((entry, index): MigrationInventorySymbol => {
    const item = object(entry, `symbols[${index}]`);
    exact(
      item,
      [
        "symbolId",
        "direction",
        "datasetId",
        "datasetRole",
        "identity",
        "provenance",
        "qualification",
        "readiness",
        "experiment",
        "sizeGate",
        "sealId",
      ],
      `symbols[${index}]`,
    );
    const symbolId = text(item.symbolId, `symbols[${index}].symbolId`);
    if (ids.has(symbolId)) throw new Error(`Doppelte symbolId ${symbolId}`);
    ids.add(symbolId);
    const identity = object(item.identity, `symbols[${index}].identity`);
    exact(identity, ["repository", "path", "symbol", "stage"], `symbols[${index}].identity`);
    const provenance = object(item.provenance, `symbols[${index}].provenance`);
    exact(
      provenance,
      ["adapter", "artifactPath", "artifactSha256"],
      `symbols[${index}].provenance`,
    );
    const sizeGate = object(item.sizeGate, `symbols[${index}].sizeGate`);
    exact(sizeGate, ["status", "measured", "limit"], `symbols[${index}].sizeGate`);
    const qualification = enumValue(
      item.qualification,
      ["pending", "eligible", "excluded", "technical-error"] as const,
      `symbols[${index}].qualification`,
    );
    const readiness = enumValue(
      item.readiness,
      ["unprepared", "preparing", "sealed"] as const,
      `symbols[${index}].readiness`,
    );
    const experiment = enumValue(
      item.experiment,
      ["unplanned", "planned", "executed"] as const,
      `symbols[${index}].experiment`,
    );
    if (readiness === "sealed" && qualification !== "eligible")
      throw new Error(`${symbolId}: sealed setzt qualification=eligible voraus`);
    // planned/executed ist Historie: ein Symbol kann nach einem Lauf requalifiziert und
    // ausgeschlossen werden. Die Korpusziehung filtert selbst auf eligible + sealed.
    const numberOrNull = (raw: unknown, label: string): number | null =>
      raw === null
        ? null
        : typeof raw === "number" && Number.isFinite(raw) && raw >= 0
          ? raw
          : (() => {
              throw new Error(`${label} muss eine Zahl >=0 oder null sein`);
            })();
    return {
      symbolId,
      direction: resolveMigrationDirection(text(item.direction, `symbols[${index}].direction`))
        .canonical,
      datasetId: text(item.datasetId, `symbols[${index}].datasetId`),
      datasetRole: enumValue(
        item.datasetRole,
        ["active", "historical"] as const,
        `symbols[${index}].datasetRole`,
      ),
      identity: {
        repository: text(identity.repository, `symbols[${index}].identity.repository`),
        path: safePath(identity.path, `symbols[${index}].identity.path`),
        symbol: text(identity.symbol, `symbols[${index}].identity.symbol`),
        stage: enumValue(identity.stage, SYMBOL_STAGES, `symbols[${index}].identity.stage`),
      },
      provenance: {
        adapter: enumValue(provenance.adapter, ADAPTERS, `symbols[${index}].provenance.adapter`),
        artifactPath: safePath(
          provenance.artifactPath,
          `symbols[${index}].provenance.artifactPath`,
        ),
        artifactSha256: sha(
          provenance.artifactSha256,
          `symbols[${index}].provenance.artifactSha256`,
          true,
        ),
      },
      qualification,
      readiness,
      experiment,
      sizeGate: {
        status: enumValue(
          sizeGate.status,
          ["pending", "safe", "oversized"] as const,
          `symbols[${index}].sizeGate.status`,
        ),
        measured: numberOrNull(sizeGate.measured, `symbols[${index}].sizeGate.measured`),
        limit: numberOrNull(sizeGate.limit, `symbols[${index}].sizeGate.limit`),
      },
      sealId: item.sealId === null ? null : text(item.sealId, `symbols[${index}].sealId`),
    };
  });
  return {
    schemaVersion: MIGRATION_SYMBOL_INVENTORY_SCHEMA,
    createdAt: timestamp(source.createdAt, "Symbol-Inventar.createdAt"),
    registrySha256: sha(source.registrySha256, "Symbol-Inventar.registrySha256")!,
    symbols,
  };
}

function corpusEntry(value: unknown, label: string): MigrationCorpusEntry {
  const item = object(value, label);
  exact(item, ["symbolId", "direction", "datasetId", "evidenceSha256", "sealId"], label);
  return {
    symbolId: text(item.symbolId, `${label}.symbolId`),
    direction: resolveMigrationDirection(text(item.direction, `${label}.direction`)).canonical,
    datasetId: text(item.datasetId, `${label}.datasetId`),
    evidenceSha256: sha(item.evidenceSha256, `${label}.evidenceSha256`)!,
    sealId: item.sealId === null ? null : text(item.sealId, `${label}.sealId`),
  };
}

export function parseMigrationCorpus(value: unknown): MigrationCorpus {
  const source = object(value, "Migrationskorpus");
  exact(
    source,
    [
      "schemaVersion",
      "corpusId",
      "createdAt",
      "seed",
      "registrySha256",
      "inventorySha256",
      "directions",
      "requirements",
      "sampling",
      "skipPerDirection",
      "capPerRepository",
      "nPerDirection",
      "capPerRepositoryPerDirection",
      "excludedSymbolIds",
      "excludedSymbolsSha256",
      "selected",
      "reserve",
    ],
    "Migrationskorpus",
  );
  if (source.schemaVersion !== MIGRATION_CORPUS_SCHEMA)
    throw new Error(`Migrationskorpus benötigt schemaVersion=${MIGRATION_CORPUS_SCHEMA}`);
  if (
    !Array.isArray(source.directions) ||
    source.directions.length === 0 ||
    !Array.isArray(source.selected) ||
    !Array.isArray(source.reserve)
  )
    throw new Error("Migrationskorpus enthält ungültige Listen");
  const directions = source.directions.map(
    (entry, index) => resolveMigrationDirection(text(entry, `directions[${index}]`)).canonical,
  );
  if (new Set(directions).size !== directions.length)
    throw new Error("Migrationskorpus enthält doppelte Richtungen");
  const requirements = object(source.requirements, "requirements");
  exact(requirements, ["qualification", "frameworkReadiness", "sizeGate"], "requirements");
  if (
    requirements.qualification !== "eligible" ||
    requirements.frameworkReadiness !== "sealed" ||
    requirements.sizeGate !== "safe"
  )
    throw new Error("Migrationskorpus enthält unbekannte Gate-Anforderungen");
  const selected = source.selected.map((entry, index) => corpusEntry(entry, `selected[${index}]`));
  const reserve = source.reserve.map((entry, index) => corpusEntry(entry, `reserve[${index}]`));
  const all = [...selected, ...reserve];
  if (new Set(all.map((entry) => entry.symbolId)).size !== all.length)
    throw new Error("Migrationskorpus enthält doppelte Symbole");
  if (all.some((entry) => !directions.includes(entry.direction)))
    throw new Error("Migrationskorpus enthält ein Symbol außerhalb der Richtungsmenge");
  let sampling: MigrationCorpus["sampling"];
  if (source.sampling !== undefined) {
    const policy = object(source.sampling, "sampling");
    exact(
      policy,
      ["repositorySelection", "repositoriesPerDirection", "maxSelectedPerRepository"],
      "sampling",
    );
    if (policy.repositorySelection !== "highest-yield")
      throw new Error("sampling.repositorySelection ist unbekannt");
    const repositoriesPerDirection = Number(policy.repositoriesPerDirection);
    const maxSelectedPerRepository = Number(policy.maxSelectedPerRepository);
    if (
      !Number.isInteger(repositoriesPerDirection) ||
      repositoriesPerDirection < 1 ||
      !Number.isInteger(maxSelectedPerRepository) ||
      maxSelectedPerRepository < 1
    ) {
      throw new Error("Repository-Sampling enthält ungültige Grenzen");
    }
    sampling = {
      repositorySelection: "highest-yield",
      repositoriesPerDirection,
      maxSelectedPerRepository,
    };
  }
  let skipPerDirection: number | undefined;
  if (source.skipPerDirection !== undefined) {
    const value = Number(source.skipPerDirection);
    if (!Number.isInteger(value) || value < 1) throw new Error("skipPerDirection ist ungültig");
    skipPerDirection = value;
  }
  let capPerRepository: number | undefined;
  if (source.capPerRepository !== undefined) {
    const value = Number(source.capPerRepository);
    if (!Number.isInteger(value) || value < 1) throw new Error("capPerRepository ist ungültig");
    capPerRepository = value;
  }
  const nPerDirection = perDirectionCounts(source.nPerDirection, "nPerDirection", directions);
  const capPerRepositoryPerDirection = perDirectionCounts(
    source.capPerRepositoryPerDirection,
    "capPerRepositoryPerDirection",
    directions,
  );
  if (capPerRepository && capPerRepositoryPerDirection)
    throw new Error("capPerRepository und capPerRepositoryPerDirection schließen sich aus");
  let excludedSymbolIds: string[] | undefined;
  if (source.excludedSymbolIds !== undefined) {
    if (!Array.isArray(source.excludedSymbolIds)) throw new Error("excludedSymbolIds ist ungültig");
    excludedSymbolIds = source.excludedSymbolIds.map((entry, index) =>
      text(entry, `excludedSymbolIds[${index}]`),
    );
  }
  const excludedSymbolsSha256 =
    source.excludedSymbolsSha256 === undefined
      ? undefined
      : sha(source.excludedSymbolsSha256, "excludedSymbolsSha256")!;
  if (excludedSymbolsSha256 && !excludedSymbolIds?.length)
    throw new Error("excludedSymbolsSha256 ohne excludedSymbolIds");
  return {
    schemaVersion: MIGRATION_CORPUS_SCHEMA,
    corpusId: text(source.corpusId, "corpusId"),
    createdAt: timestamp(source.createdAt, "createdAt"),
    seed: text(source.seed, "seed"),
    registrySha256: sha(source.registrySha256, "registrySha256")!,
    inventorySha256: sha(source.inventorySha256, "inventorySha256")!,
    directions,
    requirements: { qualification: "eligible", frameworkReadiness: "sealed", sizeGate: "safe" },
    ...(sampling ? { sampling } : {}),
    ...(skipPerDirection ? { skipPerDirection } : {}),
    ...(capPerRepository ? { capPerRepository } : {}),
    ...(nPerDirection ? { nPerDirection } : {}),
    ...(capPerRepositoryPerDirection ? { capPerRepositoryPerDirection } : {}),
    ...(excludedSymbolIds && excludedSymbolIds.length ? { excludedSymbolIds } : {}),
    ...(excludedSymbolsSha256 ? { excludedSymbolsSha256 } : {}),
    selected,
    reserve,
  };
}

function perDirectionCounts(
  value: unknown,
  label: string,
  directions: readonly MigrationDirectionId[],
): Partial<Record<MigrationDirectionId, number>> | undefined {
  if (value === undefined) return undefined;
  const source = object(value, label);
  const result: Partial<Record<MigrationDirectionId, number>> = {};
  for (const [key, raw] of Object.entries(source)) {
    const direction = resolveMigrationDirection(key).canonical;
    if (direction !== key || !directions.includes(direction))
      throw new Error(`${label} enthält eine unbekannte Richtung: ${key}`);
    const count = Number(raw);
    if (!Number.isInteger(count) || count < 1) throw new Error(`${label}.${key} ist ungültig`);
    result[direction] = count;
  }
  if (Object.keys(result).length === 0) throw new Error(`${label} ist leer`);
  return result;
}

/** Per-direction form of a size flag: every requested direction needs a value, no other. */
export type MigrationPerDirectionValue =
  | number
  | Readonly<Partial<Record<MigrationDirectionId, number>>>;

function valueForDirection(
  value: MigrationPerDirectionValue,
  direction: MigrationDirectionId,
  flag: string,
): number {
  if (typeof value === "number") return value;
  const entry = value[direction];
  if (entry === undefined) throw new Error(`${flag}: kein Wert für ${direction}`);
  return entry;
}

function checkPerDirectionKeys(
  value: MigrationPerDirectionValue | undefined,
  directions: readonly MigrationDirectionId[],
  flag: string,
): void {
  if (value === undefined || typeof value === "number") return;
  for (const key of Object.keys(value)) {
    if (!directions.includes(key as MigrationDirectionId))
      throw new Error(`${flag}: Richtung ${key} ist nicht angefordert`);
  }
  for (const direction of directions) valueForDirection(value, direction, flag);
}

/** Excluded ids that name no symbol of the inventory (typo, other inventory, stale file). */
export function unmatchedExcludedSymbolIds(
  inventory: Pick<MigrationSymbolInventory, "symbols">,
  excluded: ReadonlySet<string>,
): string[] {
  const known = new Set(inventory.symbols.map((symbol) => symbol.symbolId));
  return [...excluded].filter((symbolId) => !known.has(symbolId)).sort();
}

export function previewMigrationCorpus(options: {
  inventory: MigrationSymbolInventory;
  registry: MigrationDatasetRegistry;
  directions: MigrationDirectionId[];
  /** A number applies to every direction; a map gives each requested direction its own size. */
  perDirection: MigrationPerDirectionValue;
  reservePerDirection: number;
  seed: string;
  repositorySampling?: NonNullable<MigrationCorpus["sampling"]>;
  skipPerDirection?: number;
  /** A number applies to every direction; a map gives each requested direction its own cap. */
  capPerRepository?: MigrationPerDirectionValue;
  excludeSymbolIds?: ReadonlySet<string>;
  /** SHA-256 of the file `excludeSymbolIds` was read from; recorded next to the ids. */
  excludeSymbolsSha256?: string;
  /** Receives the warning about excluded ids that match no inventory symbol; default stderr. */
  warn?: (message: string) => void;
}): Omit<MigrationCorpus, "corpusId" | "createdAt"> {
  const skip = options.skipPerDirection ?? 0;
  const cap = options.capPerRepository;
  checkPerDirectionKeys(cap, options.directions, "--cap-pro-repo");
  checkPerDirectionKeys(options.perDirection, options.directions, "--n");
  const caps =
    cap === undefined
      ? []
      : options.directions.map((direction) => valueForDirection(cap, direction, "--cap-pro-repo"));
  if (caps.some((value) => !Number.isInteger(value) || value < 1))
    throw new Error("--cap-pro-repo ist ungültig");
  if (cap !== undefined && options.repositorySampling)
    throw new Error("--cap-pro-repo ist mit Repository-Sampling nicht kombinierbar");
  if (cap !== undefined && skip > 0)
    throw new Error("--cap-pro-repo ist mit --skip nicht kombinierbar");
  const excluded = options.excludeSymbolIds ?? new Set<string>();
  const unmatched = unmatchedExcludedSymbolIds(options.inventory, excluded);
  if (unmatched.length) {
    (options.warn ?? ((message: string) => void process.stderr.write(`${message}\n`)))(
      `warning: ${unmatched.length} excluded symbol id(s) match no inventory symbol: ${unmatched.join(", ")}`,
    );
  }
  if (
    options.directions
      .map((direction) => valueForDirection(options.perDirection, direction, "--n"))
      .some((value) => !Number.isInteger(value) || value < 1) ||
    !Number.isInteger(options.reservePerDirection) ||
    options.reservePerDirection < 0 ||
    !Number.isInteger(skip) ||
    skip < 0
  )
    throw new Error("Ziehungsgrößen sind ungültig");
  if (options.repositorySampling && skip > 0)
    throw new Error("--skip ist mit Repository-Sampling nicht kombinierbar");
  const registrySha256 = stableJsonSha256(options.registry);
  if (registrySha256 !== options.inventory.registrySha256)
    throw new Error("Inventar ist nicht an diese Dataset-Registry gebunden");
  const allowedDatasets = new Set(
    options.registry.datasets
      .filter((dataset) => dataset.role === "active" && dataset.eligibleForNewCorpora)
      .map((dataset) => dataset.datasetId),
  );
  const selected: MigrationCorpusEntry[] = [];
  const reserve: MigrationCorpusEntry[] = [];
  for (const direction of options.directions) {
    const definition = MIGRATION_DIRECTIONS.find((entry) => entry.canonical === direction);
    if (!definition) throw new Error(`Unbekannte Richtung ${direction}`);
    const perDirection = valueForDirection(options.perDirection, direction, "--n");
    const directionCap =
      cap === undefined ? undefined : valueForDirection(cap, direction, "--cap-pro-repo");
    let candidates = options.inventory.symbols.filter(
      (symbol) =>
        symbol.direction === direction &&
        allowedDatasets.has(symbol.datasetId) &&
        symbol.datasetRole === "active" &&
        symbol.qualification === "eligible" &&
        symbol.sizeGate.status === "safe" &&
        (definition.strand === "version" || symbol.readiness === "sealed"),
    );
    if (excluded.size > 0)
      candidates = candidates.filter((symbol) => !excluded.has(symbol.symbolId));
    const needed = perDirection + options.reservePerDirection;
    const rankSymbol = (symbol: MigrationInventorySymbol) =>
      definition.strand === "framework"
        ? frameworkPreparationRank(
            options.seed,
            direction,
            symbol.identity.repository,
            `${symbol.identity.stage}:${symbol.identity.path}#${symbol.identity.symbol}`,
          )
        : sha256Bytes(`${options.seed}\0${direction}\0${symbol.symbolId}`);
    let orderedSymbols: MigrationInventorySymbol[];
    if (options.repositorySampling) {
      const { repositoriesPerDirection, maxSelectedPerRepository } = options.repositorySampling;
      if (
        perDirection < repositoriesPerDirection ||
        perDirection > repositoriesPerDirection * maxSelectedPerRepository
      ) {
        throw new Error(
          `${direction}: ${perDirection} Hauptsymbole sind mit ${repositoriesPerDirection} Repositories und maximal ${maxSelectedPerRepository} pro Repository nicht möglich`,
        );
      }
      const grouped = new Map<string, MigrationInventorySymbol[]>();
      for (const symbol of candidates) {
        const repository = symbol.identity.repository;
        grouped.set(repository, [...(grouped.get(repository) ?? []), symbol]);
      }
      const repositories = [...grouped.entries()]
        .map(([repository, symbols]) => ({
          repository,
          symbols: symbols.sort(
            (left, right) =>
              rankSymbol(left).localeCompare(rankSymbol(right)) ||
              left.symbolId.localeCompare(right.symbolId),
          ),
          tie: sha256Bytes(`${options.seed}\0${direction}\0repo\0${repository}`),
        }))
        .sort(
          (left, right) =>
            right.symbols.length - left.symbols.length ||
            left.tie.localeCompare(right.tie) ||
            left.repository.localeCompare(right.repository),
        )
        .slice(0, repositoriesPerDirection);
      if (repositories.length < repositoriesPerDirection) {
        throw new Error(
          `${direction}: ${repositories.length} geeignete Repositories, ${repositoriesPerDirection} benötigt`,
        );
      }
      const selectedSymbols = repositories.map((repository) => repository.symbols[0]);
      const counts = new Map(repositories.map((repository) => [repository.repository, 1]));
      const remaining = repositories
        .flatMap((repository) => repository.symbols.slice(1))
        .sort(
          (left, right) =>
            rankSymbol(left).localeCompare(rankSymbol(right)) ||
            left.symbolId.localeCompare(right.symbolId),
        );
      for (const symbol of remaining) {
        if (selectedSymbols.length >= perDirection) break;
        const repository = symbol.identity.repository;
        const count = counts.get(repository) ?? 0;
        if (count >= maxSelectedPerRepository) continue;
        selectedSymbols.push(symbol);
        counts.set(repository, count + 1);
      }
      if (selectedSymbols.length < perDirection) {
        throw new Error(
          `${direction}: Repository-Grenzen liefern ${selectedSymbols.length} von ${perDirection} benötigten Hauptsymbolen`,
        );
      }
      const selectedIds = new Set(selectedSymbols.map((symbol) => symbol.symbolId));
      const reserveSymbols = remaining
        .filter((symbol) => !selectedIds.has(symbol.symbolId))
        .slice(0, options.reservePerDirection);
      if (reserveSymbols.length < options.reservePerDirection) {
        throw new Error(
          `${direction}: Die ${repositoriesPerDirection} ertragreichsten Repositories liefern nur ${selectedSymbols.length + reserveSymbols.length} von ${needed} Haupt- und Reservesymbolen`,
        );
      }
      orderedSymbols = [...selectedSymbols, ...reserveSymbols];
    } else {
      const ranked = candidates
        .map((symbol) => ({ symbol, rank: rankSymbol(symbol) }))
        .sort(
          (left, right) =>
            left.rank.localeCompare(right.rank) ||
            left.symbol.symbolId.localeCompare(right.symbol.symbolId),
        );
      if (directionCap !== undefined) {
        const counts = new Map<string, number>();
        orderedSymbols = [];
        for (const { symbol } of ranked) {
          if (orderedSymbols.length >= needed) break;
          const repository = symbol.identity.repository;
          const count = counts.get(repository) ?? 0;
          if (count >= directionCap) continue;
          orderedSymbols.push(symbol);
          counts.set(repository, count + 1);
        }
        if (orderedSymbols.length < needed)
          throw new Error(
            `${direction}: Höchstens ${directionCap} Symbole pro Repository liefern ${orderedSymbols.length} von ${needed} benötigten Symbolen`,
          );
      } else {
        orderedSymbols = ranked.slice(skip, skip + needed).map(({ symbol }) => symbol);
        if (orderedSymbols.length < needed)
          throw new Error(
            `${direction}: ${candidates.length} geeignete Symbole, ${skip + needed} benötigt`,
          );
      }
    }
    const entries = orderedSymbols.map(
      (symbol): MigrationCorpusEntry => ({
        symbolId: symbol.symbolId,
        direction,
        datasetId: symbol.datasetId,
        evidenceSha256: stableJsonSha256({
          provenance: symbol.provenance,
          qualification: symbol.qualification,
          sizeGate: symbol.sizeGate,
          sealId: symbol.sealId,
        }),
        sealId: symbol.sealId,
      }),
    );
    selected.push(...entries.slice(0, perDirection));
    reserve.push(...entries.slice(perDirection));
  }
  return {
    schemaVersion: MIGRATION_CORPUS_SCHEMA,
    seed: options.seed,
    registrySha256,
    inventorySha256: migrationInventoryEvidenceSha256(options.inventory),
    directions: [...options.directions],
    requirements: { qualification: "eligible", frameworkReadiness: "sealed", sizeGate: "safe" },
    ...(options.repositorySampling ? { sampling: options.repositorySampling } : {}),
    ...(skip > 0 ? { skipPerDirection: skip } : {}),
    ...(typeof cap === "number" ? { capPerRepository: cap } : {}),
    ...(typeof options.perDirection === "number"
      ? {}
      : { nPerDirection: perDirectionRecord(options.perDirection, options.directions) }),
    ...(cap === undefined || typeof cap === "number"
      ? {}
      : { capPerRepositoryPerDirection: perDirectionRecord(cap, options.directions) }),
    ...(excluded.size > 0 ? { excludedSymbolIds: [...excluded].sort() } : {}),
    ...(excluded.size > 0 && options.excludeSymbolsSha256
      ? { excludedSymbolsSha256: options.excludeSymbolsSha256 }
      : {}),
    selected,
    reserve,
  };
}

function perDirectionRecord(
  value: Readonly<Partial<Record<MigrationDirectionId, number>>>,
  directions: readonly MigrationDirectionId[],
): Partial<Record<MigrationDirectionId, number>> {
  return Object.fromEntries(directions.map((direction) => [direction, value[direction]]));
}
