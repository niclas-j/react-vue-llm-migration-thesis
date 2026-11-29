import { strict as assert } from "node:assert";
import { test } from "vitest";
import {
  VllmLeaseUnavailable,
  VllmManagerClient,
  VllmRetryBudgetExhausted,
  VLLM_RETRY_DEFAULTS,
  vllmRetryWaitMs,
} from "./vllm-manager-client.js";

function response(
  status: number,
  body: unknown = {},
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function scriptedFetch(script: Array<Response | Error>): typeof fetch {
  return (async () => {
    const next = script.shift();
    if (!next) throw new Error("Fake-Fetch wurde häufiger als erwartet aufgerufen");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
}

test("Retry-After wird wörtlich respektiert und nicht durch Backoff ersetzt", () => {
  assert.equal(
    vllmRetryWaitMs(1, VLLM_RETRY_DEFAULTS, 60 * 60 * 1000, () => 0),
    60 * 60 * 1000,
  );
  assert.equal(
    vllmRetryWaitMs(1, { ...VLLM_RETRY_DEFAULTS, maxSingleWaitMs: 1_000 }, 99_000),
    1_000,
  );
});

test("Equal Jitter bleibt in der oberen Hälfte des exponentiellen Fensters", () => {
  const policy = { ...VLLM_RETRY_DEFAULTS, backoffBaseMs: 100, backoffCapMs: 1_000 };
  assert.equal(
    vllmRetryWaitMs(1, policy, null, () => 0),
    50,
  );
  assert.equal(
    vllmRetryWaitMs(1, policy, null, () => 1),
    100,
  );
  assert.equal(
    vllmRetryWaitMs(5, policy, null, () => 1),
    1_000,
  );
});

test("503 wartet Retry-After ab und liefert anschließend das Ergebnis", async () => {
  const waits: number[] = [];
  const retries: unknown[] = [];
  const client = new VllmManagerClient({
    baseUrl: "http://manager.test",
    token: "test",
    fetch: scriptedFetch([
      response(503, { detail: "protected" }, { "Retry-After": "2" }),
      response(200, { models: [{ name: "Qwen/Test" }] }),
    ]),
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    },
    onRetry: (event) => retries.push(event),
  });
  assert.deepEqual(await client.listModels(), ["Qwen/Test"]);
  assert.deepEqual(waits, [2_000]);
  assert.equal(retries.length, 1);
});

test("Lease-Konflikt scheitert sofort statt das Retrybudget zu verbrennen", async () => {
  let waits = 0;
  const client = new VllmManagerClient({
    baseUrl: "http://manager.test",
    token: "test",
    fetch: scriptedFetch([response(409, { detail: "held" })]),
    sleep: async () => {
      waits += 1;
    },
  });
  await assert.rejects(client.acquireLease(600), VllmLeaseUnavailable);
  assert.equal(waits, 0);
});

test("Lease wird auch bei einem Fehler der Aktion freigegeben und TTL wird erneuert übergeben", async () => {
  const calls: Array<{ url: string; body: string }> = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body ?? "") });
    if (String(input).endsWith("/lock/acquire")) return response(200, { lease_id: "lease-1" });
    if (String(input).endsWith("/lock/release")) return response(200, { released: true });
    return response(200);
  }) as typeof fetch;
  const client = new VllmManagerClient({
    baseUrl: "http://manager.test",
    token: "test",
    fetch: fake,
  });
  await assert.rejects(
    client.withModelLease(600, async () => {
      throw new Error("Experiment fehlgeschlagen");
    }),
    /Experiment fehlgeschlagen/,
  );
  assert.equal(calls.at(0)?.body, JSON.stringify({ ttl_seconds: 600 }));
  assert.equal(calls.at(-1)?.body, JSON.stringify({ lease_id: "lease-1" }));
});

test("Wartebudget beendet einen dauerhaft blockierten Request", async () => {
  const client = new VllmManagerClient({
    baseUrl: "http://manager.test",
    token: "test",
    fetch: scriptedFetch([response(503, {}, { "Retry-After": "2" })]),
    policy: { maxTotalWaitMs: 1_000 },
    sleep: async () => {},
  });
  await assert.rejects(client.listModels(), VllmRetryBudgetExhausted);
});

test("Lease-Erneuerung wartet bei einem Fehler nicht im Hintergrund weiter", async () => {
  let waits = 0;
  const client = new VllmManagerClient({
    baseUrl: "http://manager.test",
    token: "test",
    fetch: scriptedFetch([response(503, {}, { "Retry-After": "3600" })]),
    sleep: async () => {
      waits += 1;
    },
  });
  await assert.rejects(client.renewLease("lease-1", 600), /HTTP 503/);
  assert.equal(waits, 0);
});
