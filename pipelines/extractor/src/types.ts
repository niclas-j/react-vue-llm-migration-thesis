import type { SymbolStage } from "../../experiment-core/src/symbol-stage.js";

export type { SymbolStage };

export type Framework = "react" | "vue";

export type Marker = "reaktivitaet" | "effekte-lifecycle" | "props-events" | "context" | "dom-refs";

export type Portierungsdistanz = "dom-zentriert" | "framework-api-zentriert" | "unbestimmt";

export interface TestInfo {
  files: string[];
  /** Test-Helfer (von Tests importierte First-Party-Module unter Test-Verzeichnissen);
   *  reisen mit nach tests/, werden portiert (nicht als Produktionscode migriert). */
  supportFiles: string[];
  numTests: number;
  numAssertions: number;
  portierungsdistanz: Portierungsdistanz;
  mocksOnClosure: string[];
  tokensTests: number;
  /** Kovariate (Protokoll 04 B5), gesetzt durch coverage-verify.ts; null = nicht prüfbar */
  coverageEntryPct?: number | null;
  /** Branch-Coverage des Entry-Moduls; null = keine Branches bzw. nicht prüfbar */
  coverageEntryBranchesPct?: number | null;
}

export interface SymbolRecord {
  id: string;
  stufe: SymbolStage;
  symbolName: string;
  entryFile: string;
  markers: Marker[];
  locEntry: number;
  locBundle: number;
  closureFiles: string[];
  closureDepth: number;
  cyclomaticApprox: number;
  tokensBundle: number;
  tokensBundleTests: number;
  tests: TestInfo;
  /** Protokoll 05 Amendment (Befund A5): id des Gewinner-Records, wenn dieses Symbol auf
   *  dasselbe Bündel (Closure + Vertragstests) normalisiert wie ein Symbol höherer Stufe. */
  duplikatVon?: string;
  flags: {
    frameworkCoupledDeps: string[];
    thirdPartyDeps: string[];
    unresolvedImports: string[];
  };
  gates: {
    minLocEntry: boolean; // Protokoll 05 A2: Entry >= 10 LOC
    tokenBudget: boolean; // Protokoll 05 A3: Buendel+Tests <= GATES.maxTokens (gates.ts)
    hasDirectTest: boolean; // Protokoll 04 B2: >= 1 direkter Testfall
    /** Protokoll 04 B3 (coverage-verify.ts): true = Entry-Coverage > 0, false = Import ohne
     *  Ausführung (disqualifiziert), null = nicht unit-prüfbar (z. B. nur E2E) */
    coverageVerified?: boolean | null;
    /** Protokoll 05 Amendment (Befund A5): false = Duplikat eines Bündels höherer Stufe
     *  (siehe duplikatVon); undefined/true = eigenständige Beobachtung */
    eigenstaendig?: boolean;
  };
}

export interface DiscoveryOutput {
  meta: {
    repo: string;
    framework: Framework;
    direction: string;
    accessDate: string;
    extractorVersion: string;
    /** HEAD-SHA des analysierten Clones (Reproduzierbarkeits-Pin); materialize verweigert
     *  bei Abweichung. Fehlt in Artefakten vor 2026-07-07. */
    repoCommit?: string | null;
    /** Analysierter Paketscope relativ zum Repository-Root (`.` bei Single-Package-Repos). */
    packageRoot?: string;
    note: string;
    /** Schwellenwerte, gegen die die gates-Booleans der Symbole geprüft wurden (zentrale
     *  GATES-Const in gates.ts); fehlt in Artefakten vor 2026-07-06. */
    gates?: { minLocEntry: number; maxTokens: number };
    /** Pfad-Aliase des Quellrepos (z. B. @/ → src), repo-relativ; vom Harness im Ziel-Scaffold
     *  rekonstruiert, damit gespiegelte Importe wieder auflösen. */
    aliases?: { prefix: string; target: string }[];
    counts: Record<string, number>;
  };
  symbols: SymbolRecord[];
}

export interface PackageScopeCandidate {
  path: string;
  codeFiles: number;
  testFiles: number;
  hasTestRunner: boolean;
  /** Fixture-/Demo-/Doku-Paket: bleibt zur Nachvollziehbarkeit gelistet, kommt aber nicht ins Ranking. */
  excluded?: true;
}

/** Ausbeute-Summary eines Shortlist-Scans (scan-shortlist.ts); von Ranking, Deep-Check und
 *  Review-Server gelesen. */
export interface ScanSummary {
  full_name: string;
  framework: string;
  stars: number;
  status:
    | "ok"
    | "monorepo"
    | "too_large"
    | "clone_failed"
    | "discovery_failed"
    | "discovery_timeout";
  codeFiles?: number;
  packageRoot?: string;
  stufen?: Record<string, { total: number; passing: number }>;
  chainsFull?: number;
  chainsPartial?: number;
  s4TokensMin?: number | null;
  scanDate: string;
  durationSec: number;
  error?: string;
  packageScope?: { reason: string; candidates: PackageScopeCandidate[] };
}
