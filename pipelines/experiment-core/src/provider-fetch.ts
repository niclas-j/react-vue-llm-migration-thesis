import type { Agent } from "undici";

/**
 * Nodes eingebautes fetch (undici) bricht unabhängig vom SDK-Timeout ab, wenn 300 s lang keine
 * Antwortheader bzw. keine Body-Daten kommen. Hält der vLLM-Manager einen Request während eines
 * Modellstarts fest, scheiterte der Call deshalb lange vor `requestTimeoutMs` als
 * „Request timed out.“. Ein eigener Dispatcher hebt beide Grenzen auf den konfigurierten Timeout;
 * die Abbruchlogik (SDK-Timeout, Idle-Watchdog, Wall-Clock-Deckel) bleibt unverändert.
 */
export function providerDispatcherOptions(timeoutMs: number): {
  headersTimeout: number;
  bodyTimeout: number;
} {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`Provider-Timeout muss eine positive Ganzzahl sein: ${timeoutMs}`);
  }
  return { headersTimeout: timeoutMs, bodyTimeout: timeoutMs };
}

interface ProviderTransport {
  agent: Agent;
  fetch: typeof import("undici").fetch;
}

const transports = new Map<number, Promise<ProviderTransport>>();

// Lazy: Pakete, die experiment-core nur für Typen/Konfiguration importieren, brauchen undici nicht.
function transportFor(timeoutMs: number): Promise<ProviderTransport> {
  let transport = transports.get(timeoutMs);
  if (!transport) {
    transport = import("undici").then((undici) => ({
      agent: new undici.Agent(providerDispatcherOptions(timeoutMs)),
      fetch: undici.fetch,
    }));
    transports.set(timeoutMs, transport);
  }
  return transport;
}

const fetches = new Map<number, typeof globalThis.fetch>();

/** Je Timeout eine gemeinsame Instanz (und damit ein Verbindungspool). */
export function providerFetch(timeoutMs: number): typeof globalThis.fetch {
  providerDispatcherOptions(timeoutMs);
  let cached = fetches.get(timeoutMs);
  if (!cached) {
    cached = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const transport = await transportFor(timeoutMs);
      const target = input instanceof URL ? input.toString() : input;
      return transport.fetch(target as Parameters<ProviderTransport["fetch"]>[0], {
        ...(init as Parameters<ProviderTransport["fetch"]>[1]),
        dispatcher: transport.agent,
      });
    }) as unknown as typeof globalThis.fetch;
    fetches.set(timeoutMs, cached);
  }
  return cached;
}
