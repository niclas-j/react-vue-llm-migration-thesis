import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import { persistVersionedAnnotation } from "./fault-classification-annotation";
import { resultStorePaths } from "./paths";
import {
  annotateCall,
  buildAnnotation,
  summarizeDump,
  THINKING_PROVENANCE_ENGINE_VERSION,
  THINKING_PROVENANCE_KIND,
  tokenizerFor,
  TOKENIZER_REGISTRY,
  type CallInput,
  type DumpSummary,
  type Recount,
  type ThinkingProvenanceAnnotation,
  type TokenizerSpec,
} from "./thinking-provenance";

const helperScript = path.resolve(import.meta.dir, "..", "scripts", "thinking-tokenize.py");

export interface ThinkingProvenanceOptions {
  experimentId?: string;
  experimentLike?: string;
  runIds?: number[];
  limit?: number;
  includeCurrent?: boolean;
  dryRun?: boolean;
  workDir: string;
  artifactRoot?: string;
  cacheRoot?: string;
  batchSize?: number;
  log?: (line: string) => void;
}

export interface ThinkingProvenanceSummary {
  selectedRuns: number;
  persisted: number;
  reused: number;
  calls: number;
  callsWithoutDump: number;
  methods: Record<string, number>;
  efforts: Record<string, number>;
  flags: Record<string, number>;
  dryRunOutput: string | null;
}

interface RunRow {
  id: number;
  record_sha256: string;
  thinking: string | null;
  logical_path: string;
}

interface CallRow {
  call_index: number;
  model: string | null;
  finish_reason: string | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  raw_json: string;
}

interface DumpRow {
  artifact_sha256: string;
  storage_path: string;
}

/** Tokenizer-Helfer; `THINKING_TOKENIZE_COMMAND` (JSON-Array) ersetzt ihn in Tests. */
function helperCommand(): string[] {
  const override = process.env.THINKING_TOKENIZE_COMMAND;
  if (override) return JSON.parse(override) as string[];
  return ["uv", "run", "--quiet", "--script", helperScript];
}

function runHelper(mode: "fetch" | "count", jobsFile: string): string {
  const command = [...helperCommand(), mode, jobsFile];
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(
      `Tokenizer-Helfer (${mode}) fehlgeschlagen: ${result.stderr.toString().trim() || result.exitCode}`,
    );
  }
  return result.stdout.toString();
}

function helperHeader(cacheRoot: string, specs: TokenizerSpec[]): string {
  const tokenizers: Record<string, unknown> = {};
  for (const spec of specs) {
    tokenizers[spec.key] = { repo: spec.repo, revision: spec.revision, files: spec.files };
  }
  return JSON.stringify({ cacheRoot, tokenizers });
}

function bump(counts: Record<string, number>, key: string, by = 1): void {
  counts[key] = (counts[key] ?? 0) + by;
}

function selectRuns(sqlite: Database, options: ThinkingProvenanceOptions): RunRow[] {
  const predicates = ["1 = 1"];
  const bindings: Array<string | number> = [];
  if (options.experimentId) {
    predicates.push("run.experiment_id = ?");
    bindings.push(options.experimentId);
  }
  if (options.experimentLike) {
    predicates.push("run.experiment_id LIKE ?");
    bindings.push(options.experimentLike);
  }
  if (options.runIds?.length) {
    predicates.push(`run.id IN (${options.runIds.map(() => "?").join(", ")})`);
    bindings.push(...options.runIds);
  }
  if (!options.includeCurrent) {
    predicates.push(
      `NOT EXISTS (
        SELECT 1 FROM annotations AS annotation
        WHERE annotation.entity_type = 'run-result'
          AND annotation.kind = ?
          AND annotation.entity_key = run.record_sha256
          AND json_extract(annotation.value_json, '$.engine.version') = ?
      )`,
    );
    bindings.push(THINKING_PROVENANCE_KIND, THINKING_PROVENANCE_ENGINE_VERSION);
  }
  const limit = options.limit ? `LIMIT ${Math.floor(options.limit)}` : "";
  return sqlite
    .query(
      `SELECT run.id, run.record_sha256, run.thinking, document.logical_path
       FROM runs AS run
       JOIN source_documents AS document ON document.id = run.raw_document_id
       WHERE ${predicates.join(" AND ")}
       ORDER BY run.id
       ${limit}`,
    )
    .all(...bindings) as RunRow[];
}

interface PreparedCall {
  input: CallInput;
  dumpPath: string | null;
  spec: TokenizerSpec | null;
  templateEfforts: string[] | null;
}

interface PreparedRun {
  run: RunRow;
  calls: PreparedCall[];
}

function prepareRun(
  sqlite: Database,
  run: RunRow,
  artifactRoot: string,
  callsQuery: ReturnType<Database["query"]>,
  dumpsQuery: ReturnType<Database["query"]>,
): PreparedRun {
  const prefix = `${path.posix.dirname(run.logical_path)}/raw/llm/`;
  const dumpRows = dumpsQuery.all(prefix, `${prefix.slice(0, -1)}0`) as DumpRow[];
  const byRequestId = new Map<string, { summary: DumpSummary; file: string }>();
  const byLabel = new Map<string, Array<{ summary: DumpSummary; file: string }>>();
  const seen = new Set<string>();
  for (const row of dumpRows) {
    if (seen.has(row.artifact_sha256)) continue;
    seen.add(row.artifact_sha256);
    const file = path.join(artifactRoot, row.storage_path);
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const summary = summarizeDump(row.artifact_sha256, parsed);
    if (summary.status !== "success") continue;
    if (summary.requestId) byRequestId.set(summary.requestId, { summary, file });
    if (summary.label) {
      const list = byLabel.get(summary.label) ?? [];
      list.push({ summary, file });
      byLabel.set(summary.label, list);
    }
  }
  const rows = callsQuery.all(run.id) as CallRow[];
  const calls = rows.map((row) => {
    const raw = JSON.parse(row.raw_json) as Record<string, any>;
    const requestId = typeof raw.requestId === "string" ? raw.requestId : null;
    let match = requestId ? byRequestId.get(requestId) : undefined;
    if (!match && typeof raw.label === "string") {
      const candidates = byLabel.get(raw.label) ?? [];
      if (candidates.length === 1) match = candidates[0];
    }
    const dump = match?.summary ?? null;
    const spec = tokenizerFor(dump?.model ?? row.model);
    const kwargs = dump?.request.chat_template_kwargs as Record<string, unknown> | undefined;
    const templateEfforts =
      spec?.templateEffort && kwargs && kwargs.enable_thinking !== false
        ? spec.templateEffort.levels
        : null;
    const input: CallInput = {
      callIndex: row.call_index,
      model: row.model,
      finishReason: row.finish_reason,
      outputTokens: row.output_tokens,
      providerReasoningTokens: row.reasoning_tokens,
      callRecordEffort:
        typeof raw.reasoningEffortEffective === "string" ? raw.reasoningEffortEffective : null,
      requestId,
      runThinking: run.thinking,
      dump,
    };
    return { input, dumpPath: match?.file ?? null, spec, templateEfforts };
  });
  return { run, calls };
}

function recountBatch(
  prepared: PreparedRun[],
  workDir: string,
  cacheRoot: string,
): Map<string, Recount> {
  const jobs: string[] = [];
  const specs = new Map<string, TokenizerSpec>();
  for (const { run, calls } of prepared) {
    for (const call of calls) {
      if (!call.spec || !call.dumpPath) continue;
      specs.set(call.spec.key, call.spec);
      jobs.push(
        JSON.stringify({
          id: `${run.id}:${call.input.callIndex}`,
          dump: call.dumpPath,
          tokenizer: call.spec.key,
          templateEfforts: call.templateEfforts,
        }),
      );
    }
  }
  const results = new Map<string, Recount>();
  if (!jobs.length) return results;
  const jobsFile = path.join(workDir, "recount-jobs.jsonl");
  fs.writeFileSync(jobsFile, [helperHeader(cacheRoot, [...specs.values()]), ...jobs].join("\n"));
  const output = runHelper("count", jobsFile);
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as Recount & { id: string };
    results.set(parsed.id, {
      reasoningTokens: parsed.reasoningTokens,
      responseTokens: parsed.responseTokens,
      promptTokensByEffort: parsed.promptTokensByEffort,
      error: parsed.error,
    });
  }
  return results;
}

/** Lädt fehlende Tokenizer-Dateien in den Cache und prüft die gepinnten SHA-256. */
export function fetchTokenizers(workDir: string, cacheRoot: string): void {
  const specs = [
    ...new Map(TOKENIZER_REGISTRY.map((entry) => [entry.spec.key, entry.spec])).values(),
  ];
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, "fetch.jsonl");
  fs.writeFileSync(file, helperHeader(cacheRoot, specs));
  runHelper("fetch", file);
}

export function annotateThinkingProvenance(
  sqlite: Database,
  options: ThinkingProvenanceOptions,
): ThinkingProvenanceSummary {
  const paths = resultStorePaths();
  const artifactRoot = options.artifactRoot ?? paths.artifacts;
  const cacheRoot = options.cacheRoot ?? path.join(paths.root, "cache", "tokenizers");
  const batchSize = options.batchSize ?? 100;
  const log = options.log ?? (() => {});
  fs.mkdirSync(options.workDir, { recursive: true });

  const runs = selectRuns(sqlite, options);
  const summary: ThinkingProvenanceSummary = {
    selectedRuns: runs.length,
    persisted: 0,
    reused: 0,
    calls: 0,
    callsWithoutDump: 0,
    methods: {},
    efforts: {},
    flags: {},
    dryRunOutput: options.dryRun ? path.join(options.workDir, "dry-run-annotations.jsonl") : null,
  };
  if (!runs.length) return summary;
  fetchTokenizers(options.workDir, cacheRoot);
  if (summary.dryRunOutput) fs.writeFileSync(summary.dryRunOutput, "");

  const callsQuery = sqlite.query(
    `SELECT call_index, model, finish_reason, output_tokens, reasoning_tokens, raw_json
     FROM llm_calls WHERE run_id = ? ORDER BY call_index`,
  );
  const dumpsQuery = sqlite.query(
    `SELECT document.artifact_sha256, artifact.storage_path
     FROM source_documents AS document
     JOIN artifacts AS artifact ON artifact.sha256 = document.artifact_sha256
     WHERE document.logical_path >= ? AND document.logical_path < ?
     ORDER BY document.logical_path, document.id`,
  );
  const annotatedAt = new Date().toISOString();

  for (let start = 0; start < runs.length; start += batchSize) {
    const batch = runs.slice(start, start + batchSize);
    const prepared = batch.map((run) =>
      prepareRun(sqlite, run, artifactRoot, callsQuery, dumpsQuery),
    );
    const recounts = recountBatch(prepared, options.workDir, cacheRoot);
    const annotations: ThinkingProvenanceAnnotation[] = prepared.map(({ run, calls }) => {
      const provenance = calls.map((call) =>
        annotateCall(call.input, recounts.get(`${run.id}:${call.input.callIndex}`) ?? null),
      );
      for (const call of provenance) {
        summary.calls += 1;
        if (!call.dumpSha256) summary.callsWithoutDump += 1;
        bump(summary.methods, call.method);
        bump(summary.efforts, call.effortEffective);
        for (const flag of call.flags) bump(summary.flags, flag.split(":")[0]!);
      }
      return buildAnnotation(run.record_sha256, provenance, annotatedAt);
    });
    if (summary.dryRunOutput) {
      fs.appendFileSync(
        summary.dryRunOutput,
        annotations.map((annotation) => `${JSON.stringify(annotation)}\n`).join(""),
      );
    } else {
      sqlite.transaction(() => {
        for (const annotation of annotations) {
          const result = persistVersionedAnnotation({
            sqlite,
            entityKey: annotation.input.runSha256,
            kind: THINKING_PROVENANCE_KIND,
            identityPath: "$.provenanceId",
            identity: annotation.provenanceId,
            value: annotation,
            createdAt: annotation.annotatedAt,
            createdBy: `thinking-provenance@${THINKING_PROVENANCE_ENGINE_VERSION}`,
          });
          if (result.persisted) summary.persisted += 1;
          else summary.reused += 1;
        }
      })();
    }
    log(`${Math.min(start + batchSize, runs.length)}/${runs.length} Runs verarbeitet`);
  }
  return summary;
}
