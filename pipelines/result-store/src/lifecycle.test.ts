import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "cli.ts");
const temporaryRoots: string[] = [];
const SERIALIZE_OOM_PRELOAD = "serialize-oom.preload.ts";

// Ab 2 GiB scheitert Database.serialize() mit „Out of memory“; Snapshots dürfen es nicht nutzen.
function simulateSerializeOutOfMemory(root: string): void {
  fs.writeFileSync(
    path.join(root, SERIALIZE_OOM_PRELOAD),
    `import { Database } from "bun:sqlite";
Database.prototype.serialize = function () {
  throw new Error("Out of memory");
};
`,
  );
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function run(root: string, ...arguments_: string[]): string {
  const {
    RESULTS_DB: _resultsDb,
    RESULT_ARTIFACTS_ROOT: _artifactRoot,
    RESULT_OUTBOX_ROOT: _outboxRoot,
    ...environment
  } = process.env;
  const preload = path.join(root, SERIALIZE_OOM_PRELOAD);
  const bunArguments = fs.existsSync(preload) ? ["--preload", preload, cli] : [cli];
  return execFileSync("bun", [...bunArguments, ...arguments_], {
    encoding: "utf8",
    env: {
      ...environment,
      MA_DATA_ROOT: root,
    },
    maxBuffer: 16 * 1024 * 1024,
  });
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("Corpus-Ingestion und Checkpoint", () => {
  test("übernimmt einen Corpus und erzeugt einen vollständig geprüften lokalen Checkpoint", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "result-store-lifecycle-"));
    temporaryRoots.push(root);
    simulateSerializeOutOfMemory(root);
    const migrations = path.join(root, "decisions", "candidates", "version-migrations");
    const corpusRoot = path.join(migrations, "vue-2-to-3");
    const symbolId = "S1:src/useCounter.ts#useCounter";
    writeJson(path.join(corpusRoot, "corpus.json"), {
      schemaVersion: "test-corpus-v1",
      aggregateSha256: "a".repeat(64),
      symbols: [
        {
          repo: "example/repository",
          symbolId,
          stufe: "S1",
          entryPath: "src/useCounter.ts",
          status: "qualified",
          featureSha256: "d".repeat(64),
          features: {
            schemaVersion: "symbol-features-v1",
            locEntry: 20,
            locBundle: 30,
            physicalLocBundle: 32,
            sourceFiles: 2,
            testLoc: 12,
            testFiles: 1,
            numTests: 2,
            numAssertions: 4,
            cyclomaticApprox: 2,
            closureDepth: 1,
            firstPartyDependencies: 1,
            thirdPartyDependencies: 0,
            frameworkCoupledDependencies: 0,
            mocksOnClosure: 0,
            markers: ["reaktivitaet"],
            coverageStatementsPct: 80,
            coverageBranchesPct: 75,
            coverageStatus: "measured",
          },
        },
      ],
    });
    writeJson(path.join(corpusRoot, "eligibility", "example__repository", "result.json"), {
      status: "eligible",
      checkedAt: "2026-07-27T00:00:00.000Z",
      task: {
        repo: "example/repository",
        symbolId,
        stufe: "S1",
        entryPath: "src/useCounter.ts",
      },
    });
    const index = path.join(migrations, "dataset-index.json");
    writeJson(index, {
      schemaVersion: "test-dataset-index-v1",
      aggregateSha256: "b".repeat(64),
      counts: { symbols: 1 },
    });

    const ingestion = run(
      root,
      "ingest-corpus",
      `--root=${corpusRoot}`,
      `--index=${index}`,
      `--git-sha=${"c".repeat(40)}`,
      "--git-dirty=false",
    );
    expect(ingestion).toContain("Corpus-Receipt geschrieben:");
    const status = run(root, "status");
    expect(status).toContain('"documents": 3');
    expect(status).toContain('"artifacts": 3');
    expect(status).toContain('"research_symbols": 1');
    expect(status).toContain('"symbol_features": 1');
    expect(status).toContain('"eligibility_evaluations": 1');

    const receiptDirectory = path.join(root, "receipts", "corpora");
    const receipts = fs.readdirSync(receiptDirectory);
    expect(receipts).toHaveLength(1);
    const receipt = JSON.parse(fs.readFileSync(path.join(receiptDirectory, receipts[0]), "utf8"));
    expect(receipt.schemaVersion).toBe("result-store-corpus-ingestion-receipt-v1");
    expect(receipt.git).toEqual({ sha: "c".repeat(40), dirty: false });
    expect(receipt.import.importedFiles).toBe(3);

    expect(fs.existsSync(path.join(root, "checkpoints", ".checkpoint-due.json"))).toBe(true);
    const checkpointOutput = run(root, "checkpoint", "--if-due", "--reason=test", "--local-only");
    expect(checkpointOutput).toContain("Checkpoint fällig:");
    expect(checkpointOutput).toContain("Checkpoint vollständig:");
    expect(checkpointOutput).toContain("Artefakte gehasht: 3, aus Hash-Cache bestätigt: 0");
    const checkpointDirectories = fs
      .readdirSync(path.join(root, "checkpoints"))
      .filter((entry) => !entry.startsWith("."));
    expect(checkpointDirectories).toHaveLength(1);
    const checkpointDirectory = path.join(root, "checkpoints", checkpointDirectories[0]);
    const report = JSON.parse(
      fs.readFileSync(path.join(checkpointDirectory, "checkpoint.json"), "utf8"),
    );
    const snapshot = fs.readFileSync(path.join(checkpointDirectory, "results.sqlite"));
    expect(report.schemaVersion).toBe("result-store-checkpoint-v1");
    expect(report.reason).toBe("test");
    expect(report.inventory.artifacts).toBe(3);
    expect(report.verification.hashVerified).toBe(3);
    expect(report.remote.status).toBe("skipped");
    expect(createHash("sha256").update(snapshot).digest("hex")).toBe(report.snapshot.sha256);
    expect(report.snapshot.byteLen).toBe(snapshot.byteLength);
    expect(fs.statSync(path.join(checkpointDirectory, "results.sqlite")).mode & 0o777).toBe(0o600);
    const snapshotArtifacts = execFileSync(
      "bun",
      [
        "-e",
        'const { Database } = require("bun:sqlite"); const db = new Database(process.argv[1], { readonly: true }); console.log(db.query("SELECT COUNT(*) AS n FROM artifacts").get().n);',
        path.join(checkpointDirectory, "results.sqlite"),
      ],
      { encoding: "utf8" },
    );
    expect(snapshotArtifacts.trim()).toBe("3");

    expect(run(root, "checkpoint", "--if-due", "--local-only")).toContain(
      "Kein Checkpoint fällig:",
    );
    const cached = run(root, "checkpoint", "--local-only", "--hash-cache", "--no-prune");
    expect(cached).toContain("Artefakte gehasht: 0, aus Hash-Cache bestätigt: 3");
    const full = run(root, "checkpoint", "--local-only", "--no-prune");
    expect(full).toContain("Artefakte gehasht: 3, aus Hash-Cache bestätigt: 0");

    expect(run(root, "backup")).toContain("Konsistenter SQLite-Snapshot geschrieben:");
    const backupDirectory = path.join(root, "backups");
    const backups = fs.readdirSync(backupDirectory).sort();
    expect(backups).toHaveLength(2);
    const [backupFile, checksumFile] = backups;
    expect(checksumFile).toBe(`${backupFile}.sha256`);
    const backupDigest = createHash("sha256")
      .update(fs.readFileSync(path.join(backupDirectory, backupFile)))
      .digest("hex");
    expect(fs.readFileSync(path.join(backupDirectory, checksumFile), "utf8")).toBe(
      `${backupDigest}  ${backupFile}\n`,
    );
  });
});
