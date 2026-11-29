import { matrixCellConfigSha256, type MatrixCell, type MatrixParameters } from "./matrix.js";
import {
  PROVIDER_IDS,
  REASONING_EFFORTS,
  validateProviderModel,
  validateProviderReasoningEffort,
  type ProviderId,
  type ReasoningEffort,
} from "../../experiment-core/src/llm.js";

const PARAMETER_KEYS = new Set<keyof MatrixParameters>([
  "provider",
  "model",
  "temperature",
  "maxOutputTokens",
  "thinking",
  "reasoningEffort",
  "budgetN",
  "budgetM",
  "requestTimeoutMs",
  "llmMaxAttempts",
  "llmBackoffBaseMs",
  "context",
]);

interface AxisValue {
  id: string;
  label: string;
  parameters: Partial<MatrixParameters>;
}

interface Axis {
  id: string;
  values: AxisValue[];
}

export interface ResolvedMatrixSpec {
  schemaVersion: "version-experiment-matrix-spec-v1";
  matrixId: string;
  corpusPath: string;
  workRoot: string;
  execution: { concurrency: number; replicate: number; seed: string };
  metadata: {
    title: string;
    description: string;
    tags: string[];
    cellIdTemplate?: string;
    cellTitleTemplate?: string;
    report: { status: string; disclaimer: string };
  };
  design: { kind: "factorial" | "explicit"; axes?: Axis[] };
  cells: MatrixCell[];
}

function record(value: unknown, label: string): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} muss ein Objekt sein`);
  return value as Record<string, any>;
}

function nonempty(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} muss gesetzt sein`);
  return value.trim();
}

function slug(value: unknown, label: string): string {
  const result = nonempty(value, label);
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(result))
    throw new Error(`${label} enthält unzulässige Zeichen: ${result}`);
  return result;
}

function integer(value: unknown, label: string, minimum = 1): number {
  if (!Number.isInteger(value) || Number(value) < minimum)
    throw new Error(`${label} muss ganzzahlig >=${minimum} sein`);
  return Number(value);
}

function parameterPatch(value: unknown, label: string): Partial<MatrixParameters> {
  const raw = record(value, label);
  const unknown = Object.keys(raw).filter(
    (key) => !PARAMETER_KEYS.has(key as keyof MatrixParameters),
  );
  if (unknown.length)
    throw new Error(`${label} enthält unbekannte Parameter: ${unknown.join(", ")}`);
  return structuredClone(raw) as Partial<MatrixParameters>;
}

function resolvedParameters(value: Partial<MatrixParameters>, label: string): MatrixParameters {
  const missing = [...PARAMETER_KEYS].filter(
    (key) => !Object.prototype.hasOwnProperty.call(value, key),
  );
  if (missing.length) throw new Error(`${label} fehlen Parameter: ${missing.join(", ")}`);
  const parameters = value as MatrixParameters;
  if (!PROVIDER_IDS.includes(parameters.provider as ProviderId))
    throw new Error(`${label}.provider ist ungültig`);
  nonempty(parameters.model, `${label}.model`);
  validateProviderModel(parameters.provider, parameters.model);
  if (!Number.isFinite(parameters.temperature) || parameters.temperature < 0)
    throw new Error(`${label}.temperature muss eine Zahl >=0 sein`);
  integer(parameters.maxOutputTokens, `${label}.maxOutputTokens`);
  if (parameters.thinking !== "enabled" && parameters.thinking !== "disabled")
    throw new Error(`${label}.thinking ist ungültig`);
  if (!REASONING_EFFORTS.includes(parameters.reasoningEffort as ReasoningEffort))
    throw new Error(`${label}.reasoningEffort ist ungültig`);
  validateProviderReasoningEffort(parameters.provider, parameters.reasoningEffort);
  integer(parameters.budgetN, `${label}.budgetN`);
  integer(parameters.budgetM, `${label}.budgetM`);
  integer(parameters.requestTimeoutMs, `${label}.requestTimeoutMs`);
  integer(parameters.llmMaxAttempts, `${label}.llmMaxAttempts`);
  integer(parameters.llmBackoffBaseMs, `${label}.llmBackoffBaseMs`, 0);
  if (parameters.context !== null) {
    const context = record(parameters.context, `${label}.context`);
    slug(context.id, `${label}.context.id`);
    if (context.placement !== "initial-only")
      throw new Error(`${label}.context.placement muss initial-only sein`);
  }
  return structuredClone(parameters);
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim()))
    throw new Error(`${label} muss eine Liste nichtleerer Strings sein`);
  if (value.some((item) => item.includes(",")))
    throw new Error(`${label} darf keine Kommata enthalten`);
  return [...new Set(value.map((item) => item.trim()))];
}

function renderTemplate(
  template: string,
  matrixId: string,
  matrixTitle: string,
  factors: Record<string, AxisValue>,
): string {
  const ids = Object.values(factors).map((factor) => factor.id);
  const labels = Object.values(factors).map((factor) => factor.label);
  const tokens: Record<string, string> = {
    matrixId,
    matrixTitle,
    cell: ids.join("--"),
    "cell.label": labels.join(" × "),
  };
  for (const [axisId, factor] of Object.entries(factors)) {
    tokens[axisId] = factor.id;
    tokens[`${axisId}.label`] = factor.label;
  }
  return template.replace(/\{([^{}]+)\}/g, (_, token: string) => {
    if (!(token in tokens)) throw new Error(`Unbekannter Template-Platzhalter {${token}}`);
    return tokens[token];
  });
}

function buildFactorialCells(
  rawAxes: unknown,
  base: Partial<MatrixParameters>,
  matrixId: string,
  metadata: ResolvedMatrixSpec["metadata"],
): { cells: MatrixCell[]; axes: Axis[] } {
  if (!Array.isArray(rawAxes) || rawAxes.length === 0)
    throw new Error("axes muss mindestens eine Achse enthalten");
  const axisIds = new Set<string>();
  const parameterOwners = new Map<string, string>();
  const axes = rawAxes.map((rawAxis, axisIndex) => {
    const source = record(rawAxis, `axes[${axisIndex}]`);
    const id = slug(source.id, `axes[${axisIndex}].id`);
    if (axisIds.has(id)) throw new Error(`Doppelte Achsen-ID: ${id}`);
    axisIds.add(id);
    if (!Array.isArray(source.values) || source.values.length < 2)
      throw new Error(`Achse ${id} benötigt mindestens zwei Werte`);
    const valueIds = new Set<string>();
    const values = source.values.map((rawValue: unknown, valueIndex: number) => {
      const entry = record(rawValue, `axes.${id}.values[${valueIndex}]`);
      const valueId = slug(entry.id, `axes.${id}.values[${valueIndex}].id`);
      if (valueIds.has(valueId)) throw new Error(`Doppelter Wert ${valueId} in Achse ${id}`);
      valueIds.add(valueId);
      const parameters = parameterPatch(
        entry.parameters,
        `axes.${id}.values[${valueIndex}].parameters`,
      );
      if (!Object.keys(parameters).length)
        throw new Error(`Achsenwert ${id}.${valueId} setzt keinen Parameter`);
      for (const key of Object.keys(parameters)) {
        const owner = parameterOwners.get(key);
        if (owner && owner !== id)
          throw new Error(`Parameter ${key} wird von den Achsen ${owner} und ${id} gesetzt`);
        parameterOwners.set(key, id);
      }
      return {
        id: valueId,
        label: nonempty(entry.label ?? valueId, `axes.${id}.values[${valueIndex}].label`),
        parameters,
      };
    });
    return { id, values };
  });

  let combinations: Array<{
    parameters: Partial<MatrixParameters>;
    factors: Record<string, AxisValue>;
  }> = [{ parameters: structuredClone(base), factors: {} }];
  for (const axis of axes) {
    combinations = combinations.flatMap((combination) =>
      axis.values.map((value) => ({
        parameters: { ...combination.parameters, ...value.parameters },
        factors: { ...combination.factors, [axis.id]: value },
      })),
    );
  }

  const idTemplate = metadata.cellIdTemplate ?? "{matrixId}--{cell}";
  const titleTemplate = metadata.cellTitleTemplate ?? "{matrixTitle}: {cell.label}";
  const cells = combinations.map((combination, index) => {
    const parameters = resolvedParameters(combination.parameters, `Zelle ${index + 1}`);
    const id = slug(
      renderTemplate(idTemplate, matrixId, metadata.title, combination.factors),
      `Zelle ${index + 1}.id`,
    );
    return {
      id,
      experimentId: id,
      label: renderTemplate("{cell.label}", matrixId, metadata.title, combination.factors),
      title: renderTemplate(titleTemplate, matrixId, metadata.title, combination.factors),
      description: metadata.description,
      tags: metadata.tags,
      factors: combination.factors,
      parameters,
      configSha256: matrixCellConfigSha256(parameters),
    };
  });
  return { cells, axes };
}

function buildExplicitCells(
  rawCells: unknown,
  base: Partial<MatrixParameters>,
  metadata: ResolvedMatrixSpec["metadata"],
): MatrixCell[] {
  if (!Array.isArray(rawCells) || rawCells.length < 2)
    throw new Error("cells muss mindestens zwei explizite Zellen enthalten");
  return rawCells.map((rawCell, index) => {
    const source = record(rawCell, `cells[${index}]`);
    const id = slug(source.id, `cells[${index}].id`);
    const parameters = resolvedParameters(
      { ...base, ...parameterPatch(source.parameters, `cells[${index}].parameters`) },
      `cells[${index}]`,
    );
    const label = nonempty(source.label ?? id, `cells[${index}].label`);
    return {
      id,
      experimentId: id,
      label,
      title: nonempty(source.title ?? `${metadata.title}: ${label}`, `cells[${index}].title`),
      description: nonempty(
        source.description ?? metadata.description,
        `cells[${index}].description`,
      ),
      tags: source.tags ? stringList(source.tags, `cells[${index}].tags`) : metadata.tags,
      factors: {},
      parameters,
      configSha256: matrixCellConfigSha256(parameters),
    };
  });
}

export function resolveMatrixSpec(value: unknown): ResolvedMatrixSpec {
  const source = record(value, "Matrix-Spec");
  if (source.schemaVersion !== "version-experiment-matrix-spec-v1")
    throw new Error("Matrix-Spec besitzt nicht version-experiment-matrix-spec-v1");
  const matrixId = slug(source.matrixId, "matrixId");
  const metadataSource = record(source.metadata, "metadata");
  const report = record(metadataSource.report, "metadata.report");
  const metadata: ResolvedMatrixSpec["metadata"] = {
    title: nonempty(metadataSource.title, "metadata.title"),
    description: nonempty(metadataSource.description, "metadata.description"),
    tags: stringList(metadataSource.tags, "metadata.tags"),
    cellIdTemplate:
      metadataSource.cellIdTemplate === undefined
        ? undefined
        : nonempty(metadataSource.cellIdTemplate, "metadata.cellIdTemplate"),
    cellTitleTemplate:
      metadataSource.cellTitleTemplate === undefined
        ? undefined
        : nonempty(metadataSource.cellTitleTemplate, "metadata.cellTitleTemplate"),
    report: {
      status: nonempty(report.status, "metadata.report.status"),
      disclaimer: nonempty(report.disclaimer, "metadata.report.disclaimer"),
    },
  };
  const executionSource = record(source.execution, "execution");
  const execution = {
    concurrency: integer(executionSource.concurrency, "execution.concurrency"),
    replicate: integer(executionSource.replicate, "execution.replicate"),
    seed: nonempty(executionSource.seed, "execution.seed"),
  };
  const base = parameterPatch(source.base ?? {}, "base");
  const hasAxes = source.axes !== undefined;
  const hasCells = source.cells !== undefined;
  if (hasAxes === hasCells) throw new Error("Genau eines von axes oder cells muss gesetzt sein");
  const factorial = hasAxes ? buildFactorialCells(source.axes, base, matrixId, metadata) : null;
  const cells = factorial?.cells ?? buildExplicitCells(source.cells, base, metadata);
  const duplicates = cells.filter(
    (cell, index) => cells.findIndex((item) => item.id === cell.id) !== index,
  );
  if (duplicates.length) throw new Error(`Doppelte Zell-ID: ${duplicates[0].id}`);
  return {
    schemaVersion: "version-experiment-matrix-spec-v1",
    matrixId,
    corpusPath: nonempty(source.corpusPath, "corpusPath"),
    workRoot: nonempty(source.workRoot, "workRoot"),
    execution,
    metadata,
    design: factorial ? { kind: "factorial", axes: factorial.axes } : { kind: "explicit" },
    cells,
  };
}
