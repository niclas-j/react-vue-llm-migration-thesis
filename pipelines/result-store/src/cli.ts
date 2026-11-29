import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "bun:sqlite";
import {
  flag,
  hasFlag,
  hashFile,
  positional,
  writeFileAtomic,
} from "../../experiment-core/src/index.js";
import { createCheckpoint } from "./checkpoint";
import {
  checkpointDue,
  formatPruneResult,
  markCheckpointDue,
  pruneCheckpoints,
} from "./checkpoint-policy";
import { corpusImportRoots, writeCorpusIngestionReceipt } from "./corpus-ingestion";
import { checkpoint, openDatabase, snapshotDatabase } from "./database";
import type { ImportRoot } from "./discovery";
import {
  persistClassificationAnnotation,
  persistDiagnosisRequestAnnotation,
} from "./fault-classification-annotation";
import { categorizeStoredRuns } from "./fault-classification-service";
import { categorizeRunFile, type StoredClassification } from "./fault-classification-store";
import { explainedObservationIds } from "./fault-categorizer";
import { importLegacyData } from "./importer";
import { applyRunSupersession } from "./run-supersession";
import { resultStorePaths } from "./paths";
import { exportReExecInput, ingestReExecResults } from "./re-exec";
import { ingestResultBundle } from "./result-bundle-ingestion";
import { annotateThinkingProvenance } from "./thinking-provenance-service";
import { verifyStore } from "./verify";

const ANNOTATE_THINKING_HELP = `annotate-thinking — Annotation thinking-provenance/thinking-provenance-v1 je Run

Liest je LLM-Aufruf den Rohdump aus dem Artefaktspeicher (Zuordnung über requestId) und schreibt
gesendete Denk-Felder, wirksame Denkstufe, Denk-/sichtbare Tokens samt Methode und Run-Summen in
die Tabelle annotations. Rohdaten (runs, llm_calls, Artefakte) bleiben unverändert. Bearbeitet nur
Runs ohne Annotation der aktuellen Engine-Version.

Optionen:
  --experiment=<id>          nur dieses Experiment
  --experiment-like=<muster> SQL-LIKE auf runs.experiment_id (z. B. 'framework130x2v43s65x2%')
  --run=<id,…>               nur diese Run-IDs
  --limit=<n>                höchstens n Runs
  --include-current          auch Runs mit aktueller Annotation neu berechnen
  --dry-run                  Store nur lesen; Annotationen als JSONL ins Arbeitsverzeichnis
  --work=<dir>               Arbeitsverzeichnis (Default: $HARNESS_TMPDIR bzw. /var/tmp)
  --help                     diese Hilfe, ohne Lauf

Tokenizer: gepinnte HF-Dateien unter $MA_DATA_ROOT/cache/tokenizers (Nachladen per uv-Skript
scripts/thinking-tokenize.py).`;

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const paths = resultStorePaths();
const [command = "status", ...args] = process.argv.slice(2);

function flags(name: string): string[] {
  return args
    .filter((argument) => argument.startsWith(`--${name}=`))
    .map((argument) => argument.slice(name.length + 3));
}

/** Pfadargument entweder als `--name=…` oder als Positionsargument. */
function pathArgument(name: string): string {
  return path.resolve(flag(name, args) ?? positional(args) ?? "");
}

async function withDatabase<T>(run: (sqlite: Database) => Promise<T> | T): Promise<T> {
  const sqlite = openDatabase(paths.database);
  try {
    return await run(sqlite);
  } finally {
    sqlite.close();
  }
}

async function main(): Promise<void> {
  if (command === "ingest-bundle") {
    const bundleRoot = pathArgument("root");
    if (!bundleRoot || !fs.existsSync(bundleRoot)) {
      throw new Error(
        "ingest-bundle benötigt --root=/absoluter/pfad/zum/result-bundle " +
          "[--expect-config=/pfad/zur/experiment.json]",
      );
    }
    const expectConfig = flag("expect-config", args);
    if (expectConfig && !fs.existsSync(expectConfig)) {
      throw new Error(`--expect-config verweist auf keine Datei: ${expectConfig}`);
    }
    await withDatabase(async (sqlite) => {
      const result = await ingestResultBundle({
        sqlite,
        paths,
        repoRoot,
        bundleRoot,
        ...(expectConfig ? { expectConfigPath: expectConfig } : {}),
      });
      checkpoint(sqlite);
      console.log(
        `Result-Bundle ${result.experimentId} ingestiert: ` +
          `${result.importSummary.importedRuns} neue Läufe, ` +
          `${result.importSummary.importedFiles} neue Dateien, ` +
          `${result.importSummary.duplicateFiles} bereits bekannt.`,
      );
      console.log(
        `${result.receiptReused ? "Vorhandenes" : "Neues"} Receipt: ${result.receiptPath}`,
      );
      if (result.experimentOutboxPath) {
        console.log(`Planartefakte in der Outbox: ${result.experimentOutboxPath}`);
      }
      if (result.supersession.totalSuperseded) {
        console.log(
          `Ersetzte Läufe in ${result.experimentId}: ` +
            `${result.supersession.totalSuperseded} insgesamt, ` +
            `${result.supersession.supersededRuns} neu zugeordnet.`,
        );
      }
    });
    return;
  }

  if (command === "categorize-run") {
    const resultFile = pathArgument("file");
    const stored = categorizeRunFile(resultFile);
    let database:
      | {
          annotationId: number | null;
          diagnosisRequestAnnotationId: number | null;
          persisted: boolean;
          diagnosisRequestPersisted: boolean;
          linkedRunId: number | null;
        }
      | undefined;
    if (!hasFlag("no-db", args)) {
      await withDatabase((sqlite) => {
        const annotation = persistClassificationAnnotation(sqlite, stored.classification);
        const diagnosisRequestAnnotation = stored.diagnosisRequest
          ? persistDiagnosisRequestAnnotation(
              sqlite,
              stored.classification,
              stored.diagnosisRequest,
            )
          : null;
        const linkedRun = sqlite
          .query("SELECT id FROM runs WHERE record_sha256=?")
          .get(stored.classification.input.sha256) as { id: number } | null;
        checkpoint(sqlite);
        database = {
          annotationId: annotation.annotationId,
          diagnosisRequestAnnotationId: diagnosisRequestAnnotation?.annotationId ?? null,
          persisted: annotation.persisted,
          diagnosisRequestPersisted: diagnosisRequestAnnotation?.persisted ?? false,
          linkedRunId: linkedRun?.id ?? null,
        };
      });
    }
    const explainedObservations = explainedObservationIds(stored.classification.faults).size;
    console.log(
      JSON.stringify(
        {
          classificationId: stored.classification.classificationId,
          validity: stored.classification.validity.code,
          outcome: stored.classification.outcome.code,
          deterministicFaults: stored.classification.faults.map(
            (fault) => `${fault.family}/${fault.subtype ?? "—"}`,
          ),
          observations: stored.classification.evidence.observations.length,
          explainedObservations,
          unresolvedObservations:
            stored.classification.evidence.observations.length - explainedObservations,
          llmRootCause: stored.classification.nextStages.llmRootCause.status,
          limitations: stored.classification.limitations,
          classificationPath: stored.classificationPath,
          diagnosisRequestPath: stored.diagnosisRequestPath,
          reused: stored.reused,
          database,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "categorize-runs") {
    await withDatabase((sqlite) => {
      const summary = categorizeStoredRuns(sqlite, {
        experimentId: flag("experiment", args) ?? flag("experiment-id", args),
        includeCurrent: hasFlag("include-current", args),
      });
      checkpoint(sqlite);
      console.log(
        `Klassifikation abgeschlossen: ${summary.selectedRuns} Runs ausgewählt ` +
          `(zusätzlich ${summary.supersededRuns} ersetzte), ` +
          `${summary.persistedClassifications} Klassifikationen und ` +
          `${summary.persistedDiagnosisRequests} Diagnoseaufträge neu gespeichert, ` +
          `${summary.reusedClassifications} Klassifikationen wiederverwendet.`,
      );
    });
    return;
  }

  if (command === "annotate-thinking") {
    if (hasFlag("help", args)) {
      console.log(ANNOTATE_THINKING_HELP);
      return;
    }
    const runIds = flags("run")
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => {
        const id = Number(value);
        if (!Number.isInteger(id)) throw new Error(`Ungültige Lauf-ID: ${value}`);
        return id;
      });
    const limit = flag("limit", args);
    const dryRun = hasFlag("dry-run", args);
    const workDir = path.resolve(
      flag("work", args) ??
        path.join(process.env.HARNESS_TMPDIR ?? "/var/tmp", `thinking-provenance-${process.pid}`),
    );
    const sqlite = openDatabase(paths.database, dryRun);
    try {
      const summary = annotateThinkingProvenance(sqlite, {
        experimentId: flag("experiment", args),
        experimentLike: flag("experiment-like", args),
        runIds,
        limit: limit === undefined ? undefined : Number(limit),
        includeCurrent: hasFlag("include-current", args),
        dryRun,
        workDir,
        log: (line) => console.error(line),
      });
      if (!dryRun) checkpoint(sqlite);
      console.log(JSON.stringify(summary, null, 2));
    } finally {
      sqlite.close();
    }
    return;
  }

  if (command === "init") {
    await withDatabase((sqlite) => {
      checkpoint(sqlite);
      console.log(`Result-Store initialisiert: ${paths.database}`);
      console.log(`Artefaktspeicher: ${paths.artifacts}`);
    });
    return;
  }

  if (command === "import" || command === "ingest-run" || command === "ingest-corpus") {
    await withDatabase(async (sqlite) => {
      let roots: ImportRoot[] | undefined;
      let corpusInputs: ReturnType<typeof corpusImportRoots> | null = null;
      let liveClassification: StoredClassification | null = null;
      let liveResult: Record<string, any> | null = null;
      if (command === "ingest-run") {
        const resultFile = pathArgument("file");
        if (
          !resultFile ||
          path.basename(resultFile) !== "run-result.json" ||
          !fs.existsSync(resultFile)
        ) {
          throw new Error("ingest-run benötigt --file=/absoluter/pfad/run-result.json");
        }
        const runDir = path.dirname(resultFile);
        const parsedResult = JSON.parse(fs.readFileSync(resultFile, "utf8")) as Record<string, any>;
        liveResult = parsedResult;
        liveClassification = categorizeRunFile(resultFile);
        const experimentId = parsedResult.experiment?.id ?? path.basename(path.dirname(runDir));
        roots = [
          {
            origin: "live-run",
            root: runDir,
            logicalPrefix: path.join("runs", experimentId, path.basename(runDir)),
            mode: "tree",
          },
        ];
      } else if (command === "ingest-corpus") {
        corpusInputs = corpusImportRoots(flags("root"), flag("index", args));
        roots = corpusInputs.roots;
      }
      const summary = await importLegacyData({
        sqlite,
        paths,
        repoRoot,
        roots,
        mode:
          command === "ingest-run"
            ? "live-run"
            : command === "ingest-corpus"
              ? "corpus-refresh"
              : "legacy-import",
      });
      // Nach einem Vollimport wird die Ersetzung global neu abgeleitet: sie hängt nur an den
      // Daten, nicht an der Reihenfolge der Ingestionen.
      const supersession = command === "import" ? applyRunSupersession(sqlite) : null;
      let classificationSummary: ReturnType<typeof categorizeStoredRuns> | null = null;
      if (command === "ingest-run" && liveClassification && liveResult) {
        const classification = persistClassificationAnnotation(
          sqlite,
          liveClassification.classification,
        );
        const diagnosisRequest =
          liveClassification.diagnosisRequest === null
            ? null
            : persistDiagnosisRequestAnnotation(
                sqlite,
                liveClassification.classification,
                liveClassification.diagnosisRequest,
              );
        classificationSummary = {
          selectedRuns: 1,
          supersededRuns: 0,
          persistedClassifications: Number(classification.persisted),
          reusedClassifications: Number(!classification.persisted),
          persistedDiagnosisRequests: Number(diagnosisRequest?.persisted ?? false),
          reusedDiagnosisRequests: Number(diagnosisRequest ? !diagnosisRequest.persisted : false),
        };
      } else if (command === "import") {
        classificationSummary = categorizeStoredRuns(sqlite);
      }
      checkpoint(sqlite);
      console.log(
        `Import ${summary.batchId} abgeschlossen: ${summary.importedRuns} neue Läufe, ` +
          `${summary.importedFiles} neue Quelldateien, ${summary.duplicateFiles} bereits bekannt, ` +
          `${summary.artifactsCreated} neue Objekte.`,
      );
      if (supersession) {
        console.log(
          `Ersetzte Läufe: ${supersession.totalSuperseded} insgesamt, ` +
            `${supersession.supersededRuns} neu zugeordnet.`,
        );
      }
      if (classificationSummary) {
        console.log(
          `Fehlerklassifikation: ${classificationSummary.persistedClassifications} neu, ` +
            `${classificationSummary.reusedClassifications} wiederverwendet, ` +
            `${classificationSummary.persistedDiagnosisRequests} neue deferierbare Diagnoseaufträge.`,
        );
      }
      if (corpusInputs) {
        const receipt = writeCorpusIngestionReceipt({
          paths,
          inputs: corpusInputs.inputs,
          datasetIndex: corpusInputs.index,
          summary,
          gitSha: flag("git-sha", args),
          gitDirty:
            flag("git-dirty", args) === undefined ? undefined : flag("git-dirty", args) === "true",
        });
        console.log(`Corpus-Receipt geschrieben: ${receipt.path}`);
      }
    });
    return;
  }

  if (command === "checkpoint") {
    if (positional(args) === "prune") {
      console.log(
        formatPruneResult(
          pruneCheckpoints(paths.checkpoints, { dryRun: hasFlag("dry-run", args) }),
        ),
      );
      return;
    }
    const localOnly = hasFlag("local-only", args);
    if (hasFlag("if-due", args)) {
      const due = checkpointDue(paths.checkpoints, { localOnly });
      if (!due.due) {
        console.log(`Kein Checkpoint fällig: ${due.reason}`);
        return;
      }
      console.log(`Checkpoint fällig: ${due.reason}`);
    }
    const result = await createCheckpoint({
      paths,
      repoRoot,
      reason: flag("reason", args) ?? "manual",
      localOnly,
      useHashCache: hasFlag("hash-cache", args),
      prune: !hasFlag("no-prune", args),
    });
    console.log(`Checkpoint vollständig: ${result.directory}`);
    console.log(
      `Artefakte gehasht: ${result.hashCache.hashed}, aus Hash-Cache bestätigt: ${result.hashCache.hits}`,
    );
    console.log(
      result.report.remote.status === "verified"
        ? `Remote-Snapshot verifiziert: ${result.report.remote.snapshotId}`
        : `Remote-Status: ${result.report.remote.status}`,
    );
    if (result.prune) console.log(formatPruneResult(result.prune));
    return;
  }

  if (command === "verify") {
    await withDatabase(async (sqlite) => {
      checkpoint(sqlite);
      const result = await verifyStore(sqlite, paths, hasFlag("full", args));
      console.log(
        `Integrität ok: SQLite=${result.quickCheck}, FK=${result.foreignKeyViolations}, ` +
          `Artefakte=${result.artifacts}, vollständig gehasht=${result.hashVerified}.`,
      );
    });
    return;
  }

  if (command === "backup") {
    await withDatabase(async (sqlite) => {
      checkpoint(sqlite);
      const verification = await verifyStore(sqlite, paths, false);
      const timestamp = new Date().toISOString().replaceAll(":", "-");
      const target = path.join(paths.backups, `${timestamp}-results.sqlite`);
      const temporary = `${target}.tmp-${process.pid}`;
      try {
        snapshotDatabase(sqlite, temporary);
        fs.renameSync(temporary, target);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
      const digest = hashFile(target);
      writeFileAtomic(`${target}.sha256`, `${digest}  ${path.basename(target)}\n`);
      console.log(
        `Konsistenter SQLite-Snapshot geschrieben: ${target} (${verification.artifacts} Artefakte referenziert)`,
      );
    });
    return;
  }

  if (command === "compact") {
    await withDatabase(async (sqlite) => {
      checkpoint(sqlite);
      await verifyStore(sqlite, paths, false);
      const before = fs.statSync(paths.database).size;
      sqlite.exec("VACUUM;");
      checkpoint(sqlite);
      await verifyStore(sqlite, paths, false);
      const after = fs.statSync(paths.database).size;
      console.log(
        `Result-Store kompaktiert: ${before} -> ${after} Bytes ` +
          `(${before - after} Bytes freigegeben).`,
      );
    });
    return;
  }

  if (command === "re-exec-export") {
    const out = flag("out", args);
    if (!out) throw new Error("re-exec-export benötigt --out=<verzeichnis>");
    const runIds = flags("run")
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => {
        const id = Number(value);
        if (!Number.isInteger(id)) throw new Error(`Ungültige Lauf-ID: ${value}`);
        return id;
      });
    const experimentId = flag("experiment", args);
    const extraTests = flag("extra-tests", args);
    await withDatabase((sqlite) => {
      const summary = exportReExecInput({
        sqlite,
        paths,
        outRoot: path.resolve(out),
        ...(runIds.length ? { runIds } : {}),
        ...(experimentId ? { experimentId } : {}),
        ...(extraTests ? { extraTestsRoot: path.resolve(extraTests) } : {}),
      });
      for (const entry of summary.skipped) {
        console.error(`[warnung] Lauf ${entry.runId} übersprungen: ${entry.reason}`);
      }
      console.log(
        `${summary.jobs} Job(s) exportiert, ${summary.skipped.length} übersprungen, ` +
          `${summary.extraTestFiles} Zusatztestdatei(en); inputSha256=${summary.inputSha256}`,
      );
      console.log(summary.inputPath);
    });
    return;
  }

  if (command === "re-exec-ingest") {
    const results = flag("results", args);
    if (!results) throw new Error("re-exec-ingest benötigt --results=<verzeichnis>");
    await withDatabase((sqlite) => {
      const summary = ingestReExecResults({ sqlite, resultsRoot: path.resolve(results) });
      checkpoint(sqlite);
      console.log(
        `${summary.persisted} Annotationen geschrieben, ${summary.reused} bereits vorhanden, ` +
          `${summary.errors.length} Fehler`,
      );
      for (const entry of summary.errors) {
        console.error(`Lauf ${entry.runId}: ${entry.error}`);
      }
      if (summary.errors.length) process.exitCode = 2;
    });
    return;
  }

  if (command === "status") {
    await withDatabase((sqlite) => {
      const counts = sqlite
        .query(
          `SELECT
             (SELECT COUNT(*) FROM runs WHERE superseded_by_run_id IS NULL) AS runs,
             (SELECT COUNT(*) FROM runs WHERE superseded_by_run_id IS NOT NULL)
               AS superseded_runs,
             (SELECT COUNT(*) FROM experiments) AS experiments,
             (SELECT COUNT(*) FROM matrices) AS matrices,
             (SELECT COUNT(*) FROM source_documents) AS documents,
             (SELECT COUNT(*) FROM artifacts) AS artifacts,
             (SELECT COUNT(*) FROM research_symbols) AS research_symbols,
             (SELECT COUNT(*) FROM symbol_features) AS symbol_features,
             (SELECT COUNT(*) FROM eligibility_evaluations) AS eligibility_evaluations,
             (SELECT COUNT(*) FROM ingest_batches) AS ingest_batches,
             (SELECT COALESCE(SUM(byte_len), 0) FROM artifacts) AS artifact_bytes`,
        )
        .get() as Record<string, number>;
      console.log(`Datenbank: ${paths.database}`);
      console.log(`Artefakte: ${paths.artifacts}`);
      console.log(JSON.stringify(counts, null, 2));
    });
    return;
  }

  throw new Error(
    `Unbekannter Befehl "${command}". Erlaubt: annotate-thinking, categorize-run, categorize-runs, init, import, ingest-run, ingest-bundle, ingest-corpus, re-exec-export, re-exec-ingest, verify, backup, checkpoint, compact, status.`,
  );
}

/** Befehle, die den Store verändern; danach ist ein Checkpoint fällig. */
const MUTATING_COMMANDS = new Set([
  "annotate-thinking",
  "categorize-run",
  "categorize-runs",
  "import",
  "ingest-bundle",
  "ingest-corpus",
  "ingest-run",
  "init",
  "re-exec-ingest",
]);

function marksCheckpointDue(): boolean {
  return (
    MUTATING_COMMANDS.has(command) &&
    !hasFlag("dry-run", args) &&
    !hasFlag("help", args) &&
    !hasFlag("no-db", args)
  );
}

main()
  .finally(() => {
    // Auch nach einem Fehler: eine teilweise geschriebene Ingestion soll gesichert werden.
    if (marksCheckpointDue()) markCheckpointDue(paths.checkpoints, command);
  })
  .catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  });
