import { sha256Bytes } from "./fs.js";

export const SYMBOL_FEATURE_SCHEMA = "symbol-features-v1" as const;

export interface FeatureFile {
  path: string;
  content: string;
}

export interface SymbolFeatures {
  schemaVersion: typeof SYMBOL_FEATURE_SCHEMA;
  locEntry: number;
  locBundle: number;
  physicalLocBundle: number;
  sourceFiles: number;
  testLoc: number;
  testFiles: number;
  numTests: number;
  numAssertions: number;
  cyclomaticApprox: number;
  closureDepth: number;
  firstPartyDependencies: number;
  thirdPartyDependencies: number;
  frameworkCoupledDependencies: number;
  mocksOnClosure: number;
  markers: string[];
  coverageStatementsPct: number | null;
  coverageBranchesPct: number | null;
  coverageStatus: "measured" | "unavailable" | "not-supported";
}

export function semanticLoc(text: string): number {
  return text.split("\n").filter((line) => {
    const value = line.trim();
    return (
      value !== "" && !value.startsWith("//") && !value.startsWith("*") && !value.startsWith("/*")
    );
  }).length;
}

export function cyclomaticApprox(text: string): number {
  return 1 + (text.match(/\b(if|for|while|case|catch)\b|&&|\|\||\?\?/g) ?? []).length;
}

export function extractSymbolFeatures(options: {
  entryContent: string;
  sourceFiles: FeatureFile[];
  testFiles: FeatureFile[];
  closureDepth: number;
  thirdPartyDependencies?: Iterable<string>;
  frameworkCoupledDependencies?: Iterable<string>;
  mocksOnClosure?: Iterable<string>;
  markers?: Iterable<string>;
  coverageStatementsPct?: number | null;
  coverageBranchesPct?: number | null;
  coverageStatus?: SymbolFeatures["coverageStatus"];
}): SymbolFeatures {
  const source = [...options.sourceFiles];
  const tests = [...options.testFiles];
  return {
    schemaVersion: SYMBOL_FEATURE_SCHEMA,
    locEntry: semanticLoc(options.entryContent),
    locBundle: source.reduce((sum, file) => sum + semanticLoc(file.content), 0),
    physicalLocBundle: source.reduce(
      (sum, file) => sum + (file.content ? file.content.split("\n").length : 0),
      0,
    ),
    sourceFiles: source.length,
    testLoc: tests.reduce((sum, file) => sum + semanticLoc(file.content), 0),
    testFiles: tests.length,
    numTests: tests.reduce(
      (sum, file) => sum + (file.content.match(/\b(?:it|test)\s*\(/g) ?? []).length,
      0,
    ),
    numAssertions: tests.reduce(
      (sum, file) => sum + (file.content.match(/\bexpect\s*\(/g) ?? []).length,
      0,
    ),
    cyclomaticApprox: cyclomaticApprox(options.entryContent),
    closureDepth: options.closureDepth,
    firstPartyDependencies: Math.max(0, source.length - 1),
    thirdPartyDependencies: new Set(options.thirdPartyDependencies ?? []).size,
    frameworkCoupledDependencies: new Set(options.frameworkCoupledDependencies ?? []).size,
    mocksOnClosure: new Set(options.mocksOnClosure ?? []).size,
    markers: [...new Set(options.markers ?? [])].sort(),
    coverageStatementsPct: options.coverageStatementsPct ?? null,
    coverageBranchesPct: options.coverageBranchesPct ?? null,
    coverageStatus:
      options.coverageStatus ??
      (options.coverageStatementsPct == null ? "unavailable" : "measured"),
  };
}

export function symbolFeaturesSha256(features: SymbolFeatures): string {
  return sha256Bytes(JSON.stringify(features));
}
