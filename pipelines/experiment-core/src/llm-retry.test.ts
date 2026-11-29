import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "vitest";
import { LLM_DEFAULTS, createLlm, llmBackoffWaitMs, summarizeLlmRetries } from "./llm.js";
import { Logger } from "./io.js";

interface ScriptedReply {
  status: number;
  headers?: Record<string, string>;
}

/** Antwortet der Reihe nach mit den Skript-Stati; danach (und bei 200) mit einer gültigen Antwort.
 *  Alle Request-Bodies werden roh mitgeschnitten. */
async function serveScripted(script: ScriptedReply[]): Promise<{
  port: number;
  bodies: string[];
  close(): Promise<void>;
}> {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const reply = script[bodies.length] ?? { status: 200 };
      bodies.push(body);
      if (reply.status !== 200) {
        response.writeHead(reply.status, {
          "content-type": "application/json",
          ...reply.headers,
        });
        response.end(JSON.stringify({ error: { message: `status ${reply.status}` } }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-retry",
          object: "chat.completion",
          created: 1,
          model: "qwen3.6-served",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    port: address.port,
    bodies,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

function retryLlm(
  port: number,
  options: Parameters<typeof createLlm>[2],
  random: () => number = () => 0.5,
) {
  const sleeps: number[] = [];
  const llm = createLlm(
    "qwen3.6",
    new Logger(),
    { ...LLM_DEFAULTS, provider: "openai-compatible", ...options },
    undefined,
    { OPENAI_API_KEY: "fake-secret", OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1` },
    {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random,
    },
  );
  return { llm, sleeps };
}

test("Backoff ohne neue Parameter bleibt exakt Basis·2^(n−1)", async () => {
  const server = await serveScripted([{ status: 503 }, { status: 503 }, { status: 503 }]);
  try {
    const { llm, sleeps } = retryLlm(server.port, { maxAttempts: 4, backoffBaseMs: 10_000 });
    assert.equal(await llm("sys", "prompt", "regression"), "ok");
    assert.deepEqual(sleeps, [10_000, 20_000, 40_000]);
    assert.equal(llm.options.backoffMaxMs, undefined);
    assert.equal("backoffMaxMs" in llm.options, false);
    assert.equal("retryMaxWaitMs" in llm.options, false);
    assert.equal("backoffJitter" in llm.options, false);
    assert.equal(llm.callLog[0].retries, 3);
    assert.equal(llm.callLog[0].retryWaitMs, 70_000);
    assert.deepEqual(
      llm.callLog[0].attemptLog.map((a) => a.backoffMs),
      [10_000, 20_000, 40_000, null],
    );
  } finally {
    await server.close();
  }
  for (let attempt = 1; attempt <= 8; attempt++) {
    assert.equal(llmBackoffWaitMs(attempt, { backoffBaseMs: 10_000 }), 10_000 * 2 ** (attempt - 1));
  }
});

test("Backoff-Deckel begrenzt jede Pause, Gesamtbudget kürzt die letzte und beendet den Call", async () => {
  const server = await serveScripted(Array.from({ length: 20 }, () => ({ status: 503 })));
  try {
    const { llm, sleeps } = retryLlm(server.port, {
      maxAttempts: 20,
      backoffBaseMs: 10_000,
      backoffMaxMs: 60_000,
      retryMaxWaitMs: 200_000,
    });
    await assert.rejects(() => llm("sys", "prompt", "budget"), /503/);
    // 10+20+40+60+60 = 190 s, Rest 10 s, danach Budget aufgebraucht.
    assert.deepEqual(sleeps, [10_000, 20_000, 40_000, 60_000, 60_000, 10_000]);
    assert.equal(server.bodies.length, 7);
    assert.equal(llm.callLog.length, 0);
    assert.equal(llm.failedCallLog.length, 1);
    const failed = llm.failedCallLog[0];
    assert.equal(failed.retryExhausted, "wait-budget");
    assert.equal(failed.attempts, 7);
    assert.equal(failed.retries, 6);
    assert.equal(failed.retryWaitMs, 200_000);
    assert.match(failed.error, /503/);
    assert.equal(failed.attemptLog.length, 7);
    assert.equal(failed.attemptLog.at(-1)?.backoffMs, null);
    assert.equal(llm.usage.calls, 0);
    assert.equal(llm.usage.totalTokens, 0);
  } finally {
    await server.close();
  }
});

test("maxAttempts erschöpft: callLog-Eintrag mit retryExhausted=max-attempts, Usage unverändert", async () => {
  const server = await serveScripted([{ status: 200 }, { status: 502 }, { status: 502 }]);
  try {
    const { llm, sleeps } = retryLlm(server.port, { maxAttempts: 2, backoffBaseMs: 100 });
    assert.equal(await llm("sys", "prompt", "erst-ok"), "ok");
    const usageBefore = { ...llm.usage };
    await assert.rejects(() => llm("sys", "prompt", "dann-kaputt"), /502/);
    assert.deepEqual(sleeps, [100]);
    assert.deepEqual(llm.usage, usageBefore);
    assert.equal(llm.callLog.length, 1);
    assert.equal(llm.callLog[0].retries, 0);
    assert.equal(llm.failedCallLog.length, 1);
    assert.equal(llm.failedCallLog[0].label, "dann-kaputt");
    assert.equal(llm.failedCallLog[0].retryExhausted, "max-attempts");
    assert.equal(llm.failedCallLog[0].retries, 1);
    assert.equal(llm.failedCallLog[0].retryWaitMs, 100);
    assert.equal(summarizeLlmRetries(llm.callLog), null);
    assert.deepEqual(summarizeLlmRetries([...llm.callLog, ...llm.failedCallLog]), {
      calls: 1,
      retries: 1,
      waitMs: 100,
    });
  } finally {
    await server.close();
  }
});

test("nicht retrybarer Fehler: ein Versuch, callLog-Eintrag not-retryable, gleiche Exception", async () => {
  const server = await serveScripted([{ status: 400 }]);
  try {
    const { llm, sleeps } = retryLlm(server.port, { maxAttempts: 4, retryMaxWaitMs: 1000 });
    const error = await llm("sys", "prompt", "400").catch((e) => e);
    assert.equal(error?.status, 400);
    assert.equal(error?.constructor?.name, "BadRequestError");
    assert.deepEqual(sleeps, []);
    assert.equal(llm.callLog.length, 0);
    assert.equal(llm.failedCallLog[0].retryExhausted, "not-retryable");
    assert.equal(llm.failedCallLog[0].retries, 0);
    assert.equal(summarizeLlmRetries(llm.failedCallLog), null);
  } finally {
    await server.close();
  }
});

test("equal-Jitter zieht aus [d/2, d] des gedeckelten Exponentialwerts", async () => {
  const opts = { backoffBaseMs: 10_000, backoffMaxMs: 60_000, backoffJitter: "equal" as const };
  assert.equal(
    llmBackoffWaitMs(1, opts, () => 0),
    5_000,
  );
  assert.equal(
    llmBackoffWaitMs(1, opts, () => 1),
    10_000,
  );
  assert.equal(
    llmBackoffWaitMs(4, opts, () => 0),
    30_000,
  );
  assert.equal(
    llmBackoffWaitMs(4, opts, () => 1),
    60_000,
  );
  assert.equal(
    llmBackoffWaitMs(4, { ...opts, backoffJitter: "none" }, () => 0),
    60_000,
  );

  const server = await serveScripted([{ status: 503 }, { status: 503 }]);
  try {
    const randoms = [0, 1];
    const { llm, sleeps } = retryLlm(
      server.port,
      { maxAttempts: 3, backoffBaseMs: 1000, backoffJitter: "equal" },
      () => randoms.shift() ?? 0.5,
    );
    assert.equal(await llm("sys", "prompt", "jitter"), "ok");
    assert.deepEqual(sleeps, [500, 2000]);
  } finally {
    await server.close();
  }
});

test("Retry-After hat Vorrang, wird nicht gejittert, aber aufs Restbudget gekürzt", async () => {
  const server = await serveScripted([
    { status: 429, headers: { "retry-after": "30" } },
    { status: 429, headers: { "retry-after": "30" } },
  ]);
  try {
    const { llm, sleeps } = retryLlm(
      server.port,
      {
        maxAttempts: 5,
        backoffBaseMs: 1000,
        backoffMaxMs: 2000,
        backoffJitter: "equal",
        retryMaxWaitMs: 45_000,
      },
      () => 0,
    );
    assert.equal(await llm("sys", "prompt", "retry-after"), "ok");
    assert.deepEqual(sleeps, [30_000, 15_000]);
    assert.equal(llm.callLog[0].retryWaitMs, 45_000);
  } finally {
    await server.close();
  }
});

test("jeder Versuch sendet byteidentisch denselben Request", async () => {
  const server = await serveScripted([{ status: 500 }, { status: 504 }, { status: 408 }]);
  try {
    const { llm } = retryLlm(server.port, {
      maxAttempts: 4,
      backoffBaseMs: 1,
      backoffJitter: "equal",
      retryMaxWaitMs: 100,
    });
    assert.equal(await llm("sys", "prompt", "identisch"), "ok");
    assert.equal(server.bodies.length, 4);
    assert.equal(new Set(server.bodies).size, 1);
    const withoutPolicy = await serveScripted([]);
    try {
      const plain = retryLlm(withoutPolicy.port, { maxAttempts: 4, backoffBaseMs: 1 });
      await plain.llm("sys", "prompt", "identisch");
      assert.equal(withoutPolicy.bodies[0], server.bodies[0]);
    } finally {
      await withoutPolicy.close();
    }
  } finally {
    await server.close();
  }
});
