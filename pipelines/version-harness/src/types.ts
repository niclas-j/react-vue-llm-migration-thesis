export type Framework = "vue" | "react";
export type PairDiscovery =
  | "migration_commit"
  | "migration_pr"
  | "release_pair"
  | "package_history";
export type SearchLanguage = "TypeScript" | "JavaScript" | "Vue";

export interface CandidateVersion {
  ref: string;
  sha: string;
  version: string;
  committedAt?: string;
}

export interface Candidate {
  schemaVersion: "version-candidate-v2";
  full_name: string;
  framework: Framework;
  stars: number;
  license: string;
  url: string;
  /** Repository-relativer Paketroot; `.` bei klassischen Single-Package-Repositories. */
  packageRoot?: string;
  discoveredAt: string;
  discovery: {
    pairDiscovery: PairDiscovery;
    snapshot: string;
    queries: string[];
    /** Geänderte Implementierungsdateien unter dem gewählten Paketroot als Recall-Priorität. */
    changedImplementationFiles?: number;
    /** Früherer Snapshot, aus dem das Qualifikationsergebnis unverändert übernommen wurde. */
    reusedFrom?: string;
    evidence?: { sha: string; url: string; message: string }[];
    /** Provenienz des package.json-Historienpfads (`pairDiscovery: "package_history"`). */
    packageHistory?: PackageHistoryProvenance;
  };
  before: CandidateVersion;
  after: CandidateVersion;
  distance: {
    commits: number;
    filesChanged: number;
    additions: number;
    deletions: number;
  };
  scripts: {
    before: { test: string; build: string };
    after: { test: string; build: string };
  };
  typescriptHint: boolean;
}

export interface SearchRepository {
  full_name: string;
  html_url: string;
  stargazers_count: number;
  license: { spdx_id?: string | null } | null;
  default_branch: string;
  fork: boolean;
  archived: boolean;
  pushed_at: string | null;
  created_at: string;
  sourceQueries: string[];
  migrationEvidence?: { sha: string; url: string; message: string }[];
}

export interface SearchSegment {
  language: SearchLanguage;
  minStars: number;
  maxStars: number;
  query: string;
  totalCount: number;
  fetched: number;
  incomplete: boolean;
}

export interface PackageHistoryProvenance {
  packagePath: string;
  packageRootKind: "root" | "workspace" | "example" | "docs" | "fixture";
  defaultBranch: string;
  /** Indizes auf der First-Parent-Linie des Default-Branches (0 = ältester Commit). */
  firstParentPositions: { before: number; after: number; head: number };
  /** Alle Major-Übergänge des Pakets; der letzte ist das primäre Paar. */
  transitions: {
    beforeSha: string;
    afterSha: string;
    afterCommittedAt: string;
    intermediate?: string[];
  }[];
  intermediate?: string[];
  /** Späterer Vergleichsstand nach dem direkten Paar, nicht Teil des primären Paars. */
  settledAfter: {
    sha: string;
    committedAt: string;
    commitsAfterDirect: number;
    reason: "cap" | "next-dependency-change" | "branch-head";
    changedImplementationFiles: number;
  };
}
