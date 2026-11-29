import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import {
  Logger,
  VllmLeaseUnavailable,
  VllmManagerClient,
  VllmModelStartupFailed,
  createLlm,
  vllmStartupFailures,
} from "../../experiment-core/src/index.js";
import { startMockVllmManager, type RunningMockVllmManager } from "./mock-vllm-manager.js";

let running: RunningMockVllmManager | null = null;

afterEach(async () => {
  await running?.close();
  running = null;
  vllmStartupFailures.reset();
});

test("Manager-Mock deckt Modelle, Retry und Lease-Lebenszyklus über echtes HTTP ab", async () => {
  running = await startMockVllmManager({ transientChatFailures: 1 });
  const retries: string[] = [];
  const client = new VllmManagerClient({
    baseUrl: running.url,
    token: running.token,
    sleep: async () => undefined,
    onRetry: (event) => retries.push(event.reason),
  });

  assert.deepEqual(await client.listModels(), ["mock/Qwen-Test"]);
  const completion = await client.request<{ choices: Array<{ message: { content: string } }> }>(
    "POST",
    "/v1/chat/completions",
    { model: "mock/Qwen-Test", messages: [], stream: false },
  );
  assert.equal(completion.choices[0]?.message.content, "Lokale Mock-Antwort");
  assert.deepEqual(retries, ["HTTP 503"]);

  const leaseId = await client.acquireLease(60);
  assert.equal((await client.leaseStatus()).locked, true);
  await assert.rejects(() => client.acquireLease(60), VllmLeaseUnavailable);
  await client.renewLease(leaseId, 120);
  await client.releaseLease(leaseId);
  assert.equal((await client.leaseStatus()).locked, false);
});

test("Manager-Mock unterstützt OpenAI-kompatibles SSE ohne externen Modellaufruf", async () => {
  running = await startMockVllmManager();
  const response = await fetch(`${running.url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${running.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "mock/Qwen-Test", messages: [], stream: true }),
  });
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  assert.match(body, /Lokale Mock-Antwort/);
  assert.match(body, /data: \[DONE\]/);
});

test("Der echte Harness-Wrapper nutzt Manager-Variablen und übersteht einen 503", async () => {
  running = await startMockVllmManager({ transientChatFailures: 1 });
  const previous = {
    managerUrl: process.env.VLLM_MANAGER_URL,
    managerToken: process.env.VLLM_MANAGER_TOKEN,
    openaiUrl: process.env.OPENAI_BASE_URL,
    openaiKey: process.env.OPENAI_API_KEY,
  };
  process.env.VLLM_MANAGER_URL = running.url;
  process.env.VLLM_MANAGER_TOKEN = running.token;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_API_KEY;
  try {
    const llm = createLlm("mock/Qwen-Test", new Logger(), {
      provider: "openai-compatible",
      thinking: "disabled",
      maxAttempts: 1,
    });
    assert.equal(await llm("System", "Prompt", "manager-retry"), "Lokale Mock-Antwort");
    assert.equal(llm.callLog[0]?.attempts, 2);
    assert.equal(llm.callLog[0]?.streamed, true);
    assert.equal(typeof llm.callLog[0]?.timeToFirstTokenMs, "number");
  } finally {
    if (previous.managerUrl === undefined) delete process.env.VLLM_MANAGER_URL;
    else process.env.VLLM_MANAGER_URL = previous.managerUrl;
    if (previous.managerToken === undefined) delete process.env.VLLM_MANAGER_TOKEN;
    else process.env.VLLM_MANAGER_TOKEN = previous.managerToken;
    if (previous.openaiUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previous.openaiUrl;
    if (previous.openaiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous.openaiKey;
  }
});

test("model_startup_failed 3× in Folge bricht ohne weiteren Request ab, auch parallel", async () => {
  running = await startMockVllmManager({ startupFailures: Number.POSITIVE_INFINITY });
  const env = { VLLM_MANAGER_URL: running.url, VLLM_MANAGER_TOKEN: running.token };
  const sleeps: number[] = [];
  const llm = createLlm(
    "mock/Qwen-Test",
    new Logger(),
    { provider: "openai-compatible", thinking: "disabled", maxAttempts: 1 },
    undefined,
    env,
    { sleep: async (ms) => void sleeps.push(ms) },
  );

  await assert.rejects(() => llm("System", "Prompt", "startup-1"), VllmModelStartupFailed);
  assert.equal(running.chatAttempts(), 3);
  assert.equal(sleeps.length, 2);
  assert.equal(llm.failedCallLog[0]?.retryExhausted, "not-retryable");
  assert.equal(llm.failedCallLog[0]?.attempts, 3);

  const parallel = Array.from({ length: 8 }, (_, index) =>
    llm("System", "Prompt", `startup-parallel-${index}`),
  );
  for (const call of parallel) await assert.rejects(() => call, VllmModelStartupFailed);
  assert.equal(running.chatAttempts(), 3);
});

test("Startfehler unter der Schwelle werden retried, ein Erfolg setzt die Folge zurück", async () => {
  running = await startMockVllmManager({ startupFailures: 2 });
  const env = {
    VLLM_MANAGER_URL: running.url,
    VLLM_MANAGER_TOKEN: running.token,
    VLLM_STARTUP_FAIL_LIMIT: "3",
  };
  const llm = createLlm(
    "mock/Qwen-Test",
    new Logger(),
    { provider: "openai-compatible", thinking: "disabled", maxAttempts: 1 },
    undefined,
    env,
    { sleep: async () => undefined },
  );
  assert.equal(await llm("System", "Prompt", "startup-recovered"), "Lokale Mock-Antwort");
  assert.equal(llm.callLog[0]?.attempts, 3);
  assert.equal(vllmStartupFailures.anyTripped(), false);
});
