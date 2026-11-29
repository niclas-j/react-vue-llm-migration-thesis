import { retryAfterMs as parseRetryAfterMs } from "./http.js";
import { sleep } from "./io.js";

export const VLLM_RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export interface VllmRetryPolicy {
  maxTotalWaitMs: number;
  maxSingleWaitMs: number;
  backoffBaseMs: number;
  backoffFactor: number;
  backoffCapMs: number;
  maxAttempts: number | null;
}

export const VLLM_RETRY_DEFAULTS: VllmRetryPolicy = {
  maxTotalWaitMs: 4 * 60 * 60 * 1000,
  maxSingleWaitMs: 65 * 60 * 1000,
  backoffBaseMs: 5_000,
  backoffFactor: 2,
  backoffCapMs: 120_000,
  maxAttempts: null,
};

export interface VllmRetryEvent {
  attempt: number;
  reason: string;
  waitMs: number;
  waitedMs: number;
  retryAfterMs: number | null;
  path: string;
}

export class VllmNonRetryableError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`vLLM-Manager antwortete mit HTTP ${status}: ${body.slice(0, 500)}`);
    this.name = "VllmNonRetryableError";
  }
}

export class VllmRetryBudgetExhausted extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VllmRetryBudgetExhausted";
  }
}

export class VllmLeaseUnavailable extends Error {
  constructor(message = "Die Modell-Lease wird bereits von einem anderen Job gehalten") {
    super(message);
    this.name = "VllmLeaseUnavailable";
  }
}

/** Der Manager meldet einen gescheiterten vLLM-Start als retrybar, auch wenn er deterministisch
 *  ist (30.09.: 156 Starts in 2 h). Ab dieser Zahl aufeinanderfolgender Startfehler gibt der
 *  Client das Modell für den gesamten Prozess auf. */
export const VLLM_STARTUP_FAILURE_SIGNATURE = "model_startup_failed";
export const VLLM_STARTUP_FAIL_LIMIT_DEFAULT = 3;

export class VllmModelStartupFailed extends Error {
  readonly nonRetryable = true;
  constructor(
    readonly model: string,
    readonly failures: number,
    readonly detail: string,
  ) {
    super(
      `vLLM-Modellstart für ${model} ${failures}× in Folge fehlgeschlagen ` +
        `(${VLLM_STARTUP_FAILURE_SIGNATURE}); keine weiteren Versuche: ${detail.slice(0, 300)}`,
    );
    this.name = "VllmModelStartupFailed";
  }
}

export function vllmStartupFailLimit(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.VLLM_STARTUP_FAIL_LIMIT?.trim();
  if (!raw) return VLLM_STARTUP_FAIL_LIMIT_DEFAULT;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`VLLM_STARTUP_FAIL_LIMIT muss eine Ganzzahl >= 1 sein: ${raw}`);
  }
  return limit;
}

/** Sucht die Startfehler-Signatur in Meldung, Body, Code und verschachtelten Ursachen. */
export function isVllmModelStartupFailure(error: unknown): boolean {
  const pending: unknown[] = [error];
  const visited = new Set<unknown>();
  while (pending.length > 0 && visited.size < 16) {
    const current = pending.shift();
    if (typeof current === "string") {
      if (current.includes(VLLM_STARTUP_FAILURE_SIGNATURE)) return true;
      continue;
    }
    if ((typeof current !== "object" && typeof current !== "function") || current === null) {
      continue;
    }
    if (visited.has(current)) continue;
    visited.add(current);
    const node = current as Record<string, unknown>;
    for (const key of ["message", "body", "code", "detail", "type"]) {
      if (node[key] !== undefined) pending.push(node[key]);
    }
    for (const key of ["error", "cause"]) {
      if (node[key] !== undefined) pending.push(node[key]);
    }
  }
  return false;
}

/**
 * Prozessweiter Zähler: alle Worker eines Jobs teilen ihn, damit nicht jeder der parallelen Calls
 * für sich bis zur Schwelle neu startet. Ein erfolgreicher Call setzt die Folge zurück; ist die
 * Schwelle einmal erreicht, brechen alle weiteren Calls des Modells ohne Request ab.
 */
export class VllmStartupFailureTracker {
  private readonly consecutive = new Map<string, number>();
  private readonly tripped = new Map<string, VllmModelStartupFailed>();

  trippedError(model: string): VllmModelStartupFailed | null {
    return this.tripped.get(model) ?? null;
  }

  anyTripped(): boolean {
    return this.tripped.size > 0;
  }

  recordFailure(
    model: string,
    detail: string,
    limit: number,
  ): { failures: number; error: VllmModelStartupFailed | null; newlyTripped: boolean } {
    const existing = this.tripped.get(model);
    if (existing) return { failures: existing.failures, error: existing, newlyTripped: false };
    const failures = (this.consecutive.get(model) ?? 0) + 1;
    this.consecutive.set(model, failures);
    if (failures < limit) return { failures, error: null, newlyTripped: false };
    const error = new VllmModelStartupFailed(model, failures, detail);
    this.tripped.set(model, error);
    return { failures, error, newlyTripped: true };
  }

  recordSuccess(model: string): void {
    if (!this.tripped.has(model)) this.consecutive.delete(model);
  }

  reset(): void {
    this.consecutive.clear();
    this.tripped.clear();
  }
}

export const vllmStartupFailures = new VllmStartupFailureTracker();

export function vllmRetryWaitMs(
  attempt: number,
  policy: VllmRetryPolicy,
  retryAfterMs: number | null,
  random: () => number = Math.random,
): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error("attempt ist 1-basiert");
  if (retryAfterMs !== null) return Math.min(retryAfterMs, policy.maxSingleWaitMs);
  const window = Math.min(
    policy.backoffCapMs,
    policy.backoffBaseMs * policy.backoffFactor ** (attempt - 1),
  );
  return Math.min(window / 2 + random() * (window / 2), policy.maxSingleWaitMs);
}

export interface VllmManagerClientOptions {
  baseUrl?: string;
  token?: string;
  timeoutMs?: number;
  policy?: Partial<VllmRetryPolicy>;
  fetch?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
  onRetry?: (event: VllmRetryEvent) => void;
}

export interface VllmLeaseTelemetry {
  leaseId: string;
  ttlSeconds: number;
  renewals: number;
  renewalFailures: number;
  lastRenewalError: string | null;
}

export class VllmManagerClient {
  readonly baseUrl: string;
  readonly token: string;
  readonly timeoutMs: number;
  readonly policy: VllmRetryPolicy;
  private readonly requestFetch: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly random: () => number;
  private readonly onRetry?: (event: VllmRetryEvent) => void;

  constructor(options: VllmManagerClientOptions = {}) {
    const baseUrl = options.baseUrl ?? process.env.VLLM_MANAGER_URL;
    const token = options.token ?? process.env.VLLM_MANAGER_TOKEN;
    if (!baseUrl) throw new Error("VLLM_MANAGER_URL fehlt");
    if (!token) throw new Error("VLLM_MANAGER_TOKEN fehlt");
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.policy = { ...VLLM_RETRY_DEFAULTS, ...options.policy };
    this.requestFetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleep;
    this.random = options.random ?? Math.random;
    this.onRetry = options.onRetry;
  }

  async request<T = unknown>(
    method: string,
    requestPath: string,
    payload?: unknown,
    options: { retry?: boolean; retryConflict?: boolean } = {},
  ): Promise<T> {
    let attempt = 0;
    let waitedMs = 0;
    while (true) {
      let response: Response | null = null;
      let reason = "unbekannt";
      let retryAfterMs: number | null = null;
      try {
        response = await this.requestFetch(`${this.baseUrl}/${requestPath.replace(/^\/+/, "")}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json",
          },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.ok) {
          const text = await response.text();
          return (text ? JSON.parse(text) : null) as T;
        }
        const body = await response.text();
        const conflictMayRetry = response.status !== 409 || options.retryConflict !== false;
        if (
          options.retry === false ||
          !VLLM_RETRYABLE_STATUS.has(response.status) ||
          !conflictMayRetry
        ) {
          throw new VllmNonRetryableError(response.status, body);
        }
        retryAfterMs = parseRetryAfterMs(response.headers);
        reason = `HTTP ${response.status}`;
      } catch (error) {
        if (error instanceof VllmNonRetryableError) throw error;
        if (options.retry === false) throw error;
        if (
          !(
            error instanceof TypeError ||
            (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))
          )
        ) {
          throw error;
        }
        reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
      attempt += 1;
      const waitMs = vllmRetryWaitMs(attempt, this.policy, retryAfterMs, this.random);
      if (
        (this.policy.maxAttempts !== null && attempt > this.policy.maxAttempts) ||
        waitedMs + waitMs > this.policy.maxTotalWaitMs
      ) {
        throw new VllmRetryBudgetExhausted(
          `${method} ${requestPath} nach ${attempt - 1} Retries und ${waitedMs} ms Wartezeit ` +
            `weiterhin nicht verfügbar (${reason})`,
        );
      }
      this.onRetry?.({
        attempt,
        reason,
        waitMs,
        waitedMs,
        retryAfterMs,
        path: requestPath,
      });
      await this.sleep(waitMs);
      waitedMs += waitMs;
    }
  }

  async listModels(): Promise<string[]> {
    const response = await this.request<{ models?: Array<{ name?: unknown }> }>("GET", "/models");
    return (response.models ?? [])
      .map((entry) => entry.name)
      .filter((name): name is string => typeof name === "string");
  }

  async leaseStatus(): Promise<Record<string, unknown>> {
    return this.request("GET", "/lock/status");
  }

  async acquireLease(ttlSeconds: number): Promise<string> {
    try {
      const response = await this.request<{ lease_id?: unknown }>(
        "POST",
        "/lock/acquire",
        { ttl_seconds: ttlSeconds },
        { retryConflict: false },
      );
      if (typeof response.lease_id !== "string" || !response.lease_id) {
        throw new Error("Lease-Antwort enthält keine lease_id");
      }
      return response.lease_id;
    } catch (error) {
      if (error instanceof VllmNonRetryableError && error.status === 409) {
        throw new VllmLeaseUnavailable();
      }
      throw error;
    }
  }

  async renewLease(leaseId: string, ttlSeconds: number): Promise<void> {
    await this.request(
      "POST",
      "/lock/renew",
      {
        lease_id: leaseId,
        ttl_seconds: ttlSeconds,
      },
      { retry: false },
    );
  }

  async releaseLease(leaseId: string): Promise<void> {
    await this.request("POST", "/lock/release", { lease_id: leaseId }, { retry: false });
  }

  async withModelLease<T>(
    ttlSeconds: number,
    action: (telemetry: VllmLeaseTelemetry) => Promise<T>,
  ): Promise<{ result: T; lease: VllmLeaseTelemetry }> {
    const leaseId = await this.acquireLease(ttlSeconds);
    const telemetry: VllmLeaseTelemetry = {
      leaseId,
      ttlSeconds,
      renewals: 0,
      renewalFailures: 0,
      lastRenewalError: null,
    };
    const intervalMs = Math.max(30_000, (ttlSeconds * 1000) / 3);
    let renewing = false;
    const timer = setInterval(() => {
      if (renewing) return;
      renewing = true;
      void this.renewLease(leaseId, ttlSeconds)
        .then(() => {
          telemetry.renewals += 1;
          telemetry.lastRenewalError = null;
        })
        .catch((error) => {
          telemetry.renewalFailures += 1;
          telemetry.lastRenewalError = error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          renewing = false;
        });
    }, intervalMs);
    timer.unref();
    try {
      return { result: await action(telemetry), lease: telemetry };
    } finally {
      clearInterval(timer);
      try {
        await this.releaseLease(leaseId);
      } catch {
        // Der Queue-Runner erzwingt die Freigabe nach Containerende; TTL ist der letzte Rückfall.
      }
    }
  }
}
