import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { hashFile } from "../../experiment-core/src/fs.js";
import { symbolsMatchCandidate } from "./artifact-cache.js";
import {
  canonicalSymbolDocument,
  carriedOverState,
  carryOverDecision,
  carryOverPolicyPathVisible,
  carryOverPrecheck,
  preflightFingerprintSha256,
  restampSymbolsDocument,
  type CarryOverContext,
} from "./carry-over.js";
import {
  VALIDATION_POLICY_VERSION,
  VALIDATION_PROTOCOL,
  VALIDATION_SCHEMA_VERSION,
} from "./harness-policy.js";
import type { ManualExclusionOverlay } from "./manual-exclusions.js";
import {
  derivePipelineViews,
  newRepositoryState,
  pipelineStateMatchesCandidate,
  poolEntry,
  readPipelineState,
  repositoryStateIsOpen,
  writePipelineState,
  type RepositoryPipelineState,
} from "./pipeline-state.js";
import {
  PREFLIGHT_SYMBOL_POLICY_VERSION,
  SYMBOL_DOCUMENT_SCHEMA,
  SYMBOL_POLICY_VERSION,
} from "./symbol-policy.js";
import type { Candidate } from "./types.js";

const OLD_SYMBOL_POLICY = SYMBOL_POLICY_VERSION - 1;
const OLD_PREFLIGHT_POLICY = PREFLIGHT_SYMBOL_POLICY_VERSION - 1;

function candidate(): Candidate {
  return {
    schemaVersion: "version-candidate-v2",
    full_name: "owner/repo",
    framework: "vue",
    stars: 1,
    license: "MIT",
    url: "https://example.invalid/owner/repo",
    packageRoot: ".",
    discoveredAt: "2026-07-25T00:00:00.000Z",
    discovery: { pairDiscovery: "release_pair", snapshot: "test", queries: [] },
    before: { ref: "v2", sha: "before", version: "2.0.0" },
    after: { ref: "v3", sha: "after", version: "3.0.0" },
    distance: { commits: 1, filesChanged: 1, additions: 1, deletions: 1 },
    scripts: {
      before: { test: "test", build: "build" },
      after: { test: "test", build: "build" },
    },
    typescriptHint: true,
  };
}

function symbol(id: string, overrides: Record<string, unknown> = {}): any {
  const file = id.split(":")[1].split("#")[0];
  return {
    id,
    packageRoot: ".",
    stufe: id.slice(0, 2),
    afterFiles: [file],
    beforeFiles: [file],
    filePairs: [{ after: file, before: file, matchMethod: "exact-path", ambiguous: false }],
    testFiles: [`${file}.test.ts`],
    beforeTestFiles: [`${file}.test.ts`],
    affected: true,
    neu: false,
    runnable: true,
    strictTypeScript: true,
    languageBefore: "ts",
    languageAfter: "ts",
    languageTransition: "ts->ts",
    languageClass: "ts",
    directTestsBothSides: true,
    matchUnambiguous: true,
    exportsExpected: ["default"],
    features: { loc: 10 },
    ...overrides,
  };
}

function symbolDocument(policyVersion: number, symbols: any[], preflight: boolean): any {
  return {
    schemaVersion: preflight ? "version-symbol-preflight-v1" : SYMBOL_DOCUMENT_SCHEMA,
    policyVersion,
    repo: "owner/repo",
    framework: "vue",
    generatedAt: "2026-09-01T00:00:00.000Z",
    pair: { beforeSha: "before", afterSha: "after" },
    packageRoot: ".",
    counts: {
      total: symbols.length,
      affectedRunnable: symbols.filter((entry) => entry.runnable && entry.affected).length,
    },
    symbols,
  };
}

interface Fixture {
  dataRoot: string;
  item: Candidate;
  state: RepositoryPipelineState;
  context: CarryOverContext;
  newPreflight: any;
  symbols: any[];
}

function fixture(
  options: { runner?: string; coverageStatus?: string; symbols?: any[] } = {},
): Fixture {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vh-carry-over-"));
  const item = candidate();
  const symbols = options.symbols ?? [
    symbol("S2:src/App.vue#App"),
    symbol("S1:src/useThing.ts#useThing", { directTestsBothSides: false, runnable: false }),
  ];
  const artifactPath = "eligibility/owner__repo--App.json";
  fs.mkdirSync(path.join(dataRoot, "eligibility"), { recursive: true });
  fs.writeFileSync(
    path.join(dataRoot, artifactPath),
    JSON.stringify({
      status: "eligible",
      input: { testPlan: { runner: options.runner ?? "jest" } },
      features: { coverageStatus: options.coverageStatus ?? "measured" },
    }),
  );
  const validation = {
    schemaVersion: VALIDATION_SCHEMA_VERSION,
    policyVersion: VALIDATION_POLICY_VERSION,
    protocol: VALIDATION_PROTOCOL,
    generatedAt: "2026-09-01T01:00:00.000Z",
    packageRoot: ".",
    pairStableGreen: true,
    before: { sha: "before", stableGreen: true },
    after: { sha: "after", stableGreen: true },
  };
  const state = newRepositoryState(
    item,
    "qualified",
    null,
    {
      schemaVersion: VALIDATION_SCHEMA_VERSION,
      pairStableGreen: true,
      generatedAt: validation.generatedAt,
      infrastructureFailure: false,
      technicalFailure: false,
      before: true,
      after: true,
      beforeFailure: null,
      afterFailure: null,
    },
    symbols.map((entry) =>
      entry.runnable
        ? {
            status: "eligible" as const,
            exclusionReasons: [],
            poolEntry: poolEntry(item, entry),
            eligibility: {
              status: "eligible" as const,
              eligible: true,
              artifactPath,
              artifactSha256: hashFile(path.join(dataRoot, artifactPath)),
              inputFingerprintSha256: "input",
              symbolDefinitionSha256: "definition",
              evidencePolicy: "policy",
              acceptedBy: "exact-policy" as const,
              nodeVersion: "v20",
              generatedAt: "2026-09-01T02:00:00.000Z",
            },
          }
        : {
            status: "structural-excluded" as const,
            exclusionReasons: ["direkte-Tests-nicht-beidseitig"],
            poolEntry: poolEntry(item, entry),
            eligibility: null,
          },
    ),
  );
  (state.policy as { symbols: number }).symbols = OLD_SYMBOL_POLICY;
  const exclusions: ManualExclusionOverlay = { symbols: new Map(), repositories: new Map() };
  return {
    dataRoot,
    item,
    state,
    symbols,
    newPreflight: symbolDocument(PREFLIGHT_SYMBOL_POLICY_VERSION, structuredClone(symbols), true),
    context: {
      enabled: true,
      candidate: item,
      state,
      dataRoot,
      exclusions,
      validation,
      oldSymbols: symbolDocument(OLD_SYMBOL_POLICY, structuredClone(symbols), false),
      oldPreflight: symbolDocument(OLD_PREFLIGHT_POLICY, structuredClone(symbols), true),
      collectCoverage: true,
    },
  };
}

function decide(
  setup: Fixture,
  context: Partial<CarryOverContext> = {},
  newPreflight: any = setup.newPreflight,
) {
  return carryOverDecision(
    carryOverPrecheck({ ...setup.context, ...context }),
    setup.item,
    newPreflight,
  );
}

function reason(decision: ReturnType<typeof carryOverDecision>): string {
  return decision.carry ? "carry" : decision.reason;
}

test("Preflight-Fingerprint ist kanonisch: Reihenfolge, Features und Zusatzfelder zählen nicht", () => {
  const first = symbol("S2:src/A.vue#A");
  const second = symbol("S2:src/B.vue#B");
  const reference = symbolDocument(8, [first, second], true);
  const reordered = symbolDocument(9, [second, first], true);
  reordered.generatedAt = "2030-01-01T00:00:00.000Z";
  reordered.symbols[0] = { ...reordered.symbols[0], features: { loc: 999 } };
  reordered.symbols[1] = {
    ...reordered.symbols[1],
    filePairs: [{ ...reordered.symbols[1].filePairs[0], unknownDiagnostics: true }],
  };
  assert.equal(preflightFingerprintSha256(reordered), preflightFingerprintSha256(reference));
  assert.deepEqual(
    (canonicalSymbolDocument(reordered).symbols as any[]).map((entry) => entry.id),
    ["S2:src/A.vue#A", "S2:src/B.vue#B"],
  );
});

test("Preflight-Fingerprint reagiert auf jedes fachliche Feld und auf fehlende Felder", () => {
  const base = symbolDocument(9, [symbol("S2:src/A.vue#A")], true);
  const hash = preflightFingerprintSha256(base);
  const variants: Array<Record<string, unknown>> = [
    { testFiles: ["other.test.ts"] },
    { beforeFiles: [] },
    {
      filePairs: [
        { after: "src/A.vue", before: "src/A.vue", matchMethod: "basename", ambiguous: false },
      ],
    },
    { affected: false },
    { runnable: false },
    { neu: true },
    { matchUnambiguous: false },
    { stufe: "S3" },
    { languageBefore: "js" },
    { exportsExpected: [] },
    { exportsExpected: undefined },
  ];
  for (const variant of variants) {
    const changed = symbolDocument(9, [symbol("S2:src/A.vue#A", variant)], true);
    assert.notEqual(preflightFingerprintSha256(changed), hash, JSON.stringify(variant));
  }
  assert.notEqual(
    preflightFingerprintSha256({ ...base, pair: { ...base.pair, afterSha: "x" } }),
    hash,
  );
});

test("Übertrag setzt voraus, dass jeder Policy-Schritt auch den Preflight anhob", () => {
  const history = { 10: 8, 11: 8, 12: 9, 13: 10 };
  assert.equal(carryOverPolicyPathVisible(11, history, 12), true);
  assert.equal(carryOverPolicyPathVisible(11, history, 13), true);
  assert.equal(carryOverPolicyPathVisible(10, history, 12), false);
  assert.equal(carryOverPolicyPathVisible(12, history, 12), false);
  assert.equal(carryOverPolicyPathVisible(4, history, 12), false);
  assert.equal(carryOverPolicyPathVisible(SYMBOL_POLICY_VERSION - 1), true);
});

test("Entscheidungsmatrix: nur identischer Preflight bei rein veralteter Symbolpolicy überträgt", () => {
  const setup = fixture();
  const carried = decide(setup);
  assert.equal(reason(carried), "carry");

  const extra = symbolDocument(
    PREFLIGHT_SYMBOL_POLICY_VERSION,
    [...structuredClone(setup.symbols), symbol("S2:src/New.vue#New")],
    true,
  );
  assert.equal(reason(decide(setup, {}, extra)), "Preflight-verschieden");

  const changedField = structuredClone(setup.newPreflight);
  changedField.symbols[0].testFiles = ["src/App.vue.spec.ts"];
  assert.equal(reason(decide(setup, {}, changedField)), "Preflight-verschieden");

  assert.match(reason(decide(setup, { oldPreflight: null })), /kein-Preflight-der-Policy/);
  assert.match(
    reason(decide(setup, { oldPreflight: { ...setup.context.oldPreflight, policyVersion: 6 } })),
    /kein-Preflight-der-Policy/,
  );
  assert.equal(reason(decide(setup, { enabled: false })), "deaktiviert");
  assert.equal(reason(decide(setup, {}, null)), "neuer-Preflight-fehlt");
});

test("Entscheidungsmatrix: installationsabhängige Voll-Extraktion verhindert den Übertrag", () => {
  const setup = fixture();
  const oldSymbols = structuredClone(setup.context.oldSymbols);
  oldSymbols.symbols[0].afterFiles = ["dist/bundle.js", ...oldSymbols.symbols[0].afterFiles];
  const state = structuredClone(setup.state);
  state.symbols[0].poolEntry = poolEntry(setup.item, oldSymbols.symbols[0]);
  assert.equal(
    reason(decide(setup, { oldSymbols, state })),
    "Voll-Extraktion-weicht-vom-Preflight-ab",
  );
  assert.equal(reason(decide(setup, { oldSymbols })), "symbols.json-nicht-an-Zustand-gebunden");
});

test("Entscheidungsmatrix: offene, fehlerhafte, manuelle oder nicht aktuelle Zustände nehmen den Vollpfad", () => {
  const setup = fixture();
  const withState = (patch: (state: RepositoryPipelineState) => void) => {
    const state = structuredClone(setup.state);
    patch(state);
    return reason(decide(setup, { state }));
  };
  assert.equal(
    withState((state) => (state.repositoryStatus = "symbol-retry")),
    "Repositorystatus-symbol-retry",
  );
  assert.equal(
    withState((state) => (state.repositoryStatus = "needs-diagnosis")),
    "Repositorystatus-needs-diagnosis",
  );
  assert.equal(
    withState(
      (state) => (state.lastProcessingError = { recordedAt: "now", reason: "Prozessfehler" }),
    ),
    "Verarbeitungsfehler-gespeichert",
  );
  assert.equal(
    withState((state) => (state.validation!.infrastructureFailure = true)),
    "Validation-nicht-stabil-gruen",
  );
  assert.equal(
    withState((state) => (state.symbols[0].status = "retry")),
    "Symbolstatus-retry",
  );
  assert.equal(
    withState((state) => (state.policy.validation = "version-validation-policy-v15" as any)),
    "Zustand-nicht-ausschliesslich-durch-Symbolpolicy-veraltet",
  );
  assert.equal(
    withState((state) => (state.candidate.afterSha = "other")),
    "Zustand-nicht-ausschliesslich-durch-Symbolpolicy-veraltet",
  );
  assert.equal(
    withState((state) => ((state.policy as { symbols: number }).symbols = SYMBOL_POLICY_VERSION)),
    "Zustand-nicht-ausschliesslich-durch-Symbolpolicy-veraltet",
  );
  assert.equal(
    withState((state) => ((state.policy as { symbols: number }).symbols = 10)),
    "Policy-Schritt-10-ohne-Preflight-Anhebung",
  );

  const manual: ManualExclusionOverlay = {
    symbols: new Map([
      [
        "owner/repo\0S2:src/App.vue#App",
        {
          repo: "owner/repo",
          symbolId: "S2:src/App.vue#App",
          reason: "flaky",
          decidedBy: "test",
          decidedAt: "now",
        },
      ],
    ]),
    repositories: new Map(),
  };
  assert.equal(reason(decide(setup, { exclusions: manual })), "manuelle-Exklusion-vorhanden");

  fs.appendFileSync(path.join(setup.dataRoot, "eligibility/owner__repo--App.json"), " ");
  assert.equal(reason(decide(setup)), "Eligibility-Evidenz-nicht-aktuell");
});

test("Entscheidungsmatrix: fehlende Coverage erzwingt den Vollpfad nur bei Coverage-Erhebung", () => {
  const setup = fixture({ runner: "vitest", coverageStatus: "unavailable" });
  assert.equal(reason(decide(setup)), "Coverage-fehlt");
  assert.equal(reason(decide(setup, { collectCoverage: false })), "carry");
  assert.equal(
    reason(decide(fixture({ runner: "karma", coverageStatus: "not-supported" }))),
    "carry",
  );
});

test("Entscheidungsmatrix: validation.json und symbols.json müssen an den Zustand gebunden sein", () => {
  const setup = fixture();
  assert.equal(
    reason(decide(setup, { validation: { ...setup.context.validation, generatedAt: "neu" } })),
    "validation.json-nicht-an-Zustand-gebunden",
  );
  assert.equal(
    reason(
      decide(setup, {
        oldSymbols: { ...setup.context.oldSymbols, policyVersion: SYMBOL_POLICY_VERSION },
      }),
    ),
    "symbols.json-fehlt-oder-andere-Policy",
  );
  assert.equal(
    reason(decide(setup, { oldSymbols: null })),
    "symbols.json-fehlt-oder-andere-Policy",
  );
});

test("gespeicherter Preflight-Fingerprint ersetzt das Arbeitsordnerdokument", () => {
  const setup = fixture();
  const state = structuredClone(setup.state);
  state.preflightFingerprint = {
    policyVersion: OLD_PREFLIGHT_POLICY,
    sha256: preflightFingerprintSha256(setup.context.oldPreflight),
  };
  assert.equal(reason(decide(setup, { state, oldPreflight: null })), "carry");
  state.preflightFingerprint.sha256 = "0".repeat(64);
  assert.equal(reason(decide(setup, { state, oldPreflight: null })), "Preflight-verschieden");
});

test("übertragener Zustand trägt Provenienz und gilt in allen Sichten als aktuell", () => {
  const setup = fixture();
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "vh-carry-over-work-"));
  const decision = decide(setup);
  assert.ok(decision.carry);
  const previous = {
    fromSymbolPolicy: 10,
    toSymbolPolicy: 11,
    fromPreflightPolicy: 7,
    toPreflightPolicy: 8,
    reason: "preflight-identisch" as const,
    preflightSha256: "alt",
    at: "2026-01-01T00:00:00.000Z",
  };
  const chained = carryOverDecision(
    carryOverPrecheck(setup.context),
    setup.item,
    setup.newPreflight,
    previous,
    "2026-09-24T00:00:00.000Z",
  );
  assert.ok(chained.carry);
  assert.deepEqual(chained.carryOver, {
    fromSymbolPolicy: OLD_SYMBOL_POLICY,
    toSymbolPolicy: SYMBOL_POLICY_VERSION,
    fromPreflightPolicy: OLD_PREFLIGHT_POLICY,
    toPreflightPolicy: PREFLIGHT_SYMBOL_POLICY_VERSION,
    reason: "preflight-identisch",
    preflightSha256: preflightFingerprintSha256(setup.newPreflight),
    at: "2026-09-24T00:00:00.000Z",
    previous,
  });

  const symbolsPath = path.join(workdir, "symbols.json");
  restampSymbolsDocument(symbolsPath, setup.context.oldSymbols, chained.carryOver);
  const restamped = JSON.parse(fs.readFileSync(symbolsPath, "utf8"));
  assert.equal(restamped.policyVersion, SYMBOL_POLICY_VERSION);
  assert.deepEqual(restamped.symbols, setup.context.oldSymbols.symbols);
  assert.equal(restamped.generatedAt, setup.context.oldSymbols.generatedAt);
  assert.equal(restamped.carryOver.fromSymbolPolicy, OLD_SYMBOL_POLICY);
  assert.equal(symbolsMatchCandidate(setup.item, restamped), true);

  const carried = carriedOverState(setup.state, setup.newPreflight, chained.carryOver);
  assert.equal(carried.policy.symbols, SYMBOL_POLICY_VERSION);
  assert.deepEqual(carried.symbols, setup.state.symbols);
  assert.deepEqual(carried.validation, setup.state.validation);
  assert.equal(carried.repositoryStatus, "qualified");
  assert.deepEqual(carried.preflight, {
    generatedAt: setup.newPreflight.generatedAt,
    affectedRunnable: 1,
  });
  assert.deepEqual(carried.preflightFingerprint, {
    policyVersion: PREFLIGHT_SYMBOL_POLICY_VERSION,
    sha256: chained.carryOver.preflightSha256,
  });

  writePipelineState(setup.dataRoot, { ...carried, timings: { total: 12.3, preflight: 4.5 } });
  const persisted = readPipelineState(setup.dataRoot, setup.item.full_name);
  assert.equal(pipelineStateMatchesCandidate(persisted, setup.item), true);
  assert.equal(repositoryStateIsOpen(persisted!, setup.dataRoot), false);
  assert.deepEqual(derivePipelineViews(setup.dataRoot, [setup.item]), {
    openRepositories: 0,
    openSymbols: 0,
  });
  const pool = JSON.parse(fs.readFileSync(path.join(setup.dataRoot, "symbol-pool.json"), "utf8"));
  assert.deepEqual(
    pool.symbols.map((entry: any) => entry.status),
    ["qualified", "excluded"],
  );
  const summary = JSON.parse(
    fs.readFileSync(path.join(setup.dataRoot, "qualification-summary.json"), "utf8"),
  );
  assert.equal(summary.entries[0].triageStatus, "stable-green");
  assert.equal(summary.entries[0].carryOver.fromSymbolPolicy, OLD_SYMBOL_POLICY);
  const eligibility = JSON.parse(
    fs.readFileSync(path.join(setup.dataRoot, "eligibility-summary.json"), "utf8"),
  );
  assert.equal(eligibility.counts.eligible, 1);
});

test("Laufzeiten beeinflussen weder Zustandsabgleich noch Fingerprints", () => {
  const setup = fixture();
  const current = carriedOverState(
    setup.state,
    setup.newPreflight,
    (decide(setup) as { carryOver: any }).carryOver,
  );
  const timed = { ...current, timings: { total: 99, "install-after": 80 } };
  assert.equal(pipelineStateMatchesCandidate(current, setup.item), true);
  assert.equal(pipelineStateMatchesCandidate(timed, setup.item), true);
  assert.equal(
    preflightFingerprintSha256({ ...setup.newPreflight, timings: timed.timings }),
    preflightFingerprintSha256(setup.newPreflight),
  );
  assert.deepEqual(
    timed.symbols.map((entry) => entry.poolEntry.symbolFingerprintSha256),
    setup.state.symbols.map((entry) => entry.poolEntry.symbolFingerprintSha256),
  );
});
