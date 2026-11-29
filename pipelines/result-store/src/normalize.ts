import { createHash } from "node:crypto";
import * as path from "node:path";
import {
  readJsonFile,
  type ExperimentResultBundleManifest,
} from "../../experiment-core/src/index.js";

export const sha256Text = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

const json = (value: unknown): string | null =>
  value === undefined || value === null ? null : JSON.stringify(value);

function asBoolean(value: unknown): number | null {
  return typeof value === "boolean" ? Number(value) : null;
}

function duration(runtime: Record<string, any>): number | null {
  if (Number.isFinite(runtime.durationMs)) return runtime.durationMs;
  const started = Date.parse(runtime.startedAt ?? "");
  const finished = Date.parse(runtime.finishedAt ?? "");
  return Number.isFinite(started) && Number.isFinite(finished) ? finished - started : null;
}

/** Herkunft eines Containerlaufs (Result-Bundle v3): Datensatz, Config, Prompt, Image. */
export interface BundleProvenance {
  datasetId: string | null;
  datasetBundleSha256: string | null;
  corpusSha256: string | null;
  experimentConfigSha256: string | null;
  promptSha256: string | null;
  bundlePlanSha256: string | null;
  imageDigest: string | null;
  harnessGitSha: string | null;
}

const PROVENANCE_CROSS_CHECKS = [
  "datasetId",
  "datasetBundleSha256",
  "experimentConfigSha256",
  "promptSha256",
] as const;

/**
 * v3-Bundles tragen ihre Provenienz im mitgelieferten Plan; ein vorab bekannter Plan aus der
 * Outbox existiert nicht mehr. Das Result-Manifest bleibt die Bindung — Abweichungen zwischen
 * Plan und Manifest sind ein Fehler, kein stillschweigender Vorrang.
 */
export function readBundleProvenance(
  bundleRoot: string,
  manifest: Pick<
    ExperimentResultBundleManifest,
    | "datasetId"
    | "datasetBundleSha256"
    | "experimentConfigSha256"
    | "promptSha256"
    | "bundlePlanSha256"
    | "imageDigest"
  >,
): BundleProvenance {
  const planPath = path.join(bundleRoot, "bundle", "migration-plan.json");
  const plan = readJsonFile<Record<string, any>>(planPath);
  const planProvenance = (plan.provenance ?? {}) as Record<string, any>;
  for (const field of PROVENANCE_CROSS_CHECKS) {
    const expected = manifest[field];
    const actual = planProvenance[field];
    if (expected !== undefined && actual !== undefined && actual !== expected) {
      throw new Error(
        `Plan-Provenienz widerspricht dem Result-Manifest bei ${field}: ` +
          `Manifest ${expected}, Plan ${actual}`,
      );
    }
  }
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  return {
    datasetId: manifest.datasetId ?? text(planProvenance.datasetId),
    datasetBundleSha256: manifest.datasetBundleSha256 ?? text(planProvenance.datasetBundleSha256),
    corpusSha256: text(planProvenance.corpusSha256),
    experimentConfigSha256:
      manifest.experimentConfigSha256 ?? text(planProvenance.experimentConfigSha256),
    promptSha256: manifest.promptSha256 ?? text(planProvenance.promptSha256),
    bundlePlanSha256: manifest.bundlePlanSha256 ?? null,
    imageDigest: manifest.imageDigest ?? null,
    harnessGitSha: text(planProvenance.harnessGitSha),
  };
}

export interface RunLocation {
  origin: string;
  logicalPath: string;
  sourcePath: string;
}

export interface NormalizedRun {
  values: Record<string, unknown>;
  experiment: Record<string, unknown>;
  calls: Array<Record<string, unknown>>;
  testArtifacts: Array<Record<string, unknown>>;
  testSuiteOutcomes: Array<Record<string, unknown>>;
  coverageProfiles: Array<Record<string, unknown>>;
}

function locationParts(location: RunLocation): {
  batch: string;
  rep: string | null;
  key: string;
} {
  const normalized = location.logicalPath.split(path.sep).join("/");
  const parts = normalized.split("/");
  const runsAt = parts.lastIndexOf("runs");
  const tail = runsAt >= 0 ? parts.slice(runsAt + 1) : parts;
  if (tail[1] === "tasks") {
    return {
      batch: tail[0],
      rep: null,
      key: tail.slice(2, -1).join("__") || path.basename(path.dirname(location.sourcePath)),
    };
  }
  const rep = /^(?:k|r)\d+$/i.test(tail[1] ?? "") ? tail[1] : null;
  return {
    batch: tail[0] || "legacy",
    rep,
    key: tail.at(-2) ?? path.basename(path.dirname(location.sourcePath)),
  };
}

function providerOf(result: Record<string, any>): string | null {
  return (
    result.config?.provider ??
    result.llm?.provider ??
    result.provenance?.provider ??
    (String(result.config?.model ?? "").includes("/") ? "openrouter" : null)
  );
}

function normalizedCalls(result: Record<string, any>, runId = 0): Array<Record<string, unknown>> {
  return (result.llm?.calls ?? []).map((call: Record<string, any>, index: number) => ({
    run_id: runId,
    call_index: index,
    round: call.round ?? call.budgetRound ?? null,
    attempt: call.attempt ?? null,
    provider: call.provider ?? providerOf(result),
    model: call.model ?? result.config?.model ?? null,
    response_model: call.responseModel ?? call.response?.model ?? null,
    response_id: call.responseId ?? call.response?.id ?? null,
    system_fingerprint: call.systemFingerprint ?? call.response?.systemFingerprint ?? null,
    finish_reason: call.finishReason ?? call.finish_reason ?? null,
    duration_ms: call.durationMs ?? call.latencyMs ?? null,
    input_tokens: call.inputTokens ?? call.usage?.inputTokens ?? null,
    output_tokens: call.outputTokens ?? call.usage?.outputTokens ?? null,
    total_tokens: call.totalTokens ?? call.usage?.totalTokens ?? null,
    reasoning_tokens: call.reasoningTokens ?? call.usage?.reasoningTokens ?? null,
    cached_input_tokens: call.cachedInputTokens ?? call.usage?.cachedInputTokens ?? null,
    visible_output_tokens: call.visibleOutputTokens ?? call.usage?.visibleOutputTokens ?? null,
    raw_json: JSON.stringify(call),
  }));
}

export function normalizeRun(
  result: Record<string, any>,
  location: RunLocation,
  recordSha256: string,
  documentId: number,
  ingestedAt: string,
  provenance?: BundleProvenance,
): NormalizedRun {
  const loc = locationParts(location);
  const unifiedRun = result.schemaVersion === "migration-run-result-v1";
  const versionRun = Boolean(result.repo && result.symbol && result.versions);
  const cfg = result.config ?? {};
  const runtime = result.runtime ?? {};
  const experimentId = result.experiment?.id ?? loc.batch;
  const replicate =
    cfg.replicate ??
    result.repetition ??
    result.kIndex ??
    (loc.rep && /^k(\d+)$/i.test(loc.rep) ? Number(loc.rep.slice(1)) : null);
  const rep = loc.rep ?? (replicate ? `k${replicate}` : null);
  const repo = result.repo ?? (unifiedRun ? result.provenance?.repo : null) ?? null;
  const artifactId =
    result.symbol?.id ?? result.artifactId ?? (unifiedRun ? result.taskId : null) ?? loc.key;
  const matrixId = result.matrix?.id ?? cfg.matrixId ?? null;
  const cellId = result.matrix?.cellId ?? cfg.cellId ?? null;
  const startedAt = runtime.startedAt ?? null;
  const finishedAt = runtime.finishedAt ?? null;
  const semanticMaterial = unifiedRun
    ? [
        "migration",
        experimentId,
        result.taskId,
        cellId,
        replicate ?? 1,
        startedAt ?? finishedAt ?? recordSha256,
      ]
    : versionRun
      ? [
          "version",
          experimentId,
          repo,
          artifactId,
          cellId,
          replicate ?? 1,
          startedAt ?? finishedAt ?? recordSha256,
        ]
      : [
          "framework",
          experimentId,
          result.sealId ?? artifactId,
          replicate ?? rep,
          startedAt ?? finishedAt ?? recordSha256,
        ];
  const semanticKey = sha256Text(JSON.stringify(semanticMaterial));
  const readablePrefix = String(experimentId ?? loc.batch)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .slice(0, 80);
  const runKey = `${readablePrefix}~${semanticKey.slice(0, 12)}~${recordSha256.slice(0, 12)}`;
  const from =
    result.versions?.from ?? result.sourceFramework ?? result.objective?.source?.version ?? null;
  const to =
    result.versions?.to ?? result.targetFramework ?? result.objective?.target?.version ?? null;
  const sourceFramework =
    result.objective?.source?.name ?? result.framework ?? result.sourceFramework ?? null;
  const targetFramework =
    result.objective?.target?.name ?? result.framework ?? result.targetFramework ?? null;
  const usage = result.llm?.usage ?? {};
  const budget = result.budgetB ?? result.budget ?? {};
  const budgetNUsed =
    budget.usedN ??
    (Array.isArray(budget.rounds) ? budget.rounds.length : budget.rounds) ??
    budget.used ??
    null;
  const gates = result.contract?.gateResults ?? {};
  const fingerprints = [
    ...new Set(
      (result.llm?.calls ?? [])
        .map((call: Record<string, any>) => call.systemFingerprint)
        .filter(Boolean),
    ),
  ];
  const diagnostics =
    result.diagnostics || result.failure
      ? { ...(result.diagnostics ?? {}), failure: result.failure ?? null }
      : null;
  const rawJson = JSON.stringify(result);
  const synthesis = result.testSynthesis ?? null;
  const testSuites = result.testSuites ?? null;
  const testArtifacts = (synthesis?.records ?? result.testContract?.records ?? []).map(
    (record: Record<string, any>) => ({
      run_id: 0,
      test_id: record.testId,
      lineage_id: record.lineageId,
      benchmark_id: record.benchmarkId,
      origin: record.origin,
      side: record.side,
      transformation: record.transformation,
      parent_test_id: record.parentTestId ?? null,
      focal_symbol_id: record.focalSymbolId,
      execution_path: record.executionPath ?? null,
      artifact_path: record.artifact,
      test_sha256: record.testSha256,
      visibility: record.visibilityToMigration,
      generator_json: json(record.generator),
      validation_json: json(record.validation),
      coverage_delta_json: json(record.coverageDelta),
    }),
  );
  const testSuiteOutcomes = (["og", "syn", "all"] as const)
    .filter((suite) => testSuites?.[suite])
    .map((suite) => ({
      run_id: 0,
      suite,
      pass: Number(Boolean(testSuites[suite].pass)),
      evaluable: Number(Boolean(testSuites[suite].evaluable)),
      num_tests: Number(testSuites[suite].numTests ?? 0),
      num_passed: Number(testSuites[suite].numPassed ?? 0),
      num_failed: Number(testSuites[suite].numFailed ?? 0),
      error_kind: testSuites[suite].errorKind ?? null,
    }));
  const coverageProfiles = (synthesis?.coverageProfiles ?? []).map(
    (profile: Record<string, any>) => ({
      run_id: 0,
      benchmark_id: profile.benchmarkId,
      symbol_id: profile.symbolId,
      side: profile.side,
      suite: profile.suite,
      scope: profile.scope,
      range_json: json(profile.range),
      statements_covered: Number(profile.metrics?.statements?.covered ?? 0),
      statements_total: Number(profile.metrics?.statements?.total ?? 0),
      statements_pct: profile.metrics?.statements?.percentage ?? null,
      branches_covered: Number(profile.metrics?.branches?.covered ?? 0),
      branches_total: Number(profile.metrics?.branches?.total ?? 0),
      branches_pct: profile.metrics?.branches?.percentage ?? null,
      functions_covered: Number(profile.metrics?.functions?.covered ?? 0),
      functions_total: Number(profile.metrics?.functions?.total ?? 0),
      functions_pct: profile.metrics?.functions?.percentage ?? null,
      lines_covered: Number(profile.metrics?.lines?.covered ?? 0),
      lines_total: Number(profile.metrics?.lines?.total ?? 0),
      lines_pct: profile.metrics?.lines?.percentage ?? null,
      covered_point_ids_json: JSON.stringify(profile.coveredPointIds ?? []),
      all_point_ids_json: JSON.stringify(profile.allPointIds ?? []),
    }),
  );
  const experiment = {
    id: experimentId,
    schema_version: result.experiment?.schemaVersion ?? null,
    title:
      result.experiment?.title ??
      (unifiedRun
        ? `${sourceFramework}${from ? ` ${from}` : ""} → ${targetFramework}${to ? ` ${to}` : ""}`
        : versionRun
          ? `${repo}: ${from ?? "?"} → ${to ?? "?"}`
          : loc.batch),
    description:
      result.experiment?.description ??
      "Automatisch importierter Bestand ohne eigenständiges Experiment-Manifest.",
    status: result.experiment?.status ?? "erfasst",
    created_at: startedAt ?? finishedAt,
    directions_json: json([
      {
        source: { framework: sourceFramework, version: unifiedRun || versionRun ? from : null },
        target: { framework: targetFramework, version: unifiedRun || versionRun ? to : null },
      },
    ]),
    tags_json: json(["importiert"]),
    configuration_json: json(cfg),
    manifest_document_id: null,
    synthetic: 1,
    updated_at: ingestedAt,
  };
  return {
    experiment,
    calls: normalizedCalls(result),
    testArtifacts,
    testSuiteOutcomes,
    coverageProfiles,
    values: {
      run_key: runKey,
      semantic_key: semanticKey,
      record_sha256: recordSha256,
      raw_document_id: documentId,
      raw_json: rawJson,
      run_kind: unifiedRun ? "migration" : versionRun ? "version" : "framework",
      schema_version: result.schemaVersion ?? null,
      phase: result.phase ?? (versionRun ? "version-migration" : "migration"),
      batch: loc.batch,
      rep,
      replicate,
      experiment_id: experimentId,
      matrix_id: matrixId,
      cell_id: cellId,
      repo,
      seal_id: result.sealId ?? (unifiedRun ? result.taskId : repo ? `version:${repo}` : null),
      artifact_id: artifactId,
      feature_key: null,
      direction: unifiedRun
        ? `${sourceFramework}${from ? `@${from}` : ""}->${targetFramework}${to ? `@${to}` : ""}`
        : versionRun
          ? `${from}->${to}`
          : (result.direction ?? `${from}->${to}`),
      stufe: result.symbol?.stufe ?? result.stage ?? result.stufe ?? String(artifactId).slice(0, 2),
      source_framework: sourceFramework,
      target_framework: targetFramework,
      source_version: unifiedRun || versionRun ? from : null,
      target_version: unifiedRun || versionRun ? to : null,
      provider: providerOf(result),
      model: cfg.model ?? null,
      temperature: cfg.temperature ?? null,
      temperature_effective: cfg.temperatureEffective ?? null,
      thinking: cfg.thinking ?? null,
      reasoning_effort_effective: cfg.reasoningEffortEffective ?? null,
      max_output_tokens: cfg.maxOutputTokens ?? null,
      budget_n_cap: cfg.budgetN ?? cfg.maxRetries ?? cfg.budgetBCap ?? null,
      budget_m_cap: cfg.budgetM ?? null,
      budget_n_used: budgetNUsed,
      budget_m_used: budget.usedM ?? null,
      budget_n_saturated: asBoolean(budget.nSaturated ?? budget.capSaturated),
      budget_m_saturated: asBoolean(budget.mSaturated),
      request_timeout_ms: cfg.requestTimeoutMs ?? null,
      llm_max_attempts: cfg.llmMaxAttempts ?? null,
      llm_backoff_base_ms: cfg.llmBackoffBaseMs ?? null,
      runtime_mode: runtime.mode ?? null,
      sdk_openai: result.sdk?.openai ?? runtime.sdk?.openai ?? null,
      provider_fingerprint: fingerprints.length ? fingerprints.join(",") : null,
      response_models_json: json([
        ...new Set(
          (result.llm?.calls ?? []).map((call: any) => call.responseModel).filter(Boolean),
        ),
      ]),
      provider_routing_json: json(result.provenance?.routing ?? result.llm?.routing),
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: duration(runtime),
      phase_durations_json: json(runtime.phaseDurationsMs),
      harness_git_head:
        result.harnessGit?.head ??
        result.provenance?.executionGitSha ??
        runtime.harnessGitSha ??
        provenance?.harnessGitSha ??
        null,
      dataset_id: provenance?.datasetId ?? null,
      dataset_bundle_sha256: provenance?.datasetBundleSha256 ?? null,
      corpus_sha256: provenance?.corpusSha256 ?? null,
      experiment_config_sha256: provenance?.experimentConfigSha256 ?? null,
      prompt_sha256: provenance?.promptSha256 ?? null,
      bundle_plan_sha256: provenance?.bundlePlanSha256 ?? null,
      image_digest: provenance?.imageDigest ?? null,
      harness_git_dirty: asBoolean(
        result.harnessGit?.dirty ?? result.provenance?.executionGitDirty ?? runtime.harnessDirty,
      ),
      source_num_tests: result.source?.numTests ?? null,
      source_num_assertions: result.source?.numAssertions ?? null,
      synth_enabled: Number(Boolean(synthesis)),
      synth_visibility: synthesis?.visibility ?? null,
      pass_og: asBoolean(testSuites?.og?.pass),
      pass_syn: asBoolean(testSuites?.syn?.pass),
      pass_all: asBoolean(testSuites?.all?.pass),
      synth_only_failure: asBoolean(testSuites?.synthOnlyFailure),
      c2_ok: asBoolean(gates.c2?.ok),
      c2_ran_tests: gates.c2?.ranTests ?? null,
      c2_failed_against_stub: gates.c2?.failedAgainstStub ?? null,
      c3_ok: asBoolean(gates.c3?.ok),
      c3_ported_num_tests: gates.c3?.portedNumTests ?? null,
      c3_ported_num_assertions: gates.c3?.portedNumAssertions ?? null,
      integrity_checked_files: result.integrity?.checkedFiles ?? null,
      integrity_match: asBoolean(result.integrity?.match),
      hash_recheck_match: asBoolean(result.hashRecheck?.match),
      llm_calls: usage.calls ?? result.llm?.calls?.length ?? null,
      llm_input_tokens: usage.inputTokens ?? null,
      llm_output_tokens: usage.outputTokens ?? null,
      llm_total_tokens: usage.totalTokens ?? null,
      llm_reasoning_tokens: usage.reasoningTokens ?? null,
      llm_cached_input_tokens: usage.cachedInputTokens ?? null,
      llm_visible_output_tokens: usage.visibleOutputTokens ?? null,
      outcome_pass: asBoolean(result.outcome?.pass),
      outcome_assertion_phase_reached: asBoolean(
        result.outcome?.assertionPhaseReached ??
          (result.triage === "gruen" || result.triage === "assertion-fail"),
      ),
      outcome_num_tests:
        result.outcome?.numTests ??
        (result.outcome?.numPassed == null && result.outcome?.numFailed == null
          ? null
          : (result.outcome?.numPassed ?? 0) + (result.outcome?.numFailed ?? 0)),
      outcome_num_passed: result.outcome?.numPassed ?? null,
      outcome_num_failed: result.outcome?.numFailed ?? null,
      baseline_pass: asBoolean(result.baseline?.pass),
      baseline_num_passed: result.baseline?.numPassed ?? null,
      baseline_num_failed: result.baseline?.numFailed ?? null,
      baseline_warning: result.baseline?.warning ?? null,
      eligibility_eligible: asBoolean(
        result.eligibility?.eligible ??
          (unifiedRun ? result.qualification?.kind === "eligibility" : undefined),
      ),
      eligibility_reason: result.eligibility?.reason ?? null,
      eligibility_source:
        result.eligibility?.source ?? (unifiedRun ? result.qualification?.kind : null),
      c5_klasse: result.c5?.klasse ?? result.triage ?? null,
      c5_unterklasse: result.c5?.unterklasse ?? null,
      terminal_resume: result.terminal?.resume ?? null,
      terminal_outcome: result.terminal?.outcome ?? null,
      diagnostics_json: json(diagnostics),
      closure_coupled_json: json(result.closure?.coupled),
      closure_agnostic_json: json(result.closure?.agnostic),
      output_loc_bundle: null,
      output_physical_loc_bundle: null,
      output_files: null,
      output_cyclomatic_approx: null,
      loc_delta: null,
      complexity_delta: null,
      ingested_at: ingestedAt,
    },
  };
}

const EXTENSION_TYPES: Record<string, { mediaType: string; format: string }> = {
  ".json": { mediaType: "application/json", format: "json" },
  ".jsonl": { mediaType: "application/x-ndjson", format: "jsonl" },
  ".sqlite": { mediaType: "application/vnd.sqlite3", format: "sqlite" },
  ".md": { mediaType: "text/markdown", format: "text" },
  ".txt": { mediaType: "text/plain", format: "text" },
  ".log": { mediaType: "text/plain", format: "text" },
  ".ts": { mediaType: "text/typescript", format: "text" },
  ".tsx": { mediaType: "text/tsx", format: "text" },
  ".js": { mediaType: "text/javascript", format: "text" },
  ".jsx": { mediaType: "text/jsx", format: "text" },
  ".vue": { mediaType: "text/x-vue", format: "text" },
  ".css": { mediaType: "text/css", format: "text" },
  ".scss": { mediaType: "text/x-scss", format: "text" },
};

function extensionType(file: string): { mediaType: string; format: string } | undefined {
  return EXTENSION_TYPES[path.extname(file).toLowerCase()];
}

export function mediaType(file: string): string {
  return extensionType(file)?.mediaType ?? "application/octet-stream";
}

export function formatOf(file: string): string {
  return extensionType(file)?.format ?? "binary";
}

export function pairKey(relative: string): string {
  return relative
    .split(path.sep)
    .join("/")
    .replace(/\.(vue|tsx|ts|jsx|js|scss|sass|css|less|styl)$/i, "")
    .replace(/\.module$/i, "")
    .replace(/\.(test|spec)$/i, "");
}

export function languageOf(relative: string): string {
  return path.extname(relative).replace(/^\./, "").toLowerCase() || "text";
}
