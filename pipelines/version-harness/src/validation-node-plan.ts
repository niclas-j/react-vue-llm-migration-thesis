/**
 * Node-Wahl eines bereits vorliegenden Validierungsnachweises. Prepare-Läufe leiten ihre Umgebung
 * sonst erneut aus den Repository-Metadaten ab und landen auf einer anderen Major als der Nachweis
 * (belegt: react-intersection-observer 14 statt 16, metalk8s 14 statt 20) — Build und Tests liefen
 * damit in einer Umgebung, die der grüne Nachweis nie geprüft hat.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { LTS_NODE_MAJORS, type NodeResolution } from "./test-runner.js";
import { nodeMajorOf, type NodeMajorRetrySignature } from "./environment-repairs.js";

export interface ValidationNodePlan {
  shared?: boolean;
  selection?: NodeResolution;
  before?: NodeResolution;
  after?: NodeResolution;
}

function isResolution(value: unknown): value is NodeResolution {
  return typeof (value as NodeResolution | undefined)?.major === "string";
}

export function nodeSelectionFromValidation(
  validation: unknown,
  label: "before" | "after",
  sha?: string,
): NodeResolution | undefined {
  const document = validation as
    | { schemaVersion?: unknown; nodePlan?: ValidationNodePlan; before?: any; after?: any }
    | null
    | undefined;
  if (!/^version-validation-v\d+$/.test(String(document?.schemaVersion))) return undefined;
  // Ein Nachweis eines anderen Paares beschreibt eine andere Umgebung und bindet hier nichts.
  if (sha && document?.[label]?.sha !== sha) return undefined;
  const plan = document?.nodePlan;
  const planned = plan?.shared ? plan.selection : plan?.[label];
  if (isResolution(planned)) return planned;
  if (isResolution(plan?.selection)) return plan.selection;
  const recorded = document?.[label]?.nodeSelection;
  return isResolution(recorded) ? recorded : undefined;
}

/** [setup] Erste Node-Major mit globalem `fetch`, `Response`, `Headers` und `Request`. */
export const NODE_GLOBAL_FETCH_MIN_MAJOR = 18;

/**
 * Ziel-Major eines Node-Major-Retrys: bei schreibgeschütztem `performance` die nächstniedrigere,
 * bei fehlendem globalem `fetch` die nächsthöhere LTS-Major mit `fetch`. `allows` prüft die
 * Zulässigkeit für beide Stände des Paares (engines, native Obergrenzen).
 */
export function nodeMajorRetryTarget(
  signature: NodeMajorRetrySignature,
  currentMajor: number,
  allows: (major: number) => boolean,
): string | undefined {
  const target =
    signature === "read-only-performance"
      ? LTS_NODE_MAJORS.filter((major) => major < currentMajor && allows(major)).at(-1)
      : currentMajor < NODE_GLOBAL_FETCH_MIN_MAJOR
        ? LTS_NODE_MAJORS.find(
            (major) =>
              major > currentMajor && major >= NODE_GLOBAL_FETCH_MIN_MAJOR && allows(major),
          )
        : undefined;
  return target === undefined ? undefined : String(target);
}

export interface NodeMajorRetry {
  from: string;
  to: string;
  signature: NodeMajorRetrySignature;
  /** Stand, dessen Testlauf die Signatur zeigte. */
  trigger: "before" | "after";
}

interface NodeRetryCandidate {
  node: string;
  stableGreen: boolean;
  failure?: { stage: string };
  nodeRetrySignature?: NodeMajorRetrySignature;
}

/**
 * Höchstens ein Retry je Paar: der erste Stand, dessen Testschritt mit einer Node-Major-Signatur
 * scheiterte. Build- und Installabbrüche lösen ihn nicht aus.
 */
export function planNodeMajorRetry(
  trees: Record<"before" | "after", NodeRetryCandidate>,
  allows: (major: number) => boolean,
): NodeMajorRetry | undefined {
  for (const trigger of ["before", "after"] as const) {
    const tree = trees[trigger];
    if (tree.stableGreen || tree.failure?.stage !== "test" || !tree.nodeRetrySignature) continue;
    const from = nodeMajorOf(tree.node);
    if (from === undefined) return undefined;
    const to = nodeMajorRetryTarget(tree.nodeRetrySignature, from, allows);
    return to === undefined
      ? undefined
      : { from: String(from), to, signature: tree.nodeRetrySignature, trigger };
  }
  return undefined;
}

/**
 * Nach dem Retry laufen beide Stände gemeinsam unter der Ziel-Major. Die ursprünglichen Wahlen je
 * Stand bleiben erhalten; `nodeSelectionFromValidation` liefert für Prepare-Läufe und Experiment
 * die Ziel-Major.
 */
export function nodePlanAfterMajorRetry<T extends ValidationNodePlan>(
  plan: T,
  retry: Pick<NodeMajorRetry, "to">,
): T & { shared: true; selection: NodeResolution } {
  return {
    ...plan,
    shared: true,
    selection: { major: retry.to, source: "test-signature-node-retry" },
  };
}

/** Liest die Node-Wahl aus `<workdir>/validation.json`, sofern der Nachweis eine trägt. */
export function recordedNodeSelection(
  workdir: string,
  label: "before" | "after",
  sha?: string,
): NodeResolution | undefined {
  try {
    return nodeSelectionFromValidation(
      JSON.parse(fs.readFileSync(path.join(workdir, "validation.json"), "utf8")),
      label,
      sha,
    );
  } catch {
    return undefined;
  }
}
