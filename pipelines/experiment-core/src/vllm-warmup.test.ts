import assert from "node:assert/strict";
import { test } from "vitest";
import {
  VllmModelStartupFailed,
  VllmStartupFailureTracker,
  isVllmModelStartupFailure,
  vllmStartupFailLimit,
} from "./vllm-manager-client.js";
import {
  VLLM_WARMUP_TIMEOUT_DEFAULT_MS,
  VllmWarmupFailed,
  vllmWarmupTimeoutMs,
  warmUpVllmModel,
  type VllmWarmupOptions,
} from "./vllm-warmup.js";

const MODEL = "Qwen/Qwen3.6-35B-A3B:256k";

/** Simulierte Uhr: jeder Request kostet `requestMs`, jede Pause die angeforderte Dauer. */
function harness(responses: Array<() => Response | Error>, requestMs = 30_000) {
  let clock = 1_000_000;
  const requests: Array<Record<string, unknown>> = [];
  const sleeps: number[] = [];
  const lines: string[] = [];
  const tracker = new VllmStartupFailureTracker();
  const options: VllmWarmupOptions = {
    model: MODEL,
    baseUrl: "http://manager.test/",
    token: "secret",
    timeoutMs: VLLM_WARMUP_TIMEOUT_DEFAULT_MS,
    startupFailLimit: 3,
    tracker,
    now: () => clock,
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (line) => lines.push(line),
    fetch: (async (url: string, init: RequestInit) => {
      assert.equal(url, "http://manager.test/v1/chat/completions");
      requests.push(JSON.parse(String(init.body)));
      clock += requestMs;
      const next = responses[Math.min(requests.length - 1, responses.length - 1)]();
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as typeof fetch,
  };
  return { options, requests, sleeps, lines, tracker, elapsed: () => clock - 1_000_000 };
}

const loading = () =>
  new Response(JSON.stringify({ error: { message: "model is loading" } }), { status: 503 });
const ready = () =>
  new Response(JSON.stringify({ choices: [{ message: { content: "p" } }] }), { status: 200 });
const startupFailed = () =>
  new Response(
    JSON.stringify({
      error: { message: "vLLM refused to start: model_startup_failed", retryable: true },
    }),
    { status: 503 },
  );
const headersTimeout = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
  });

test("Warm-up wartet transient über den Modellstart hinweg und meldet Dauer und Versuche", async () => {
  const run = harness([loading, headersTimeout, loading, ready]);
  const report = await warmUpVllmModel(run.options);

  assert.equal(report.ok, true);
  assert.equal(report.attempts, 4);
  assert.equal(report.error, null);
  assert.equal(report.model, MODEL);
  assert.equal(report.durationMs, run.elapsed());
  assert.equal(run.requests.length, 4);
  assert.deepEqual(run.requests[0], {
    model: MODEL,
    messages: [{ role: "user", content: "ping" }],
    max_tokens: 1,
    stream: false,
  });
  assert.equal(run.sleeps.length, 3);
  assert.deepEqual(
    report.attemptLog.map((entry) => entry.httpStatus),
    [503, null, 503, 200],
  );
  assert.match(report.attemptLog[1].error ?? "", /UND_ERR_HEADERS_TIMEOUT|Headers Timeout/);
  assert.ok(run.lines.some((line) => /bereit nach/.test(line)));
});

test("Warm-up scheitert nach der Frist mit Bericht und ohne weiteren Request", async () => {
  const run = harness([loading], 60_000);
  run.options.timeoutMs = 10 * 60_000;
  const error = await warmUpVllmModel(run.options).then(
    () => null,
    (failure: unknown) => failure,
  );

  assert.ok(error instanceof VllmWarmupFailed);
  assert.match(error.message, /keine Tasks gestartet/);
  assert.equal(error.report.ok, false);
  assert.equal(error.report.startupFailure, false);
  assert.equal(error.report.attempts, run.requests.length);
  assert.ok(run.elapsed() >= 10 * 60_000);
  assert.ok(run.elapsed() < 10 * 60_000 + 60_000 + 1);
});

test("Warm-up bricht bei nicht wiederholbarem Fehler sofort ab", async () => {
  const run = harness([
    () => new Response(JSON.stringify({ error: { message: "unknown model" } }), { status: 400 }),
  ]);
  const error = await warmUpVllmModel(run.options).then(
    () => null,
    (failure: unknown) => failure,
  );
  assert.ok(error instanceof VllmWarmupFailed);
  assert.match(error.message, /nicht wiederholbar.*HTTP 400/);
  assert.equal(run.requests.length, 1);
  assert.equal(run.sleeps.length, 0);
});

test("model_startup_failed 3× in Folge ist nicht retrybar und sperrt das Modell prozessweit", async () => {
  const run = harness([startupFailed]);
  const error = await warmUpVllmModel(run.options).then(
    () => null,
    (failure: unknown) => failure,
  );

  assert.ok(error instanceof VllmWarmupFailed);
  assert.ok(error.cause instanceof VllmModelStartupFailed);
  assert.equal(error.report.startupFailure, true);
  assert.equal(run.requests.length, 3);
  assert.ok(run.tracker.trippedError(MODEL) instanceof VllmModelStartupFailed);

  const again = await warmUpVllmModel(run.options).then(
    () => null,
    (failure: unknown) => failure,
  );
  assert.ok(again instanceof VllmWarmupFailed);
  assert.equal(run.requests.length, 3);
});

test("ein Erfolg setzt die Folge der Startfehler zurück", async () => {
  const tracker = new VllmStartupFailureTracker();
  assert.equal(tracker.recordFailure(MODEL, "x", 3).error, null);
  assert.equal(tracker.recordFailure(MODEL, "x", 3).error, null);
  tracker.recordSuccess(MODEL);
  assert.equal(tracker.recordFailure(MODEL, "x", 3).failures, 1);
  assert.equal(tracker.recordFailure(MODEL, "x", 3).error, null);
  const third = tracker.recordFailure(MODEL, "x", 3);
  assert.equal(third.newlyTripped, true);
  assert.ok(third.error instanceof VllmModelStartupFailed);
  tracker.recordSuccess(MODEL);
  assert.ok(tracker.trippedError(MODEL));
  assert.equal(tracker.trippedError("anderes/Modell"), null);
  assert.equal(tracker.anyTripped(), true);
});

test("Startfehler-Signatur wird in Meldung, Body und Ursachen erkannt", () => {
  assert.equal(isVllmModelStartupFailure("vLLM refused to start: model_startup_failed"), true);
  assert.equal(
    isVllmModelStartupFailure(
      Object.assign(new Error("503 upstream"), {
        error: { message: "vLLM refused to start: model_startup_failed" },
      }),
    ),
    true,
  );
  assert.equal(
    isVllmModelStartupFailure(new Error("wrapper", { cause: { code: "model_startup_failed" } })),
    true,
  );
  assert.equal(isVllmModelStartupFailure(new Error("503 model is loading")), false);
});

test("Env-Schwellen: Defaults, Overrides und ungültige Werte", () => {
  assert.equal(vllmStartupFailLimit({}), 3);
  assert.equal(vllmStartupFailLimit({ VLLM_STARTUP_FAIL_LIMIT: "5" }), 5);
  assert.throws(() => vllmStartupFailLimit({ VLLM_STARTUP_FAIL_LIMIT: "0" }), /Ganzzahl/);
  assert.equal(vllmWarmupTimeoutMs({}), 45 * 60_000);
  assert.equal(vllmWarmupTimeoutMs({ VLLM_WARMUP_TIMEOUT_MS: "60000" }), 60_000);
  assert.throws(() => vllmWarmupTimeoutMs({ VLLM_WARMUP_TIMEOUT_MS: "abc" }), /positive/);
});
