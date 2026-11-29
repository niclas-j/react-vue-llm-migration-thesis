#!/usr/bin/env node
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface MockVllmManagerOptions {
  token?: string;
  models?: string[];
  host?: string;
  port?: number;
  transientChatFailures?: number;
  /** Chat-Requests, die wie ein gescheiterter vLLM-Start beantwortet werden (503,
   *  `model_startup_failed`); `Infinity` = jeder Request. */
  startupFailures?: number;
  /** Ersetzt den Antworttext; ohne Angabe bleibt es bei der neutralen Standardantwort. */
  chatContent?: string;
  /** Antworttexte in Aufrufreihenfolge; nach dem letzten Eintrag gilt wieder chatContent. */
  chatContents?: string[];
  /** Ersetzt finish_reason aller Antworten — etwa `content_filter` für terminale Providerlagen. */
  chatFinishReason?: string;
  /** finish_reason je Chat-Request in Aufrufreihenfolge; ohne Eintrag gilt chatFinishReason. */
  chatFinishReasons?: Array<string | null>;
  /** Werkzeugaufrufe je Chat-Request (Agentenmodus); ein Eintrag ersetzt den Antworttext dieses
   *  Requests durch `tool_calls` mit finish_reason `tool_calls`. */
  chatToolCalls?: Array<Array<{ name: string; arguments: Record<string, unknown> }> | null>;
  /** Gemeldete Cache-Treffer je Antwort (`usage.prompt_tokens_details.cached_tokens`). */
  chatCachedTokens?: number;
}

export interface RunningMockVllmManager {
  server: Server;
  url: string;
  token: string;
  /** Angenommene Chat-Requests in Aufrufreihenfolge — Grundlage für Prompt-Assertions. */
  chatRequests: Array<Record<string, unknown>>;
  /** Alle Chat-Requests einschließlich der abgewiesenen. */
  chatAttempts(): number;
  close(): Promise<void>;
}

interface Lease {
  leaseId: string;
  ttlSeconds: number;
  expiresAt: number;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

function bearerToken(request: IncomingMessage): string | null {
  const value = request.headers.authorization;
  return value?.startsWith("Bearer ") ? value.slice("Bearer ".length) : null;
}

function mockUsage(cachedTokens?: number): Record<string, unknown> {
  return {
    prompt_tokens: 4,
    completion_tokens: 3,
    total_tokens: 7,
    ...(cachedTokens === undefined
      ? {}
      : { prompt_tokens_details: { cached_tokens: cachedTokens } }),
  };
}

function mockToolCalls(
  calls: ReadonlyArray<{ name: string; arguments: Record<string, unknown> }>,
  requestIndex: number,
) {
  return calls.map((call, index) => ({
    id: `call_${requestIndex}_${index}`,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  }));
}

function completionBody(
  model: string,
  content: string,
  finishReason = "stop",
  toolCalls?: ReturnType<typeof mockToolCalls>,
  cachedTokens?: number,
): Record<string, unknown> {
  return {
    id: "chatcmpl-local-mock",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: toolCalls
          ? { role: "assistant", content: null, tool_calls: toolCalls }
          : { role: "assistant", content },
        finish_reason: toolCalls ? "tool_calls" : finishReason,
      },
    ],
    usage: mockUsage(cachedTokens),
  };
}

/**
 * Lokaler, zustandsbehafteter Doppelgänger der für Batch-Runs relevanten Manager-Endpunkte.
 * Er enthält absichtlich keine Proxy-Funktion und kann daher niemals einen echten GPU-Call auslösen.
 */
export async function startMockVllmManager(
  options: MockVllmManagerOptions = {},
): Promise<RunningMockVllmManager> {
  const token = options.token ?? "local-test-token";
  const models = options.models ?? ["mock/Qwen-Test"];
  let lease: Lease | null = null;
  let remainingChatFailures = options.transientChatFailures ?? 0;
  let remainingStartupFailures = options.startupFailures ?? 0;
  let chatAttempts = 0;
  const chatRequests: Array<Record<string, unknown>> = [];

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://local.invalid");
      const isPublicModels = request.method === "GET" && url.pathname === "/models";
      if (!isPublicModels && bearerToken(request) !== token) {
        json(response, 401, { error: { message: "unauthorized", code: 401 } });
        return;
      }

      if (
        request.method === "GET" &&
        (url.pathname === "/models" || url.pathname === "/v1/models")
      ) {
        if (url.pathname === "/v1/models") {
          json(response, 200, {
            object: "list",
            data: models.map((id) => ({ id, object: "model", owned_by: "local-mock" })),
          });
        } else {
          json(response, 200, { models: models.map((name) => ({ name })) });
        }
        return;
      }

      if (request.method === "GET" && url.pathname === "/lock/status") {
        if (lease && lease.expiresAt <= Date.now()) lease = null;
        json(
          response,
          200,
          lease
            ? {
                locked: true,
                lease: {
                  lease_id: lease.leaseId,
                  ttl_seconds: lease.ttlSeconds,
                  expires_at: new Date(lease.expiresAt).toISOString(),
                },
              }
            : { locked: false },
        );
        return;
      }

      if (request.method === "POST" && url.pathname === "/lock/acquire") {
        if (lease && lease.expiresAt > Date.now()) {
          json(response, 409, { error: { message: "lease unavailable", code: 409 } });
          return;
        }
        const body = await readJson(request);
        const ttlSeconds = Number(body.ttl_seconds);
        if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
          json(response, 400, { error: { message: "invalid ttl_seconds", code: 400 } });
          return;
        }
        lease = {
          leaseId: "lease-local-mock",
          ttlSeconds,
          expiresAt: Date.now() + ttlSeconds * 1000,
        };
        json(response, 200, { lease_id: lease.leaseId });
        return;
      }

      if (request.method === "POST" && url.pathname === "/lock/renew") {
        const body = await readJson(request);
        if (!lease || body.lease_id !== lease.leaseId) {
          json(response, 404, { error: { message: "unknown lease", code: 404 } });
          return;
        }
        const ttlSeconds = Number(body.ttl_seconds ?? lease.ttlSeconds);
        if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
          json(response, 400, { error: { message: "invalid ttl_seconds", code: 400 } });
          return;
        }
        lease.ttlSeconds = ttlSeconds;
        lease.expiresAt = Date.now() + ttlSeconds * 1000;
        json(response, 200, { renewed: true });
        return;
      }

      if (request.method === "POST" && url.pathname === "/lock/release") {
        const body = await readJson(request);
        if (!lease || body.lease_id !== lease.leaseId) {
          json(response, 404, { error: { message: "unknown lease", code: 404 } });
          return;
        }
        lease = null;
        json(response, 200, { released: true });
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
        chatAttempts += 1;
        if (remainingStartupFailures > 0) {
          remainingStartupFailures -= 1;
          response.setHeader("Retry-After", "0");
          json(response, 503, {
            error: {
              message: "vLLM refused to start: model_startup_failed",
              code: "model_startup_failed",
              retryable: true,
            },
          });
          return;
        }
        if (remainingChatFailures > 0) {
          remainingChatFailures -= 1;
          response.setHeader("Retry-After", "0");
          json(response, 503, {
            error: { message: "model is loading", code: "model_loading" },
          });
          return;
        }
        const body = await readJson(request);
        const model = typeof body.model === "string" ? body.model : "";
        if (!models.includes(model)) {
          json(response, 400, { error: { message: `unknown model: ${model}`, code: 400 } });
          return;
        }
        chatRequests.push(body);
        const content =
          options.chatContents?.[chatRequests.length - 1] ??
          options.chatContent ??
          "Lokale Mock-Antwort";
        const finishReason =
          options.chatFinishReasons?.[chatRequests.length - 1] ?? options.chatFinishReason;
        const scriptedCalls = options.chatToolCalls?.[chatRequests.length - 1];
        const toolCalls = scriptedCalls
          ? mockToolCalls(scriptedCalls, chatRequests.length - 1)
          : undefined;
        if (body.stream === true) {
          response.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
          });
          response.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-local-mock",
              object: "chat.completion.chunk",
              model,
              choices: [
                {
                  index: 0,
                  delta: toolCalls
                    ? {
                        role: "assistant",
                        tool_calls: toolCalls.map((call, index) => ({ index, ...call })),
                      }
                    : { role: "assistant", content },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          response.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-local-mock",
              object: "chat.completion.chunk",
              model,
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: toolCalls ? "tool_calls" : (finishReason ?? "stop"),
                },
              ],
              usage: mockUsage(options.chatCachedTokens),
            })}\n\n`,
          );
          response.end("data: [DONE]\n\n");
        } else {
          json(
            response,
            200,
            completionBody(model, content, finishReason, toolCalls, options.chatCachedTokens),
          );
        }
        return;
      }

      json(response, 404, { error: { message: "not found", code: 404 } });
    } catch (error) {
      json(response, 500, {
        error: { message: error instanceof Error ? error.message : String(error), code: 500 },
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock-Server hat keinen TCP-Port");
  const url = `http://${address.address}:${address.port}`;
  return {
    server,
    url,
    token,
    chatRequests,
    chatAttempts: () => chatAttempts,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

async function main(): Promise<void> {
  const running = await startMockVllmManager({
    token: process.env.MOCK_VLLM_TOKEN,
    port: process.env.MOCK_VLLM_PORT ? Number(process.env.MOCK_VLLM_PORT) : undefined,
    transientChatFailures: process.env.MOCK_VLLM_TRANSIENT_CHAT_FAILURES
      ? Number(process.env.MOCK_VLLM_TRANSIENT_CHAT_FAILURES)
      : undefined,
  });
  process.stdout.write(
    `${JSON.stringify({
      url: running.url,
      token: running.token,
      exports: {
        VLLM_MANAGER_URL: running.url,
        VLLM_MANAGER_TOKEN: running.token,
      },
    })}\n`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  });
}
