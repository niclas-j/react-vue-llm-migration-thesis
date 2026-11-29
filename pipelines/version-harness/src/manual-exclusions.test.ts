import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { eligibilityBlocker } from "./preflight-report.js";
import {
  LEGACY_MANUAL_EXCLUSIONS_SCHEMA,
  manualExclusionsPath,
  MANUAL_EXCLUSIONS_SCHEMA,
} from "./manual-exclusions.js";
import {
  derivePipelineViews,
  newRepositoryState,
  poolEntry,
  repositoryStateIsOpen,
  writePipelineState,
  type PipelineEligibilityState,
  type PipelineSymbolState,
  type RepositoryPipelineStatus,
  type SymbolPipelineStatus,
} from "./pipeline-state.js";
import type { Candidate } from "./types.js";

const SYMBOL_ID = "S1:src/useOnline.ts#useOnline";

function candidate(): Candidate {
  return {
    schemaVersion: "version-candidate-v2",
    full_name: "pikax/vue-composable",
    framework: "vue",
    stars: 1,
    license: "MIT",
    url: "https://example.invalid/pikax/vue-composable",
    packageRoot: ".",
    discoveredAt: "2026-08-04T00:00:00.000Z",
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

function eligibility(status: PipelineEligibilityState["status"]): PipelineEligibilityState {
  return {
    status,
    eligible: status === "eligible" ? true : null,
    artifactPath: path.join("eligibility", "pikax__vue-composable", "useOnline.json"),
    artifactSha256: "a".repeat(64),
    inputFingerprintSha256: "b".repeat(64),
    symbolDefinitionSha256: "c".repeat(64),
    evidencePolicy: "policy",
    acceptedBy: "exact-policy",
    nodeVersion: "v22.0.0",
    generatedAt: "2026-08-04T00:00:00.000Z",
  };
}

function symbol(
  item: Candidate,
  status: SymbolPipelineStatus,
  evidenceStatus: PipelineEligibilityState["status"],
): PipelineSymbolState {
  return {
    status,
    exclusionReasons:
      status === "retry" ? ["eligibility-setup-error:baseline:jest-collection"] : [],
    poolEntry: poolEntry(item, {
      id: SYMBOL_ID,
      stufe: "S1",
      afterFiles: ["src/useOnline.ts"],
      beforeFiles: ["src/useOnline.ts"],
      filePairs: [{ before: "src/useOnline.ts", after: "src/useOnline.ts" }],
      testFiles: ["test/useOnline.spec.ts"],
      beforeTestFiles: ["test/useOnline.spec.ts"],
      languageBefore: "ts",
      languageAfter: "ts",
      languageTransition: "ts->ts",
      languageClass: "ts",
    }),
    eligibility: eligibility(evidenceStatus),
  };
}

function prepare(options: {
  symbolStatus: SymbolPipelineStatus;
  evidenceStatus: PipelineEligibilityState["status"];
  overlay?: unknown;
  repositoryStatus?: RepositoryPipelineStatus;
  withSymbol?: boolean;
}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vh-manual-exclusions-"));
  const item = candidate();
  const symbolState = symbol(item, options.symbolStatus, options.evidenceStatus);
  writePipelineState(
    dataRoot,
    newRepositoryState(
      item,
      options.repositoryStatus ?? (options.symbolStatus === "retry" ? "symbol-retry" : "qualified"),
      { generatedAt: "now", affectedRunnable: 1 },
      {
        schemaVersion: "version-validation-v3",
        pairStableGreen: true,
        infrastructureFailure: false,
        technicalFailure: false,
        before: true,
        after: true,
        beforeFailure: null,
        afterFailure: null,
      },
      options.withSymbol === false ? [] : [symbolState],
    ),
  );
  if (options.overlay !== undefined) {
    fs.writeFileSync(manualExclusionsPath(dataRoot), JSON.stringify(options.overlay, null, 2));
  }
  return { dataRoot, item, symbolState };
}

function repositoryOverlayFor(options: { evidence?: unknown; schemaVersion?: string } = {}) {
  return {
    schemaVersion: options.schemaVersion ?? MANUAL_EXCLUSIONS_SCHEMA,
    entries: [],
    repositoryEntries: [
      {
        repo: "pikax/vue-composable",
        reason: "Deterministischer Test-Timeout nach dokumentierten Wiederholungen",
        decidedBy: "Nutzer",
        decidedAt: "2026-08-05T12:00:00.000Z",
        decisionEvidence: options.evidence ?? [
          {
            kind: "log",
            sha256: "d".repeat(64),
            reference: "logs/pikax__vue-composable/timeout-attempts.jsonl",
          },
        ],
      },
    ],
  };
}

function overlayFor(reason: string) {
  return {
    schemaVersion: MANUAL_EXCLUSIONS_SCHEMA,
    entries: [
      {
        repo: "pikax/vue-composable",
        symbolId: SYMBOL_ID,
        reason,
        decidedBy: "Nutzer",
        decidedAt: "2026-08-04",
      },
    ],
  };
}

function views(dataRoot: string) {
  const pool = JSON.parse(fs.readFileSync(path.join(dataRoot, "symbol-pool.json"), "utf8"));
  const eligibilityPath = path.join(dataRoot, "eligibility-summary.json");
  const summary = JSON.parse(fs.readFileSync(eligibilityPath, "utf8"));
  const qualification = JSON.parse(
    fs.readFileSync(path.join(dataRoot, "qualification-summary.json"), "utf8"),
  );
  const blocker = eligibilityBlocker({
    qualified: pool.symbols.filter((entry: any) => entry.status === "qualified"),
    pendingEligibility: pool.symbols.filter((entry: any) => entry.status === "pending_eligibility"),
    eligibility: summary,
    eligibilityPath,
    qualification,
  });
  return { pool, summary, qualification, blocker };
}

describe("manuelle Symbolausschlüsse", () => {
  test("setup-error mit Overlay wird ausgeschlossen und blockt den Freeze nicht", () => {
    const { dataRoot, item } = prepare({
      symbolStatus: "retry",
      evidenceStatus: "setup-error",
      overlay: overlayFor("Jest-Collection ohne Workspace-Build-Output nicht ausführbar"),
    });
    const result = derivePipelineViews(dataRoot, [item]);
    const { pool, summary, qualification, blocker } = views(dataRoot);

    expect(pool.symbols[0].status).toBe("excluded");
    expect(pool.symbols[0].exclusionReasons[0]).toBe(
      "manuell-ausgeschlossen: Jest-Collection ohne Workspace-Build-Output nicht ausführbar",
    );
    expect(pool.counts).toMatchObject({ excluded: 1, pendingEligibility: 0, qualified: 0 });
    expect(summary.counts.setupErrors).toBe(0);
    expect(summary.counts.manuallyExcluded).toBe(1);
    expect(summary.entries[0].status).toBe("manually-excluded");
    expect(qualification.entries[0].triageStatus).toBe("stable-green");
    expect(blocker).toEqual([]);
    expect(result.openSymbols).toBe(0);
    expect(result.openRepositories).toBe(0);
    expect(
      repositoryStateIsOpen(
        JSON.parse(
          fs.readFileSync(
            path.join(dataRoot, "pipeline-state", "pikax__vue-composable.json"),
            "utf8",
          ),
        ),
        dataRoot,
      ),
    ).toBe(false);
  });

  test("Das Original-Artefakt bleibt unangetastet", () => {
    const { dataRoot, item, symbolState } = prepare({
      symbolStatus: "retry",
      evidenceStatus: "setup-error",
      overlay: overlayFor("nicht ausführbar"),
    });
    derivePipelineViews(dataRoot, [item]);
    const state = JSON.parse(
      fs.readFileSync(path.join(dataRoot, "pipeline-state", "pikax__vue-composable.json"), "utf8"),
    );
    expect(state.symbols[0].status).toBe("retry");
    expect(state.symbols[0].eligibility.status).toBe("setup-error");
    expect(state.symbols[0].exclusionReasons).toEqual(symbolState.exclusionReasons);
  });

  test("ohne Overlay bleibt der setup-error offen und blockt", () => {
    const { dataRoot, item } = prepare({
      symbolStatus: "retry",
      evidenceStatus: "setup-error",
    });
    const result = derivePipelineViews(dataRoot, [item]);
    const { pool, summary, blocker } = views(dataRoot);

    expect(pool.symbols[0].status).toBe("pending_eligibility");
    expect(summary.counts.setupErrors).toBe(1);
    expect(summary.counts.manuallyExcluded).toBe(0);
    expect(summary.entries[0].status).toBe("setup-error");
    expect(blocker[0]).toContain("Eligibility ist technisch offen");
    expect(result.openSymbols).toBe(1);
  });

  test("Overlay auf ein eligibles Symbol wird ignoriert und gewarnt", () => {
    const { dataRoot, item } = prepare({
      symbolStatus: "eligible",
      evidenceStatus: "eligible",
      overlay: overlayFor("versehentlicher Eintrag"),
    });
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      derivePipelineViews(dataRoot, [item]);
      const meldungen = warn.mock.calls.map((call) => String(call[0]));
      expect(meldungen.some((meldung) => meldung.includes("Eintrag ignoriert"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
    const { pool, summary, blocker } = views(dataRoot);
    expect(pool.symbols[0].status).toBe("qualified");
    expect(pool.symbols[0].exclusionReasons).toEqual([]);
    expect(summary.counts.eligible).toBe(1);
    expect(summary.counts.manuallyExcluded).toBe(0);
    expect(blocker).toEqual([]);
  });

  test("fehlendes Overlay ändert nichts an eligiblen Symbolen", () => {
    const { dataRoot, item } = prepare({
      symbolStatus: "eligible",
      evidenceStatus: "eligible",
    });
    derivePipelineViews(dataRoot, [item]);
    const { pool, summary, blocker } = views(dataRoot);
    expect(fs.existsSync(manualExclusionsPath(dataRoot))).toBe(false);
    expect(pool.symbols[0].status).toBe("qualified");
    expect(summary.counts.manuallyExcluded).toBe(0);
    expect(blocker).toEqual([]);
  });

  test("liest einen v1-Symbol-Overlay unverändert weiter", () => {
    const { dataRoot, item } = prepare({
      symbolStatus: "retry",
      evidenceStatus: "setup-error",
      overlay: {
        ...overlayFor("historischer Symbolausschluss"),
        schemaVersion: LEGACY_MANUAL_EXCLUSIONS_SCHEMA,
      },
    });
    derivePipelineViews(dataRoot, [item]);
    const { pool, summary } = views(dataRoot);
    expect(pool.symbols[0].status).toBe("excluded");
    expect(summary.counts.manuallyExcluded).toBe(1);
  });
});

describe("manuelle Repositoryausschlüsse", () => {
  test("schließt nur einen belegten infrastructure-retry im abgeleiteten Freeze", () => {
    const { dataRoot, item } = prepare({
      symbolStatus: "retry",
      evidenceStatus: "setup-error",
      repositoryStatus: "infrastructure-retry",
      withSymbol: false,
      overlay: repositoryOverlayFor(),
    });
    const result = derivePipelineViews(dataRoot, [item]);
    const { qualification, blocker } = views(dataRoot);
    const canonical = JSON.parse(
      fs.readFileSync(path.join(dataRoot, "pipeline-state", "pikax__vue-composable.json"), "utf8"),
    );

    expect(canonical.repositoryStatus).toBe("infrastructure-retry");
    expect(qualification.entries[0]).toMatchObject({
      triageStatus: "manually-excluded",
      manualExclusion: {
        repo: "pikax/vue-composable",
        decisionEvidence: [{ kind: "log", sha256: "d".repeat(64) }],
      },
    });
    expect(qualification.counts).toMatchObject({ infrastructureRetry: 0, manuallyExcluded: 1 });
    expect(blocker).toEqual([]);
    expect(result.openRepositories).toBe(0);
    expect(repositoryStateIsOpen(canonical, dataRoot)).toBe(false);
  });

  test("ungültige Evidenz bleibt fail-closed und der Freeze-Blocker offen", () => {
    const { dataRoot, item } = prepare({
      symbolStatus: "retry",
      evidenceStatus: "setup-error",
      repositoryStatus: "infrastructure-retry",
      withSymbol: false,
      overlay: repositoryOverlayFor({
        evidence: [{ kind: "log", sha256: "nicht-ein-hash", reference: "timeout.log" }],
      }),
    });
    const result = derivePipelineViews(dataRoot, [item]);
    const { qualification, blocker } = views(dataRoot);

    expect(qualification.entries[0].triageStatus).toBe("infrastructure-retry");
    expect(qualification.counts).toMatchObject({ infrastructureRetry: 1, manuallyExcluded: 0 });
    expect(blocker[0]).toContain("Repositoryqualifikation ist noch in 1 Fällen offen");
    expect(result.openRepositories).toBe(1);
  });

  test("Repository-Overlay kann keinen qualifizierten grünen Zustand überdecken", () => {
    const { dataRoot, item } = prepare({
      symbolStatus: "eligible",
      evidenceStatus: "eligible",
      repositoryStatus: "qualified",
      overlay: repositoryOverlayFor(),
    });
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      derivePipelineViews(dataRoot, [item]);
      expect(
        warn.mock.calls.some((call) => String(call[0]).includes("Repositoryeintrag ignoriert")),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
    const { qualification, blocker } = views(dataRoot);
    expect(qualification.entries[0].triageStatus).toBe("stable-green");
    expect(qualification.counts.manuallyExcluded).toBe(0);
    expect(blocker).toEqual([]);
  });
});
