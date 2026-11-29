/**
 * Gemeinsamer gh-CLI-Zugriff der beiden Discovery-Pfade (Repository- und PR-Suche).
 * Die Wiederholungspolitik (Versuche, Fehlermuster, Wartezeit) und die Fehlerbehandlung
 * (null oder Exception) bleiben pro Aufrufer konfigurierbar.
 */
import { spawnSync } from "node:child_process";

export interface GhPolicy {
  attempts: number;
  /** Fehlermuster, das einen erneuten Versuch rechtfertigt. */
  retryPattern: RegExp;
  waitSeconds: (attempt: number) => number;
  /** Präfix der Wiederholungsmeldung, z. B. "  [gh] Rate-Limit". */
  retryNotice: string;
  /** Endgültiger Fehlschlag und unlesbares JSON: null liefern oder Exception werfen. */
  failure: "null" | "error";
  /**
   * GraphQL kann bei einem gelöschten/privatisierten Repository gleichzeitig gültige Daten für
   * die übrigen Aliase liefern. Diese Teilantwort ist verwertbar; der fehlende Alias wird im
   * Qualifier mit einem expliziten Ablehnungsgrund behandelt.
   */
  salvagePartial?: boolean;
  /** Zeitlimit je Versuch; ohne Angabe gilt kein Limit. */
  timeoutMs?: number;
}

function fail(message: string, policy: GhPolicy): null {
  if (policy.failure === "error") throw new Error(`gh fehlgeschlagen: ${message.slice(0, 1000)}`);
  return null;
}

/** Einzige Wiederholungsschleife; die Aufrufer legen nur die Auswertung der Ausgabe fest. */
function ghAttempts(
  args: string[],
  policy: GhPolicy,
  maxBuffer: number,
  onSuccess: (stdout: string) => any,
  onFailedAttempt?: (stdout: string) => { value: any } | null,
): any {
  for (let attempt = 1; attempt <= policy.attempts; attempt++) {
    const run = spawnSync("gh", args, {
      encoding: "utf8",
      maxBuffer,
      ...(policy.timeoutMs ? { timeout: policy.timeoutMs } : {}),
    });
    if (run.status === 0) return onSuccess(run.stdout ?? "");
    const salvaged = onFailedAttempt?.(run.stdout ?? "");
    if (salvaged) return salvaged.value;
    const message = `${run.stderr ?? ""}\n${run.stdout ?? ""}`;
    if (!policy.retryPattern.test(message) || attempt === policy.attempts) {
      return fail(message, policy);
    }
    const wait = policy.waitSeconds(attempt);
    console.error(
      `${policy.retryNotice}, neuer Versuch in ${wait}s (${attempt}/${policy.attempts}) …`,
    );
    spawnSync("sleep", [String(wait)]);
  }
  return fail("unbekannter gh-Fehler", policy);
}

export function ghJson(args: string[], policy: GhPolicy): any {
  return ghAttempts(
    args,
    policy,
    128 * 1024 * 1024,
    (stdout) => {
      if (policy.failure === "error") return JSON.parse(stdout || "null");
      try {
        return JSON.parse(stdout);
      } catch {
        return null;
      }
    },
    policy.salvagePartial
      ? (stdout) => {
          try {
            const partial = JSON.parse(stdout || "null");
            return partial?.data ? { value: partial } : null;
          } catch {
            return null;
          }
        }
      : undefined,
  );
}

/** Rohausgabe mit derselben Wiederholungspolitik — für `--jq`/`--paginate`-Aufrufe (NDJSON). */
export function ghText(
  args: string[],
  policy: GhPolicy,
  maxBuffer = 256 * 1024 * 1024,
): string | null {
  return ghAttempts(args, policy, maxBuffer, (stdout) => stdout);
}

export function ghApi(endpoint: string, fields: Record<string, string>, policy: GhPolicy): any {
  const args = ["api", "--method", "GET", endpoint, "-H", "Accept: application/vnd.github+json"];
  for (const [key, value] of Object.entries(fields)) args.push("-f", `${key}=${value}`);
  return ghJson(args, policy);
}

export function ghGraphql(query: string, policy: GhPolicy): any {
  return ghJson(["api", "graphql", "-f", `query=${query}`], policy);
}
