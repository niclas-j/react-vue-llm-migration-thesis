import * as fs from "node:fs";
import type { RoundClass } from "./budget.js";
import { resumeRunKey } from "./experiment-resume.js";
import { sha256Bytes } from "./fs.js";
import {
  accumulateUsage,
  emptyLlmUsageTotals,
  type Llm,
  type LlmCallRecord,
  type LlmChatMessage,
  type LlmUsageTotals,
} from "./llm.js";
import type { ConversationReplay, MigrationEngineRound } from "./migration-engine.js";
import { integer, record, sha256Hex, string } from "./schema.js";

export const REPLAY_BUNDLE_SCHEMA = "run-continuation-replay-v1" as const;
export const EXPERIMENT_REPLAY_FILE = "replay.json";
/** Recording for a rescoring replay: a replay bundle next to `experiment.json` that answers every
 *  call of a recorded run and allows no live call. It does not enter the experiment config. */
export const RESCORE_RECORDING_FILE = "replay-recording.json";
export const REPLAY_TRANSCRIPT_SCHEMA = "repair-conversation-transcript-v1" as const;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Task ids are `safeId` values of up to 220 characters (version tasks carry the symbol path).
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,219}$/;
const BUNDLE_KEYS = ["schemaVersion", "sourceExperiment", "runs"] as const;
const RUN_KEYS = [
  "taskId",
  "replicate",
  "source",
  "calls",
  "usedM",
  "messages",
  "rounds",
  "callRecords",
] as const;

export type ReplayMessage = { role: "system" | "user" | "assistant"; content: string };

export interface ReplayRoundClass {
  klasse: RoundClass;
  errorKind: string | null;
  pass: boolean | null;
}

export interface ReplayRound extends ReplayRoundClass {
  round: number;
}

/** Recording of one run that ended at its call budget: the conversation the model saw and the
 *  class of every round, bound to the source record by its hash. */
export interface ReplayRun {
  taskId: string;
  replicate: number;
  source: { experimentId: string; recordSha256: string };
  /** Recorded model calls k; the continuation answers the first k calls from `messages`. */
  calls: number;
  usedM: number;
  /** system, initial prompt, then answer and feedback per call; the feedback after call k is
   *  present when the source run recorded it. */
  messages: ReplayMessage[];
  rounds: ReplayRound[];
  callRecords: LlmCallRecord[];
}

export interface ReplayBundle {
  schemaVersion: typeof REPLAY_BUNDLE_SCHEMA;
  /** Name of the experiment whose effective runs are continued. */
  sourceExperiment: string;
  runs: ReplayRun[];
}

function assertKnownKeys(
  source: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(source).filter((key) => !keys.includes(key));
  if (unknown.length) throw new Error(`${label} has unknown fields: ${unknown.join(", ")}`);
}

function parseMessages(value: unknown, label: string): ReplayMessage[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be a list`);
  return value.map((entry, index) => {
    const item = record(entry, `${label}[${index}]`);
    const role = item.role;
    if (role !== "system" && role !== "user" && role !== "assistant") {
      throw new Error(`${label}[${index}].role is invalid: ${String(role)}`);
    }
    if (typeof item.content !== "string") {
      throw new Error(`${label}[${index}].content must be a string`);
    }
    return { role, content: item.content };
  });
}

/** Position of every message is fixed by the round structure: answer i at 2i, its feedback at
 *  2i+1. Returns what breaks that structure, or null. */
function transcriptStructureIssue(
  messages: readonly ReplayMessage[],
  calls: number,
): string | null {
  if (messages[0]?.role !== "system" || messages[1]?.role !== "user") {
    return "transcript does not start with a system and a user message";
  }
  const assistants = messages.filter((message) => message.role === "assistant").length;
  if (assistants !== calls) {
    return `transcript has ${assistants} assistant message(s) for ${calls} recorded call(s)`;
  }
  if (messages.length !== 2 * calls + 1 && messages.length !== 2 * calls + 2) {
    return `transcript has ${messages.length} messages, expected ${2 * calls + 1} or ${2 * calls + 2}`;
  }
  for (let index = 2; index < messages.length; index += 1) {
    const expected = index % 2 === 0 ? "assistant" : "user";
    if (messages[index]!.role !== expected) {
      return `transcript message ${index} is ${messages[index]!.role}, expected ${expected}`;
    }
  }
  return null;
}

function parseRounds(value: unknown, label: string): ReplayRound[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be a list`);
  return value.map((entry, index) => {
    const item = record(entry, `${label}[${index}]`);
    assertKnownKeys(item, ["round", "klasse", "errorKind", "pass"], `${label}[${index}]`);
    const klasse = item.klasse;
    if (klasse !== "statisch" && klasse !== "assertion") {
      throw new Error(`${label}[${index}].klasse is invalid: ${String(klasse)}`);
    }
    if (item.errorKind !== null && typeof item.errorKind !== "string") {
      throw new Error(`${label}[${index}].errorKind must be a string or null`);
    }
    if (item.pass !== null && typeof item.pass !== "boolean") {
      throw new Error(`${label}[${index}].pass must be a boolean or null`);
    }
    const round = integer(item.round, `${label}[${index}].round`, 1);
    if (round !== index + 1) throw new Error(`${label}[${index}].round must be ${index + 1}`);
    return { round, klasse, errorKind: item.errorKind, pass: item.pass };
  });
}

function parseRun(value: unknown, label: string): ReplayRun {
  const item = record(value, label);
  assertKnownKeys(item, RUN_KEYS, label);
  const taskId = string(item.taskId, `${label}.taskId`);
  if (!TASK_ID.test(taskId)) throw new Error(`${label}.taskId is invalid: ${taskId}`);
  const source = record(item.source, `${label}.source`);
  assertKnownKeys(source, ["experimentId", "recordSha256"], `${label}.source`);
  const experimentId = string(source.experimentId, `${label}.source.experimentId`);
  if (!ID.test(experimentId)) throw new Error(`${label}.source.experimentId is invalid`);
  const calls = integer(item.calls, `${label}.calls`, 1);
  const messages = parseMessages(item.messages, `${label}.messages`);
  const structure = transcriptStructureIssue(messages, calls);
  if (structure) throw new Error(`${label}: ${structure}`);
  const rounds = parseRounds(item.rounds, `${label}.rounds`);
  if (rounds.length !== calls) {
    throw new Error(`${label}: ${rounds.length} round(s) for ${calls} recorded call(s)`);
  }
  if (!Array.isArray(item.callRecords) || item.callRecords.length !== calls) {
    throw new Error(`${label}.callRecords must hold one record per recorded call`);
  }
  item.callRecords.forEach((entry, index) => record(entry, `${label}.callRecords[${index}]`));
  return {
    taskId,
    replicate: integer(item.replicate, `${label}.replicate`, 1),
    source: {
      experimentId,
      recordSha256: sha256Hex(source.recordSha256, `${label}.source.recordSha256`),
    },
    calls,
    usedM: integer(item.usedM, `${label}.usedM`, 0),
    messages,
    rounds,
    callRecords: item.callRecords as LlmCallRecord[],
  };
}

export function parseReplayBundle(value: unknown): ReplayBundle {
  const source = record(value, "replay bundle");
  if (source.schemaVersion !== REPLAY_BUNDLE_SCHEMA) {
    throw new Error(`replay bundle requires schemaVersion=${REPLAY_BUNDLE_SCHEMA}`);
  }
  assertKnownKeys(source, BUNDLE_KEYS, "replay bundle");
  const sourceExperiment = string(source.sourceExperiment, "sourceExperiment");
  if (!ID.test(sourceExperiment)) throw new Error("sourceExperiment is invalid");
  if (!Array.isArray(source.runs) || !source.runs.length) {
    throw new Error("replay bundle requires a non-empty runs list");
  }
  const seen = new Set<string>();
  const runs = source.runs.map((entry, index) => {
    const run = parseRun(entry, `runs[${index}]`);
    const key = resumeRunKey(run.taskId, run.replicate);
    if (seen.has(key)) throw new Error(`replay bundle holds ${key} twice`);
    seen.add(key);
    return run;
  });
  return { schemaVersion: REPLAY_BUNDLE_SCHEMA, sourceExperiment, runs };
}

/** Canonical bytes of a bundle: runs ordered by task and replicate, so the same selection always
 *  yields the same `bundleSha256`. */
export function serializeReplayBundle(bundle: ReplayBundle): string {
  const runs = [...bundle.runs].sort(
    (left, right) =>
      (left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0) ||
      left.replicate - right.replicate,
  );
  return `${JSON.stringify({ ...bundle, runs })}\n`;
}

export interface LoadedReplayBundle {
  bundle: ReplayBundle;
  bundleSha256: string;
  runs: Map<string, ReplayRun>;
}

export function loadReplayBundle(file: string): LoadedReplayBundle {
  const bytes = fs.readFileSync(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`replay bundle ${file} is not valid JSON: ${String(error)}`);
  }
  const bundle = parseReplayBundle(parsed);
  return {
    bundle,
    bundleSha256: sha256Bytes(bytes),
    runs: new Map(bundle.runs.map((run) => [resumeRunKey(run.taskId, run.replicate), run])),
  };
}

/** Loads a bundle and binds it to the `execution.replay` entry of the experiment. */
export function loadReplayBundleFor(
  file: string,
  expected: { bundleSha256: string; sourceExperiment: string },
): LoadedReplayBundle {
  const loaded = loadReplayBundle(file);
  if (loaded.bundleSha256 !== expected.bundleSha256) {
    throw new Error(
      `replay bundle ${file} has sha256 ${loaded.bundleSha256}, ` +
        `execution.replay.bundleSha256 names ${expected.bundleSha256}`,
    );
  }
  if (loaded.bundle.sourceExperiment !== expected.sourceExperiment) {
    throw new Error(
      `replay bundle ${file} continues ${loaded.bundle.sourceExperiment}, ` +
        `execution.replay.sourceExperiment names ${expected.sourceExperiment}`,
    );
  }
  return loaded;
}

type JsonRecord = Record<string, any>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The run stopped because the call budget ran out and had not passed: the default selection of a
 *  continuation. Runs that ended early (stagnation, stall, degeneration) would end at the same
 *  point with any budget. */
export function endedAtCallBudget(result: unknown): boolean {
  if (!isRecord(result)) return false;
  const budget = result.budget;
  const terminal = result.terminal;
  return (
    isRecord(budget) &&
    isRecord(terminal) &&
    budget.nSaturated === true &&
    terminal.outcome === "fail" &&
    result.outcome?.pass !== true &&
    !result.earlyTermination &&
    !["stagnation", "degeneration"].includes(String(result.failure?.reason ?? ""))
  );
}

/**
 * Why a finalized run cannot be continued by replay; empty when it can. The conditions make the
 * recording a complete description of the run: one accepted answer per call and nothing the model
 * saw besides the transcript. `rescore` drops the conditions that only a continuation needs (the
 * run ended at its call budget), so a passed or early-ended run can be replayed in full.
 */
export function replayabilityIssues(
  result: unknown,
  transcript: unknown,
  options: { rescore?: boolean } = {},
): string[] {
  if (!isRecord(result)) return ["run-result.json is not an object"];
  const issues: string[] = [];
  const response = isRecord(result.response) ? result.response : {};
  if (response.repairContext !== "conversation") {
    issues.push(`repairContext is ${String(response.repairContext ?? "unset")}, not conversation`);
  }
  if (response.solverMode === "tool-loop" || result.agentLoop) {
    issues.push("solverMode is tool-loop, not the round-based solver");
  }
  if (result.staging) issues.push("staged migration");
  if (result.preAnalysis) issues.push("pre-analysis call outside the conversation");
  if (result.advisor) issues.push("advisor call outside the conversation");
  if (!options.rescore && !endedAtCallBudget(result)) {
    issues.push(
      `did not end at the call budget without passing (terminal ${String(result.terminal?.outcome)}/${String(result.terminal?.reason)})`,
    );
  }
  const usedN = result.budget?.usedN;
  const budgetN = result.config?.budgetN;
  if (options.rescore ? typeof usedN !== "number" || usedN < 1 : usedN !== budgetN) {
    issues.push(`used ${String(usedN)} of ${String(budgetN)} calls`);
  }
  const calls: unknown[] = Array.isArray(result.llm?.calls) ? result.llm.calls : [];
  if (calls.length !== usedN) {
    issues.push(`${calls.length} recorded call(s) for ${String(usedN)} budget call(s)`);
  }
  const limited = calls.filter((call) => isRecord(call) && call.limitKind !== null).length;
  if (limited) issues.push(`${limited} call(s) ended at a length limit`);
  const failedCalls = Array.isArray(result.llm?.failedCalls) ? result.llm.failedCalls.length : 0;
  if (failedCalls) issues.push(`${failedCalls} failed call(s)`);
  const rerolls = Array.isArray(result.degenerationRerolls) ? result.degenerationRerolls.length : 0;
  if (rerolls) issues.push(`${rerolls} degeneration reroll(s)`);
  const rounds: unknown[] = Array.isArray(result.rounds) ? result.rounds : [];
  if (rounds.length !== calls.length) {
    issues.push(`${rounds.length} round(s) for ${calls.length} recorded call(s)`);
  }
  if (!isRecord(transcript)) {
    issues.push("conversation transcript is missing");
  } else if (transcript.schemaVersion !== REPLAY_TRANSCRIPT_SCHEMA) {
    issues.push(`conversation transcript has schemaVersion ${String(transcript.schemaVersion)}`);
  } else {
    try {
      const structure = transcriptStructureIssue(
        parseMessages(transcript.messages, "messages"),
        calls.length,
      );
      if (structure) issues.push(structure);
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
    }
  }
  return issues;
}

/** Builds the recording of one run; the caller has established `replayabilityIssues() == []`. */
export function replayRunFrom(
  result: unknown,
  transcript: unknown,
  recordSha256: string,
  options: { rescore?: boolean } = {},
): ReplayRun {
  const issues = replayabilityIssues(result, transcript, options);
  if (issues.length) throw new Error(`run is not replayable: ${issues.join("; ")}`);
  const source = result as JsonRecord;
  return {
    taskId: String(source.taskId),
    replicate: typeof source.repetition === "number" ? source.repetition : 1,
    source: { experimentId: String(source.experiment.id), recordSha256 },
    calls: source.budget.usedN,
    usedM: source.budget.usedM,
    messages: parseMessages((transcript as JsonRecord).messages, "messages"),
    rounds: (source.rounds as JsonRecord[]).map((round, index) => ({
      round: index + 1,
      klasse: round.klasse,
      errorKind: typeof round.errorKind === "string" ? round.errorKind : null,
      pass: typeof round.pass === "boolean" ? round.pass : null,
    })),
    callRecords: (source.llm.calls as LlmCallRecord[]).map(({ replayed: _replayed, ...call }) => ({
      ...call,
    })),
  };
}

/** Why a job cannot continue (or, with `rescore`, replay) the recorded run under its
 *  configuration; empty when it can. A rescoring replay runs with the recorded budgets. */
export function replayConfigurationIssues(
  run: ReplayRun,
  job: {
    solverMode?: string;
    repairContext?: string;
    preAnalysis?: string;
    staged: boolean;
    budgetN: number;
    budgetM: number;
  },
  options: { rescore?: boolean } = {},
): string[] {
  const issues: string[] = [];
  if (job.solverMode === "tool-loop") issues.push("solverMode=tool-loop cannot be replayed");
  if (job.repairContext !== "conversation") {
    issues.push(`repairContext=${job.repairContext ?? "unset"} cannot be replayed`);
  }
  if ((job.preAnalysis ?? "off") !== "off") issues.push("pre-analysis cannot be replayed");
  if (job.staged) issues.push("staged migration cannot be replayed");
  if (options.rescore) {
    if (job.budgetN < run.calls) {
      issues.push(`budgetN=${job.budgetN} is smaller than the ${run.calls} recorded call(s)`);
    }
    return issues;
  }
  if (job.budgetN <= run.calls) {
    issues.push(`budgetN=${job.budgetN} is not larger than the ${run.calls} recorded call(s)`);
  }
  if (job.budgetM <= run.usedM) {
    issues.push(`budgetM=${job.budgetM} is not larger than the ${run.usedM} recorded test run(s)`);
  }
  return issues;
}

export type ReplayMismatch =
  | { kind: "opening"; message: string }
  | { kind: "round-class"; round: number; recorded: ReplayRoundClass; actual: ReplayRoundClass }
  | { kind: "ended-early"; round: number }
  | { kind: "unrecorded-call"; call: number };

/** `replay` block of the run result of a continued run. */
export interface ReplayReport {
  source: { experimentId: string; recordSha256: string };
  /** Calls answered from the recording; they are in `llm.calls[]` with `replayed: true`. */
  replayedCalls: number;
  /** Per replayed round: whether the regenerated feedback equals the recorded one that the
   *  conversation carries. null when the round produced no feedback or the recording has none. */
  rounds: Array<{ round: number; feedbackIdentical: boolean | null }>;
  /** Token totals of the calls this run actually made; `llm.usage` also counts replayed calls. */
  liveUsage: LlmUsageTotals;
  mismatch?: ReplayMismatch;
}

export interface ReplaySession {
  llm: Llm;
  hook: ConversationReplay;
  report(): ReplayReport;
}

function describeClass(value: ReplayRoundClass): string {
  return [
    value.klasse,
    ...(value.errorKind === null ? [] : [value.errorKind]),
    ...(value.pass === null ? [] : [value.pass ? "pass" : "fail"]),
  ].join("/");
}

function firstDifference(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    if (left[index] !== right[index]) return index;
  }
  return limit;
}

/**
 * Wraps the Llm of one job so the first `run.calls` conversation calls return the recorded
 * answers without a request, and supplies the engine hook that keeps the conversation on the
 * recording. Call log and usage are the base instance's: replayed calls enter them with their
 * original record, later calls are made by the base instance and write their raw dumps as usual.
 * With `rescore`, a call beyond the recording is never made: it throws and is reported as
 * `unrecorded-call`.
 */
export function createReplaySession(
  base: Llm,
  run: ReplayRun,
  options: { rescore?: boolean } = {},
): ReplaySession {
  if (!base.converse) throw new Error("replay requires an Llm with conversation mode");
  const rescore = options.rescore === true;
  const thinkingEnabled = base.options.thinking === "enabled";
  const feedbackFlags = new Map<number, boolean | null>();
  let replayedCalls = 0;
  let mismatch: ReplayMismatch | null = null;

  const converse: NonNullable<Llm["converse"]> = async (messages, label, options) => {
    if (replayedCalls >= run.calls) {
      if (rescore) {
        mismatch = { kind: "unrecorded-call", call: replayedCalls + 1 };
        throw new Error(
          `replay: the harness requested model call ${replayedCalls + 1}, the recording holds ${run.calls}`,
        );
      }
      return base.converse!(messages, label, options);
    }
    const call = replayedCalls + 1;
    const recorded = run.messages.slice(0, 2 * call);
    // The engine hook has put the recorded feedback into the conversation, so a difference here
    // means the request no longer is the recorded one and the recorded answer does not belong to it.
    const differs =
      messages.length !== recorded.length ||
      messages.some(
        (message, index) =>
          message.role !== recorded[index]!.role || message.content !== recorded[index]!.content,
      );
    if (differs) {
      throw new Error(`replay: request of call ${call} differs from the recorded conversation`);
    }
    const callRecord: LlmCallRecord = { ...run.callRecords[call - 1]!, replayed: true };
    base.callLog.push(callRecord);
    accumulateUsage(base.usage, callRecord, thinkingEnabled);
    replayedCalls = call;
    return run.messages[2 * call]!.content;
  };

  const llm = ((system: string, prompt: string, label: string) =>
    base(system, prompt, label)) as Llm;
  if (base.chat) llm.chat = base.chat.bind(base);
  llm.converse = converse;
  llm.modelId = base.modelId;
  llm.options = base.options;
  llm.callLog = base.callLog;
  llm.failedCallLog = base.failedCallLog;
  llm.usage = base.usage;
  llm.setRawDir = (dir: string) => base.setRawDir(dir);
  Object.defineProperty(llm, "rawDir", { get: () => base.rawDir, enumerable: true });

  const hook: ConversationReplay = {
    rounds: run.calls,
    ...(rescore ? { endsWithRecording: true } : {}),
    openingMismatch(messages: readonly LlmChatMessage[]): string | null {
      for (const index of [0, 1]) {
        const recorded = run.messages[index]!;
        const actual = messages[index];
        if (actual?.role === recorded.role && actual.content === recorded.content) continue;
        const name = index === 0 ? "system prompt" : "initial prompt";
        const at =
          typeof actual?.content === "string"
            ? firstDifference(actual.content, recorded.content)
            : 0;
        const message = `replay: ${name} differs from the recorded one (first difference at character ${at})`;
        mismatch = { kind: "opening", message };
        return message;
      }
      return null;
    },
    roundMismatch(event: MigrationEngineRound): string | null {
      const recorded = run.rounds[event.round - 1];
      if (!recorded) return null;
      const actual: ReplayRoundClass = {
        klasse: event.klasse,
        errorKind: event.errorKind ?? null,
        pass: event.pass ?? null,
      };
      if (
        actual.klasse === recorded.klasse &&
        actual.errorKind === recorded.errorKind &&
        actual.pass === recorded.pass
      ) {
        return null;
      }
      const { round: _round, ...recordedClass } = recorded;
      mismatch = { kind: "round-class", round: event.round, recorded: recordedClass, actual };
      return `replay: round ${event.round} is ${describeClass(actual)}, recorded ${describeClass(recordedClass)}`;
    },
    endedEarly(round: number): string {
      mismatch = { kind: "ended-early", round };
      return `replay: the run ended in round ${round}, the recorded run went on to round ${run.calls}`;
    },
    feedback(round: number, regenerated: string): string {
      if (round > run.calls) return regenerated;
      const recorded = run.messages[2 * round + 1];
      if (!recorded) {
        feedbackFlags.set(round, null);
        return regenerated;
      }
      feedbackFlags.set(round, recorded.content === regenerated);
      return recorded.content;
    },
  };

  return {
    llm,
    hook,
    report(): ReplayReport {
      const liveUsage = emptyLlmUsageTotals();
      for (const call of base.callLog) {
        if (!call.replayed) accumulateUsage(liveUsage, call, thinkingEnabled);
      }
      return {
        source: run.source,
        replayedCalls,
        rounds: Array.from({ length: replayedCalls }, (_unused, index) => ({
          round: index + 1,
          feedbackIdentical: feedbackFlags.get(index + 1) ?? null,
        })),
        liveUsage,
        ...(mismatch ? { mismatch } : {}),
      };
    },
  };
}
