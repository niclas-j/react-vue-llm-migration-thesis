/** Kind of a red baseline run, from its failure reason and the collection diagnostic. */
import { STATIC_GATE_RULES } from "./static-gate-rules.js";

export type BaselineRedKind =
  | "assertion"
  | "pretest"
  | "collection-typecheck"
  | "collection-runtime";

const typecheckPatterns = STATIC_GATE_RULES.redKind.typecheckPatterns.map((p) => new RegExp(p));
const runtimeMarkers = STATIC_GATE_RULES.redKind.runtimeMarkers.map((p) => new RegExp(p));

export function classifyCollectionDiagnostic(
  diagnostic: string | null | undefined,
): "collection-typecheck" | "collection-runtime" {
  const text = diagnostic ?? "";
  if (runtimeMarkers.some((marker) => marker.test(text))) return "collection-runtime";
  const errorLines = text.split(/\r?\n/).filter((line) => /\berror\b/i.test(line));
  const isTypecheck = (line: string): boolean => typecheckPatterns.some((p) => p.test(line));
  return errorLines.length > 0 && errorLines.some(isTypecheck) && errorLines.every(isTypecheck)
    ? "collection-typecheck"
    : "collection-runtime";
}

export function classifyBaselineRedKind(
  baseline: { pass: boolean; failureReason: string | null; diagnostic?: string | null } | null,
): BaselineRedKind | null {
  if (!baseline || baseline.pass) return null;
  if (baseline.failureReason === "assertion-fail") return "assertion";
  if (baseline.failureReason === "pretest-failed") return "pretest";
  if (baseline.failureReason === "collection")
    return classifyCollectionDiagnostic(baseline.diagnostic);
  return null;
}
