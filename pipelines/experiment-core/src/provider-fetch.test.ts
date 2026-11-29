import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterEach, test } from "vitest";
import { LLM_DEFAULTS, buildOpenAIClientOptions } from "./llm.js";
import { providerDispatcherOptions, providerFetch } from "./provider-fetch.js";

let server: Server | null = null;

afterEach(async () => {
  const running = server;
  server = null;
  if (running) {
    running.closeAllConnections();
    await new Promise<void>((resolve) => running.close(() => resolve()));
  }
});

async function delayedHeaders(delayMs: number): Promise<string> {
  server = createServer((_request, response) => {
    setTimeout(() => {
      if (response.destroyed) return;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{}");
    }, delayMs);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("kein TCP-Port");
  return `http://127.0.0.1:${address.port}/`;
}

test("Dispatcher-Grenzen folgen dem konfigurierten Timeout statt undicis 300 s", () => {
  assert.deepEqual(providerDispatcherOptions(3_600_000), {
    headersTimeout: 3_600_000,
    bodyTimeout: 3_600_000,
  });
  assert.throws(() => providerDispatcherOptions(0), /positive Ganzzahl/);
});

test("Header-Wartezeit wird durch den Provider-Timeout begrenzt, nicht durch einen festen Default", async () => {
  const url = await delayedHeaders(2_500);
  const tight = await providerFetch(150)(url).then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(tight instanceof Error);
  assert.equal((tight.cause as { code?: string } | undefined)?.code, "UND_ERR_HEADERS_TIMEOUT");

  const response = await providerFetch(5_000)(url);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {});
});

test("OpenAI-Client nutzt den Provider-Transport mit requestTimeoutMs", () => {
  const options = buildOpenAIClientOptions(
    { ...LLM_DEFAULTS, provider: "openai-compatible", requestTimeoutMs: 3_600_000 },
    { VLLM_MANAGER_URL: "http://manager.test", VLLM_MANAGER_TOKEN: "secret" },
  );
  assert.equal(options.timeout, 3_600_000);
  assert.equal(options.fetch, providerFetch(3_600_000));
  assert.notEqual(options.fetch, providerFetch(600_000));
});
