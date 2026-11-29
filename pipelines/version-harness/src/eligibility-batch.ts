import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "../../experiment-core/src/fs.js";
import type { GitProvenance } from "./provenance.js";
import { type EligibilityArtifact, type EligibilityTask } from "./eligibility.js";
import { qualificationDiskPlan, safeQualificationWorkerCount, type SymbolOut } from "./run.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");

export interface EligibilityBatchRequest {
  repoRoot: string;
  workDir: string;
  dataRoot: string;
  framework: string;
  repo: string;
  symbols: SymbolOut[];
  runnerFallback?: unknown;
  timeoutMs?: number;
  afterTreeSha256: string;
  force: boolean;
  forceSymbolIds?: string[];
  qualificationGit: GitProvenance;
  progress?: boolean;
  collectCoverage?: boolean;
  worker?: {
    index: number;
    total: number;
  };
  disk?: {
    materializedTreeBytes: number;
    reserveBytes: number;
  };
}

export interface EligibilityBatchEntry {
  symbolId: string;
  artifact?: EligibilityArtifact;
  error?: string;
}

export interface EligibilityBatchResponse {
  schemaVersion: "version-eligibility-batch-response-v1";
  workerPid: number;
  startedAt: string;
  finishedAt: string;
  entries: EligibilityBatchEntry[];
  workspace: {
    materializations: number;
    resets: number;
  };
}

export interface EligibilityBatchResult {
  artifacts: Map<string, EligibilityArtifact>;
  errors: Map<string, string>;
  metrics: {
    wallClockMs: number;
    workerProcesses: number;
    symbols: number;
    treeMaterializations: number;
    treeResets: number;
  };
}

export type EligibilityWorkerExecutor = (
  requestPath: string,
  responsePath: string,
) => Promise<number | null>;

let reservedQualificationBytes = 0;

function gibibytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function defaultWorkerExecutor(requestPath: string, responsePath: string): Promise<number | null> {
  return new Promise((resolve) => {
    const executable = path.join(PKG_ROOT, "node_modules", ".bin", "tsx");
    const child = spawn(
      executable,
      [path.join(HERE, "eligibility-batch-worker.ts"), requestPath, responsePath],
      {
        cwd: PKG_ROOT,
        stdio: "inherit",
        env: { ...process.env, CI: "true" },
      },
    );
    child.on("exit", resolve);
    child.on("error", () => resolve(1));
  });
}

/**
 * Hält Symbole mit identischer Testauswahl im selben Worker, damit dessen Gold-Cache erhalten
 * bleibt, und verteilt die Gruppen anschließend größenbalanciert auf die Worker.
 */
export function partitionEligibilitySymbols(
  symbols: SymbolOut[],
  workerCount: number,
): SymbolOut[][] {
  if (!symbols.length) return [];
  const groups = new Map<string, SymbolOut[]>();
  for (const symbol of symbols) {
    const key = JSON.stringify({
      packageRoot: symbol.packageRoot ?? ".",
      testFiles: [...symbol.testFiles].sort(),
    });
    const group = groups.get(key) ?? [];
    group.push(symbol);
    groups.set(key, group);
  }
  const chunks = Array.from(
    { length: Math.min(Math.max(1, workerCount), symbols.length) },
    () => [] as SymbolOut[],
  );
  for (const group of [...groups.values()].sort((a, b) => b.length - a.length)) {
    const target = chunks.reduce((smallest, chunk) =>
      chunk.length < smallest.length ? chunk : smallest,
    );
    target.push(...group);
  }
  return chunks.filter((chunk) => chunk.length > 0);
}

export async function evaluateEligibilityBatched(options: {
  request: Omit<EligibilityBatchRequest, "symbols">;
  symbols: SymbolOut[];
  workerCount: number;
  executeWorker?: EligibilityWorkerExecutor;
}): Promise<EligibilityBatchResult> {
  const started = Date.now();
  for (const scratch of ["qualification-workers", "qualification-runs", "qualification-batches"]) {
    fs.rmSync(path.join(options.request.workDir, scratch), { recursive: true, force: true });
  }
  const disk = qualificationDiskPlan(
    path.join(options.request.workDir, "after"),
    options.workerCount,
  );
  const workerCount = safeQualificationWorkerCount({
    availableBytes: disk.availableBytes - reservedQualificationBytes,
    materializedTreeBytes: disk.materializedTreeBytes,
    requestedWorkers: options.workerCount,
    reserveBytes: disk.reserveBytes,
  });
  if (workerCount < 1) {
    throw new Error(
      `Zu wenig freier Speicher für einen isolierten Qualification-Baum: frei=${gibibytes(disk.availableBytes)}, Baum≈${gibibytes(disk.materializedTreeBytes)}, Reserve=${gibibytes(disk.reserveBytes)}`,
    );
  }
  const reservedBytes = workerCount * disk.materializedTreeBytes;
  reservedQualificationBytes += reservedBytes;
  const chunks = partitionEligibilitySymbols(options.symbols, workerCount);
  if (!chunks.length) {
    reservedQualificationBytes -= reservedBytes;
    return {
      artifacts: new Map(),
      errors: new Map(),
      metrics: {
        wallClockMs: 0,
        workerProcesses: 0,
        symbols: 0,
        treeMaterializations: 0,
        treeResets: 0,
      },
    };
  }

  const batchRoot = path.join(
    options.request.workDir,
    "qualification-batches",
    `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  fs.mkdirSync(batchRoot, { recursive: true });
  const execute = options.executeWorker ?? defaultWorkerExecutor;
  if (options.request.progress !== false) {
    console.error(
      `  Eligibility-Batch startet: ${options.symbols.length} Symbole in ${chunks.length} Workern | Baum≈${gibibytes(disk.materializedTreeBytes)} je Worker | frei=${gibibytes(disk.availableBytes)} | Reserve=${gibibytes(disk.reserveBytes)}`,
    );
    if (workerCount < options.workerCount) {
      console.error(
        `  Eligibility-Parallelität aus Plattenschutz reduziert: ${options.workerCount} -> ${workerCount}`,
      );
    }
  }
  try {
    const settled = await Promise.allSettled(
      chunks.map(async (symbols, index): Promise<EligibilityBatchResponse> => {
        const requestPath = path.join(batchRoot, `request-${index}.json`);
        const responsePath = path.join(batchRoot, `response-${index}.json`);
        writeJsonAtomic(requestPath, {
          ...options.request,
          symbols,
          worker: { index: index + 1, total: chunks.length },
          disk: {
            materializedTreeBytes: disk.materializedTreeBytes,
            reserveBytes: disk.reserveBytes,
          },
        });
        const code = await execute(requestPath, responsePath);
        if (code !== 0 || !fs.existsSync(responsePath)) {
          throw new Error(`Eligibility-Batchworker ${index + 1} endete mit Code ${code ?? 1}`);
        }
        const response = JSON.parse(
          fs.readFileSync(responsePath, "utf8"),
        ) as EligibilityBatchResponse;
        if (response.schemaVersion !== "version-eligibility-batch-response-v1") {
          throw new Error(`Eligibility-Batchworker ${index + 1} lieferte ein unbekanntes Schema`);
        }
        return response;
      }),
    );
    const failed = settled.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed) throw failed.reason;
    const responses = settled.map(
      (result) => (result as PromiseFulfilledResult<EligibilityBatchResponse>).value,
    );
    const artifacts = new Map<string, EligibilityArtifact>();
    const errors = new Map<string, string>();
    for (const response of responses) {
      for (const entry of response.entries) {
        if (entry.artifact) artifacts.set(entry.symbolId, entry.artifact);
        else errors.set(entry.symbolId, entry.error ?? "Eligibility-Worker lieferte kein Ergebnis");
      }
    }
    return {
      artifacts,
      errors,
      metrics: {
        wallClockMs: Date.now() - started,
        workerProcesses: chunks.length,
        symbols: options.symbols.length,
        treeMaterializations: responses.reduce(
          (sum, response) => sum + response.workspace.materializations,
          0,
        ),
        treeResets: responses.reduce((sum, response) => sum + response.workspace.resets, 0),
      },
    };
  } finally {
    fs.rmSync(batchRoot, { recursive: true, force: true });
    reservedQualificationBytes -= reservedBytes;
  }
}

export function eligibilityTask(
  request: EligibilityBatchRequest,
  symbol: SymbolOut,
): EligibilityTask {
  return {
    framework: request.framework,
    repo: request.repo,
    symbolId: symbol.id,
  };
}
