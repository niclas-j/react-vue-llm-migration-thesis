import { retryAfterMs as parseRetryAfterMs } from "./http.js";
import { sleep as defaultSleep } from "./io.js";
import { providerFetch } from "./provider-fetch.js";
import {
  VLLM_RETRY_DEFAULTS,
  VLLM_RETRYABLE_STATUS,
  type VllmModelStartupFailed,
  isVllmModelStartupFailure,
  vllmRetryWaitMs,
  vllmStartupFailures,
  type VllmStartupFailureTracker,
} from "./vllm-manager-client.js";

/** Modellstarts auf der H200 dauerten 8–18 min; 45 min lassen Raum für Eviction plus Neustart. */
export const VLLM_WARMUP_TIMEOUT_DEFAULT_MS = 45 * 60 * 1000;
export const VLLM_WARMUP_SCHEMA = "experiment-vllm-warmup-v1";

export function vllmWarmupTimeoutMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.VLLM_WARMUP_TIMEOUT_MS?.trim();
  if (!raw) return VLLM_WARMUP_TIMEOUT_DEFAULT_MS;
  const timeoutMs = Number(raw);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`VLLM_WARMUP_TIMEOUT_MS muss eine positive Ganzzahl sein: ${raw}`);
  }
  return timeoutMs;
}

export interface VllmWarmupAttempt {
  attempt: number;
  startedAt: string;
  durationMs: number;
  httpStatus: number | null;
  error: string | null;
  waitMs: number | null;
}

export interface VllmWarmupReport {
  model: string;
  ok: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  timeoutMs: number;
  attempts: number;
  startupFailure: boolean;
  error: string | null;
  attemptLog: VllmWarmupAttempt[];
}

export class VllmWarmupFailed extends Error {
  constructor(
    message: string,
    readonly report: VllmWarmupReport,
    cause?: VllmModelStartupFailed,
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = "VllmWarmupFailed";
  }
}

export interface VllmWarmupOptions {
  model: string;
  /** Manager-Wurzel (`VLLM_MANAGER_URL`); der Request geht an `<baseUrl>/v1/chat/completions`. */
  baseUrl: string;
  token: string;
  timeoutMs: number;
  startupFailLimit: number;
  fetch?: typeof globalThis.fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  log?: (line: string) => void;
  tracker?: VllmStartupFailureTracker;
}

/**
 * Ein einzelner Minimal-Request (max_tokens 1), der den Modellstart des Managers auslöst und
 * abwartet, bevor der Worker-Pool seine volle Concurrency öffnet. Er zählt nicht als Lauf, geht in
 * kein Budget ein und hinterlässt keine Ergebnisse außer dem Bericht. Transiente Fehler werden bis
 * zur Frist wiederholt; Startfehler laufen über denselben prozessweiten Zähler wie reguläre Calls.
 */
export async function warmUpVllmModel(options: VllmWarmupOptions): Promise<VllmWarmupReport> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const log = options.log ?? ((line: string) => console.error(line));
  const tracker = options.tracker ?? vllmStartupFailures;
  const requestFetch = options.fetch ?? providerFetch(options.timeoutMs);
  const url = `${options.baseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
  const startedMs = now();
  const deadline = startedMs + options.timeoutMs;
  const attemptLog: VllmWarmupAttempt[] = [];
  const report = (ok: boolean, error: string | null, startupFailure = false): VllmWarmupReport => {
    const finishedMs = now();
    return {
      model: options.model,
      ok,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: finishedMs - startedMs,
      timeoutMs: options.timeoutMs,
      attempts: attemptLog.length,
      startupFailure,
      error,
      attemptLog,
    };
  };
  const fail = (message: string, startupFailure?: VllmModelStartupFailed): never => {
    const final = report(false, message, startupFailure !== undefined);
    log(`[warmup] ${options.model}: abgebrochen nach ${seconds(final.durationMs)} — ${message}`);
    throw new VllmWarmupFailed(
      `Warm-up für ${options.model} fehlgeschlagen, keine Tasks gestartet: ${message}`,
      final,
      startupFailure,
    );
  };

  log(
    `[warmup] ${options.model}: Warm-up-Request vor dem Batch (Frist ${seconds(options.timeoutMs)})`,
  );
  for (let attempt = 1; ; attempt++) {
    const tripped = tracker.trippedError(options.model);
    if (tripped) fail(tripped.message, tripped);
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      fail(`Frist ${seconds(options.timeoutMs)} ohne Antwort verstrichen`);
    }
    const attemptStartedMs = now();
    const entry: VllmWarmupAttempt = {
      attempt,
      startedAt: new Date(attemptStartedMs).toISOString(),
      durationMs: 0,
      httpStatus: null,
      error: null,
      waitMs: null,
    };
    attemptLog.push(entry);
    let retryAfter: number | null = null;
    let failure: unknown = null;
    let retryable = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    try {
      const response = await requestFetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: options.model,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
          stream: false,
        }),
        signal: controller.signal,
      });
      entry.httpStatus = response.status;
      const body = await response.text();
      if (response.ok) {
        entry.durationMs = now() - attemptStartedMs;
        tracker.recordSuccess(options.model);
        const final = report(true, null);
        log(
          `[warmup] ${options.model}: bereit nach ${seconds(final.durationMs)} (${attempt} Versuch(e))`,
        );
        return final;
      }
      failure = `HTTP ${response.status}: ${body.slice(0, 300)}`;
      retryAfter = parseRetryAfterMs(response.headers);
      retryable = VLLM_RETRYABLE_STATUS.has(response.status) || isVllmModelStartupFailure(body);
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(timer);
    }
    entry.durationMs = now() - attemptStartedMs;
    const errorText = describe(failure);
    entry.error = errorText;
    if (isVllmModelStartupFailure(failure)) {
      const startup = tracker.recordFailure(options.model, errorText, options.startupFailLimit);
      log(
        `[warmup] ${options.model}: vLLM-Modellstart fehlgeschlagen (${startup.failures}/${options.startupFailLimit} in Folge)`,
      );
      if (startup.error) fail(startup.error.message, startup.error);
    }
    if (!retryable) fail(`nicht wiederholbarer Fehler: ${errorText}`);
    const waitMs = Math.min(
      vllmRetryWaitMs(attempt, VLLM_RETRY_DEFAULTS, retryAfter, random),
      Math.max(0, deadline - now()),
    );
    entry.waitMs = waitMs;
    log(
      `[warmup] ${options.model}: Versuch ${attempt} noch nicht bereit (${errorText.slice(0, 160)}) — ` +
        `warte ${seconds(waitMs)}, verstrichen ${seconds(now() - startedMs)}/${seconds(options.timeoutMs)}`,
    );
    await sleep(waitMs);
  }
}

function seconds(milliseconds: number): string {
  return `${Math.round(milliseconds / 1000)}s`;
}

function describe(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeText =
      cause instanceof Error ? ` (${cause.name}: ${cause.message})` : cause ? ` (${cause})` : "";
    return `${error.name}: ${error.message}${causeText}`;
  }
  return String(error);
}
